import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  json,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';
import { staffUsers, users } from './identity';
import { blockchainNetworks } from './walletsAndLedger';

export const paymentMethods = pgTable('payment_methods', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  code: varchar('code', { length: 48 }).notNull().unique(),
  name: varchar('name', { length: 100 }).notNull(),
  currencyCode: varchar('currency_code', { length: 8 }).notNull().default('NGN'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const userPayoutAccounts = pgTable(
  'user_payout_accounts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    paymentMethodId: bigint('payment_method_id', { mode: 'number' })
      .notNull()
      .references(() => paymentMethods.id),
    bankCode: varchar('bank_code', { length: 16 }).notNull(),
    bankName: varchar('bank_name', { length: 100 }).notNull(),
    accountNumber: varchar('account_number', { length: 20 }).notNull(),
    accountName: varchar('account_name', { length: 160 }).notNull(),
    kycNameMatchScore: smallint('kyc_name_match_score').notNull().default(0),
    kycNameMatched: boolean('kyc_name_matched').notNull().default(false),
    isVerified: boolean('is_verified').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('user_payout_accounts_user_id_is_active_index').on(table.userId, table.isActive),
  ],
);

export const p2pAdvertisements = pgTable(
  'p2p_advertisements',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    side: varchar('side', { length: 8 }).notNull(),
    assetCode: varchar('asset_code', { length: 16 }).notNull().default('VERY'),
    fiatCurrency: varchar('fiat_currency', { length: 8 }).notNull().default('NGN'),
    priceKoboPerVery: bigint('price_kobo_per_very', { mode: 'number' }).notNull(),
    totalQuantityWei: numeric('total_quantity_wei', { precision: 38, scale: 0 }).notNull(),
    availableQuantityWei: numeric('available_quantity_wei', { precision: 38, scale: 0 }).notNull(),
    minOrderWei: numeric('min_order_wei', { precision: 38, scale: 0 }).notNull(),
    maxOrderWei: numeric('max_order_wei', { precision: 38, scale: 0 }).notNull(),
    paymentMethodId: bigint('payment_method_id', { mode: 'number' })
      .notNull()
      .references(() => paymentMethods.id),
    payoutAccountId: bigint('payout_account_id', { mode: 'number' }).references(
      () => userPayoutAccounts.id,
    ),
    terms: text('terms'),
    status: varchar('status', { length: 16 }).notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('p2p_advertisements_side_index').on(table.side),
    index('p2p_advertisements_status_index').on(table.status),
  ],
);

export const p2pOrders = pgTable(
  'p2p_orders',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    advertisementId: bigint('advertisement_id', { mode: 'number' })
      .notNull()
      .references(() => p2pAdvertisements.id),
    makerId: bigint('maker_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    takerId: bigint('taker_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    verySellerId: bigint('very_seller_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    veryBuyerId: bigint('very_buyer_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    sellerLinkedAddress: varchar('seller_linked_address', { length: 42 }).notNull(),
    buyerDestinationAddress: varchar('buyer_destination_address', { length: 42 }).notNull(),
    payoutAccountId: bigint('payout_account_id', { mode: 'number' })
      .notNull()
      .references(() => userPayoutAccounts.id),
    escrowAddress: varchar('escrow_address', { length: 42 }).notNull(),
    priceKoboPerVery: bigint('price_kobo_per_very', { mode: 'number' }).notNull(),
    baseVeryAmountWei: numeric('base_very_amount_wei', { precision: 38, scale: 0 }).notNull(),
    uniqueSuffixWei: numeric('unique_suffix_wei', { precision: 38, scale: 0 }).notNull(),
    expectedDepositWei: numeric('expected_deposit_wei', { precision: 38, scale: 0 }).notNull(),
    openExpectedDepositLock: varchar('open_expected_deposit_lock', { length: 78 }).unique(),
    fiatAmountKobo: bigint('fiat_amount_kobo', { mode: 'number' }).notNull(),
    feeWei: numeric('fee_wei', { precision: 38, scale: 0 }).notNull(),
    status: varchar('status', { length: 36 }).notNull(),
    depositDeadlineAt: timestamp('deposit_deadline_at', { withTimezone: false, mode: 'date' }).notNull(),
    paymentDeadlineAt: timestamp('payment_deadline_at', { withTimezone: false, mode: 'date' }),
    escrowFundedAt: timestamp('escrow_funded_at', { withTimezone: false, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: false, mode: 'date' }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('p2p_orders_expected_deposit_wei_index').on(table.expectedDepositWei),
    index('p2p_orders_status_index').on(table.status),
  ],
);

export const p2pOrderEvents = pgTable(
  'p2p_order_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' })
      .notNull()
      .references(() => p2pOrders.id, { onDelete: 'cascade' }),
    fromStatus: varchar('from_status', { length: 36 }),
    toStatus: varchar('to_status', { length: 36 }).notNull(),
    actorType: varchar('actor_type', { length: 64 }).notNull(),
    actorId: bigint('actor_id', { mode: 'number' }),
    note: varchar('note', { length: 255 }),
    metadata: json('metadata').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }).notNull(),
  },
  (table) => [
    index('p2p_order_events_order_id_created_at_index').on(table.orderId, table.createdAt),
  ],
);

export const p2pOrderMessages = pgTable('p2p_order_messages', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  orderId: bigint('order_id', { mode: 'number' })
    .notNull()
    .references(() => p2pOrders.id, { onDelete: 'cascade' }),
  senderType: varchar('sender_type', { length: 64 }).notNull(),
  senderId: bigint('sender_id', { mode: 'number' }).notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }).notNull(),
});

export const paymentRecords = pgTable(
  'payment_records',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' })
      .notNull()
      .references(() => p2pOrders.id, { onDelete: 'cascade' }),
    payerUserId: bigint('payer_user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    payoutAccountId: bigint('payout_account_id', { mode: 'number' })
      .notNull()
      .references(() => userPayoutAccounts.id),
    amountKobo: bigint('amount_kobo', { mode: 'number' }).notNull(),
    currencyCode: varchar('currency_code', { length: 8 }).notNull().default('NGN'),
    paymentReference: varchar('payment_reference', { length: 128 }),
    evidencePath: varchar('evidence_path', { length: 255 }),
    verificationSource: varchar('verification_source', { length: 48 })
      .notNull()
      .default('manual_counterparty'),
    status: varchar('status', { length: 32 }).notNull().default('marked_sent'),
    verifiedByType: varchar('verified_by_type', { length: 64 }),
    verifiedById: bigint('verified_by_id', { mode: 'number' }),
    verifiedAt: timestamp('verified_at', { withTimezone: false, mode: 'date' }),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('payment_records_status_index').on(table.status)],
);

export const escrowWalletConfiguration = pgTable('escrow_wallet_configuration', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  networkId: bigint('network_id', { mode: 'number' })
    .notNull()
    .references(() => blockchainNetworks.id),
  address: varchar('address', { length: 42 }).notNull().unique(),
  label: varchar('label', { length: 80 }).notNull(),
  maxLiabilityWei: numeric('max_liability_wei', { precision: 38, scale: 0 }).notNull(),
  currentOpenLiabilityWei: numeric('current_open_liability_wei', {
    precision: 38,
    scale: 0,
  })
    .notNull()
    .default('0'),
  highValueThresholdWei: numeric('high_value_threshold_wei', {
    precision: 38,
    scale: 0,
  }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const blockchainTransactions = pgTable(
  'blockchain_transactions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    networkId: bigint('network_id', { mode: 'number' })
      .notNull()
      .references(() => blockchainNetworks.id),
    txHash: varchar('tx_hash', { length: 66 }).notNull().unique(),
    fromAddress: varchar('from_address', { length: 42 }).notNull(),
    toAddress: varchar('to_address', { length: 42 }),
    valueWei: numeric('value_wei', { precision: 38, scale: 0 }).notNull(),
    blockNumber: bigint('block_number', { mode: 'number' }),
    blockHash: varchar('block_hash', { length: 66 }),
    receiptStatus: boolean('receipt_status'),
    confirmations: integer('confirmations').notNull().default(0),
    rawPayload: json('raw_payload').$type<Record<string, unknown> | null>(),
    rpcProvider: varchar('rpc_provider', { length: 128 }).notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: false, mode: 'date' }).notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('blockchain_transactions_from_address_index').on(table.fromAddress),
    index('blockchain_transactions_to_address_index').on(table.toAddress),
    index('blockchain_transactions_block_number_index').on(table.blockNumber),
  ],
);

export const blockchainTransactionEvents = pgTable('blockchain_transaction_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  blockchainTransactionId: bigint('blockchain_transaction_id', { mode: 'number' })
    .notNull()
    .references(() => blockchainTransactions.id, { onDelete: 'cascade' }),
  eventType: varchar('event_type', { length: 48 }).notNull(),
  blockNumber: bigint('block_number', { mode: 'number' }),
  blockHash: varchar('block_hash', { length: 66 }),
  details: json('details').$type<Record<string, unknown> | null>(),
  observedAt: timestamp('observed_at', { withTimezone: false, mode: 'date' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const escrowDeposits = pgTable(
  'escrow_deposits',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' }).references(() => p2pOrders.id),
    txHash: varchar('tx_hash', { length: 66 }).notNull().unique(),
    blockchainTransactionId: bigint('blockchain_transaction_id', { mode: 'number' }).references(
      () => blockchainTransactions.id,
    ),
    fromAddress: varchar('from_address', { length: 42 }).notNull(),
    toAddress: varchar('to_address', { length: 42 }).notNull(),
    amountWei: numeric('amount_wei', { precision: 38, scale: 0 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('submitted'),
    exceptionReason: varchar('exception_reason', { length: 64 }),
    submittedByUserId: bigint('submitted_by_user_id', { mode: 'number' }).references(() => users.id),
    reviewedByStaffId: bigint('reviewed_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    resolutionNotes: text('resolution_notes'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('escrow_deposits_from_address_index').on(table.fromAddress),
    index('escrow_deposits_to_address_index').on(table.toAddress),
    index('escrow_deposits_status_index').on(table.status),
    index('escrow_deposits_exception_reason_index').on(table.exceptionReason),
  ],
);

export const escrowReleases = pgTable(
  'escrow_releases',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' })
      .notNull()
      .unique()
      .references(() => p2pOrders.id),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    destinationAddress: varchar('destination_address', { length: 42 }).notNull(),
    grossAmountWei: numeric('gross_amount_wei', { precision: 38, scale: 0 }).notNull(),
    feeWei: numeric('fee_wei', { precision: 38, scale: 0 }).notNull(),
    netAmountWei: numeric('net_amount_wei', { precision: 38, scale: 0 }).notNull(),
    gasCostWei: numeric('gas_cost_wei', { precision: 38, scale: 0 }).notNull().default('0'),
    txHash: varchar('tx_hash', { length: 66 }).unique(),
    status: varchar('status', { length: 24 }).notNull().default('pending'),
    requiresDualApproval: boolean('requires_dual_approval').notNull().default(false),
    initiatedByType: varchar('initiated_by_type', { length: 64 }).notNull(),
    initiatedById: bigint('initiated_by_id', { mode: 'number' }),
    approvedByStaffId: bigint('approved_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    approvedAt: timestamp('approved_at', { withTimezone: false, mode: 'date' }),
    broadcastAt: timestamp('broadcast_at', { withTimezone: false, mode: 'date' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('escrow_releases_status_index').on(table.status)],
);

export const escrowRefunds = pgTable(
  'escrow_refunds',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' }).references(() => p2pOrders.id),
    escrowDepositId: bigint('escrow_deposit_id', { mode: 'number' }).references(
      () => escrowDeposits.id,
    ),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    destinationAddress: varchar('destination_address', { length: 42 }).notNull(),
    amountWei: numeric('amount_wei', { precision: 38, scale: 0 }).notNull(),
    gasDeductedWei: numeric('gas_deducted_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    txHash: varchar('tx_hash', { length: 66 }).unique(),
    status: varchar('status', { length: 24 }).notNull().default('pending'),
    reason: varchar('reason', { length: 255 }).notNull(),
    requiresDualApproval: boolean('requires_dual_approval').notNull().default(false),
    initiatedByStaffId: bigint('initiated_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    approvedByStaffId: bigint('approved_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    approvedAt: timestamp('approved_at', { withTimezone: false, mode: 'date' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('escrow_refunds_status_index').on(table.status)],
);
