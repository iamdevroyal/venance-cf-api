import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { SettingsResolver } from '../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../clients/verychainRpc';
import { VeryScanClient } from '../clients/veryscan';
import type { Database } from '../db/client';
import {
  escrowDeposits,
  escrowRefunds,
  escrowReleases,
  p2pAdvertisements,
  p2pOrders,
  riskAlerts,
  storeOrders,
} from '../db/schema';
import type { WorkerEnv } from '../env';
import { WeiAmount } from '../lib/precision';
import { parsePgTimestamp } from '../lib/validation';
import {
  EscrowDepositService,
  EscrowDiscoveryService,
} from '../domains/escrow/escrowDepositService';
import { EscrowReconciliationService } from '../domains/escrow/escrowReconciliationService';
import { LedgerService } from '../domains/ledger/ledgerService';
import {
  CollateralLoanService,
  EarnPoolService,
} from '../domains/lending/earnLendingService';
import { MarketDataService } from '../domains/market/marketService';
import { P2POrderService } from '../domains/p2p/p2pService';
import { StoreOrderService } from '../domains/store/storeService';
import { PlatformInventoryService, SwapService } from '../domains/swaps/swapService';
import {
  VERIFY_DEPOSIT_DELAY_SECONDS,
  VERIFY_DEPOSIT_MAX_QUEUE_ATTEMPTS,
} from './queueMessages';

export interface WorkerJobFactories {
  blockchainGatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway;
  explorerFactory?: (resolver: SettingsResolver) => VeryScanClient;
}

export interface JobRuntimeContext {
  db: Database;
  env: WorkerEnv;
  resolver: SettingsResolver;
  gateway: BlockchainGateway;
  explorer: VeryScanClient;
}

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export async function createJobRuntimeContext(
  db: Database,
  env: WorkerEnv,
  factories: WorkerJobFactories = {},
): Promise<JobRuntimeContext> {
  const resolver = await SettingsResolver.load(db, env);
  const gateway = factories.blockchainGatewayFactory
    ? factories.blockchainGatewayFactory(resolver)
    : new VeryChainRpcClient(resolver);
  const explorer = factories.explorerFactory
    ? factories.explorerFactory(resolver)
    : new VeryScanClient(resolver);

  return { db, env, resolver, gateway, explorer };
}

export async function verifySingleDepositJob(
  ctx: JobRuntimeContext,
  payload: {
    depositId: number;
    orderId?: number | null;
    txHash: string;
    attempt?: number;
  },
): Promise<{ status: string; requeued: boolean }> {
  const [deposit] = await ctx.db
    .select()
    .from(escrowDeposits)
    .where(eq(escrowDeposits.id, payload.depositId))
    .limit(1);

  const txHash = (deposit?.txHash ?? payload.txHash).trim().toLowerCase();
  if (deposit && deposit.status !== 'submitted' && deposit.status !== 'confirming') {
    return { status: deposit.status, requeued: false };
  }

  const targetOrderId = deposit?.orderId ?? payload.orderId ?? null;
  const order = targetOrderId
    ? (
        await ctx.db
          .select()
          .from(p2pOrders)
          .where(eq(p2pOrders.id, targetOrderId))
          .limit(1)
      )[0] ?? null
    : null;

  const orderService = new P2POrderService(ctx.db, ctx.resolver);
  const ledgerService = new LedgerService(ctx.db);
  const depositService = new EscrowDepositService(
    ctx.db,
    ctx.resolver,
    ctx.gateway,
    orderService,
    ledgerService,
    ctx.env.JOBS_QUEUE,
  );

  const updated = await depositService.verifyTransactionForOrder(txHash, order);
  const currentAttempt = payload.attempt ?? 1;
  const stillConfirming =
    updated.status === 'submitted' || updated.status === 'confirming';

  let requeued = false;
  if (
    stillConfirming &&
    ctx.env.JOBS_QUEUE &&
    currentAttempt < VERIFY_DEPOSIT_MAX_QUEUE_ATTEMPTS
  ) {
    await ctx.env.JOBS_QUEUE.send(
      {
        type: 'escrow.deposit.verify',
        depositId: updated.id,
        orderId: updated.orderId,
        txHash: updated.txHash,
        attempt: currentAttempt + 1,
      },
      { delaySeconds: VERIFY_DEPOSIT_DELAY_SECONDS },
    );
    requeued = true;
  }

  return { status: updated.status, requeued };
}

export async function verifyConfirmingDepositsJob(
  ctx: JobRuntimeContext,
): Promise<{ checked: number; finalized: number; still_pending: number }> {
  const pending = await ctx.db
    .select()
    .from(escrowDeposits)
    .where(inArray(escrowDeposits.status, ['submitted', 'confirming']))
    .orderBy(asc(escrowDeposits.id))
    .limit(100);

  if (pending.length === 0) {
    return { checked: 0, finalized: 0, still_pending: 0 };
  }

  const orderService = new P2POrderService(ctx.db, ctx.resolver);
  const ledgerService = new LedgerService(ctx.db);
  const depositService = new EscrowDepositService(
    ctx.db,
    ctx.resolver,
    ctx.gateway,
    orderService,
    ledgerService,
    ctx.env.JOBS_QUEUE,
  );

  let finalized = 0;
  let stillPending = 0;

  for (const dep of pending) {
    const order = dep.orderId
      ? (
          await ctx.db
            .select()
            .from(p2pOrders)
            .where(eq(p2pOrders.id, dep.orderId))
            .limit(1)
        )[0] ?? null
      : null;

    const updated = await depositService.verifyTransactionForOrder(dep.txHash, order);
    if (updated.status === 'submitted' || updated.status === 'confirming') {
      stillPending++;
    } else {
      finalized++;
    }
  }

  return { checked: pending.length, finalized, still_pending: stillPending };
}

export async function scanEscrowDepositsJob(
  ctx: JobRuntimeContext,
): Promise<{ discovered: number }> {
  const orderService = new P2POrderService(ctx.db, ctx.resolver);
  const ledgerService = new LedgerService(ctx.db);
  const depositService = new EscrowDepositService(
    ctx.db,
    ctx.resolver,
    ctx.gateway,
    orderService,
    ledgerService,
    ctx.env.JOBS_QUEUE,
  );
  const discovery = new EscrowDiscoveryService(
    ctx.db,
    ctx.resolver,
    ctx.explorer,
    depositService,
  );

  const processed = await discovery.scanSharedEscrowAddress();
  return { discovered: processed.length };
}

export async function expireStaleOrdersJob(
  ctx: JobRuntimeContext,
): Promise<{ deposit_expired: number; settlement_expired: number }> {
  const now = new Date();
  const orderService = new P2POrderService(ctx.db, ctx.resolver);

  const unfundedExpired = await ctx.db
    .select({ id: p2pOrders.id })
    .from(p2pOrders)
    .where(
      and(
        eq(p2pOrders.status, 'awaiting_very_deposit'),
        lte(p2pOrders.depositDeadlineAt, now),
      ),
    );

  let depositExpired = 0;
  for (const candidate of unfundedExpired) {
    const done = await ctx.db.transaction(async (txDb) => {
      const ordRows = (await txDb.execute(sql`
        SELECT id, advertisement_id, base_very_amount_wei, status, deposit_deadline_at
        FROM p2p_orders
        WHERE id = ${candidate.id}
        FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedOrder = ordRows[0];
      if (!lockedOrder || String(lockedOrder.status) !== 'awaiting_very_deposit') {
        return false;
      }
      if (parsePgTimestamp(lockedOrder.deposit_deadline_at).getTime() > Date.now()) {
        return false;
      }

      const adId = Number(lockedOrder.advertisement_id);
      const adRows = (await txDb.execute(sql`
        SELECT id, available_quantity_wei, status
        FROM p2p_advertisements
        WHERE id = ${adId}
        FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedAd = adRows[0];
      if (lockedAd) {
        const base = WeiAmount.fromWei(normalizeInt(String(lockedOrder.base_very_amount_wei)));
        const avail = WeiAmount.fromWei(normalizeInt(String(lockedAd.available_quantity_wei)));
        await txDb
          .update(p2pAdvertisements)
          .set({
            availableQuantityWei: avail.add(base).toWei(),
            status: String(lockedAd.status) === 'paused' ? 'active' : String(lockedAd.status),
            updatedAt: new Date(),
          })
          .where(eq(p2pAdvertisements.id, adId));
      }

      await orderService.transition(
        candidate.id,
        'expired',
        'App\\Domains\\P2PMarketplace\\Jobs\\ExpireStaleOrdersJob',
        null,
        'Deposit deadline elapsed.',
        null,
        txDb,
      );
      return true;
    });

    if (done) depositExpired++;
  }

  // Never auto-release escrow on settlement deadline expiry; mark expired for dispute/refund review.
  const unpaidSettlement = await ctx.db
    .select({ id: p2pOrders.id })
    .from(p2pOrders)
    .where(
      and(
        eq(p2pOrders.status, 'awaiting_settlement_payment'),
        isNotNull(p2pOrders.paymentDeadlineAt),
        lte(p2pOrders.paymentDeadlineAt, now),
      ),
    );

  let settlementExpired = 0;
  for (const candidate of unpaidSettlement) {
    const done = await ctx.db.transaction(async (txDb) => {
      const ordRows = (await txDb.execute(sql`
        SELECT id, status, payment_deadline_at
        FROM p2p_orders
        WHERE id = ${candidate.id}
        FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedOrder = ordRows[0];
      if (!lockedOrder || String(lockedOrder.status) !== 'awaiting_settlement_payment') {
        return false;
      }
      if (
        !lockedOrder.payment_deadline_at ||
        parsePgTimestamp(lockedOrder.payment_deadline_at).getTime() > Date.now()
      ) {
        return false;
      }

      await orderService.transition(
        candidate.id,
        'expired',
        'App\\Domains\\P2PMarketplace\\Jobs\\ExpireStaleOrdersJob',
        null,
        'Settlement payment deadline elapsed; awaiting refund/dispute review.',
        null,
        txDb,
      );
      return true;
    });

    if (done) settlementExpired++;
  }

  return { deposit_expired: depositExpired, settlement_expired: settlementExpired };
}

export async function expireSwapQuotesJob(ctx: JobRuntimeContext): Promise<{ expired: number }> {
  const service = new SwapService(ctx.db, ctx.resolver, ctx.env, ctx.env.VENANCE_CACHE);
  return { expired: await service.releaseExpiredQuotes() };
}

export async function reconcileStoreOrdersJob(
  ctx: JobRuntimeContext,
  targetOrderId?: number,
): Promise<{ expired: number; requeried: number }> {
  const storeService = new StoreOrderService(
    ctx.db,
    ctx.resolver,
    ctx.env,
    ctx.env.VENANCE_CACHE,
    ctx.gateway,
  );

  if (targetOrderId !== undefined) {
    await storeService.reconcileTimeoutTransaction(targetOrderId);
    return { expired: 0, requeried: 1 };
  }

  const expired = await storeService.expireUnpaidOrders();
  const processing = await ctx.db
    .select({ id: storeOrders.id })
    .from(storeOrders)
    .where(eq(storeOrders.status, 'processing'))
    .orderBy(asc(storeOrders.id))
    .limit(100);

  let requeried = 0;
  for (const row of processing) {
    await storeService.reconcileTimeoutTransaction(row.id);
    requeried++;
  }

  return { expired, requeried };
}

export async function monitorCollateralHealthJob(ctx: JobRuntimeContext) {
  const loanService = new CollateralLoanService(
    ctx.db,
    ctx.resolver,
    ctx.env,
    ctx.env.VENANCE_CACHE,
    ctx.gateway,
  );
  const expired = await loanService.expireUnfundedCollateralAndEarn();
  const health = await loanService.evaluateCollateralHealth();
  return { expired, health };
}

export async function accrueDailyEarnYieldJob(ctx: JobRuntimeContext) {
  const earnService = new EarnPoolService(
    ctx.db,
    ctx.resolver,
    ctx.env,
    ctx.gateway,
  );
  return earnService.accrueDailyTreasuryYield();
}

export async function refreshMarketDataJob(ctx: JobRuntimeContext) {
  const market = new MarketDataService(
    ctx.db,
    ctx.resolver,
    ctx.env.VENANCE_CACHE,
    ctx.env.APP_ENV,
  );
  await market.invalidateAndRefresh();
  return { refreshed: true };
}

export async function reconcileAllDomainsJob(ctx: JobRuntimeContext) {
  const escrowRecon = new EscrowReconciliationService(ctx.db, ctx.resolver, ctx.gateway);
  const storeService = new StoreOrderService(
    ctx.db,
    ctx.resolver,
    ctx.env,
    ctx.env.VENANCE_CACHE,
    ctx.gateway,
  );
  const loanService = new CollateralLoanService(
    ctx.db,
    ctx.resolver,
    ctx.env,
    ctx.env.VENANCE_CACHE,
    ctx.gateway,
  );
  const inventory = new PlatformInventoryService(ctx.db, new LedgerService(ctx.db));

  const [escrow, store, lending, swaps] = await Promise.all([
    escrowRecon.reconcile(),
    storeService.reconcile(),
    loanService.reconcile(),
    inventory.reconcileInventory(),
  ]);

  return { escrow, store, lending, swaps };
}

export async function broadcastEscrowReleaseJob(
  ctx: JobRuntimeContext,
  releaseId: number,
): Promise<{ status: string; action: 'noop' | 'alerted' }> {
  const [release] = await ctx.db
    .select()
    .from(escrowReleases)
    .where(eq(escrowReleases.id, releaseId))
    .limit(1);

  if (!release) {
    return { status: 'missing', action: 'noop' };
  }

  if (
    release.status === 'confirmed' ||
    release.status === 'awaiting_manual_payout' ||
    release.status === 'approval_required'
  ) {
    return { status: release.status, action: 'noop' };
  }

  if (ctx.resolver.signerMode() === 'remote') {
    const now = new Date();
    await ctx.db.insert(riskAlerts).values({
      orderId: release.orderId,
      alertType: 'remote_signer_not_provisioned',
      severity: 'high',
      status: 'open',
      details: {
        operation: 'escrow.release.broadcast',
        release_id: release.id,
        destination: release.destinationAddress,
      },
      createdAt: now,
      updatedAt: now,
    });
    return { status: release.status, action: 'alerted' };
  }

  return { status: release.status, action: 'noop' };
}

export async function broadcastEscrowRefundJob(
  ctx: JobRuntimeContext,
  refundId: number,
): Promise<{ status: string; action: 'noop' | 'alerted' }> {
  const [refund] = await ctx.db
    .select()
    .from(escrowRefunds)
    .where(eq(escrowRefunds.id, refundId))
    .limit(1);

  if (!refund) {
    return { status: 'missing', action: 'noop' };
  }

  if (
    refund.status === 'confirmed' ||
    refund.status === 'awaiting_manual_payout' ||
    refund.status === 'approval_required'
  ) {
    return { status: refund.status, action: 'noop' };
  }

  if (ctx.resolver.signerMode() === 'remote') {
    const now = new Date();
    await ctx.db.insert(riskAlerts).values({
      orderId: refund.orderId,
      alertType: 'remote_signer_not_provisioned',
      severity: 'high',
      status: 'open',
      details: {
        operation: 'escrow.refund.broadcast',
        refund_id: refund.id,
        destination: refund.destinationAddress,
      },
      createdAt: now,
      updatedAt: now,
    });
    return { status: refund.status, action: 'alerted' };
  }

  return { status: refund.status, action: 'noop' };
}
