import { count, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import {
  collateralPositions,
  liquidationEvents,
  loans,
  users,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { randomHex } from '../../lib/crypto';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireStaffAuth, requireStaffRoles } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import {
  CollateralLoanService,
  LendingConfigService,
  serializeLiquidationEvent,
} from './earnLendingService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createLendingAdminRoutes(
  gatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway,
) {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireStaffAuth, requireStaffRoles(), rateLimitMiddleware('admin-api', 120, 60));

  router.get(
    '/lending/config',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      return c.json({ config: new LendingConfigService(db, resolver, c.env).current() });
    },
  );

  router.patch('/lending/config', requireStaffRoles('admin', 'super_admin'), async (c) => {
    const db = getDb(c);
    const staff = c.get('staff')!;
    const input = parseOrThrow422(
      z.object({
        earn_enabled: z.boolean().optional(),
        loans_enabled: z.boolean().optional(),
        min_kyc_tier: z.coerce.number().int().min(0).max(3).optional(),
        initial_ltv_bps: z.coerce.number().int().min(1000).max(8000).optional(),
        margin_call_ltv_bps: z.coerce.number().int().min(2000).max(8500).optional(),
        liquidation_ltv_bps: z.coerce.number().int().min(3000).max(9000).optional(),
        base_apr_bps: z.coerce.number().int().min(0).max(10_000).optional(),
        origination_fee_bps: z.coerce.number().int().min(0).max(1000).optional(),
        liquidation_penalty_bps: z.coerce.number().int().min(0).max(2000).optional(),
        cure_period_hours: z.coerce.number().int().min(1).max(168).optional(),
        stale_price_ttl_minutes: z.coerce.number().int().min(5).max(240).optional(),
        earn_platform_fee_bps: z.coerce.number().int().min(0).max(5000).optional(),
        reason: z.string().trim().min(5).max(255),
      }),
      await readJsonBody(c),
    );

    const { reason, ...updates } = input;
    const resolver = await SettingsResolver.load(db, c.env);
    return c.json({
      config: await new LendingConfigService(db, resolver, c.env).updateSettings(
        updates,
        staff,
        reason,
        { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
      ),
    });
  });

  router.post(
    '/lending/capital/adjust',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const input = parseOrThrow422(
        z.object({
          operation: z.enum(['deposit', 'withdraw']),
          amount_kobo: z.coerce.number().int().min(100),
          reason: z.string().trim().min(5).max(255),
          idempotency_key: z.string().min(4).max(128).optional(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() ||
        input.idempotency_key ||
        `lending_cap_${randomHex(6)}`;

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json(
        await service.adjustLendingCapital(
          input.operation,
          input.amount_kobo,
          staff,
          input.reason,
          key,
          { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
        ),
      );
    },
  );

  router.get(
    '/lending/liquidations',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause = status !== '' ? eq(liquidationEvents.status, status) : undefined;
      const [totalRow] = await db
        .select({ n: count() })
        .from(liquidationEvents)
        .where(whereClause);

      const rows = await db
        .select({
          ev: liquidationEvents,
          loan: {
            id: loans.id,
            reference: loans.reference,
            userId: loans.userId,
            status: loans.status,
          },
          user: { id: users.id, phone: users.phone },
          col: collateralPositions,
        })
        .from(liquidationEvents)
        .leftJoin(loans, eq(loans.id, liquidationEvents.loanId))
        .leftJoin(users, eq(users.id, loans.userId))
        .leftJoin(
          collateralPositions,
          eq(collateralPositions.id, liquidationEvents.collateralPositionId),
        )
        .where(whereClause)
        .orderBy(desc(liquidationEvents.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ ev, loan, user, col }) =>
        serializeLiquidationEvent(ev, {
          loan:
            loan && loan.id
              ? {
                  id: loan.id,
                  reference: loan.reference,
                  user_id: loan.userId,
                  status: loan.status,
                  user: user && user.id ? user : null,
                }
              : null,
          collateralPosition: col ?? null,
        }),
      );

      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/lending/liquidations/:liquidation/approve',
    requireStaffRoles('risk_officer', 'finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const liqId = Number.parseInt(c.req.param('liquidation'), 10);
      if (!Number.isFinite(liqId) || liqId <= 0) {
        return c.json({ message: 'Liquidation event not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          reason: z.string().trim().min(5).max(255),
          idempotency_key: z.string().min(4).max(128).optional(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() ||
        input.idempotency_key ||
        `liq_exec_${liqId}`;

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({
        liquidation: await service.approveAndExecuteLiquidation(
          liqId,
          staff,
          input.reason,
          key,
          { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
        ),
      });
    },
  );

  router.post(
    '/lending/evaluate-health',
    requireStaffRoles('risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json(await service.evaluateCollateralHealth());
    },
  );

  router.post(
    '/lending/reconcile',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json(await service.reconcile());
    },
  );

  router.post(
    '/lending/reconcile-onchain',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new CollateralLoanService(
        db,
        resolver,
        c.env,
        c.env.VENANCE_CACHE,
        gateway,
      );
      return c.json(await service.reconcileOnchainCustody());
    },
  );

  return router;
}
