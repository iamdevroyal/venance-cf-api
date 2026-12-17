export const ORDER_STATUSES = [
  'created',
  'awaiting_very_deposit',
  'deposit_submitted',
  'awaiting_chain_confirmation',
  'escrow_funded',
  'awaiting_settlement_payment',
  'payment_marked_sent',
  'payment_under_verification',
  'completed',
  'cancelled',
  'expired',
  'disputed',
  'refund_pending',
  'refunded',
  'escalated',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

const ALLOWED_NEXT: Record<OrderStatus, OrderStatus[]> = {
  created: ['awaiting_very_deposit', 'cancelled'],
  awaiting_very_deposit: [
    'deposit_submitted',
    'awaiting_chain_confirmation',
    'cancelled',
    'expired',
  ],
  deposit_submitted: ['awaiting_chain_confirmation', 'disputed', 'refund_pending'],
  awaiting_chain_confirmation: ['escrow_funded', 'disputed', 'refund_pending'],
  escrow_funded: ['awaiting_settlement_payment', 'disputed', 'refund_pending'],
  awaiting_settlement_payment: ['payment_marked_sent', 'disputed', 'expired'],
  payment_marked_sent: ['payment_under_verification', 'disputed'],
  payment_under_verification: ['completed', 'disputed', 'refund_pending'],
  disputed: ['escalated', 'refund_pending', 'completed'],
  escalated: ['refund_pending', 'completed'],
  expired: ['refund_pending', 'disputed'],
  refund_pending: ['refunded'],
  completed: [],
  cancelled: [],
  refunded: [],
};

const OPEN_LIABILITY_STATUSES = new Set<OrderStatus>([
  'created',
  'awaiting_very_deposit',
  'deposit_submitted',
  'awaiting_chain_confirmation',
  'escrow_funded',
  'awaiting_settlement_payment',
  'payment_marked_sent',
  'payment_under_verification',
  'disputed',
  'escalated',
  'refund_pending',
]);

export function canTransitionOrder(from: OrderStatus, to: OrderStatus): boolean {
  return (ALLOWED_NEXT[from] ?? []).includes(to);
}

export function isOpenEscrowLiability(status: OrderStatus): boolean {
  return OPEN_LIABILITY_STATUSES.has(status);
}
