/**
 * Typed Cloudflare Queue contracts shared by HTTP producers, delayed retry
 * producers, Cron sweeps, and the Queue / DLQ consumer.
 */
export type VenanceQueueMessage =
  | {
      type: 'escrow.deposit.verify';
      depositId: number;
      orderId?: number | null;
      txHash: string;
      attempt?: number;
    }
  | {
      type: 'escrow.deposit.verify_all';
    }
  | {
      type: 'escrow.release.broadcast';
      releaseId: number;
    }
  | {
      type: 'escrow.refund.broadcast';
      refundId: number;
    }
  | {
      type: 'escrow.scan_deposits';
    }
  | {
      type: 'store.order.requery';
      orderId: number;
    }
  | {
      type: 'p2p.expire_stale';
    }
  | {
      type: 'swaps.expire_quotes';
    }
  | {
      type: 'lending.monitor_health';
    }
  | {
      type: 'market.refresh';
    }
  | {
      type: 'escrow.reconcile';
    };

export const VERIFY_DEPOSIT_DELAY_SECONDS = 30;
export const VERIFY_DEPOSIT_MAX_QUEUE_ATTEMPTS = 60;
export const MAIN_QUEUE_NAME = 'venance-jobs';
export const DLQ_NAME = 'venance-dlq';
