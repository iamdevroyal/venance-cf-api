import type { MessageBatch } from '@cloudflare/workers-types';
import { createDb } from '../db/client';
import { failedJobs, riskAlerts } from '../db/schema';
import type { WorkerEnv } from '../env';
import {
  broadcastEscrowRefundJob,
  broadcastEscrowReleaseJob,
  createJobRuntimeContext,
  expireStaleOrdersJob,
  expireSwapQuotesJob,
  monitorCollateralHealthJob,
  reconcileAllDomainsJob,
  reconcileStoreOrdersJob,
  refreshMarketDataJob,
  scanEscrowDepositsJob,
  verifyConfirmingDepositsJob,
  verifySingleDepositJob,
  type JobRuntimeContext,
  type WorkerJobFactories,
} from './jobHandlers';
import { DLQ_NAME, type VenanceQueueMessage } from './queueMessages';

export interface QueueBatchStats {
  queue: string;
  processed: number;
  acked: number;
  retried: number;
  dead_lettered: number;
}

async function dispatchQueueMessage(
  ctx: JobRuntimeContext,
  msgBody: VenanceQueueMessage,
): Promise<void> {
  switch (msgBody.type) {
    case 'escrow.deposit.verify':
      await verifySingleDepositJob(ctx, {
        depositId: msgBody.depositId,
        orderId: msgBody.orderId,
        txHash: msgBody.txHash,
        attempt: msgBody.attempt,
      });
      return;
    case 'escrow.deposit.verify_all':
      await verifyConfirmingDepositsJob(ctx);
      return;
    case 'escrow.release.broadcast':
      await broadcastEscrowReleaseJob(ctx, msgBody.releaseId);
      return;
    case 'escrow.refund.broadcast':
      await broadcastEscrowRefundJob(ctx, msgBody.refundId);
      return;
    case 'escrow.scan_deposits':
      await scanEscrowDepositsJob(ctx);
      return;
    case 'store.order.requery':
      await reconcileStoreOrdersJob(ctx, msgBody.orderId);
      return;
    case 'p2p.expire_stale':
      await expireStaleOrdersJob(ctx);
      return;
    case 'swaps.expire_quotes':
      await expireSwapQuotesJob(ctx);
      return;
    case 'lending.monitor_health':
      await monitorCollateralHealthJob(ctx);
      return;
    case 'market.refresh':
      await refreshMarketDataJob(ctx);
      return;
    case 'escrow.reconcile':
      await reconcileAllDomainsJob(ctx);
      return;
  }
}

export async function handleQueueBatch(
  batch: MessageBatch<VenanceQueueMessage>,
  env: WorkerEnv,
  factories: WorkerJobFactories = {},
): Promise<QueueBatchStats> {
  const stats: QueueBatchStats = {
    queue: batch.queue,
    processed: 0,
    acked: 0,
    retried: 0,
    dead_lettered: 0,
  };

  if (batch.messages.length === 0) {
    return stats;
  }

  const handle = createDb(env);
  try {
    if (batch.queue === DLQ_NAME) {
      for (const msg of batch.messages) {
        stats.processed++;
        const now = new Date();
        await handle.db
          .insert(failedJobs)
          .values({
            uuid: String(msg.id),
            connection: 'cloudflare-queues',
            queue: batch.queue,
            payload: JSON.stringify(msg.body ?? {}),
            exception: `Message moved to dead-letter queue (${batch.queue}) after max retries (attempts=${msg.attempts ?? 0}).`,
            failedAt: now,
          })
          .onConflictDoNothing({ target: failedJobs.uuid });

        await handle.db.insert(riskAlerts).values({
          alertType: 'queue_dead_letter',
          severity: 'high',
          status: 'open',
          details: {
            queue: batch.queue,
            message_id: msg.id,
            attempts: msg.attempts ?? 0,
            payload: (msg.body ?? {}) as Record<string, unknown>,
          },
          createdAt: now,
          updatedAt: now,
        });

        msg.ack();
        stats.dead_lettered++;
        stats.acked++;
      }
      return stats;
    }

    const ctx = await createJobRuntimeContext(handle.db, env, factories);

    for (const msg of batch.messages) {
      stats.processed++;
      try {
        await dispatchQueueMessage(ctx, msg.body);
        msg.ack();
        stats.acked++;
      } catch (err) {
        const delaySeconds = Math.min(300, 30 * Math.max(1, msg.attempts || 1));
        if ((env.APP_ENV ?? 'local') !== 'production') {
          console.error(`Queue job ${msg.id} failed (attempt ${msg.attempts}):`, err);
        }
        msg.retry({ delaySeconds });
        stats.retried++;
      }
    }

    return stats;
  } finally {
    await handle.close();
  }
}
