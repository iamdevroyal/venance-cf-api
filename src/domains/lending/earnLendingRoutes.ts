import { count, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import {
  collateralPositions,
  lendingPools,
  lendingPositions,
  liquidationEvents,
  loanRepayments,
  loans,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { randomHex } from '../../lib/crypto';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireCustomerActive, requireCustomerAuth } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import {
  CollateralLoanService,
  EarnPoolService,
  LendingConfigService,
  serializeLendingPosition,
  serializeLoan,
} from './earnLendingService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createPublicEarnRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.get('/pools', async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const config = new LendingConfigService(db, resolver, c.env).current();
    const earn = new EarnPoolService(db, resolver, c.env);
    const loanSvc = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
    const valuation = await loanSvc.getValuationSummary(config.stale_price_ttl_minutes);

    return c.json({
      earn_enabled: config.earn_enabled,
      loans_enabled: config.loans_enabled,
      min_kyc_tier: config.min_kyc_tier,
      loan_terms: {
        initial_ltv_bps: config.initial_ltv_bps,
        margin_call_ltv_bps: config.margin_call_ltv_bps,
        liquidation_ltv_bps: config.liquidation_ltv_bps,
        base_apr_bps: config.base_apr_bps,
        origination_fee_bps: config.origination_fee_bps,
        liquidation_penalty_bps: config.liquidation_penalty_bps,
        cure_period_hours: config.cure_period_hours,
        min_loan_ngn_kobo: config.min_loan_ngn_kobo,
        max_loan_ngn_kobo: config.max_loan_ngn_kobo,
      },
      valuation,
      pools: await earn.listPools(),
    });
  });

  return router;
}

export function createCustomerEarnLendingRoutes(
  gatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway,
) {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('/earn/positions', requireCustomerAuth, requireCustomerActive);
  router.use('/earn/positions/*', requireCustomerAuth, requireCustomerActive);
  router.use('/loans', requireCustomerAuth, requireCustomerActive);
  router.use('/loans/*', requireCustomerAuth, requireCustomerActive);

  // --- Earn ---
  router.get('/earn/positions', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

    const [totalRow] = await db
      .select({ n: count() })
      .from(lendingPositions)
      .where(eq(lendingPositions.userId, user.id));

    const rows = await db
      .select({ pos: lendingPositions, pool: lendingPools })
      .from(lendingPositions)
      .leftJoin(lendingPools, eq(lendingPools.id, lendingPositions.poolId))
      .where(eq(lendingPositions.userId, user.id))
      .orderBy(desc(lendingPositions.id))
      .limit(perPage)
      .offset(offset);

    return c.json(
      buildPaginatedResponse(
        rows.map(({ pos, pool }) => serializeLendingPosition(pos, pool ?? null)),
        Number(totalRow?.n ?? 0),
        page,
        perPage,
      ),
    );
  });

  router.post('/earn/positions', rateLimitMiddleware('financial-write', 30, 60), async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const input = parseOrThrow422(
      z.object({
        pool_id: z.coerce.number().int().positive(),
        amount_wei: z.string().regex(/^\d+$/),
        accept_terms: z.boolean(),
        terms_version: z.string().min(1).max(32),
      }),
      await readJsonBody(c),
    );

    const [pool] = await db
      .select()
      .from(lendingPools)
      .where(eq(lendingPools.id, input.pool_id))
      .limit(1);
    if (!pool) {
      return c.json({ message: 'Lending pool not found.' }, 404);
    }

    const resolver = await SettingsResolver.load(db, c.env);
    const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
    const earn = new EarnPoolService(db, resolver, c.env, gateway);

    return c.json(
      {
        position: await earn.initiateSupply(
          user,
          pool,
          input.amount_wei,
          input.accept_terms,
          input.terms_version,
        ),
      },
      201,
    );
  });

  router.post(
    '/earn/positions/:position/deposit-hash',
    rateLimitMiddleware('wallet-refresh', 20, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const posId = Number.parseInt(c.req.param('position'), 10);
      if (!Number.isFinite(posId) || posId <= 0) {
        return c.json({ message: 'Lending position not found.' }, 404);
      }

      const [pos] = await db
        .select()
        .from(lendingPositions)
        .where(eq(lendingPositions.id, posId))
        .limit(1);
      if (!pos) {
        return c.json({ message: 'Lending position not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ tx_hash: z.string().length(66) }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const earn = new EarnPoolService(db, resolver, c.env, gateway);
      return c.json({
        position: await earn.confirmSupplyDepositHash(user, pos, input.tx_hash),
      });
    },
  );

  router.post(
    '/earn/positions/:position/withdraw',
    rateLimitMiddleware('financial-write', 30, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const posId = Number.parseInt(c.req.param('position'), 10);
      if (!Number.isFinite(posId) || posId <= 0) {
        return c.json({ message: 'Lending position not found.' }, 404);
      }

      const [pos] = await db
        .select()
        .from(lendingPositions)
        .where(eq(lendingPositions.id, posId))
        .limit(1);
      if (!pos) {
        return c.json({ message: 'Lending position not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ idempotency_key: z.string().min(4).max(128).optional() }),
        await readJsonBody(c),
      );
      const key =
        c.req.header('X-Idempotency-Key')?.trim() ||
        input.idempotency_key ||
        `earn_wd_${randomHex(6)}`;

      const resolver = await SettingsResolver.load(db, c.env);
      const earn = new EarnPoolService(db, resolver, c.env);
      return c.json({ position: await earn.requestWithdrawal(user, pos, key) });
    },
  );

  // --- Loans ---
  router.get('/loans', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

    const [totalRow] = await db
      .select({ n: count() })
      .from(loans)
      .where(eq(loans.userId, user.id));

    const loanRows = await db
      .select()
      .from(loans)
      .where(eq(loans.userId, user.id))
      .orderBy(desc(loans.id))
      .limit(perPage)
      .offset(offset);

    const items = [];
    for (const loan of loanRows) {
      const [col] = await db
        .select()
        .from(collateralPositions)
        .where(eq(collateralPositions.loanId, loan.id))
        .limit(1);
      const reps = await db
        .select()
        .from(loanRepayments)
        .where(eq(loanRepayments.loanId, loan.id));
      const liqs = await db
        .select()
        .from(liquidationEvents)
        .where(eq(liquidationEvents.loanId, loan.id));
      items.push(
        serializeLoan(loan, { collateral: col ?? null, repayments: reps, liquidations: liqs }),
      );
    }

    return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
  });

  router.get('/loans/:loan', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const loanId = Number.parseInt(c.req.param('loan'), 10);
    if (!Number.isFinite(loanId) || loanId <= 0) {
      return c.json({ message: 'Loan not found.' }, 404);
    }

    const [loan] = await db.select().from(loans).where(eq(loans.id, loanId)).limit(1);
    if (!loan) {
      return c.json({ message: 'Loan not found.' }, 404);
    }
    if (loan.userId !== user.id) {
      return c.json({ message: 'You do not own this loan.' }, 403);
    }

    const resolver = await SettingsResolver.load(db, c.env);
    const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
    return c.json({ loan: await service.loadLoanWithRelations(loan.id) });
  });

  router.post('/loans/apply', rateLimitMiddleware('financial-write', 30, 60), async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const input = parseOrThrow422(
      z.object({
        collateral_very_wei: z.string().regex(/^\d+$/),
        principal_ngn_kobo: z.coerce.number().int().min(100),
        payout_account_id: z.coerce.number().int().positive(),
        term_days: z.coerce.number().int().min(7).max(365).optional(),
        accept_terms: z.boolean(),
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

    return c.json(
      {
        loan: await service.applyForLoan(
          user,
          input.collateral_very_wei,
          input.principal_ngn_kobo,
          input.payout_account_id,
          input.term_days ?? 30,
          input.accept_terms,
        ),
      },
      201,
    );
  });

  router.post(
    '/loans/:loan/collateral-hash',
    rateLimitMiddleware('wallet-refresh', 20, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const loanId = Number.parseInt(c.req.param('loan'), 10);
      if (!Number.isFinite(loanId) || loanId <= 0) {
        return c.json({ message: 'Loan not found.' }, 404);
      }

      const [loan] = await db.select().from(loans).where(eq(loans.id, loanId)).limit(1);
      if (!loan) {
        return c.json({ message: 'Loan not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ tx_hash: z.string().length(66) }),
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
        loan: await service.submitCollateralDepositHash(user, loan, input.tx_hash),
      });
    },
  );

  router.post(
    '/loans/:loan/repay/initialize',
    rateLimitMiddleware('financial-write', 30, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const loanId = Number.parseInt(c.req.param('loan'), 10);
      if (!Number.isFinite(loanId) || loanId <= 0) {
        return c.json({ message: 'Loan not found.' }, 404);
      }

      const [loan] = await db.select().from(loans).where(eq(loans.id, loanId)).limit(1);
      if (!loan) {
        return c.json({ message: 'Loan not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ amount_ngn_kobo: z.coerce.number().int().min(100) }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({
        payment: await service.initializeRepayment(user, loan, input.amount_ngn_kobo),
      });
    },
  );

  router.post(
    '/loans/:loan/repay',
    rateLimitMiddleware('financial-write', 30, 60),
    async (c) => {
      const db = getDb(c);
      const user = c.get('customer')!;
      const loanId = Number.parseInt(c.req.param('loan'), 10);
      if (!Number.isFinite(loanId) || loanId <= 0) {
        return c.json({ message: 'Loan not found.' }, 404);
      }

      const [loan] = await db.select().from(loans).where(eq(loans.id, loanId)).limit(1);
      if (!loan) {
        return c.json({ message: 'Loan not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          amount_ngn_kobo: z.coerce.number().int().min(100),
          idempotency_key: z.string().min(4).max(128).optional(),
          payment_reference: z.string().max(128).optional().nullable(),
        }),
        await readJsonBody(c),
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() || input.idempotency_key || '';

      const resolver = await SettingsResolver.load(db, c.env);
      const service = new CollateralLoanService(db, resolver, c.env, c.env.VENANCE_CACHE);
      return c.json({
        repayment: await service.repayLoan(
          user,
          loan,
          input.amount_ngn_kobo,
          key,
          input.payment_reference ?? null,
        ),
      });
    },
  );

  return router;
}
