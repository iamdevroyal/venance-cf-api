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
import { ledgerJournals } from './walletsAndLedger';
import { escrowDeposits, p2pOrders, userPayoutAccounts } from './p2pAndEscrow';

export const disputes = pgTable(
  'disputes',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' })
      .notNull()
      .references(() => p2pOrders.id),
    openedByUserId: bigint('opened_by_user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    assignedStaffId: bigint('assigned_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    reasonCode: varchar('reason_code', { length: 64 }).notNull(),
    description: text('description').notNull(),
    status: varchar('status', { length: 32 }).notNull().default('open'),
    resolutionNote: text('resolution_note'),
    resolvedAt: timestamp('resolved_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('disputes_status_index').on(table.status)],
);

export const marketTrades = pgTable(
  'market_trades',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' })
      .notNull()
      .unique()
      .references(() => p2pOrders.id),
    assetCode: varchar('asset_code', { length: 16 }).notNull().default('VERY'),
    fiatCurrency: varchar('fiat_currency', { length: 8 }).notNull().default('NGN'),
    priceKoboPerVery: bigint('price_kobo_per_very', { mode: 'number' }).notNull(),
    volumeWei: numeric('volume_wei', { precision: 38, scale: 0 }).notNull(),
    fiatAmountKobo: bigint('fiat_amount_kobo', { mode: 'number' }).notNull(),
    isValidForIndex: boolean('is_valid_for_index').notNull().default(true),
    executedAt: timestamp('executed_at', { withTimezone: false, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('market_trades_is_valid_for_index_index').on(table.isValidForIndex),
    index('market_trades_executed_at_index').on(table.executedAt),
  ],
);

export const marketPriceSnapshots = pgTable(
  'market_price_snapshots',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    assetCode: varchar('asset_code', { length: 16 }).notNull().default('VERY'),
    fiatCurrency: varchar('fiat_currency', { length: 8 }).notNull().default('NGN'),
    windowLabel: varchar('window_label', { length: 16 }).notNull().default('24h'),
    latestPriceKobo: bigint('latest_price_kobo', { mode: 'number' }),
    medianPriceKobo: bigint('median_price_kobo', { mode: 'number' }),
    vwapPriceKobo: bigint('vwap_price_kobo', { mode: 'number' }),
    bestBuyKobo: bigint('best_buy_kobo', { mode: 'number' }),
    bestSellKobo: bigint('best_sell_kobo', { mode: 'number' }),
    spreadKobo: bigint('spread_kobo', { mode: 'number' }),
    tradeCount: integer('trade_count').notNull().default(0),
    totalVolumeWei: numeric('total_volume_wei', { precision: 38, scale: 0 }).notNull(),
    confidenceLevel: varchar('confidence_level', { length: 16 })
      .notNull()
      .default('insufficient'),
    calculatedAt: timestamp('calculated_at', { withTimezone: false, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('market_price_snapshots_calculated_at_index').on(table.calculatedAt)],
);

export const fees = pgTable('fees', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  orderId: bigint('order_id', { mode: 'number' })
    .notNull()
    .references(() => p2pOrders.id),
  assetCode: varchar('asset_code', { length: 16 }).notNull().default('VERY'),
  feeWei: numeric('fee_wei', { precision: 38, scale: 0 }).notNull(),
  ledgerJournalId: bigint('ledger_journal_id', { mode: 'number' }).references(
    () => ledgerJournals.id,
  ),
  recordedAt: timestamp('recorded_at', { withTimezone: false, mode: 'date' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const riskAlerts = pgTable(
  'risk_alerts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' }).references(() => users.id),
    orderId: bigint('order_id', { mode: 'number' }).references(() => p2pOrders.id),
    escrowDepositId: bigint('escrow_deposit_id', { mode: 'number' }).references(
      () => escrowDeposits.id,
    ),
    alertType: varchar('alert_type', { length: 64 }).notNull(),
    severity: varchar('severity', { length: 16 }).notNull().default('medium'),
    status: varchar('status', { length: 24 }).notNull().default('open'),
    details: json('details').$type<Record<string, unknown> | null>(),
    resolvedByStaffId: bigint('resolved_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    resolvedAt: timestamp('resolved_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('risk_alerts_alert_type_index').on(table.alertType),
    index('risk_alerts_status_index').on(table.status),
  ],
);

export const complianceCases = pgTable(
  'compliance_cases',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' }).references(() => users.id),
    orderId: bigint('order_id', { mode: 'number' }).references(() => p2pOrders.id),
    caseType: varchar('case_type', { length: 64 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('open'),
    summary: text('summary').notNull(),
    assignedStaffId: bigint('assigned_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('compliance_cases_status_index').on(table.status)],
);

export const supportTickets = pgTable(
  'support_tickets',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    orderId: bigint('order_id', { mode: 'number' }).references(() => p2pOrders.id),
    subject: varchar('subject', { length: 160 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('open'),
    assignedStaffId: bigint('assigned_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('support_tickets_status_index').on(table.status)],
);

export const liquiditySources = pgTable(
  'liquidity_sources',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: varchar('code', { length: 64 }).notNull().unique(),
    name: varchar('name', { length: 120 }).notNull(),
    sourceType: varchar('source_type', { length: 32 })
      .notNull()
      .default('platform_inventory'),
    assetCode: varchar('asset_code', { length: 16 }).notNull(),
    availableBalanceBaseUnits: numeric('available_balance_base_units', {
      precision: 38,
      scale: 0,
    })
      .notNull()
      .default('0'),
    reservedBalanceBaseUnits: numeric('reserved_balance_base_units', {
      precision: 38,
      scale: 0,
    })
      .notNull()
      .default('0'),
    indicativeRateKoboPerVery: bigint('indicative_rate_kobo_per_very', { mode: 'number' }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('liquidity_sources_asset_code_index').on(table.assetCode),
    index('liquidity_sources_is_active_index').on(table.isActive),
  ],
);

export const swapQuotes = pgTable(
  'swap_quotes',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    liquiditySourceId: bigint('liquidity_source_id', { mode: 'number' })
      .notNull()
      .references(() => liquiditySources.id),
    fromAsset: varchar('from_asset', { length: 16 }).notNull(),
    toAsset: varchar('to_asset', { length: 16 }).notNull(),
    rateKoboPerVery: bigint('rate_kobo_per_very', { mode: 'number' }).notNull(),
    inputAmountBaseUnits: numeric('input_amount_base_units', {
      precision: 38,
      scale: 0,
    }).notNull(),
    grossOutputBaseUnits: numeric('gross_output_base_units', {
      precision: 38,
      scale: 0,
    }).notNull(),
    feeBaseUnits: numeric('fee_base_units', { precision: 38, scale: 0 }).notNull(),
    netOutputBaseUnits: numeric('net_output_base_units', {
      precision: 38,
      scale: 0,
    }).notNull(),
    feeAsset: varchar('fee_asset', { length: 16 }).notNull(),
    reservedAmountBaseUnits: numeric('reserved_amount_base_units', {
      precision: 38,
      scale: 0,
    }).notNull(),
    reservedAsset: varchar('reserved_asset', { length: 16 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('active'),
    expiresAt: timestamp('expires_at', { withTimezone: false, mode: 'date' }).notNull(),
    executedAt: timestamp('executed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('swap_quotes_status_index').on(table.status),
    index('swap_quotes_expires_at_index').on(table.expiresAt),
  ],
);

export const swapExecutions = pgTable(
  'swap_executions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    quoteId: bigint('quote_id', { mode: 'number' })
      .notNull()
      .unique()
      .references(() => swapQuotes.id),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    liquiditySourceId: bigint('liquidity_source_id', { mode: 'number' })
      .notNull()
      .references(() => liquiditySources.id),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    destinationAddress: varchar('destination_address', { length: 42 }),
    payoutAccountId: bigint('payout_account_id', { mode: 'number' }).references(
      () => userPayoutAccounts.id,
    ),
    status: varchar('status', { length: 24 }).notNull().default('settling'),
    settlementReference: varchar('settlement_reference', { length: 128 }),
    ledgerJournalId: bigint('ledger_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    failureReason: varchar('failure_reason', { length: 255 }),
    completedAt: timestamp('completed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('swap_executions_status_index').on(table.status)],
);

export const storeProducts = pgTable(
  'store_products',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: varchar('code', { length: 64 }).notNull().unique(),
    providerCode: varchar('provider_code', { length: 32 }).notNull(),
    providerProductCode: varchar('provider_product_code', { length: 96 }).notNull(),
    category: varchar('category', { length: 32 }).notNull(),
    name: varchar('name', { length: 160 }).notNull(),
    description: varchar('description', { length: 500 }),
    countryCode: varchar('country_code', { length: 8 }).notNull().default('NG'),
    currencyCode: varchar('currency_code', { length: 8 }).notNull().default('NGN'),
    denominationType: varchar('denomination_type', { length: 16 }).notNull().default('range'),
    minAmountKobo: bigint('min_amount_kobo', { mode: 'number' }).notNull(),
    maxAmountKobo: bigint('max_amount_kobo', { mode: 'number' }).notNull(),
    fixedAmountKobo: bigint('fixed_amount_kobo', { mode: 'number' }),
    deliveryExpectation: varchar('delivery_expectation', { length: 160 })
      .notNull()
      .default('Instant digital delivery'),
    acceptsVery: boolean('accepts_very').notNull().default(true),
    acceptsNgn: boolean('accepts_ngn').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
    metadata: json('metadata').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('store_products_provider_code_index').on(table.providerCode),
    index('store_products_category_index').on(table.category),
    index('store_products_is_active_index').on(table.isActive),
  ],
);

export const storeOrders = pgTable(
  'store_orders',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    productId: bigint('product_id', { mode: 'number' })
      .notNull()
      .references(() => storeProducts.id),
    category: varchar('category', { length: 32 }).notNull(),
    providerCode: varchar('provider_code', { length: 32 }).notNull(),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    paymentMethod: varchar('payment_method', { length: 24 }).notNull(),
    recipientIdentifier: varchar('recipient_identifier', { length: 160 }).notNull(),
    quantity: integer('quantity').notNull().default(1),
    denominationKobo: bigint('denomination_kobo', { mode: 'number' }).notNull(),
    subtotalKobo: bigint('subtotal_kobo', { mode: 'number' }).notNull(),
    feeKobo: bigint('fee_kobo', { mode: 'number' }).notNull(),
    totalNgnKobo: bigint('total_ngn_kobo', { mode: 'number' }).notNull(),
    rateKoboPerVery: bigint('rate_kobo_per_very', { mode: 'number' }),
    baseVeryAmountWei: numeric('base_very_amount_wei', { precision: 38, scale: 0 }),
    uniqueSuffixWei: numeric('unique_suffix_wei', { precision: 38, scale: 0 }),
    expectedVeryDepositWei: numeric('expected_very_deposit_wei', { precision: 38, scale: 0 }),
    openExpectedDepositLock: varchar('open_expected_deposit_lock', { length: 78 }).unique(),
    escrowAddress: varchar('escrow_address', { length: 42 }),
    senderLinkedAddress: varchar('sender_linked_address', { length: 42 }),
    depositTxHash: varchar('deposit_tx_hash', { length: 66 }).unique(),
    paymentReference: varchar('payment_reference', { length: 128 }),
    providerReference: varchar('provider_reference', { length: 128 }),
    status: varchar('status', { length: 24 }).notNull().default('initiated'),
    paymentJournalId: bigint('payment_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    fulfilmentJournalId: bigint('fulfilment_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    refundJournalId: bigint('refund_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    failureReason: varchar('failure_reason', { length: 255 }),
    receiptPayload: json('receipt_payload').$type<Record<string, unknown> | null>(),
    paymentDeadlineAt: timestamp('payment_deadline_at', { withTimezone: false, mode: 'date' }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: false, mode: 'date' }),
    fulfilledAt: timestamp('fulfilled_at', { withTimezone: false, mode: 'date' }),
    failedAt: timestamp('failed_at', { withTimezone: false, mode: 'date' }),
    refundedAt: timestamp('refunded_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('store_orders_category_index').on(table.category),
    index('store_orders_provider_reference_index').on(table.providerReference),
    index('store_orders_status_index').on(table.status),
    index('store_orders_payment_deadline_at_index').on(table.paymentDeadlineAt),
  ],
);

export const providerTransactions = pgTable(
  'provider_transactions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: bigint('order_id', { mode: 'number' })
      .notNull()
      .references(() => storeOrders.id),
    providerCode: varchar('provider_code', { length: 32 }).notNull(),
    operation: varchar('operation', { length: 24 }).notNull(),
    requestReference: varchar('request_reference', { length: 64 }).notNull().unique(),
    providerTransactionId: varchar('provider_transaction_id', { length: 128 }),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    status: varchar('status', { length: 24 }).notNull().default('pending'),
    amountKobo: bigint('amount_kobo', { mode: 'number' }).notNull(),
    requestPayload: json('request_payload').$type<Record<string, unknown> | null>(),
    responsePayload: json('response_payload').$type<Record<string, unknown> | null>(),
    httpStatus: smallint('http_status'),
    errorMessage: varchar('error_message', { length: 255 }),
    attemptNumber: integer('attempt_number').notNull().default(1),
    respondedAt: timestamp('responded_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('provider_transactions_provider_transaction_id_index').on(table.providerTransactionId),
    index('provider_transactions_status_index').on(table.status),
  ],
);

export const lendingPools = pgTable(
  'lending_pools',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: varchar('code', { length: 64 }).notNull().unique(),
    name: varchar('name', { length: 160 }).notNull(),
    assetCode: varchar('asset_code', { length: 16 }).notNull().default('VERY'),
    poolWalletAddress: varchar('pool_wallet_address', { length: 42 }).notNull(),
    productTermsVersion: varchar('product_terms_version', { length: 32 }).notNull(),
    riskDisclosureSummary: text('risk_disclosure_summary').notNull(),
    yieldModel: varchar('yield_model', { length: 32 })
      .notNull()
      .default('utilization_variable'),
    baseAprBps: integer('base_apr_bps').notNull().default(400),
    utilizationMultiplierBps: integer('utilization_multiplier_bps').notNull().default(1200),
    platformFeeBps: integer('platform_fee_bps').notNull().default(1000),
    capacityWei: numeric('capacity_wei', { precision: 38, scale: 0 }).notNull(),
    totalSuppliedWei: numeric('total_supplied_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    totalBorrowedWei: numeric('total_borrowed_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    accruedYieldWei: numeric('accrued_yield_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    minDepositWei: numeric('min_deposit_wei', { precision: 38, scale: 0 }).notNull(),
    maxUserConcentrationBps: integer('max_user_concentration_bps').notNull().default(2500),
    lockupDays: integer('lockup_days').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('lending_pools_is_active_index').on(table.isActive)],
);

export const lendingPositions = pgTable(
  'lending_positions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    poolId: bigint('pool_id', { mode: 'number' })
      .notNull()
      .references(() => lendingPools.id),
    senderLinkedAddress: varchar('sender_linked_address', { length: 42 }).notNull(),
    baseVeryAmountWei: numeric('base_very_amount_wei', { precision: 38, scale: 0 }).notNull(),
    uniqueSuffixWei: numeric('unique_suffix_wei', { precision: 38, scale: 0 }).notNull(),
    expectedDepositWei: numeric('expected_deposit_wei', { precision: 38, scale: 0 }).notNull(),
    openExpectedDepositLock: varchar('open_expected_deposit_lock', { length: 78 }).unique(),
    depositTxHash: varchar('deposit_tx_hash', { length: 66 }).unique(),
    withdrawalTxHash: varchar('withdrawal_tx_hash', { length: 66 }).unique(),
    principalWei: numeric('principal_wei', { precision: 38, scale: 0 }).notNull().default('0'),
    accruedYieldWei: numeric('accrued_yield_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    withdrawnWei: numeric('withdrawn_wei', { precision: 38, scale: 0 }).notNull().default('0'),
    status: varchar('status', { length: 24 }).notNull().default('awaiting_deposit'),
    termsVersion: varchar('terms_version', { length: 32 }).notNull(),
    consentAcceptedAt: timestamp('consent_accepted_at', { withTimezone: false, mode: 'date' }).notNull(),
    unlocksAt: timestamp('unlocks_at', { withTimezone: false, mode: 'date' }),
    depositDeadlineAt: timestamp('deposit_deadline_at', { withTimezone: false, mode: 'date' }).notNull(),
    fundedAt: timestamp('funded_at', { withTimezone: false, mode: 'date' }),
    withdrawalRequestedAt: timestamp('withdrawal_requested_at', { withTimezone: false, mode: 'date' }),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: false, mode: 'date' }),
    depositJournalId: bigint('deposit_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    withdrawalJournalId: bigint('withdrawal_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('lending_positions_status_index').on(table.status),
    index('lending_positions_deposit_deadline_at_index').on(table.depositDeadlineAt),
  ],
);

export const loans = pgTable(
  'loans',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    payoutAccountId: bigint('payout_account_id', { mode: 'number' })
      .notNull()
      .references(() => userPayoutAccounts.id),
    loanCurrency: varchar('loan_currency', { length: 16 }).notNull().default('NGN'),
    principalNgnKobo: bigint('principal_ngn_kobo', { mode: 'number' }).notNull(),
    feeNgnKobo: bigint('fee_ngn_kobo', { mode: 'number' }).notNull().default(0),
    interestAccruedNgnKobo: bigint('interest_accrued_ngn_kobo', { mode: 'number' })
      .notNull()
      .default(0),
    repaidNgnKobo: bigint('repaid_ngn_kobo', { mode: 'number' }).notNull().default(0),
    interestAprBps: integer('interest_apr_bps').notNull(),
    termDays: integer('term_days').notNull(),
    initialLtvBps: integer('initial_ltv_bps').notNull(),
    marginCallLtvBps: integer('margin_call_ltv_bps').notNull(),
    liquidationLtvBps: integer('liquidation_ltv_bps').notNull(),
    currentLtvBps: integer('current_ltv_bps').notNull(),
    valuationRateKoboPerVery: bigint('valuation_rate_kobo_per_very', { mode: 'number' }).notNull(),
    lastValuatedAt: timestamp('last_valuated_at', { withTimezone: false, mode: 'date' }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('awaiting_collateral'),
    disbursementStatus: varchar('disbursement_status', { length: 32 }).notNull().default('pending'),
    disbursementReference: varchar('disbursement_reference', { length: 128 }),
    termsVersion: varchar('terms_version', { length: 32 }).notNull().default('2026.12.1'),
    consentAcceptedAt: timestamp('consent_accepted_at', { withTimezone: false, mode: 'date' }).notNull(),
    disbursedAt: timestamp('disbursed_at', { withTimezone: false, mode: 'date' }),
    dueAt: timestamp('due_at', { withTimezone: false, mode: 'date' }),
    cureDeadlineAt: timestamp('cure_deadline_at', { withTimezone: false, mode: 'date' }),
    repaidAt: timestamp('repaid_at', { withTimezone: false, mode: 'date' }),
    disbursementJournalId: bigint('disbursement_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('loans_status_index').on(table.status)],
);

export const collateralPositions = pgTable(
  'collateral_positions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    loanId: bigint('loan_id', { mode: 'number' })
      .notNull()
      .unique()
      .references(() => loans.id),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id),
    vaultAddress: varchar('vault_address', { length: 42 }).notNull(),
    senderLinkedAddress: varchar('sender_linked_address', { length: 42 }).notNull(),
    baseVeryAmountWei: numeric('base_very_amount_wei', { precision: 38, scale: 0 }).notNull(),
    uniqueSuffixWei: numeric('unique_suffix_wei', { precision: 38, scale: 0 }).notNull(),
    expectedDepositWei: numeric('expected_deposit_wei', { precision: 38, scale: 0 }).notNull(),
    openExpectedDepositLock: varchar('open_expected_deposit_lock', { length: 78 }).unique(),
    depositTxHash: varchar('deposit_tx_hash', { length: 66 }).unique(),
    releaseTxHash: varchar('release_tx_hash', { length: 66 }).unique(),
    lockedVeryWei: numeric('locked_very_wei', { precision: 38, scale: 0 }).notNull().default('0'),
    releasedVeryWei: numeric('released_very_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    liquidatedVeryWei: numeric('liquidated_very_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    status: varchar('status', { length: 24 }).notNull().default('awaiting_deposit'),
    depositDeadlineAt: timestamp('deposit_deadline_at', { withTimezone: false, mode: 'date' }).notNull(),
    lockedAt: timestamp('locked_at', { withTimezone: false, mode: 'date' }),
    releasedAt: timestamp('released_at', { withTimezone: false, mode: 'date' }),
    collateralJournalId: bigint('collateral_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('collateral_positions_status_index').on(table.status),
    index('collateral_positions_deposit_deadline_at_index').on(table.depositDeadlineAt),
  ],
);

export const loanRepayments = pgTable('loan_repayments', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  reference: varchar('reference', { length: 32 }).notNull().unique(),
  loanId: bigint('loan_id', { mode: 'number' })
    .notNull()
    .references(() => loans.id),
  userId: bigint('user_id', { mode: 'number' })
    .notNull()
    .references(() => users.id),
  idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
  amountNgnKobo: bigint('amount_ngn_kobo', { mode: 'number' }).notNull(),
  principalComponentKobo: bigint('principal_component_kobo', { mode: 'number' }).notNull(),
  interestComponentKobo: bigint('interest_component_kobo', { mode: 'number' }).notNull(),
  paymentReference: varchar('payment_reference', { length: 128 }).notNull(),
  ledgerJournalId: bigint('ledger_journal_id', { mode: 'number' })
    .notNull()
    .references(() => ledgerJournals.id),
  paidAt: timestamp('paid_at', { withTimezone: false, mode: 'date' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const liquidationEvents = pgTable(
  'liquidation_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reference: varchar('reference', { length: 32 }).notNull().unique(),
    loanId: bigint('loan_id', { mode: 'number' })
      .notNull()
      .references(() => loans.id),
    collateralPositionId: bigint('collateral_position_id', { mode: 'number' })
      .notNull()
      .references(() => collateralPositions.id),
    triggeredByStaffId: bigint('triggered_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    approvedByStaffId: bigint('approved_by_staff_id', { mode: 'number' }).references(
      () => staffUsers.id,
    ),
    status: varchar('status', { length: 24 }).notNull().default('pending_approval'),
    liquidationType: varchar('liquidation_type', { length: 16 }).notNull().default('full'),
    ltvBpsAtTrigger: integer('ltv_bps_at_trigger').notNull(),
    valuationRateKoboPerVery: bigint('valuation_rate_kobo_per_very', { mode: 'number' }).notNull(),
    collateralLiquidatedWei: numeric('collateral_liquidated_wei', {
      precision: 38,
      scale: 0,
    })
      .notNull()
      .default('0'),
    grossNgnProceedsKobo: bigint('gross_ngn_proceeds_kobo', { mode: 'number' })
      .notNull()
      .default(0),
    debtSettledKobo: bigint('debt_settled_kobo', { mode: 'number' }).notNull().default(0),
    penaltyKobo: bigint('penalty_kobo', { mode: 'number' }).notNull().default(0),
    surplusVeryWei: numeric('surplus_very_wei', { precision: 38, scale: 0 })
      .notNull()
      .default('0'),
    reason: varchar('reason', { length: 255 }).notNull(),
    ledgerJournalId: bigint('ledger_journal_id', { mode: 'number' }).references(
      () => ledgerJournals.id,
    ),
    executedAt: timestamp('executed_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('liquidation_events_status_index').on(table.status)],
);
