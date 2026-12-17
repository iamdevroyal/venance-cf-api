import { asc, count, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import {
  collateralPositions,
  lendingPools,
  lendingPositions,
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
  EarnPoolService,
  LendingConfigService,
  serializeCollateralPosition,
  serializeLendingPool,
  serializeLendingPosition,
  serializeLiquidationEvent,
  serializeLoan,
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
        min_loan_ngn_kobo: z.coerce.number().int().min(100).optional(),
        max_loan_ngn_kobo: z.coerce.number().int().min(100).optional(),
        fallback_rate_kobo_per_very: z.coerce.number().int().min(0).optional(),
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

  router.get(
    '/lending/pools',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const rows = await db.select().from(lendingPools).orderBy(asc(lendingPools.id));
      return c.json({ pools: rows.map(serializeLendingPool) });
    },
  );

  router.patch('/lending/pools/:pool', requireStaffRoles('admin', 'super_admin'), async (c) => {
    const db = getDb(c);
    const staff = c.get('staff')!;
    const poolId = Number.parseInt(c.req.param('pool'), 10);
    if (!Number.isFinite(poolId) || poolId <= 0) {
      return c.json({ message: 'Lending pool not found.' }, 404);
    }

    const input = parseOrThrow422(
      z.object({
        base_apr_bps: z.coerce.number().int().min(0).max(10_000).optional(),
        utilization_multiplier_bps: z.coerce.number().int().min(0).max(10_000).optional(),
        platform_fee_bps: z.coerce.number().int().min(0).max(5000).optional(),
        capacity_wei: z.string().regex(/^\d+$/).optional(),
        min_deposit_wei: z.string().regex(/^\d+$/).optional(),
        max_user_concentration_bps: z.coerce.number().int().min(100).max(10_000).optional(),
        lockup_days: z.coerce.number().int().min(0).max(365).optional(),
        is_active: z.boolean().optional(),
        reason: z.string().trim().min(5).max(255),
      }),
      await readJsonBody(c),
    );

    const { reason, ...updates } = input;
    const resolver = await SettingsResolver.load(db, c.env);
    const earn = new EarnPoolService(db, resolver, c.env);
    return c.json({
      pool: await earn.updatePool(poolId, updates, staff, reason, {
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      }),
    });
  });

  router.post(
    '/lending/earn/reserve/adjust',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const input = parseOrThrow422(
        z.object({
          operation: z.enum(['deposit', 'withdraw']),
          amount_wei: z.string().regex(/^[1-9]\d*$/),
          reason: z.string().trim().min(5).max(255),
          idempotency_key: z.string().min(4).max(128).optional(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() ||
        input.idempotency_key ||
        `earn_res_${randomHex(6)}`;
      const resolver = await SettingsResolver.load(db, c.env);
      const earn = new EarnPoolService(db, resolver, c.env);
      return c.json(
        await earn.adjustTreasuryYieldReserve(
          input.operation,
          input.amount_wei,
          staff,
          input.reason,
          key,
          { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
        ),
      );
    },
  );

  router.post(
    '/lending/earn/accrue',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const resolver = await SettingsResolver.load(db, c.env);
      const earn = new EarnPoolService(db, resolver, c.env);
      return c.json(await earn.accrueDailyTreasuryYield(staff.id));
    },
  );

  router.get(
    '/lending/earn-withdrawals',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);
      const statusFilter = (c.req.query('status') ?? '').trim();
      const whereClause =
        statusFilter !== ''
          ? eq(lendingPositions.status, statusFilter)
          : inArray(lendingPositions.status, ['payout_pending', 'withdrawal_queued', 'withdrawn']);

      const [totalRow] = await db
        .select({ n: count() })
        .from(lendingPositions)
        .where(whereClause);

      const rows = await db
        .select({ pos: lendingPositions, pool: lendingPools, user: { id: users.id, phone: users.phone } })
        .from(lendingPositions)
        .leftJoin(lendingPools, eq(lendingPools.id, lendingPositions.poolId))
        .leftJoin(users, eq(users.id, lendingPositions.userId))
        .where(whereClause)
        .orderBy(desc(lendingPositions.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ pos, pool, user }) => ({
        ...serializeLendingPosition(pos, pool ?? null),
        user: user && user.id ? user : null,
      }));
      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/lending/earn-withdrawals/:position/manual-settle',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const posId = Number.parseInt(c.req.param('position'), 10);
      if (!Number.isFinite(posId) || posId <= 0) {
        return c.json({ message: 'Lending position not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          tx_hash: z.string().length(66),
          reason: z.string().trim().min(5).max(255),
        }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const earn = new EarnPoolService(db, resolver, c.env, gateway);
      return c.json({
        position: await earn.manualSettleWithdrawal(posId, input.tx_hash, staff, input.reason, {
          ipAddress: c.get('clientIp'),
          userAgent: c.get('userAgent'),
        }),
      });
    },
  );

  router.get(
    '/lending/disbursements',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);
      const statusFilter = (c.req.query('disbursement_status') ?? '').trim();
      const whereClause =
        statusFilter !== ''
          ? eq(loans.disbursementStatus, statusFilter)
          : inArray(loans.disbursementStatus, ['awaiting_manual_disbursement', 'paid']);

      const [totalRow] = await db.select({ n: count() }).from(loans).where(whereClause);
      const rows = await db
        .select({ loan: loans, user: { id: users.id, phone: users.phone } })
        .from(loans)
        .leftJoin(users, eq(users.id, loans.userId))
        .where(whereClause)
        .orderBy(desc(loans.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ loan, user }) => ({
        ...serializeLoan(loan),
        user: user && user.id ? user : null,
      }));
      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/lending/loans/:loan/confirm-disbursement',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const loanId = Number.parseInt(c.req.param('loan'), 10);
      if (!Number.isFinite(loanId) || loanId <= 0) {
        return c.json({ message: 'Loan not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          disbursement_reference: z.string().trim().min(3).max(128),
          reason: z.string().trim().min(5).max(255),
        }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({
        loan: await service.confirmLoanDisbursement(
          loanId,
          input.disbursement_reference,
          staff,
          input.reason,
          { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
        ),
      });
    },
  );

  router.get(
    '/lending/collateral-releases',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);
      const statusFilter = (c.req.query('status') ?? '').trim();
      const whereClause =
        statusFilter !== ''
          ? eq(collateralPositions.status, statusFilter)
          : inArray(collateralPositions.status, ['payout_pending', 'released']);

      const [totalRow] = await db
        .select({ n: count() })
        .from(collateralPositions)
        .where(whereClause);

      const rows = await db
        .select({
          col: collateralPositions,
          loan: { id: loans.id, reference: loans.reference, status: loans.status },
          user: { id: users.id, phone: users.phone },
        })
        .from(collateralPositions)
        .leftJoin(loans, eq(loans.id, collateralPositions.loanId))
        .leftJoin(users, eq(users.id, collateralPositions.userId))
        .where(whereClause)
        .orderBy(desc(collateralPositions.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ col, loan, user }) => ({
        ...serializeCollateralPosition(col),
        loan: loan && loan.id ? loan : null,
        user: user && user.id ? user : null,
      }));
      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/lending/collateral/:position/manual-settle',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const colId = Number.parseInt(c.req.param('position'), 10);
      if (!Number.isFinite(colId) || colId <= 0) {
        return c.json({ message: 'Collateral position not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          tx_hash: z.string().length(66),
          reason: z.string().trim().min(5).max(255),
        }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new CollateralLoanService(
        db,
        resolver,
        c.env,
        c.env.VENANCE_CACHE,
        gateway,
      );
      return c.json({
        collateral_position: await service.manualSettleCollateralRelease(
          colId,
          input.tx_hash,
          staff,
          input.reason,
          { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
        ),
      });
    },
  );

  return router;
}
