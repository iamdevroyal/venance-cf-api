import { and, eq, inArray, sql } from 'drizzle-orm';
import type { KVNamespace } from '@cloudflare/workers-types';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { BlockchainGateway } from '../../clients/verychainRpc';
import type { Database } from '../../db/client';
import {
  escrowWalletConfiguration,
  p2pAdvertisements,
  p2pOrderEvents,
  p2pOrders,
  paymentMethods,
  paymentRecords,
  userPayoutAccounts,
  userWalletAddresses,
  walletBalanceSnapshots,
} from '../../db/schema';
import { randomHex } from '../../lib/crypto';
import { WeiAmount } from '../../lib/precision';
import { throwFieldError } from '../../lib/validation';
import type { CustomerUserRow } from '../../middleware/context';
import { CUSTOMER_TOKENABLE_TYPE } from '../identity/constants';
import { PriceOracleService } from '../market/priceOracleService';
import { ZERO_ADDRESS } from '../wallets/walletService';
import {
  canTransitionOrder,
  isOpenEscrowLiability,
  type OrderStatus,
} from './orderStateMachine';

export const WEI_PER_VERY = 10n ** 18n;

export type P2PAdRow = typeof p2pAdvertisements.$inferSelect;
export type P2POrderRow = typeof p2pOrders.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export function serializeAd(ad: P2PAdRow, owner?: { id: number; kycTier: number } | null) {
  return {
    id: ad.id,
    user_id: ad.userId,
    side: ad.side,
    asset_code: ad.assetCode,
    fiat_currency: ad.fiatCurrency,
    price_kobo_per_very: ad.priceKoboPerVery,
    total_quantity_wei: normalizeInt(ad.totalQuantityWei),
    available_quantity_wei: normalizeInt(ad.availableQuantityWei),
    min_order_wei: normalizeInt(ad.minOrderWei),
    max_order_wei: normalizeInt(ad.maxOrderWei),
    payment_method_id: ad.paymentMethodId,
    payout_account_id: ad.payoutAccountId,
    terms: ad.terms,
    status: ad.status,
    created_at: ad.createdAt ? ad.createdAt.toISOString() : null,
    updated_at: ad.updatedAt ? ad.updatedAt.toISOString() : null,
    ...(owner !== undefined
      ? {
          owner: owner ? { id: owner.id, kyc_tier: owner.kycTier } : null,
        }
      : {}),
  };
}

export class P2PAdvertisementService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly gateway?: BlockchainGateway,
    private readonly kv?: KVNamespace,
    private readonly appEnv = 'local',
  ) {}

  public async create(
    maker: CustomerUserRow,
    side: 'buy' | 'sell',
    priceKoboPerVery: number,
    totalQuantityWei: string,
    minOrderWei: string,
    maxOrderWei: string,
    payoutAccountId: number | null,
    terms: string | null,
  ): Promise<P2PAdRow> {
    const total = WeiAmount.fromWei(totalQuantityWei);
    const min = WeiAmount.fromWei(minOrderWei);
    const max = WeiAmount.fromWei(maxOrderWei);
    const platformMin = WeiAmount.fromWei(
      this.resolver.string('p2p_min_order_wei', '1000000000000000000'),
    );

    if (priceKoboPerVery <= 0) {
      throwFieldError('price_kobo_per_very', 'Price must be positive.');
    }

    const oracle = new PriceOracleService(this.db, this.resolver, this.kv, undefined, this.appEnv);
    const globalRef = await oracle.getGlobalReference(false);
    if (
      globalRef.band_mode === 'fixed_peg' &&
      priceKoboPerVery !== globalRef.reference_kobo_per_very
    ) {
      throwFieldError(
        'price_kobo_per_very',
        `Fixed price peg is active (${globalRef.reference_kobo_per_very} kobo per VERY).`,
      );
    } else if (
      globalRef.band_mode === 'collar' &&
      globalRef.min_allowed_kobo !== null &&
      globalRef.max_allowed_kobo !== null &&
      (priceKoboPerVery < globalRef.min_allowed_kobo ||
        priceKoboPerVery > globalRef.max_allowed_kobo)
    ) {
      const minNgn = (globalRef.min_allowed_kobo / 100).toFixed(2);
      const maxNgn = (globalRef.max_allowed_kobo / 100).toFixed(2);
      throwFieldError(
        'price_kobo_per_very',
        `Price must be within the global P2P price collar (₦${minNgn} – ₦${maxNgn} per VERY).`,
      );
    }
    if (min.lt(platformMin)) {
      throwFieldError('min_order_wei', 'Minimum order is below platform minimum.');
    }
    if (max.lt(min) || total.lt(min)) {
      throwFieldError('max_order_wei', 'Invalid advertisement min/max/total quantity bounds.');
    }

    const [activeWallet] = await this.db
      .select({
        id: userWalletAddresses.id,
        address: userWalletAddresses.address,
      })
      .from(userWalletAddresses)
      .where(
        and(eq(userWalletAddresses.userId, maker.id), eq(userWalletAddresses.isActive, true)),
      )
      .limit(1);

    if (!activeWallet) {
      throwFieldError(
        'wallet',
        'Link an active VeryChain wallet address before posting any P2P advertisement.',
      );
    }

    if (side === 'sell') {
      if (!payoutAccountId) {
        throwFieldError(
          'payout_account_id',
          'VERY sellers must select a KYC-name-matched Nigerian payout bank account.',
        );
      }

      const [payout] = await this.db
        .select({ id: userPayoutAccounts.id })
        .from(userPayoutAccounts)
        .where(
          and(
            eq(userPayoutAccounts.id, payoutAccountId),
            eq(userPayoutAccounts.userId, maker.id),
            eq(userPayoutAccounts.isActive, true),
            eq(userPayoutAccounts.kycNameMatched, true),
          ),
        )
        .limit(1);

      if (!payout) {
        throwFieldError(
          'payout_account_id',
          'VERY sellers must select a KYC-name-matched Nigerian payout bank account.',
        );
      }

      if (this.gateway) {
        let onchainBalance: WeiAmount;
        let snapshotBlock: number | null;
        let snapshotProvider: string;
        try {
          const bal = await this.gateway.getNativeBalance(activeWallet.address);
          onchainBalance = bal.balance;
          snapshotBlock = bal.blockNumber;
          snapshotProvider = bal.provider.slice(0, 64);
        } catch {
          throwFieldError(
            'total_quantity_wei',
            'Unable to verify your live VeryChain wallet balance right now. Please try again.',
          );
        }

        const snapNow = new Date();
        await this.db.insert(walletBalanceSnapshots).values({
          walletAddressId: activeWallet.id,
          balanceWei: onchainBalance.toWei(),
          blockNumber: snapshotBlock,
          rpcProvider: snapshotProvider,
          isStale: false,
          errorMessage: null,
          syncedAt: snapNow,
          createdAt: snapNow,
          updatedAt: snapNow,
        });
        await this.db
          .update(userWalletAddresses)
          .set({ lastSyncedAt: snapNow, updatedAt: snapNow })
          .where(eq(userWalletAddresses.id, activeWallet.id));

        const [openSellAds, openSellOrders] = await Promise.all([
          this.db
            .select({ availableQuantityWei: p2pAdvertisements.availableQuantityWei })
            .from(p2pAdvertisements)
            .where(
              and(
                eq(p2pAdvertisements.userId, maker.id),
                eq(p2pAdvertisements.side, 'sell'),
                inArray(p2pAdvertisements.status, ['active', 'paused']),
              ),
            ),
          this.db
            .select({ baseVeryAmountWei: p2pOrders.baseVeryAmountWei })
            .from(p2pOrders)
            .where(
              and(
                eq(p2pOrders.verySellerId, maker.id),
                inArray(p2pOrders.status, ['created', 'awaiting_very_deposit']),
              ),
            ),
        ]);

        let reservedWei = 0n;
        for (const ad of openSellAds) {
          reservedWei += WeiAmount.fromWei(normalizeInt(String(ad.availableQuantityWei))).toBigInt();
        }
        for (const ord of openSellOrders) {
          reservedWei += WeiAmount.fromWei(normalizeInt(String(ord.baseVeryAmountWei))).toBigInt();
        }

        const onchainWei = onchainBalance.toBigInt();
        if (reservedWei + total.toBigInt() > onchainWei) {
          const unreservedWei = onchainWei > reservedWei ? onchainWei - reservedWei : 0n;
          throwFieldError(
            'total_quantity_wei',
            `Insufficient linked VERY balance (${onchainBalance.toVeryString()} VERY on-chain; ${WeiAmount.fromWei(unreservedWei).toVeryString()} VERY unreserved after open sell ads and orders).`,
          );
        }
      }
    }

    const [method] = await this.db
      .select()
      .from(paymentMethods)
      .where(and(eq(paymentMethods.code, 'ngn_bank_transfer'), eq(paymentMethods.isActive, true)))
      .limit(1);

    if (!method) {
      throwFieldError('payment_method', 'NGN bank transfer method unavailable.');
    }

    const now = new Date();
    const [created] = await this.db
      .insert(p2pAdvertisements)
      .values({
        userId: maker.id,
        side,
        assetCode: 'VERY',
        fiatCurrency: 'NGN',
        priceKoboPerVery,
        totalQuantityWei: total.toWei(),
        availableQuantityWei: total.toWei(),
        minOrderWei: min.toWei(),
        maxOrderWei: max.toWei(),
        paymentMethodId: method.id,
        payoutAccountId,
        terms,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!created) {
      throw new Error('Failed to create P2P advertisement.');
    }

    return created;
  }
}

export class P2POrderService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
  ) {}

  public async createOrder(
    taker: CustomerUserRow,
    advertisementId: number,
    baseVeryAmountWei: string,
    buyerDestinationAddress: string,
    takerPayoutAccountId: number | null = null,
  ): Promise<P2POrderRow> {
    if (this.resolver.bool('emergency_pause', false)) {
      throwFieldError('order', 'New P2P orders are temporarily paused for maintenance.');
    }

    const normalizedBuyerDest = buyerDestinationAddress.trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(normalizedBuyerDest) || normalizedBuyerDest === ZERO_ADDRESS) {
      throwFieldError(
        'buyer_destination_address',
        'Provide a valid VeryChain receiving address to lock on this order.',
      );
    }

    const requestedWei = WeiAmount.fromWei(baseVeryAmountWei);

    return this.db.transaction(async (txDb) => {
      const adRows = (await txDb.execute(sql`
        SELECT * FROM p2p_advertisements WHERE id = ${advertisementId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;

      const rawAd = adRows[0];
      if (!rawAd) {
        throwFieldError('advertisement_id', 'Advertisement not found.');
      }

      const adUserId = Number(rawAd.user_id);
      const adSide = String(rawAd.side) as 'buy' | 'sell';
      const adStatus = String(rawAd.status);
      const priceKoboPerVery = Number(rawAd.price_kobo_per_very);
      const adPayoutId = rawAd.payout_account_id ? Number(rawAd.payout_account_id) : null;

      if (adUserId === taker.id) {
        throwFieldError('order', 'Self-trading against your own advertisement is prohibited.');
      }

      if (adStatus !== 'active') {
        throwFieldError('order', 'Advertisement is not active.');
      }

      const available = WeiAmount.fromWei(normalizeInt(String(rawAd.available_quantity_wei)));
      const min = WeiAmount.fromWei(normalizeInt(String(rawAd.min_order_wei)));
      const max = WeiAmount.fromWei(normalizeInt(String(rawAd.max_order_wei)));

      if (requestedWei.lt(min) || requestedWei.gt(max) || requestedWei.gt(available)) {
        throwFieldError(
          'amount_wei',
          'Order quantity is outside advertisement bounds or available liquidity.',
        );
      }

      const verySellerId = adSide === 'sell' ? adUserId : taker.id;
      const veryBuyerId = adSide === 'sell' ? taker.id : adUserId;

      const [sellerWallet] = await txDb
        .select()
        .from(userWalletAddresses)
        .where(
          and(
            eq(userWalletAddresses.userId, verySellerId),
            eq(userWalletAddresses.isActive, true),
          ),
        )
        .limit(1);

      if (!sellerWallet) {
        throwFieldError(
          'wallet',
          'The VERY seller must have an active linked VeryChain address before opening an escrow order.',
        );
      }

      const [buyerWallet] = await txDb
        .select({ id: userWalletAddresses.id })
        .from(userWalletAddresses)
        .where(
          and(
            eq(userWalletAddresses.userId, veryBuyerId),
            eq(userWalletAddresses.isActive, true),
          ),
        )
        .limit(1);

      if (!buyerWallet) {
        throwFieldError(
          'wallet',
          'Both VERY buyer and VERY seller must have an active linked VeryChain wallet address before opening a P2P order.',
        );
      }

      const payoutId = adSide === 'sell' ? adPayoutId : takerPayoutAccountId;
      if (!payoutId) {
        throwFieldError(
          'payout_account_id',
          'A verified KYC-name-matched Nigerian bank payout account is required for the NGN recipient.',
        );
      }

      const [payoutAccount] = await txDb
        .select()
        .from(userPayoutAccounts)
        .where(
          and(
            eq(userPayoutAccounts.id, payoutId),
            eq(userPayoutAccounts.userId, verySellerId),
            eq(userPayoutAccounts.isActive, true),
            eq(userPayoutAccounts.kycNameMatched, true),
          ),
        )
        .limit(1);

      if (!payoutAccount) {
        throwFieldError(
          'payout_account_id',
          'A verified KYC-name-matched Nigerian bank payout account is required for the NGN recipient.',
        );
      }

      const escrowRows = (await txDb.execute(sql`
        SELECT id, address, max_liability_wei, current_open_liability_wei
        FROM escrow_wallet_configuration
        WHERE is_active = true
        LIMIT 1
        FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;

      const escrowConfig = escrowRows[0] ?? null;
      const escrowAddress = escrowConfig
        ? String(escrowConfig.address).toLowerCase()
        : this.resolver.activeEscrowAddress();
      const maxLiability = WeiAmount.fromWei(
        normalizeInt(
          escrowConfig
            ? String(escrowConfig.max_liability_wei)
            : this.resolver.string('escrow_max_liability_wei', '100000000000000000000000'),
        ),
      );
      const currentLiability = WeiAmount.fromWei(
        normalizeInt(escrowConfig ? String(escrowConfig.current_open_liability_wei) : '0'),
      );

      const suffixWei = await this.allocateUniqueSuffix(txDb, requestedWei);
      const expectedDeposit = requestedWei.add(suffixWei);

      if (maxLiability.isZero() || currentLiability.add(expectedDeposit).gt(maxLiability)) {
        throwFieldError(
          'order',
          'Shared escrow exposure limit reached; new escrow orders are temporarily capped.',
        );
      }

      const now = new Date();
      if (escrowConfig) {
        await txDb
          .update(escrowWalletConfiguration)
          .set({
            currentOpenLiabilityWei: currentLiability.add(expectedDeposit).toWei(),
            updatedAt: now,
          })
          .where(eq(escrowWalletConfiguration.id, Number(escrowConfig.id)));
      }

      const fiatKobo = Number(
        (requestedWei.toBigInt() * BigInt(priceKoboPerVery)) / WEI_PER_VERY,
      );
      const feeBps = BigInt(this.resolver.int('p2p_fee_bps', 50));
      const feeWei = (requestedWei.toBigInt() * feeBps) / 10_000n;

      const remainingAvail = available.sub(requestedWei).toWei();
      await txDb
        .update(p2pAdvertisements)
        .set({
          availableQuantityWei: remainingAvail,
          status: remainingAvail === '0' ? 'paused' : adStatus,
          updatedAt: now,
        })
        .where(eq(p2pAdvertisements.id, advertisementId));

      const depositMinutes = Math.max(1, this.resolver.int('p2p_deposit_deadline_minutes', 30));
      const depositDeadlineAt = new Date(now.getTime() + depositMinutes * 60_000);

      const [order] = await txDb
        .insert(p2pOrders)
        .values({
          reference: `VN-${randomHex(5).toUpperCase()}`,
          advertisementId,
          makerId: adUserId,
          takerId: taker.id,
          verySellerId,
          veryBuyerId,
          sellerLinkedAddress: sellerWallet.address,
          buyerDestinationAddress: normalizedBuyerDest,
          payoutAccountId: payoutAccount.id,
          escrowAddress,
          priceKoboPerVery,
          baseVeryAmountWei: requestedWei.toWei(),
          uniqueSuffixWei: suffixWei.toWei(),
          expectedDepositWei: expectedDeposit.toWei(),
          openExpectedDepositLock: expectedDeposit.toWei(),
          fiatAmountKobo: fiatKobo,
          feeWei: feeWei.toString(),
          status: 'awaiting_very_deposit',
          depositDeadlineAt,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!order) {
        throw new Error('Failed to create P2P order.');
      }

      await txDb.insert(p2pOrderEvents).values({
        orderId: order.id,
        fromStatus: 'created',
        toStatus: 'awaiting_very_deposit',
        actorType: CUSTOMER_TOKENABLE_TYPE,
        actorId: taker.id,
        note: 'Order created with locked buyer destination and deterministic escrow deposit suffix.',
        createdAt: now,
      });

      return order;
    });
  }

  public async transition(
    orderId: number,
    nextStatus: OrderStatus,
    actorType: string,
    actorId: number | null = null,
    note: string | null = null,
    metadata: Record<string, unknown> | null = null,
    existingTx?: Database,
  ): Promise<P2POrderRow> {
    const run = async (txDb: Database): Promise<P2POrderRow> => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM p2p_orders WHERE id = ${orderId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;

      const raw = rows[0];
      if (!raw) {
        throwFieldError('order', 'Order not found.');
      }

      const current = String(raw.status) as OrderStatus;
      if (!canTransitionOrder(current, nextStatus)) {
        throwFieldError(
          'status',
          `Invalid order state transition from ${current} to ${nextStatus}.`,
        );
      }

      const now = new Date();
      const patch: Partial<typeof p2pOrders.$inferInsert> = {
        status: nextStatus,
        updatedAt: now,
      };

      if (nextStatus === 'escrow_funded') {
        patch.escrowFundedAt = now;
      } else if (nextStatus === 'awaiting_settlement_payment') {
        const paymentMinutes = Math.max(
          1,
          this.resolver.int('p2p_payment_deadline_minutes', 30),
        );
        patch.paymentDeadlineAt = new Date(now.getTime() + paymentMinutes * 60_000);
      } else if (nextStatus === 'completed') {
        patch.completedAt = now;
      } else if (nextStatus === 'cancelled') {
        patch.cancelledAt = now;
      }

      if (isOpenEscrowLiability(current) && !isOpenEscrowLiability(nextStatus)) {
        patch.openExpectedDepositLock = null;
        const escrowAddr = String(raw.escrow_address).toLowerCase();
        const cfgRows = (await txDb.execute(sql`
          SELECT id, current_open_liability_wei
          FROM escrow_wallet_configuration
          WHERE address = ${escrowAddr}
          LIMIT 1
          FOR UPDATE
        `)) as unknown as Array<Record<string, unknown>>;
        const cfg = cfgRows[0];
        if (cfg) {
          const cur = WeiAmount.fromWei(normalizeInt(String(cfg.current_open_liability_wei)));
          const exp = WeiAmount.fromWei(normalizeInt(String(raw.expected_deposit_wei)));
          await txDb
            .update(escrowWalletConfiguration)
            .set({
              currentOpenLiabilityWei: cur.gte(exp) ? cur.sub(exp).toWei() : '0',
              updatedAt: now,
            })
            .where(eq(escrowWalletConfiguration.id, Number(cfg.id)));
        }
      }

      const [updated] = await txDb
        .update(p2pOrders)
        .set(patch)
        .where(eq(p2pOrders.id, orderId))
        .returning();

      await txDb.insert(p2pOrderEvents).values({
        orderId,
        fromStatus: current,
        toStatus: nextStatus,
        actorType,
        actorId,
        note,
        metadata,
        createdAt: now,
      });

      return updated!;
    };

    if (existingTx) {
      return run(existingTx);
    }

    return this.db.transaction(run);
  }

  public async cancelBeforeDeposit(orderId: number, actor: CustomerUserRow): Promise<P2POrderRow> {
    return this.db.transaction(async (txDb) => {
      const orderRows = (await txDb.execute(sql`
        SELECT * FROM p2p_orders WHERE id = ${orderId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;

      const raw = orderRows[0];
      if (!raw) {
        throwFieldError('order', 'Order not found.');
      }

      if (actor.id !== Number(raw.maker_id) && actor.id !== Number(raw.taker_id)) {
        throwFieldError('order', 'You are not a participant on this order.');
      }

      const currentStatus = String(raw.status) as OrderStatus;
      if (currentStatus !== 'created' && currentStatus !== 'awaiting_very_deposit') {
        throwFieldError(
          'order',
          'Order cannot be self-cancelled after deposit submission or escrow funding.',
        );
      }

      const adId = Number(raw.advertisement_id);
      const adRows = (await txDb.execute(sql`
        SELECT id, available_quantity_wei, status FROM p2p_advertisements WHERE id = ${adId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const rawAd = adRows[0];
      if (rawAd) {
        const restored = WeiAmount.fromWei(normalizeInt(String(rawAd.available_quantity_wei))).add(
          WeiAmount.fromWei(normalizeInt(String(raw.base_very_amount_wei))),
        );
        await txDb
          .update(p2pAdvertisements)
          .set({
            availableQuantityWei: restored.toWei(),
            status: String(rawAd.status) === 'paused' ? 'active' : String(rawAd.status),
            updatedAt: new Date(),
          })
          .where(eq(p2pAdvertisements.id, adId));
      }

      return this.transition(
        orderId,
        'cancelled',
        CUSTOMER_TOKENABLE_TYPE,
        actor.id,
        'Cancelled prior to escrow deposit.',
        null,
        txDb,
      );
    });
  }

  public async markPaymentSent(
    orderId: number,
    buyer: CustomerUserRow,
    paymentReference: string,
    evidencePath: string | null = null,
    notes: string | null = null,
  ): Promise<P2POrderRow> {
    return this.db.transaction(async (txDb) => {
      const orderRows = (await txDb.execute(sql`
        SELECT * FROM p2p_orders WHERE id = ${orderId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;

      const raw = orderRows[0];
      if (!raw) {
        throwFieldError('order', 'Order not found.');
      }

      if (buyer.id !== Number(raw.very_buyer_id)) {
        throwFieldError('order', 'Only the VERY buyer (NGN payer) can mark payment sent.');
      }

      if (String(raw.status) !== 'awaiting_settlement_payment') {
        throwFieldError(
          'order',
          'Settlement payment can only be marked sent after escrow is confirmed on-chain.',
        );
      }

      const now = new Date();
      await txDb.insert(paymentRecords).values({
        orderId,
        payerUserId: buyer.id,
        payoutAccountId: Number(raw.payout_account_id),
        amountKobo: Number(raw.fiat_amount_kobo),
        currencyCode: 'NGN',
        paymentReference: paymentReference.trim(),
        evidencePath,
        verificationSource: 'manual_counterparty',
        status: 'under_verification',
        notes,
        createdAt: now,
        updatedAt: now,
      });

      await this.transition(
        orderId,
        'payment_marked_sent',
        CUSTOMER_TOKENABLE_TYPE,
        buyer.id,
        'Buyer marked NGN transfer sent.',
        null,
        txDb,
      );

      return this.transition(
        orderId,
        'payment_under_verification',
        CUSTOMER_TOKENABLE_TYPE,
        buyer.id,
        'Awaiting NGN settlement verification; screenshots are not proof of settlement.',
        null,
        txDb,
      );
    });
  }

  private async allocateUniqueSuffix(txDb: Database, base: WeiAmount): Promise<WeiAmount> {
    const bytes = new Uint32Array(2);
    for (let attempt = 0; attempt < 30; attempt++) {
      crypto.getRandomValues(bytes);
      const rand = ((BigInt(bytes[0] ?? 0) << 32n) | BigInt(bytes[1] ?? 0)) % 8_999_999_999_998n;
      const suffix = WeiAmount.fromWei((1_000_000_000_001n + rand).toString());
      const candidate = base.add(suffix).toWei();

      const [conflict] = await txDb
        .select({ id: p2pOrders.id })
        .from(p2pOrders)
        .where(eq(p2pOrders.openExpectedDepositLock, candidate))
        .limit(1);

      if (!conflict) {
        return suffix;
      }
    }

    throwFieldError('order', 'Unable to allocate unique escrow suffix; retry order creation.');
  }
}
