import { count, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { swapExecutions, swapQuotes } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireCustomerActive, requireCustomerAuth } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import {
  serializeSwapExecution,
  serializeSwapQuote,
  SwapService,
} from './swapService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createSwapRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.get('/info', async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const service = new SwapService(db, resolver, c.env, c.env.VENANCE_CACHE);
    return c.json(await service.info());
  });

  const authed = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();
  authed.use('*', requireCustomerAuth, requireCustomerActive);

  authed.post('/quotes', rateLimitMiddleware('financial-write', 30, 60), async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const input = parseOrThrow422(
      z.object({
        from_asset: z.string().trim().min(1).max(16),
        to_asset: z.string().trim().min(1).max(16),
        input_amount_base_units: z.string().regex(/^\d+$/),
      }),
      await readJsonBody(c),
    );

    const resolver = await SettingsResolver.load(db, c.env);
    const service = new SwapService(db, resolver, c.env, c.env.VENANCE_CACHE);
    const quote = await service.requestQuote(
      user,
      input.from_asset,
      input.to_asset,
      input.input_amount_base_units,
    );

    return c.json({ quote: serializeSwapQuote(quote) }, 201);
  });

  authed.post(
    '/quotes/:quote/execute',
    rateLimitMiddleware('financial-write', 30, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const quoteId = Number.parseInt(c.req.param('quote'), 10);
      if (!Number.isFinite(quoteId) || quoteId <= 0) {
        return c.json({ message: 'Swap quote not found.' }, 404);
      }

      const [quote] = await db
        .select()
        .from(swapQuotes)
        .where(eq(swapQuotes.id, quoteId))
        .limit(1);
      if (!quote) {
        return c.json({ message: 'Swap quote not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          idempotency_key: z.string().min(4).max(128).optional(),
          destination_address: z.string().length(42).optional().nullable(),
          payout_account_id: z.coerce.number().int().optional().nullable(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() || input.idempotency_key || '';

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new SwapService(db, resolver, c.env, c.env.VENANCE_CACHE);
      const { execution, quote: updatedQuote } = await service.executeQuote(
        user,
        quote,
        key,
        input.destination_address ?? null,
        input.payout_account_id ?? null,
      );

      return c.json({ execution: serializeSwapExecution(execution, updatedQuote) });
    },
  );

  authed.get('/executions', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

    const [totalRow] = await db
      .select({ n: count() })
      .from(swapExecutions)
      .where(eq(swapExecutions.userId, user.id));

    const rows = await db
      .select({ exec: swapExecutions, quote: swapQuotes })
      .from(swapExecutions)
      .leftJoin(swapQuotes, eq(swapQuotes.id, swapExecutions.quoteId))
      .where(eq(swapExecutions.userId, user.id))
      .orderBy(desc(swapExecutions.id))
      .limit(perPage)
      .offset(offset);

    const items = rows.map(({ exec, quote }) => serializeSwapExecution(exec, quote ?? null));
    return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
  });

  router.route('/', authed);

  return router;
}
