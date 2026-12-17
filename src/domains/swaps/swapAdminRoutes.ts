import { asc, count, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { liquiditySources, marketTrades } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { randomHex } from '../../lib/crypto';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireStaffAuth, requireStaffRoles } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import { LedgerService } from '../ledger/ledgerService';
import { MarketDataService, serializeMarketTrade } from '../market/marketService';
import {
  PlatformInventoryService,
  serializeLiquiditySource,
  SwapConfigService,
} from './swapService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createSwapAdminRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireStaffAuth, requireStaffRoles(), rateLimitMiddleware('admin-api', 120, 60));

  router.get(
    '/swaps/config',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      return c.json({ config: new SwapConfigService(db, resolver, c.env).current() });
    },
  );

  router.patch('/swaps/config', requireStaffRoles('admin', 'super_admin'), async (c) => {
    const db = getDb(c);
    const staff = c.get('staff')!;
    const input = parseOrThrow422(
      z.object({
        enabled: z.boolean().optional(),
        quote_ttl_seconds: z.coerce.number().int().min(5).max(300).optional(),
        fee_bps: z.coerce.number().int().min(0).max(1000).optional(),
        min_kyc_tier: z.coerce.number().int().min(0).max(3).optional(),
        min_very_wei: z.string().regex(/^\d+$/).optional(),
        max_very_wei: z.string().regex(/^\d+$/).optional(),
        max_deviation_bps: z.coerce.number().int().min(1).max(5000).optional(),
        reason: z.string().trim().min(5).max(255),
      }),
      await readJsonBody(c),
    );

    const { reason, ...updates } = input;
    const resolver = await SettingsResolver.load(db, c.env);
    const config = await new SwapConfigService(db, resolver, c.env).updateSettings(
      updates,
      staff,
      reason,
      { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
    );

    return c.json({ config });
  });

  router.get(
    '/swaps/liquidity',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const sources = await db
        .select()
        .from(liquiditySources)
        .orderBy(asc(liquiditySources.id));
      const inv = new PlatformInventoryService(db, new LedgerService(db));

      return c.json({
        sources: sources.map(serializeLiquiditySource),
        reconciliation: await inv.reconcileInventory(),
      });
    },
  );

  router.post(
    '/swaps/liquidity/:source/adjust',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const sourceId = Number.parseInt(c.req.param('source'), 10);
      if (!Number.isFinite(sourceId) || sourceId <= 0) {
        return c.json({ message: 'Liquidity source not found.' }, 404);
      }

      const input = parseOrThrow422(
        z
          .object({
            operation: z.enum(['deposit', 'withdraw', 'set_rate']),
            amount_base_units: z.string().regex(/^\d+$/).optional(),
            indicative_rate_kobo_per_very: z.coerce.number().int().min(1).optional().nullable(),
            reason: z.string().trim().min(5).max(255),
            idempotency_key: z.string().min(4).max(128).optional(),
          })
          .refine(
            (v) => v.operation === 'set_rate' || (v.amount_base_units && v.amount_base_units.length > 0),
            {
              message: 'The amount base units field is required.',
              path: ['amount_base_units'],
            },
          ),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() ||
        input.idempotency_key ||
        `staff_adj_${randomHex(6)}`;

      const inv = new PlatformInventoryService(db, new LedgerService(db));
      const updated = await inv.adjustInventory(
        sourceId,
        input.operation,
        input.amount_base_units ?? '0',
        input.indicative_rate_kobo_per_very ?? null,
        staff,
        input.reason,
        key,
        { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
      );

      return c.json({ source: serializeLiquiditySource(updated) });
    },
  );

  router.post(
    '/swaps/reconcile',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const inv = new PlatformInventoryService(db, new LedgerService(db));
      return c.json(await inv.reconcileInventory());
    },
  );

  router.get(
    '/market/trades',
    requireStaffRoles('risk_officer', 'compliance_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const validParam = c.req.query('valid');
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause =
        validParam === 'true' || validParam === '1'
          ? eq(marketTrades.isValidForIndex, true)
          : validParam === 'false' || validParam === '0'
            ? eq(marketTrades.isValidForIndex, false)
            : undefined;

      const [totalRow] = await db.select({ n: count() }).from(marketTrades).where(whereClause);
      const rows = await db
        .select()
        .from(marketTrades)
        .where(whereClause)
        .orderBy(desc(marketTrades.id))
        .limit(perPage)
        .offset(offset);

      return c.json(
        buildPaginatedResponse(rows.map(serializeMarketTrade), Number(totalRow?.n ?? 0), page, perPage),
      );
    },
  );

  router.post(
    '/market/trades/:trade/invalidate',
    requireStaffRoles('risk_officer', 'compliance_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const tradeId = Number.parseInt(c.req.param('trade'), 10);
      if (!Number.isFinite(tradeId) || tradeId <= 0) {
        return c.json({ message: 'Market trade not found.' }, 404);
      }

      const [trade] = await db
        .select()
        .from(marketTrades)
        .where(eq(marketTrades.id, tradeId))
        .limit(1);
      if (!trade) {
        return c.json({ message: 'Market trade not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ reason: z.string().trim().min(5).max(255) }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const market = new MarketDataService(db, resolver, c.env.VENANCE_CACHE);
      const updated = await market.invalidateTrade(trade, staff, input.reason, {
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      return c.json({ trade: serializeMarketTrade(updated) });
    },
  );

  return router;
}
