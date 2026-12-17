import { createDb } from '../db/client';
import type { WorkerEnv } from '../env';
import {
  accrueDailyEarnYieldJob,
  createJobRuntimeContext,
  expireStaleOrdersJob,
  expireSwapQuotesJob,
  monitorCollateralHealthJob,
  reconcileAllDomainsJob,
  reconcileStoreOrdersJob,
  refreshMarketDataJob,
  scanEscrowDepositsJob,
  verifyConfirmingDepositsJob,
  type WorkerJobFactories,
} from './jobHandlers';

export interface CronRunReport {
  cron: string;
  skipped?: boolean;
  results: Record<string, unknown>;
}

/**
 * Best-effort distributed overlap guard mirroring Laravel's `->withoutOverlapping()`.
 * Note: Cloudflare KV requires `expirationTtl >= 60` seconds.
 */
async function withOverlapLock(
  env: WorkerEnv,
  cronKey: string,
  fn: () => Promise<CronRunReport>,
): Promise<CronRunReport> {
  const kv = env.VENANCE_CACHE;
  const cacheKey = `cron:lock:${cronKey}`;

  if (kv) {
    const active = await kv.get(cacheKey).catch(() => null);
    if (active === '1') {
      return { cron: cronKey, skipped: true, results: {} };
    }
    await kv.put(cacheKey, '1', { expirationTtl: 60 }).catch(() => undefined);
  }

  try {
    return await fn();
  } finally {
    if (kv) {
      await kv.delete(cacheKey).catch(() => undefined);
    }
  }
}

export async function handleCronTick(
  cron: string,
  env: WorkerEnv,
  factories: WorkerJobFactories = {},
): Promise<CronRunReport> {
  const normalizedCron = cron.trim();

  return withOverlapLock(env, normalizedCron, async () => {
    const handle = createDb(env);
    try {
      const ctx = await createJobRuntimeContext(handle.db, env, factories);
      const results: Record<string, unknown> = {};

      if (normalizedCron === '*/30 * * * *') {
        results.verify_confirming = await verifyConfirmingDepositsJob(ctx);
        try {
          results.scan_deposits = await scanEscrowDepositsJob(ctx);
        } catch (err) {
          results.scan_deposits_error = err instanceof Error ? err.message : String(err);
        }
        results.expire_orders = await expireStaleOrdersJob(ctx);
        results.expire_quotes = await expireSwapQuotesJob(ctx);
        results.reconcile_store = await reconcileStoreOrdersJob(ctx);
        results.collateral_health = await monitorCollateralHealthJob(ctx);
        results.market_refresh = await refreshMarketDataJob(ctx);
      } else if (normalizedCron === '* * * * *') {
        results.verify_confirming = await verifyConfirmingDepositsJob(ctx);
        try {
          results.scan_deposits = await scanEscrowDepositsJob(ctx);
        } catch (err) {
          results.scan_deposits_error = err instanceof Error ? err.message : String(err);
        }
        results.expire_orders = await expireStaleOrdersJob(ctx);
        results.expire_quotes = await expireSwapQuotesJob(ctx);
        results.reconcile_store = await reconcileStoreOrdersJob(ctx);
      } else if (normalizedCron === '*/5 * * * *') {
        results.collateral_health = await monitorCollateralHealthJob(ctx);
        results.market_refresh = await refreshMarketDataJob(ctx);
      } else if (normalizedCron === '0 1 * * *') {
        results.earn_daily_yield = await accrueDailyEarnYieldJob(ctx);
        results.daily_reconciliation = await reconcileAllDomainsJob(ctx);
      } else {
        results.unmatched_cron = true;
      }

      return { cron: normalizedCron, results };
    } finally {
      await handle.close();
    }
  });
}
