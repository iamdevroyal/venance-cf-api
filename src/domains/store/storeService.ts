import { and, asc, desc, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import type { KVNamespace } from '@cloudflare/workers-types';
import {
  type SettingsResolver,
  storeEncryptedOrPlainSetting,
} from '../../catalog/settingsCatalog';
import { PaystackPaymentGateway } from '../../clients/paystack';
import { NigerianVasHttpProvider, type ProviderPurchaseResult } from '../../clients/vasProvider';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import type { Database } from '../../db/client';
import {
  escrowDeposits,
  escrowWalletConfiguration,
  ledgerAccounts,
  liquiditySources,
  p2pOrders,
  providerTransactions,
  riskAlerts,
  storeOrders,
  storeProducts,
  userWalletAddresses,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { randomHex } from '../../lib/crypto';
import { AppHttpError, parsePgTimestamp, throwFieldError } from '../../lib/validation';
import type { CustomerUserRow, StaffUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { CUSTOMER_TOKENABLE_TYPE, STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { type LedgerPostingLine, LedgerService } from '../ledger/ledgerService';
import { MarketDataService } from '../market/marketService';

const WEI_PER_VERY = 10n ** 18n;

export type StoreProductRow = typeof storeProducts.$inferSelect;
export type StoreOrderRow = typeof storeOrders.$inferSelect;
export type ProviderTransactionRow = typeof providerTransactions.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export function serializeStoreProduct(row: StoreProductRow) {
  return {
    id: row.id,
    code: row.code,
    provider_code: row.providerCode,
    provider_product_code: row.providerProductCode,
    category: row.category,
    name: row.name,
    description: row.description,
    country_code: row.countryCode,
    currency_code: row.currencyCode,
    denomination_type: row.denominationType,
    min_amount_kobo: row.minAmountKobo,
    max_amount_kobo: row.maxAmountKobo,
    fixed_amount_kobo: row.fixedAmountKobo,
    delivery_expectation: row.deliveryExpectation,
    accepts_very: row.acceptsVery,
    accepts_ngn: row.acceptsNgn,
    is_active: row.isActive,
    metadata: row.metadata,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export function serializeProviderTransaction(row: ProviderTransactionRow) {
  return {
    id: row.id,
    order_id: row.orderId,
    provider_code: row.providerCode,
    operation: row.operation,
    request_reference: row.requestReference,
    provider_transaction_id: row.providerTransactionId,
    idempotency_key: row.idempotencyKey,
    status: row.status,
    amount_kobo: row.amountKobo,
    http_status: row.httpStatus,
    error_message: row.errorMessage,
    attempt_number: row.attemptNumber,
    responded_at: row.respondedAt ? row.respondedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export function serializeStoreOrder(
  row: StoreOrderRow,
  product?: StoreProductRow | null,
  txs?: ProviderTransactionRow[],
) {
  return {
    id: row.id,
    reference: row.reference,
    user_id: row.userId,
    product_id: row.productId,
    category: row.category,
    provider_code: row.providerCode,
    idempotency_key: row.idempotencyKey,
    payment_method: row.paymentMethod,
    recipient_identifier: row.recipientIdentifier,
    quantity: row.quantity,
    denomination_kobo: row.denominationKobo,
    subtotal_kobo: row.subtotalKobo,
    fee_kobo: row.feeKobo,
    total_ngn_kobo: row.totalNgnKobo,
    rate_kobo_per_very: row.rateKoboPerVery,
    base_very_amount_wei: row.baseVeryAmountWei ? normalizeInt(row.baseVeryAmountWei) : null,
    unique_suffix_wei: row.uniqueSuffixWei ? normalizeInt(row.uniqueSuffixWei) : null,
    expected_very_deposit_wei: row.expectedVeryDepositWei
      ? normalizeInt(row.expectedVeryDepositWei)
      : null,
    escrow_address: row.escrowAddress,
    sender_linked_address: row.senderLinkedAddress,
    deposit_tx_hash: row.depositTxHash,
    payment_reference: row.paymentReference,
    provider_reference: row.providerReference,
    status: row.status,
    payment_journal_id: row.paymentJournalId,
    fulfilment_journal_id: row.fulfilmentJournalId,
    refund_journal_id: row.refundJournalId,
    failure_reason: row.failureReason,
    receipt_payload: row.receiptPayload,
    payment_deadline_at: row.paymentDeadlineAt.toISOString(),
    paid_at: row.paidAt ? row.paidAt.toISOString() : null,
    fulfilled_at: row.fulfilledAt ? row.fulfilledAt.toISOString() : null,
    failed_at: row.failedAt ? row.failedAt.toISOString() : null,
    refunded_at: row.refundedAt ? row.refundedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(product !== undefined
      ? { product: product ? serializeStoreProduct(product) : null }
      : {}),
    ...(txs !== undefined
      ? { provider_transactions: txs.map(serializeProviderTransaction) }
      : {}),
  };
}

export class StoreConfigService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
  ) {}

  public current() {
    return {
      enabled: this.resolver.bool('store_enabled', false),
      fee_bps: this.resolver.int('store_fee_bps', 150),
      min_kyc_tier: this.resolver.int('store_min_kyc_tier', 1),
      payment_ttl_minutes: this.resolver.int('store_payment_ttl_minutes', 15),
      max_order_kobo: this.resolver.int('store_max_order_kobo', 10_000_000),
      provider_driver: this.resolver.string('store_provider_driver', 'sandbox'),
      supported_payment_methods: ['very_escrow', 'ngn'],
    };
  }

  public async updateSettings(
    updates: Record<string, unknown>,
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const before = this.current();
    const mapping: Record<string, { key: string; type: 'boolean' | 'integer' }> = {
      enabled: { key: 'store_enabled', type: 'boolean' },
      fee_bps: { key: 'store_fee_bps', type: 'integer' },
      min_kyc_tier: { key: 'store_min_kyc_tier', type: 'integer' },
      payment_ttl_minutes: { key: 'store_payment_ttl_minutes', type: 'integer' },
      max_order_kobo: { key: 'store_max_order_kobo', type: 'integer' },
    };

    const nextConfig = { ...before };

    await this.db.transaction(async (txDb) => {
      for (const [inputKey, meta] of Object.entries(mapping)) {
        if (!(inputKey in updates) || updates[inputKey] === undefined) continue;
        const raw = updates[inputKey];
        const stored =
          meta.type === 'boolean' ? (raw ? 'true' : 'false') : String(raw);

        await storeEncryptedOrPlainSetting(
          txDb,
          this.env,
          staff.id,
          meta.key,
          stored,
          meta.type,
          null,
          false,
        );

        (nextConfig as Record<string, unknown>)[inputKey] =
          meta.type === 'boolean' ? Boolean(raw) : Number(raw);
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'store.config_updated',
        targetType: 'App\\Domains\\AdminAudit\\Models\\SystemSetting',
        targetId: 'store',
        reason,
        beforeState: before,
        afterState: nextConfig,
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });
    });

    return nextConfig;
  }
}

export class StoreOrderService {
  private readonly config: StoreConfigService;
  private readonly vasProvider: NigerianVasHttpProvider;
  private readonly gateway: BlockchainGateway;
  private readonly ledger: LedgerService;
  private readonly marketData: MarketDataService;
  private readonly paymentGateway: PaystackPaymentGateway;

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
    kv?: KVNamespace,
    gateway?: BlockchainGateway,
  ) {
    this.config = new StoreConfigService(db, resolver, env);
    this.vasProvider = new NigerianVasHttpProvider(resolver, kv);
    this.gateway = gateway ?? new VeryChainRpcClient(resolver);
    this.ledger = new LedgerService(db);
    this.marketData = new MarketDataService(db, resolver, kv);
    this.paymentGateway = new PaystackPaymentGateway(resolver, env);
  }

  public async catalogue() {
    const settings = this.config.current();
    const indicativeRate = await this.resolveOptionalHealthyRate();

    const products = await this.db
      .select()
      .from(storeProducts)
      .where(eq(storeProducts.isActive, true))
      .orderBy(asc(storeProducts.category), asc(storeProducts.id));

    return {
      enabled: settings.enabled,
      fee_bps: settings.fee_bps,
      min_kyc_tier: settings.min_kyc_tier,
      products: products.map((p) => ({
        id: p.id,
        code: p.code,
        provider_code: p.providerCode,
        category: p.category,
        name: p.name,
        description: p.description,
        country_code: p.countryCode,
        currency_code: p.currencyCode,
        denomination_type: p.denominationType,
        min_amount_kobo: p.minAmountKobo,
        max_amount_kobo: p.maxAmountKobo,
        fixed_amount_kobo: p.fixedAmountKobo,
        fee_bps: settings.fee_bps,
        delivery_expectation: p.deliveryExpectation,
        accepts_very: p.acceptsVery && indicativeRate !== null,
        accepts_ngn: p.acceptsNgn,
        indicative_rate_kobo_per_very: indicativeRate,
      })),
    };
  }

  public async createOrder(
    user: CustomerUserRow,
    product: StoreProductRow,
    denominationKobo: number,
    quantity: number,
    paymentMethod: string,
    recipientIdentifier: string,
    idempotencyKey: string,
  ): Promise<{ order: StoreOrderRow; product: StoreProductRow }> {
    const trimmedKey = idempotencyKey.trim();
    if (!trimmedKey) {
      throwFieldError('idempotency_key', 'Idempotency key is required to create a store order.');
    }

    const [existing] = await this.db
      .select()
      .from(storeOrders)
      .where(eq(storeOrders.idempotencyKey, trimmedKey))
      .limit(1);

    if (existing) {
      if (existing.userId !== user.id) {
        throw new AppHttpError(403, 'Idempotency key belongs to another customer.');
      }
      const [prod] = await this.db
        .select()
        .from(storeProducts)
        .where(eq(storeProducts.id, existing.productId))
        .limit(1);
      return { order: existing, product: prod ?? product };
    }

    const settings = this.assertStoreOperational(user);

    if (paymentMethod !== 'very_escrow' && paymentMethod !== 'ngn') {
      throwFieldError('payment_method', 'Supported payment methods are very_escrow and ngn.');
    }

    if (!product.isActive) {
      throwFieldError('product_id', 'Selected store product is currently unavailable.');
    }

    if (paymentMethod === 'very_escrow' && !product.acceptsVery) {
      throwFieldError('payment_method', 'Selected product does not support VERY checkout.');
    }
    if (paymentMethod === 'ngn' && !product.acceptsNgn) {
      throwFieldError('payment_method', 'Selected product does not support NGN checkout.');
    }

    const trimmedRecipient = recipientIdentifier.trim();
    this.assertValidRecipient(product.category, trimmedRecipient);

    const availability = this.vasProvider.checkAvailability(product, denominationKobo);
    if (!availability.available) {
      throwFieldError(
        'denomination_kobo',
        availability.reason ?? 'Requested product denomination is unavailable.',
      );
    }

    if (quantity < 1 || quantity > 10) {
      throwFieldError('quantity', 'Quantity must be between 1 and 10.');
    }

    const subtotalKobo = availability.unitPriceKobo * quantity;
    const feeKobo = Number(
      (BigInt(subtotalKobo) * BigInt(settings.fee_bps)) / 10_000n,
    );
    const totalNgnKobo = subtotalKobo + feeKobo;

    if (totalNgnKobo > settings.max_order_kobo) {
      throwFieldError(
        'denomination_kobo',
        `Store order total exceeds maximum limit of ${settings.max_order_kobo} kobo.`,
      );
    }

    let rateKoboPerVery: number | null = null;
    let baseVeryWei: string | null = null;
    let suffixWei: string | null = null;
    let expectedVeryWei: string | null = null;
    let escrowAddress: string | null = null;
    let senderLinkedAddress: string | null = null;

    if (paymentMethod === 'very_escrow') {
      const [activeWallet] = await this.db
        .select()
        .from(userWalletAddresses)
        .where(
          and(
            eq(userWalletAddresses.userId, user.id),
            eq(userWalletAddresses.isActive, true),
          ),
        )
        .limit(1);

      if (!activeWallet) {
        throwFieldError(
          'wallet',
          'You must bind an active read-only VeryChain wallet before paying with VERY.',
        );
      }

      rateKoboPerVery = await this.resolveHealthyRateOrFail();
      const baseBig = (BigInt(totalNgnKobo) * WEI_PER_VERY) / BigInt(rateKoboPerVery);
      if (baseBig <= 0n) {
        throwFieldError('denomination_kobo', 'Converted VERY amount must be positive.');
      }

      baseVeryWei = baseBig.toString();
      senderLinkedAddress = activeWallet.address.toLowerCase();

      const [escrowConfig] = await this.db
        .select()
        .from(escrowWalletConfiguration)
        .where(eq(escrowWalletConfiguration.isActive, true))
        .limit(1);
      escrowAddress = (
        escrowConfig?.address ?? this.resolver.activeEscrowAddress()
      ).toLowerCase();

      const allocated = await this.allocateUniqueVeryAmount(baseVeryWei);
      suffixWei = allocated[0];
      expectedVeryWei = allocated[1];
    }

    const ttlMinutes = Math.max(5, settings.payment_ttl_minutes);

    const created = await this.db.transaction(async (txDb) => {
      const [existingLocked] = await txDb
        .select()
        .from(storeOrders)
        .where(eq(storeOrders.idempotencyKey, trimmedKey))
        .limit(1);
      if (existingLocked) return existingLocked;

      const now = new Date();
      const [order] = await txDb
        .insert(storeOrders)
        .values({
          reference: `STR-${randomHex(5).toUpperCase()}`,
          userId: user.id,
          productId: product.id,
          category: product.category,
          providerCode: product.providerCode,
          idempotencyKey: trimmedKey,
          paymentMethod,
          recipientIdentifier: trimmedRecipient,
          quantity,
          denominationKobo: availability.unitPriceKobo,
          subtotalKobo,
          feeKobo,
          totalNgnKobo,
          rateKoboPerVery,
          baseVeryAmountWei: baseVeryWei,
          uniqueSuffixWei: suffixWei,
          expectedVeryDepositWei: expectedVeryWei,
          openExpectedDepositLock: expectedVeryWei,
          escrowAddress,
          senderLinkedAddress,
          status: 'payment_pending',
          paymentDeadlineAt: new Date(now.getTime() + ttlMinutes * 60_000),
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return order!;
    });

    return { order: created, product };
  }

  public async initializeNgnPayment(user: CustomerUserRow, order: StoreOrderRow) {
    if (order.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this store order.');
    }

    this.assertStoreOperational(user);

    if (order.paymentMethod !== 'ngn' || order.status !== 'payment_pending') {
      throwFieldError('order', 'Store order is not awaiting NGN payment.');
    }

    if (order.paymentDeadlineAt.getTime() <= Date.now()) {
      await this.markExpiredAndReleaseLock(order.id);
      throwFieldError('order', 'Store order payment window has expired.');
    }

    const reference =
      order.paymentReference || `PSK-STR-${order.id}-${randomHex(3).toUpperCase()}`;
    const email = user.recoveryEmail || `customer-${user.id}@venance.cc`;

    const init = await this.paymentGateway.initializeTransaction(
      email,
      order.totalNgnKobo,
      reference,
      {
        domain: 'store_order',
        store_order_id: order.id,
        user_id: user.id,
      },
    );

    await this.db
      .update(storeOrders)
      .set({ paymentReference: init.reference, updatedAt: new Date() })
      .where(eq(storeOrders.id, order.id));

    return {
      reference: init.reference,
      authorization_url: init.authorization_url,
      access_code: init.access_code,
      amount_kobo: order.totalNgnKobo,
      provider: init.provider,
    };
  }

  public async payWithNgn(
    user: CustomerUserRow,
    order: StoreOrderRow,
    idempotencyKey: string,
    paymentReference: string | null = null,
  ) {
    const trimmedKey = idempotencyKey.trim();
    if (!trimmedKey) {
      throwFieldError(
        'idempotency_key',
        'Idempotency key is required for NGN checkout confirmation.',
      );
    }

    if (order.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this store order.');
    }

    this.assertStoreOperational(user);

    if (order.paymentMethod !== 'ngn') {
      throwFieldError(
        'payment_method',
        'This order is configured for VERY escrow deposit, not NGN checkout.',
      );
    }

    if (
      ['paid', 'processing', 'fulfilled', 'failed', 'refund_pending', 'refunded'].includes(
        order.status,
      ) &&
      order.paymentJournalId !== null
    ) {
      return this.loadOrderWithRelations(order.id);
    }

    if (order.status === 'payment_pending' && order.paymentDeadlineAt.getTime() <= Date.now()) {
      await this.markExpiredAndReleaseLock(order.id);
      throwFieldError('order', 'Store order payment window has expired.');
    }

    const driver = this.resolver
      .string('payment_gateway_driver', 'sandbox')
      .toLowerCase();
    let resolvedRef = paymentReference || order.paymentReference;

    if (driver === 'paystack') {
      if (!resolvedRef || !resolvedRef.trim()) {
        throwFieldError(
          'payment_reference',
          'A verified Paystack payment reference is required for NGN checkout.',
        );
      }

      const verified = await this.paymentGateway.verifyTransaction(resolvedRef);
      if (
        !verified.verified ||
        verified.currency !== 'NGN' ||
        verified.amount_kobo !== order.totalNgnKobo
      ) {
        throwFieldError(
          'payment_reference',
          'Paystack transaction verification failed or amount does not match exact order total.',
        );
      }
      resolvedRef = verified.reference;
    }

    const paidOrder = await this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM store_orders WHERE id = ${order.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = rows[0];
      if (!locked || String(locked.status) !== 'payment_pending') {
        return order;
      }

      await this.assertSufficientProviderFloat(txDb, Number(locked.subtotal_kobo));

      const totalStr = String(locked.total_ngn_kobo);
      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `store_ngn_pay:${order.id}:${trimmedKey}`,
          description: `VERY Store NGN payment for order ${String(locked.reference)}`,
          lines: [
            {
              accountCode: 'store_sales_collections_ngn',
              direction: 'debit',
              assetCode: 'NGN',
              amountBaseUnits: totalStr,
            },
            {
              accountCode: 'store_customer_payable_ngn',
              direction: 'credit',
              assetCode: 'NGN',
              amountBaseUnits: totalStr,
            },
          ],
          referenceType: 'App\\Domains\\Store\\Models\\StoreOrder',
          referenceId: String(order.id),
          postedByType: CUSTOMER_TOKENABLE_TYPE,
          postedById: user.id,
        },
        txDb,
      );

      const now = new Date();
      const [updated] = await txDb
        .update(storeOrders)
        .set({
          status: 'paid',
          paidAt: now,
          paymentReference: resolvedRef || `NGN-PAY-${randomHex(5).toUpperCase()}`,
          paymentJournalId: journal.id,
          updatedAt: now,
        })
        .where(eq(storeOrders.id, order.id))
        .returning();

      return updated!;
    });

    return this.dispatchToProvider(paidOrder);
  }

  public async submitVeryDepositHash(
    user: CustomerUserRow,
    order: StoreOrderRow,
    rawTxHash: string,
  ) {
    if (order.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this store order.');
    }

    this.assertStoreOperational(user);

    if (order.paymentMethod !== 'very_escrow') {
      throwFieldError(
        'payment_method',
        'This order is configured for NGN checkout, not VERY escrow deposit.',
      );
    }

    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError(
        'tx_hash',
        'Provide a valid 66-character VeryChain transaction hash (0x...).',
      );
    }

    const [inP2P] = await this.db
      .select({ id: escrowDeposits.id })
      .from(escrowDeposits)
      .where(eq(escrowDeposits.txHash, txHash))
      .limit(1);
    const [inOtherStore] = await this.db
      .select({ id: storeOrders.id })
      .from(storeOrders)
      .where(and(eq(storeOrders.depositTxHash, txHash), ne(storeOrders.id, order.id)))
      .limit(1);

    if (inP2P || inOtherStore) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: user.id,
        alertType: 'duplicate_tx_hash_attempt',
        severity: 'high',
        status: 'open',
        details: {
          tx_hash: txHash,
          store_order_id: order.id,
          store_order_reference: order.reference,
        },
        createdAt: now,
        updatedAt: now,
      });

      throwFieldError('tx_hash', 'This transaction hash is already allocated to another order.');
    }

    if (
      ['paid', 'processing', 'fulfilled', 'failed', 'refund_pending', 'refunded'].includes(
        order.status,
      )
    ) {
      return this.loadOrderWithRelations(order.id);
    }

    if (order.status === 'payment_pending' && order.paymentDeadlineAt.getTime() <= Date.now()) {
      await this.markExpiredAndReleaseLock(order.id);
      throwFieldError('order', 'Store order payment window has expired.');
    }

    // RPC call strictly outside DB transaction.
    const chainTx = await this.gateway.getTransactionDetails(txHash);
    if (!chainTx) {
      throwFieldError(
        'tx_hash',
        'Transaction not yet found on VeryChain RPC; retry once broadcast and mined.',
      );
    }

    const requiredChainId = this.resolver.int('verychain_chain_id', 4613);
    if (chainTx.chainId !== requiredChainId) {
      throwFieldError('tx_hash', `Chain mismatch: expected Chain ID ${requiredChainId}.`);
    }

    if (chainTx.receiptSucceeded !== true) {
      throwFieldError(
        'tx_hash',
        'On-chain VeryChain transaction failed execution or receipt is pending.',
      );
    }

    if ((chainTx.toAddress ?? '').toLowerCase() !== (order.escrowAddress ?? '').toLowerCase()) {
      throwFieldError('tx_hash', 'Transaction recipient does not match the shared escrow address.');
    }

    if (chainTx.fromAddress.toLowerCase() !== (order.senderLinkedAddress ?? '').toLowerCase()) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: user.id,
        alertType: 'store_wrong_sender_deposit',
        severity: 'high',
        status: 'open',
        details: {
          store_order_id: order.id,
          tx_hash: txHash,
          expected_from: order.senderLinkedAddress,
          actual_from: chainTx.fromAddress,
        },
        createdAt: now,
        updatedAt: now,
      });

      throwFieldError(
        'tx_hash',
        'Deposit sender address does not match your linked VeryChain wallet.',
      );
    }

    const expectedWei = normalizeInt(order.expectedVeryDepositWei);
    const actualWei = chainTx.value.toWei();
    if (actualWei !== expectedWei) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: user.id,
        alertType: 'store_wrong_amount_deposit',
        severity: 'medium',
        status: 'open',
        details: {
          store_order_id: order.id,
          tx_hash: txHash,
          expected_wei: expectedWei,
          actual_wei: actualWei,
        },
        createdAt: now,
        updatedAt: now,
      });

      throwFieldError(
        'tx_hash',
        `Deposit amount mismatch: expected exact order total ${expectedWei} wei.`,
      );
    }

    const requiredConfirmations = Math.max(
      1,
      this.resolver.int('verychain_confirmations_required', 12),
    );
    if (chainTx.confirmations < requiredConfirmations) {
      throwFieldError(
        'tx_hash',
        `Transaction has ${chainTx.confirmations} confirmations; ${requiredConfirmations} required.`,
      );
    }

    const paidOrder = await this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM store_orders WHERE id = ${order.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = rows[0];
      if (!locked || String(locked.status) !== 'payment_pending') {
        return order;
      }

      await this.assertSufficientProviderFloat(txDb, Number(locked.subtotal_kobo));

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `store_very_pay:${order.id}:${txHash}`,
          description: `VERY Store on-chain escrow deposit for ${order.reference}`,
          lines: [
            {
              accountCode: 'store_escrow_asset_very',
              direction: 'debit',
              assetCode: 'VERY',
              amountBaseUnits: expectedWei,
            },
            {
              accountCode: 'store_very_escrow_liability',
              direction: 'credit',
              assetCode: 'VERY',
              amountBaseUnits: expectedWei,
            },
          ],
          referenceType: 'App\\Domains\\Store\\Models\\StoreOrder',
          referenceId: String(order.id),
          postedByType: CUSTOMER_TOKENABLE_TYPE,
          postedById: user.id,
        },
        txDb,
      );

      const now = new Date();
      const [updated] = await txDb
        .update(storeOrders)
        .set({
          depositTxHash: txHash,
          openExpectedDepositLock: null,
          status: 'paid',
          paidAt: now,
          paymentJournalId: journal.id,
          updatedAt: now,
        })
        .where(eq(storeOrders.id, order.id))
        .returning();

      return updated!;
    });

    return this.dispatchToProvider(paidOrder);
  }

  public async dispatchToProvider(order: StoreOrderRow) {
    if (
      order.status === 'fulfilled' ||
      order.status === 'refunded' ||
      order.status === 'refund_pending'
    ) {
      return this.loadOrderWithRelations(order.id);
    }

    const [existingSuccess] = await this.db
      .select({ id: providerTransactions.id })
      .from(providerTransactions)
      .where(
        and(
          eq(providerTransactions.orderId, order.id),
          eq(providerTransactions.status, 'succeeded'),
        ),
      )
      .limit(1);

    if (existingSuccess) {
      return this.loadOrderWithRelations(order.id);
    }

    const purchaseIdempKey = `store_purchase:${order.id}`;
    const [existingPurchaseTx] = await this.db
      .select()
      .from(providerTransactions)
      .where(eq(providerTransactions.idempotencyKey, purchaseIdempKey))
      .limit(1);

    if (existingPurchaseTx) {
      return this.reconcileTimeoutTransaction(order.id);
    }

    const [product] = await this.db
      .select()
      .from(storeProducts)
      .where(eq(storeProducts.id, order.productId))
      .limit(1);
    if (!product) {
      throw new AppHttpError(404, 'Store product not found.');
    }

    const tx = await this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT id, status, reference, provider_code, subtotal_kobo
        FROM store_orders WHERE id = ${order.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = rows[0];
      if (locked && String(locked.status) === 'paid') {
        await txDb
          .update(storeOrders)
          .set({ status: 'processing', updatedAt: new Date() })
          .where(eq(storeOrders.id, order.id));
      }

      const now = new Date();
      const requestRef = `${order.reference}-P1`;
      const [createdTx] = await txDb
        .insert(providerTransactions)
        .values({
          orderId: order.id,
          providerCode: order.providerCode,
          operation: 'purchase',
          requestReference: requestRef,
          idempotencyKey: purchaseIdempKey,
          status: 'pending',
          amountKobo: order.subtotalKobo,
          requestPayload: {
            product_code: product.code,
            recipient: order.recipientIdentifier,
            amount_kobo: order.subtotalKobo,
          },
          attemptNumber: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return createdTx!;
    });

    const result = await this.vasProvider.purchase(order, product, tx.requestReference);
    return this.applyProviderResult(order.id, tx.id, result, product);
  }

  public async reconcileTimeoutTransaction(orderId: number) {
    const [order] = await this.db
      .select()
      .from(storeOrders)
      .where(eq(storeOrders.id, orderId))
      .limit(1);
    if (!order) {
      throw new AppHttpError(404, 'Store order not found.');
    }

    const [tx] = await this.db
      .select()
      .from(providerTransactions)
      .where(eq(providerTransactions.orderId, order.id))
      .orderBy(desc(providerTransactions.id))
      .limit(1);

    if (
      !tx ||
      tx.status === 'succeeded' ||
      ['fulfilled', 'refund_pending', 'refunded'].includes(order.status)
    ) {
      return this.loadOrderWithRelations(order.id);
    }

    const result = await this.vasProvider.queryTransaction(tx);
    const [product] = await this.db
      .select()
      .from(storeProducts)
      .where(eq(storeProducts.id, order.productId))
      .limit(1);

    return this.applyProviderResult(order.id, tx.id, result, product ?? null);
  }

  public async handleWebhookCallback(
    providerCode: string,
    payload: {
      request_reference?: string;
      provider_transaction_id?: string;
      status: string;
      reason?: string | null;
      receipt?: Record<string, unknown>;
    },
  ) {
    const cleanProvider = providerCode.trim().toLowerCase();
    const tx = payload.request_reference
      ? (
          await this.db
            .select()
            .from(providerTransactions)
            .where(
              and(
                eq(providerTransactions.providerCode, cleanProvider),
                eq(providerTransactions.requestReference, payload.request_reference),
              ),
            )
            .limit(1)
        )[0]
      : payload.provider_transaction_id
        ? (
            await this.db
              .select()
              .from(providerTransactions)
              .where(
                and(
                  eq(providerTransactions.providerCode, cleanProvider),
                  eq(
                    providerTransactions.providerTransactionId,
                    payload.provider_transaction_id,
                  ),
                ),
              )
              .limit(1)
          )[0]
        : undefined;

    if (!tx) {
      throw new AppHttpError(404, 'Provider transaction not found.');
    }

    const [order] = await this.db
      .select()
      .from(storeOrders)
      .where(eq(storeOrders.id, tx.orderId))
      .limit(1);
    if (!order) {
      throw new AppHttpError(404, 'Store order not found.');
    }

    if (['fulfilled', 'refund_pending', 'refunded'].includes(order.status)) {
      return this.loadOrderWithRelations(order.id);
    }

    const incoming = payload.status.toLowerCase();
    const mappedStatus: 'succeeded' | 'failed' | 'timeout' = [
      'succeeded',
      'delivered',
      'successful',
      'completed',
    ].includes(incoming)
      ? 'succeeded'
      : incoming === 'failed' || incoming === 'reversed'
        ? 'failed'
        : 'timeout';

    const result: ProviderPurchaseResult = {
      status: mappedStatus,
      providerTransactionId:
        payload.provider_transaction_id || tx.providerTransactionId || null,
      httpStatus: 200,
      rawPayload: payload as unknown as Record<string, unknown>,
      errorMessage:
        mappedStatus === 'failed'
          ? (payload.reason ?? 'Provider reported failure via webhook.')
          : null,
      receiptData:
        mappedStatus === 'succeeded'
          ? (payload.receipt ?? { delivered_at: new Date().toISOString() })
          : null,
    };

    const [product] = await this.db
      .select()
      .from(storeProducts)
      .where(eq(storeProducts.id, order.productId))
      .limit(1);

    return this.applyProviderResult(order.id, tx.id, result, product ?? null);
  }

  public async processRefund(
    orderId: number,
    staff: StaffUserRow,
    reason: string,
    idempotencyKey: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    await this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM store_orders WHERE id = ${orderId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = rows[0];
      if (!locked) {
        throw new AppHttpError(404, 'Store order not found.');
      }

      const curStatus = String(locked.status);
      if (curStatus === 'refunded') return;
      if (curStatus !== 'refund_pending' && curStatus !== 'failed') {
        throwFieldError('order', `Store order in status ${curStatus} cannot be refunded.`);
      }

      const lines: LedgerPostingLine[] =
        String(locked.payment_method) === 'ngn'
          ? [
              {
                accountCode: 'store_refund_payable_ngn',
                direction: 'debit',
                assetCode: 'NGN',
                amountBaseUnits: String(locked.total_ngn_kobo),
              },
              {
                accountCode: 'store_sales_collections_ngn',
                direction: 'credit',
                assetCode: 'NGN',
                amountBaseUnits: String(locked.total_ngn_kobo),
              },
            ]
          : [
              {
                accountCode: 'store_refund_payable_very',
                direction: 'debit',
                assetCode: 'VERY',
                amountBaseUnits: normalizeInt(String(locked.expected_very_deposit_wei)),
              },
              {
                accountCode: 'store_escrow_asset_very',
                direction: 'credit',
                assetCode: 'VERY',
                amountBaseUnits: normalizeInt(String(locked.expected_very_deposit_wei)),
              },
            ];

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `store_refund_payout:${orderId}:${idempotencyKey}`,
          description: `VERY Store refund settled for ${String(locked.reference)}: ${reason}`,
          lines,
          referenceType: 'App\\Domains\\Store\\Models\\StoreOrder',
          referenceId: String(orderId),
          postedByType: STAFF_TOKENABLE_TYPE,
          postedById: staff.id,
        },
        txDb,
      );

      const now = new Date();
      await txDb
        .update(storeOrders)
        .set({
          status: 'refunded',
          refundedAt: now,
          refundJournalId: journal.id,
          updatedAt: now,
        })
        .where(eq(storeOrders.id, orderId));

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'store.order_refunded',
        targetType: 'App\\Domains\\Store\\Models\\StoreOrder',
        targetId: orderId,
        reason,
        beforeState: { status: curStatus },
        afterState: { status: 'refunded', refund_journal_id: journal.id },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });
    });

    return this.loadOrderWithRelations(orderId);
  }

  public async adjustProviderFloat(
    operation: 'deposit' | 'withdraw',
    amountKobo: number,
    staff: StaffUserRow,
    reason: string,
    idempotencyKey: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    if (amountKobo <= 0) {
      throwFieldError('amount_kobo', 'Specify deposit or withdraw with positive amount_kobo.');
    }

    return this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT id, code, balance_base_units
        FROM ledger_accounts
        WHERE code = 'store_provider_float_ngn'
        FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const floatAcct = rows[0];
      if (!floatAcct) {
        throw new Error('store_provider_float_ngn account missing.');
      }

      const beforeBal = normalizeInt(String(floatAcct.balance_base_units));
      const amountStr = String(amountKobo);
      if (operation === 'withdraw' && BigInt(beforeBal) < BigInt(amountStr)) {
        throwFieldError(
          'amount_kobo',
          'Insufficient store VAS provider float balance for withdrawal.',
        );
      }

      const lines: LedgerPostingLine[] =
        operation === 'deposit'
          ? [
              {
                accountCode: 'store_provider_float_ngn',
                direction: 'debit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
              {
                accountCode: 'store_float_capital_ngn',
                direction: 'credit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
            ]
          : [
              {
                accountCode: 'store_float_capital_ngn',
                direction: 'debit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
              {
                accountCode: 'store_provider_float_ngn',
                direction: 'credit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
            ];

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `store_float:${operation}:${idempotencyKey}`,
          description: `VERY Store VAS provider float ${operation}: ${reason}`,
          lines,
          referenceType: 'App\\Domains\\Ledger\\Models\\LedgerAccount',
          referenceId: String(floatAcct.id),
          postedByType: STAFF_TOKENABLE_TYPE,
          postedById: staff.id,
        },
        txDb,
      );

      const [updatedAcct] = await txDb
        .select()
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.id, Number(floatAcct.id)))
        .limit(1);
      const afterBal = normalizeInt(updatedAcct?.balanceBaseUnits);

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: `store.float_${operation}`,
        targetType: 'App\\Domains\\Ledger\\Models\\LedgerAccount',
        targetId: 'store_provider_float_ngn',
        reason,
        beforeState: { balance_kobo: beforeBal },
        afterState: { balance_kobo: afterBal, journal_id: journal.id },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return {
        account_code: 'store_provider_float_ngn',
        balance_kobo: afterBal,
        journal_id: journal.id,
      };
    });
  }

  public async expireUnpaidOrders(): Promise<number> {
    const expired = await this.db
      .select({ id: storeOrders.id })
      .from(storeOrders)
      .where(and(eq(storeOrders.status, 'payment_pending'), lte(storeOrders.paymentDeadlineAt, new Date())));

    let count = 0;
    for (const row of expired) {
      if (await this.markExpiredAndReleaseLock(row.id)) {
        count++;
      }
    }
    return count;
  }

  public async reconcile() {
    const codes = [
      'store_provider_float_ngn',
      'store_float_capital_ngn',
      'store_sales_collections_ngn',
      'store_customer_payable_ngn',
      'store_fee_revenue_ngn',
      'store_refund_payable_ngn',
      'store_escrow_asset_very',
      'store_very_escrow_liability',
      'store_very_settlement_clearing',
      'store_very_ngn_cost_clearing',
      'store_fee_revenue_very',
      'store_refund_payable_very',
    ];

    const accounts = await this.db
      .select()
      .from(ledgerAccounts)
      .where(inArray(ledgerAccounts.code, codes));
    const byCode = new Map(accounts.map((a) => [a.code, normalizeInt(a.balanceBaseUnits)]));
    const bal = (c: string) => byCode.get(c) ?? '0';

    const ngnOrders = await this.db
      .select({ total: storeOrders.totalNgnKobo, status: storeOrders.status, pj: storeOrders.paymentJournalId })
      .from(storeOrders)
      .where(eq(storeOrders.paymentMethod, 'ngn'));

    let pendingNgn = 0n;
    let pendingNgnRefunds = 0n;
    for (const o of ngnOrders) {
      if (o.status === 'paid' || o.status === 'processing') {
        pendingNgn += BigInt(o.total);
      } else if (o.pj !== null && (o.status === 'failed' || o.status === 'refund_pending')) {
        pendingNgnRefunds += BigInt(o.total);
      }
    }

    const veryOrders = await this.db
      .select({ exp: storeOrders.expectedVeryDepositWei, status: storeOrders.status, pj: storeOrders.paymentJournalId })
      .from(storeOrders)
      .where(eq(storeOrders.paymentMethod, 'very_escrow'));

    let pendingVery = 0n;
    let pendingVeryRefunds = 0n;
    for (const o of veryOrders) {
      const wei = BigInt(normalizeInt(o.exp));
      if (o.status === 'paid' || o.status === 'processing') {
        pendingVery += wei;
      } else if (o.pj !== null && (o.status === 'failed' || o.status === 'refund_pending')) {
        pendingVeryRefunds += wei;
      }
    }

    return {
      reconciled:
        BigInt(bal('store_customer_payable_ngn')) === pendingNgn &&
        BigInt(bal('store_refund_payable_ngn')) === pendingNgnRefunds &&
        BigInt(bal('store_very_escrow_liability')) === pendingVery &&
        BigInt(bal('store_refund_payable_very')) === pendingVeryRefunds,
      balances: {
        provider_float_ngn_kobo: bal('store_provider_float_ngn'),
        sales_collections_ngn_kobo: bal('store_sales_collections_ngn'),
        customer_payable_ngn_kobo: bal('store_customer_payable_ngn'),
        refund_payable_ngn_kobo: bal('store_refund_payable_ngn'),
        fee_revenue_ngn_kobo: bal('store_fee_revenue_ngn'),
        escrow_asset_very_wei: bal('store_escrow_asset_very'),
        very_escrow_liability_wei: bal('store_very_escrow_liability'),
        refund_payable_very_wei: bal('store_refund_payable_very'),
        fee_revenue_very_wei: bal('store_fee_revenue_very'),
      },
      checked_at: new Date().toISOString(),
    };
  }

  public async loadOrderWithRelations(orderId: number) {
    const [order] = await this.db
      .select()
      .from(storeOrders)
      .where(eq(storeOrders.id, orderId))
      .limit(1);
    if (!order) {
      throw new AppHttpError(404, 'Store order not found.');
    }
    const [product] = await this.db
      .select()
      .from(storeProducts)
      .where(eq(storeProducts.id, order.productId))
      .limit(1);
    const txs = await this.db
      .select()
      .from(providerTransactions)
      .where(eq(providerTransactions.orderId, order.id))
      .orderBy(asc(providerTransactions.id));

    return serializeStoreOrder(order, product ?? null, txs);
  }

  private async applyProviderResult(
    orderId: number,
    txId: number,
    result: ProviderPurchaseResult,
    product: StoreProductRow | null,
  ) {
    await this.db.transaction(async (txDb) => {
      const orderRows = (await txDb.execute(sql`
        SELECT * FROM store_orders WHERE id = ${orderId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedOrder = orderRows[0];
      if (!lockedOrder) return;

      const curStatus = String(lockedOrder.status);
      if (curStatus === 'fulfilled' || curStatus === 'refund_pending' || curStatus === 'refunded') {
        return;
      }

      await txDb.execute(sql`SELECT id FROM provider_transactions WHERE id = ${txId} FOR UPDATE`);
      const now = new Date();
      const [curTx] = await txDb
        .select()
        .from(providerTransactions)
        .where(eq(providerTransactions.id, txId))
        .limit(1);

      const resolvedProvTxId =
        result.providerTransactionId && result.providerTransactionId !== ''
          ? result.providerTransactionId
          : (curTx?.providerTransactionId ?? null);

      if (result.status === 'succeeded') {
        await txDb
          .update(providerTransactions)
          .set({
            status: 'succeeded',
            httpStatus: result.httpStatus,
            responsePayload: result.rawPayload,
            respondedAt: now,
            providerTransactionId: resolvedProvTxId,
            errorMessage: null,
            updatedAt: now,
          })
          .where(eq(providerTransactions.id, txId));

        const lines: LedgerPostingLine[] =
          String(lockedOrder.payment_method) === 'ngn'
            ? [
                {
                  accountCode: 'store_customer_payable_ngn',
                  direction: 'debit',
                  assetCode: 'NGN',
                  amountBaseUnits: String(lockedOrder.total_ngn_kobo),
                },
                {
                  accountCode: 'store_provider_float_ngn',
                  direction: 'credit',
                  assetCode: 'NGN',
                  amountBaseUnits: String(lockedOrder.subtotal_kobo),
                },
                ...(Number(lockedOrder.fee_kobo) > 0
                  ? [
                      {
                        accountCode: 'store_fee_revenue_ngn',
                        direction: 'credit' as const,
                        assetCode: 'NGN' as const,
                        amountBaseUnits: String(lockedOrder.fee_kobo),
                      },
                    ]
                  : []),
              ]
            : (() => {
                const expWei = BigInt(normalizeInt(String(lockedOrder.expected_very_deposit_wei)));
                const totalKobo = BigInt(Number(lockedOrder.total_ngn_kobo));
                const feeKobo = BigInt(Number(lockedOrder.fee_kobo));
                const feeWei = totalKobo > 0n ? (expWei * feeKobo) / totalKobo : 0n;
                const settWei = expWei - feeWei;
                const subStr = String(lockedOrder.subtotal_kobo);
                const ls: LedgerPostingLine[] = [
                  {
                    accountCode: 'store_very_escrow_liability',
                    direction: 'debit',
                    assetCode: 'VERY',
                    amountBaseUnits: expWei.toString(),
                  },
                  {
                    accountCode: 'store_very_settlement_clearing',
                    direction: 'credit',
                    assetCode: 'VERY',
                    amountBaseUnits: settWei.toString(),
                  },
                  {
                    accountCode: 'store_very_ngn_cost_clearing',
                    direction: 'debit',
                    assetCode: 'NGN',
                    amountBaseUnits: subStr,
                  },
                  {
                    accountCode: 'store_provider_float_ngn',
                    direction: 'credit',
                    assetCode: 'NGN',
                    amountBaseUnits: subStr,
                  },
                ];
                if (feeWei > 0n) {
                  ls.push({
                    accountCode: 'store_fee_revenue_very',
                    direction: 'credit',
                    assetCode: 'VERY',
                    amountBaseUnits: feeWei.toString(),
                  });
                }
                return ls;
              })();

        const { journal } = await this.ledger.postJournal(
          {
            idempotencyKey: `store_fulfil:${orderId}`,
            description: `VERY Store fulfilment for ${String(lockedOrder.reference)}`,
            lines,
            referenceType: 'App\\Domains\\Store\\Models\\StoreOrder',
            referenceId: String(orderId),
            postedByType: CUSTOMER_TOKENABLE_TYPE,
            postedById: Number(lockedOrder.user_id),
          },
          txDb,
        );

        const provRef = resolvedProvTxId || curTx?.requestReference || null;
        await txDb
          .update(storeOrders)
          .set({
            status: 'fulfilled',
            providerReference: provRef,
            fulfilmentJournalId: journal.id,
            fulfilledAt: now,
            receiptPayload: {
              order_reference: lockedOrder.reference,
              product_code: product?.code ?? null,
              product_name: product?.name ?? null,
              recipient_identifier: lockedOrder.recipient_identifier,
              payment_method: lockedOrder.payment_method,
              subtotal_kobo: Number(lockedOrder.subtotal_kobo),
              fee_kobo: Number(lockedOrder.fee_kobo),
              total_ngn_kobo: Number(lockedOrder.total_ngn_kobo),
              expected_very_deposit_wei: lockedOrder.expected_very_deposit_wei
                ? normalizeInt(String(lockedOrder.expected_very_deposit_wei))
                : null,
              provider_reference: provRef,
              provider_receipt: result.receiptData ?? null,
            },
            updatedAt: now,
          })
          .where(eq(storeOrders.id, orderId));
      } else if (result.status === 'failed') {
        const errMsg = result.errorMessage ?? 'Provider transaction failed.';
        await txDb
          .update(providerTransactions)
          .set({
            status: 'failed',
            httpStatus: result.httpStatus,
            responsePayload: result.rawPayload,
            respondedAt: now,
            providerTransactionId: resolvedProvTxId,
            errorMessage: errMsg,
            updatedAt: now,
          })
          .where(eq(providerTransactions.id, txId));

        const lines: LedgerPostingLine[] =
          String(lockedOrder.payment_method) === 'ngn'
            ? [
                {
                  accountCode: 'store_customer_payable_ngn',
                  direction: 'debit',
                  assetCode: 'NGN',
                  amountBaseUnits: String(lockedOrder.total_ngn_kobo),
                },
                {
                  accountCode: 'store_refund_payable_ngn',
                  direction: 'credit',
                  assetCode: 'NGN',
                  amountBaseUnits: String(lockedOrder.total_ngn_kobo),
                },
              ]
            : [
                {
                  accountCode: 'store_very_escrow_liability',
                  direction: 'debit',
                  assetCode: 'VERY',
                  amountBaseUnits: normalizeInt(String(lockedOrder.expected_very_deposit_wei)),
                },
                {
                  accountCode: 'store_refund_payable_very',
                  direction: 'credit',
                  assetCode: 'VERY',
                  amountBaseUnits: normalizeInt(String(lockedOrder.expected_very_deposit_wei)),
                },
              ];

        await this.ledger.postJournal(
          {
            idempotencyKey: `store_refund_accrual:${orderId}`,
            description: `VERY Store refund accrual for failed order ${String(lockedOrder.reference)}`,
            lines,
            referenceType: 'App\\Domains\\Store\\Models\\StoreOrder',
            referenceId: String(orderId),
            postedByType: CUSTOMER_TOKENABLE_TYPE,
            postedById: Number(lockedOrder.user_id),
          },
          txDb,
        );

        await txDb
          .update(storeOrders)
          .set({
            status: 'refund_pending',
            failedAt: now,
            failureReason: errMsg,
            updatedAt: now,
          })
          .where(eq(storeOrders.id, orderId));
      } else {
        await txDb
          .update(providerTransactions)
          .set({
            status: 'timeout',
            httpStatus: result.httpStatus,
            responsePayload: result.rawPayload,
            respondedAt: now,
            providerTransactionId: resolvedProvTxId,
            errorMessage:
              result.errorMessage ?? 'Provider timeout awaiting status verification.',
            updatedAt: now,
          })
          .where(eq(providerTransactions.id, txId));

        if (curStatus !== 'processing') {
          await txDb
            .update(storeOrders)
            .set({ status: 'processing', updatedAt: now })
            .where(eq(storeOrders.id, orderId));
        }
      }
    });

    return this.loadOrderWithRelations(orderId);
  }

  private async markExpiredAndReleaseLock(orderId: number): Promise<boolean> {
    return this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT id, status, payment_deadline_at FROM store_orders WHERE id = ${orderId} FOR UPDATE
      `)) as unknown as Array<{ id: number; status: string; payment_deadline_at: Date | string }>;
      const locked = rows[0];
      if (!locked || locked.status !== 'payment_pending') return false;
      if (parsePgTimestamp(locked.payment_deadline_at).getTime() > Date.now()) return false;

      const now = new Date();
      await txDb
        .update(storeOrders)
        .set({
          status: 'failed',
          failedAt: now,
          failureReason: 'Payment window expired before settlement.',
          openExpectedDepositLock: null,
          updatedAt: now,
        })
        .where(eq(storeOrders.id, orderId));
      return true;
    });
  }

  private assertStoreOperational(user: CustomerUserRow) {
    if (this.resolver.bool('emergency_pause', false)) {
      throw new AppHttpError(503, 'Platform operations are currently paused for maintenance.');
    }

    const settings = this.config.current();
    if (!settings.enabled) {
      throw new AppHttpError(
        503,
        'VERY Store checkout is launching soon. You can browse available products in the meantime.',
      );
    }

    if (user.kycTier < settings.min_kyc_tier) {
      throw new AppHttpError(
        403,
        `Minimum KYC tier ${settings.min_kyc_tier} is required to place VERY Store orders.`,
      );
    }

    return settings;
  }

  private assertValidRecipient(category: string, recipient: string): void {
    if (category === 'airtime' || category === 'data') {
      if (!/^(?:\+?234|0)[789]\d{9}$/.test(recipient)) {
        throwFieldError(
          'recipient_identifier',
          'Provide a valid Nigerian mobile number (e.g. 08012345678 or +2348012345678).',
        );
      }
      return;
    }

    if (recipient.length < 4 || recipient.length > 160) {
      throwFieldError(
        'recipient_identifier',
        'Provide a valid recipient email or delivery identifier.',
      );
    }
  }

  private async assertSufficientProviderFloat(
    txDb: Database,
    requiredKobo: number,
  ): Promise<void> {
    const rows = (await txDb.execute(sql`
      SELECT balance_base_units FROM ledger_accounts WHERE code = 'store_provider_float_ngn' FOR UPDATE
    `)) as unknown as Array<{ balance_base_units: string }>;
    const bal = BigInt(normalizeInt(rows[0]?.balance_base_units));
    if (bal < BigInt(requiredKobo)) {
      throwFieldError(
        'float',
        'Store VAS provider NGN float is currently insufficient to fulfil this order.',
      );
    }
  }

  private async resolveOptionalHealthyRate(): Promise<number | null> {
    const snapshot = await this.marketData.getCachedIndicators('24h');
    if (
      snapshot.median_price_kobo !== null &&
      Number(snapshot.trade_count ?? 0) >= 3
    ) {
      return Number(snapshot.median_price_kobo);
    }

    const [source] = await this.db
      .select({ rate: liquiditySources.indicativeRateKoboPerVery })
      .from(liquiditySources)
      .where(
        and(
          eq(liquiditySources.isActive, true),
          sql`${liquiditySources.indicativeRateKoboPerVery} IS NOT NULL`,
        ),
      )
      .orderBy(asc(liquiditySources.id))
      .limit(1);

    return source?.rate ?? null;
  }

  private async resolveHealthyRateOrFail(): Promise<number> {
    const rate = await this.resolveOptionalHealthyRate();
    if (rate === null || rate <= 0) {
      throwFieldError(
        'payment_method',
        'No healthy VERY/NGN market or swap rate is currently available for VERY checkout.',
      );
    }
    return rate;
  }

  private async allocateUniqueVeryAmount(baseVeryWei: string): Promise<[string, string]> {
    const base = BigInt(baseVeryWei);
    const bytes = new Uint32Array(1);
    for (let i = 0; i < 25; i++) {
      crypto.getRandomValues(bytes);
      const suffix = (1000 + ((bytes[0] ?? 0) % 999_000)).toString();
      const candidate = (base + BigInt(suffix)).toString();

      const [inP2p] = await this.db
        .select({ id: p2pOrders.id })
        .from(p2pOrders)
        .where(eq(p2pOrders.openExpectedDepositLock, candidate))
        .limit(1);
      const [inStore] = await this.db
        .select({ id: storeOrders.id })
        .from(storeOrders)
        .where(eq(storeOrders.openExpectedDepositLock, candidate))
        .limit(1);

      if (!inP2p && !inStore) {
        return [suffix, candidate];
      }
    }

    throwFieldError('order', 'Unable to allocate unique escrow deposit amount; retry checkout.');
  }
}
