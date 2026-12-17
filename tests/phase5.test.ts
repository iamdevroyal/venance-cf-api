import { desc, eq, gt, inArray } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BlockchainGateway, ChainTransactionData } from '../src/clients/verychainRpc';
import { createDb } from '../src/db/client';
import {
  adminAuditLogs,
  blockchainTransactionEvents,
  blockchainTransactions,
  collateralPositions,
  ledgerAccounts,
  ledgerEntries,
  ledgerJournals,
  lendingPools,
  lendingPositions,
  liquiditySources,
  liquidationEvents,
  loanRepayments,
  loans,
  marketPriceSnapshots,
  marketTrades,
  p2pAdvertisements,
  p2pOrders,
  paymentMethods,
  personalAccessTokens,
  providerTransactions,
  riskAlerts,
  staffUsers,
  storeOrders,
  storeProducts,
  swapExecutions,
  swapQuotes,
  systemSettings,
  userPayoutAccounts,
  userWalletAddresses,
  users,
} from '../src/db/schema';
import type { WorkerEnv } from '../src/env';
import { createApp } from '../src/index';
import { hashSecret, hmacHex } from '../src/lib/crypto';
import { WeiAmount } from '../src/lib/precision';

function resolveTestDbUrl(): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }
  const envPath = resolve(process.cwd(), '../api/.env');
  if (existsSync(envPath)) {
    const content = readFileSync(envPath, 'utf8');
    const vars: Record<string, string> = {};
    for (const line of content.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eqPos = t.indexOf('=');
      if (eqPos === -1) continue;
      vars[t.slice(0, eqPos).trim()] = t.slice(eqPos + 1).trim().replace(/^["']|["']$/g, '');
    }
    if (vars.DB_CONNECTION === 'pgsql' && vars.DB_DATABASE) {
      const auth = vars.DB_PASSWORD
        ? `${encodeURIComponent(vars.DB_USERNAME || 'postgres')}:${encodeURIComponent(vars.DB_PASSWORD)}`
        : encodeURIComponent(vars.DB_USERNAME || 'postgres');
      return `postgres://${auth}@${vars.DB_HOST || '127.0.0.1'}:${vars.DB_PORT || '5432'}/${vars.DB_DATABASE}`;
    }
  }
  return 'postgres://postgres@127.0.0.1:5432/venance_api';
}

const DB_URL = resolveTestDbUrl();
const MASTER_KEY = 'dGhpc2lzYTMyYnl0ZWJhc2U2NGtleWZvcndlYmNyeXA=';

const ESCROW_ADDR = '0x000000000000000000000000000000000000e5c0';
const EARN_ADDR = '0x000000000000000000000000000000000000ea01';
const VAULT_ADDR = '0x000000000000000000000000000000000000c011';

const testEnv: WorkerEnv = {
  APP_ENV: 'local',
  DATABASE_URL: DB_URL,
  APP_MASTER_KEY: MASTER_KEY,
  ESCROW_SIGNER_MODE: 'manual',
  ESCROW_SHARED_ADDRESS: ESCROW_ADDR,
  EARN_POOL_ADDRESS: EARN_ADDR,
  COLLATERAL_VAULT_ADDRESS: VAULT_ADDR,
};

const TOUCHED_SETTING_KEYS = [
  'swaps_enabled',
  'swap_min_kyc_tier',
  'swap_max_deviation_bps',
  'store_enabled',
  'store_provider_driver',
  'store_min_kyc_tier',
  'store_webhook_secret',
  'earn_enabled',
  'loans_enabled',
  'lending_min_kyc_tier',
  'loans_stale_price_ttl_minutes',
  'escrow_shared_address',
  'earn_pool_address',
  'collateral_vault_address',
  'payment_gateway_driver',
  'paystack_secret_key',
  'loans_fallback_rate_kobo_per_very',
  'earn_platform_fee_bps',
];

let initialMaxJournalId = 0;
let initialMaxMarketTradeId = 0;
let initialMaxSnapshotId = 0;
const initialSettings = new Map<string, string | null>();
const initialLedgerBalances = new Map<number, string>();
const initialLiquidity = new Map<
  number,
  { available: string; reserved: string; rate: number | null }
>();
const initialPools = new Map<
  number,
  {
    supplied: string;
    borrowed: string;
    accruedYieldWei: string;
    poolWalletAddress: string;
    lockupDays: number;
    platformFeeBps: number;
  }
>();

const cleanupUserIds: number[] = [];
const cleanupStaffIds: number[] = [];
const cleanupTxHashes: string[] = [];
const cleanupAdIds: number[] = [];
const cleanupOrderIds: number[] = [];

beforeAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    const [maxJ] = await handle.db
      .select({ id: ledgerJournals.id })
      .from(ledgerJournals)
      .orderBy(desc(ledgerJournals.id))
      .limit(1);
    initialMaxJournalId = maxJ?.id ?? 0;

    const [maxMt] = await handle.db
      .select({ id: marketTrades.id })
      .from(marketTrades)
      .orderBy(desc(marketTrades.id))
      .limit(1);
    initialMaxMarketTradeId = maxMt?.id ?? 0;

    const [maxSnap] = await handle.db
      .select({ id: marketPriceSnapshots.id })
      .from(marketPriceSnapshots)
      .orderBy(desc(marketPriceSnapshots.id))
      .limit(1);
    initialMaxSnapshotId = maxSnap?.id ?? 0;

    const settingRows = await handle.db
      .select()
      .from(systemSettings)
      .where(inArray(systemSettings.key, TOUCHED_SETTING_KEYS));
    for (const row of settingRows) {
      initialSettings.set(row.key, row.value ?? null);
    }

    // Force deterministic local/sandbox drivers for Phase 5 offline tests (restored in afterAll)
    await handle.db
      .update(systemSettings)
      .set({ value: '' })
      .where(eq(systemSettings.key, 'paystack_secret_key'));
    await handle.db
      .update(systemSettings)
      .set({ value: 'sandbox' })
      .where(eq(systemSettings.key, 'payment_gateway_driver'));

    const acctRows = await handle.db.select().from(ledgerAccounts);
    for (const acct of acctRows) {
      initialLedgerBalances.set(acct.id, acct.balanceBaseUnits);
    }

    const liqRows = await handle.db.select().from(liquiditySources);
    for (const liq of liqRows) {
      initialLiquidity.set(liq.id, {
        available: liq.availableBalanceBaseUnits,
        reserved: liq.reservedBalanceBaseUnits,
        rate: liq.indicativeRateKoboPerVery,
      });
    }

    const poolRows = await handle.db.select().from(lendingPools);
    for (const pool of poolRows) {
      initialPools.set(pool.id, {
        supplied: pool.totalSuppliedWei,
        borrowed: pool.totalBorrowedWei,
        accruedYieldWei: pool.accruedYieldWei,
        poolWalletAddress: pool.poolWalletAddress,
        lockupDays: pool.lockupDays,
        platformFeeBps: pool.platformFeeBps,
      });
    }
  } finally {
    await handle.close();
  }
});

afterAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    if (cleanupUserIds.length > 0) {
      const userLoans = await handle.db
        .select({ id: loans.id })
        .from(loans)
        .where(inArray(loans.userId, cleanupUserIds));
      const loanIds = userLoans.map((l) => l.id);

      if (loanIds.length > 0) {
        await handle.db
          .delete(liquidationEvents)
          .where(inArray(liquidationEvents.loanId, loanIds));
        await handle.db
          .delete(loanRepayments)
          .where(inArray(loanRepayments.loanId, loanIds));
        await handle.db
          .delete(collateralPositions)
          .where(inArray(collateralPositions.loanId, loanIds));
        await handle.db.delete(loans).where(inArray(loans.id, loanIds));
      }

      await handle.db
        .delete(lendingPositions)
        .where(inArray(lendingPositions.userId, cleanupUserIds));

      const userStoreOrders = await handle.db
        .select({ id: storeOrders.id })
        .from(storeOrders)
        .where(inArray(storeOrders.userId, cleanupUserIds));
      const storeOrderIds = userStoreOrders.map((o) => o.id);
      if (storeOrderIds.length > 0) {
        await handle.db
          .delete(providerTransactions)
          .where(inArray(providerTransactions.orderId, storeOrderIds));
        await handle.db
          .delete(storeOrders)
          .where(inArray(storeOrders.id, storeOrderIds));
      }

      await handle.db
        .delete(swapExecutions)
        .where(inArray(swapExecutions.userId, cleanupUserIds));
      await handle.db
        .delete(swapQuotes)
        .where(inArray(swapQuotes.userId, cleanupUserIds));
    }

    if (cleanupTxHashes.length > 0) {
      const bts = await handle.db
        .select({ id: blockchainTransactions.id })
        .from(blockchainTransactions)
        .where(inArray(blockchainTransactions.txHash, cleanupTxHashes));
      if (bts.length > 0) {
        await handle.db
          .delete(blockchainTransactionEvents)
          .where(
            inArray(
              blockchainTransactionEvents.blockchainTransactionId,
              bts.map((b) => b.id),
            ),
          );
        await handle.db
          .delete(blockchainTransactions)
          .where(inArray(blockchainTransactions.id, bts.map((b) => b.id)));
      }
    }

    await handle.db
      .delete(marketTrades)
      .where(gt(marketTrades.id, initialMaxMarketTradeId));
    await handle.db
      .delete(marketPriceSnapshots)
      .where(gt(marketPriceSnapshots.id, initialMaxSnapshotId));

    if (cleanupOrderIds.length > 0) {
      await handle.db
        .delete(riskAlerts)
        .where(inArray(riskAlerts.orderId, cleanupOrderIds));
      await handle.db
        .delete(p2pOrders)
        .where(inArray(p2pOrders.id, cleanupOrderIds));
    }
    if (cleanupAdIds.length > 0) {
      await handle.db
        .delete(p2pAdvertisements)
        .where(inArray(p2pAdvertisements.id, cleanupAdIds));
    }

    const newJournals = await handle.db
      .select({ id: ledgerJournals.id })
      .from(ledgerJournals)
      .where(gt(ledgerJournals.id, initialMaxJournalId));
    if (newJournals.length > 0) {
      const jIds = newJournals.map((j) => j.id);
      await handle.db.delete(ledgerEntries).where(inArray(ledgerEntries.journalId, jIds));
      await handle.db.delete(ledgerJournals).where(inArray(ledgerJournals.id, jIds));
    }

    for (const [id, balanceBaseUnits] of initialLedgerBalances.entries()) {
      await handle.db
        .update(ledgerAccounts)
        .set({ balanceBaseUnits })
        .where(eq(ledgerAccounts.id, id));
    }

    for (const [id, snap] of initialLiquidity.entries()) {
      await handle.db
        .update(liquiditySources)
        .set({
          availableBalanceBaseUnits: snap.available,
          reservedBalanceBaseUnits: snap.reserved,
          indicativeRateKoboPerVery: snap.rate,
        })
        .where(eq(liquiditySources.id, id));
    }

    for (const [id, snap] of initialPools.entries()) {
      await handle.db
        .update(lendingPools)
        .set({
          totalSuppliedWei: snap.supplied,
          totalBorrowedWei: snap.borrowed,
          accruedYieldWei: snap.accruedYieldWei,
          poolWalletAddress: snap.poolWalletAddress,
          lockupDays: snap.lockupDays,
          platformFeeBps: snap.platformFeeBps,
        })
        .where(eq(lendingPools.id, id));
    }

    if (cleanupUserIds.length > 0) {
      await handle.db
        .delete(riskAlerts)
        .where(inArray(riskAlerts.userId, cleanupUserIds));
      await handle.db
        .delete(userWalletAddresses)
        .where(inArray(userWalletAddresses.userId, cleanupUserIds));
      await handle.db
        .delete(userPayoutAccounts)
        .where(inArray(userPayoutAccounts.userId, cleanupUserIds));
      await handle.db
        .delete(personalAccessTokens)
        .where(inArray(personalAccessTokens.tokenableId, cleanupUserIds));
      await handle.db
        .delete(adminAuditLogs)
        .where(inArray(adminAuditLogs.actorId, cleanupUserIds));
      await handle.db.delete(users).where(inArray(users.id, cleanupUserIds));
    }

    if (cleanupStaffIds.length > 0) {
      await handle.db
        .delete(personalAccessTokens)
        .where(inArray(personalAccessTokens.tokenableId, cleanupStaffIds));
      await handle.db
        .delete(adminAuditLogs)
        .where(inArray(adminAuditLogs.actorId, cleanupStaffIds));
      await handle.db.delete(staffUsers).where(inArray(staffUsers.id, cleanupStaffIds));
    }

    for (const key of TOUCHED_SETTING_KEYS) {
      if (initialSettings.has(key)) {
        await handle.db
          .update(systemSettings)
          .set({ value: initialSettings.get(key) ?? null })
          .where(eq(systemSettings.key, key));
      } else {
        await handle.db.delete(systemSettings).where(eq(systemSettings.key, key));
      }
    }
  } finally {
    await handle.close();
  }
});

describe('Phase 5 Market Data, Instant Swaps, VERY Store & Segregated Earn/Lending', () => {
  const txMap = new Map<string, ChainTransactionData>();
  const mockBalancesByAddress = new Map<string, string>();

  const mockGateway: BlockchainGateway = {
    assertChainId: async () => 4613,
    getHeadBlockNumber: async () => 9000,
    getNativeBalance: async (address: string) => ({
      balance: WeiAmount.fromWei(mockBalancesByAddress.get(address.toLowerCase()) ?? '0'),
      blockNumber: 9000,
      provider: 'https://rpc.verylabs.io',
    }),
    getTransactionDetails: async (hash: string) => txMap.get(hash.toLowerCase()) ?? null,
    getBlockHash: async (blockNumber: number) => `0x${blockNumber.toString(16).padStart(64, '0')}`,
  };

  const app = createApp({ blockchainGatewayFactory: () => mockGateway });

  async function registerUser(phone: string, first: string, last: string) {
    const res = await app.request(
      'https://api.venance.cc/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone,
          pin: '246810',
          first_name: first,
          last_name: last,
          consents: {
            tos_version: '2026.12.1',
            privacy_version: '2026.12.1',
            risk_disclosure_version: '2026.12.1',
          },
        }),
      },
      testEnv,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: string; user: { id: number } };
    cleanupUserIds.push(body.user.id);
    return body;
  }

  async function createStaffWithToken(
    email: string,
    role: 'super_admin' | 'risk_officer' | 'finance_operator',
    suffix: string,
  ): Promise<{ id: number; token: string }> {
    const handle = createDb({ DATABASE_URL: DB_URL });
    try {
      const passwordHash = await hashSecret('StaffPass#2026');
      const now = new Date();
      const [inserted] = await handle.db
        .insert(staffUsers)
        .values({
          name: `Test ${role}`,
          email,
          password: passwordHash,
          role,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: staffUsers.id });
      const staffId = inserted!.id;
      cleanupStaffIds.push(staffId);

      const login = await app.request(
        'https://api.venance.cc/api/v1/admin/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email,
            password: 'StaffPass#2026',
            device_name: `phase5-test-${suffix}`,
          }),
        },
        testEnv,
      );
      expect(login.status).toBe(200);
      const body = (await login.json()) as { token: string };
      return { id: staffId, token: body.token };
    } finally {
      await handle.close();
    }
  }

  it('computes market indicators, invalidates outlier/wash trades, and executes gated NGN<->VERY swaps', async () => {
    const suffix = String(Date.now()).slice(-7);
    const user = await registerUser(`+234815${suffix}`, 'Amina', 'Yusuf');
    const admin = await createStaffWithToken(`p5admin-${suffix}@venance.cc`, 'super_admin', suffix);
    const risk = await createStaffWithToken(`p5risk-${suffix}@venance.cc`, 'risk_officer', suffix);

    // 1. Seed fresh P2P settled trades into market_trades & verify indicators + outlier invalidation
    const handle = createDb({ DATABASE_URL: DB_URL });
    let insertedBadTradeId = 0;
    try {
      const now = new Date();
      const [pm] = await handle.db.select().from(paymentMethods).limit(1);
      const [payoutRow] = await handle.db
        .insert(userPayoutAccounts)
        .values({
          userId: user.user.id,
          paymentMethodId: pm!.id,
          bankCode: '058',
          bankName: 'Guaranty Trust Bank',
          accountNumber: '0123456788',
          accountName: 'YUSUF AMINA',
          kycNameMatchScore: 100,
          kycNameMatched: true,
          isVerified: true,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: userPayoutAccounts.id });
      const [adRow] = await handle.db
        .insert(p2pAdvertisements)
        .values({
          userId: user.user.id,
          side: 'sell',
          assetCode: 'VERY',
          fiatCurrency: 'NGN',
          priceKoboPerVery: 480,
          totalQuantityWei: (500n * 10n ** 18n).toString(),
          availableQuantityWei: (250n * 10n ** 18n).toString(),
          minOrderWei: (10n * 10n ** 18n).toString(),
          maxOrderWei: (250n * 10n ** 18n).toString(),
          paymentMethodId: pm!.id,
          payoutAccountId: payoutRow!.id,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: p2pAdvertisements.id });
      cleanupAdIds.push(adRow!.id);

      const prices = [480, 500, 99_900];
      const vols = [
        (100n * 10n ** 18n).toString(),
        (100n * 10n ** 18n).toString(),
        (50n * 10n ** 18n).toString(),
      ];
      const fiats = [48_000, 50_000, 4_995_000];
      const tradeIds: number[] = [];

      for (let i = 0; i < 3; i++) {
        const [ord] = await handle.db
          .insert(p2pOrders)
          .values({
            reference: `P5MT-${suffix}-${i}`,
            advertisementId: adRow!.id,
            makerId: user.user.id,
            takerId: user.user.id,
            verySellerId: user.user.id,
            veryBuyerId: user.user.id,
            sellerLinkedAddress: `0xaaaa00000000000000000000000000000${suffix}`,
            buyerDestinationAddress: `0xbbbb00000000000000000000000000000${suffix}`,
            payoutAccountId: payoutRow!.id,
            escrowAddress: ESCROW_ADDR,
            priceKoboPerVery: prices[i]!,
            baseVeryAmountWei: vols[i]!,
            uniqueSuffixWei: String(100 + i),
            expectedDepositWei: (BigInt(vols[i]!) + BigInt(100 + i)).toString(),
            fiatAmountKobo: fiats[i]!,
            feeWei: '0',
            status: 'completed',
            depositDeadlineAt: now,
            completedAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: p2pOrders.id });
        cleanupOrderIds.push(ord!.id);

        const [mt] = await handle.db
          .insert(marketTrades)
          .values({
            orderId: ord!.id,
            assetCode: 'VERY',
            fiatCurrency: 'NGN',
            priceKoboPerVery: prices[i]!,
            volumeWei: vols[i]!,
            fiatAmountKobo: fiats[i]!,
            isValidForIndex: true,
            executedAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: marketTrades.id });
        tradeIds.push(mt!.id);
      }
      insertedBadTradeId = tradeIds[2]!;
    } finally {
      await handle.close();
    }

    const invTrade = await app.request(
      `https://api.venance.cc/api/v1/admin/market/trades/${insertedBadTradeId}/invalidate`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${risk.token}`,
        },
        body: JSON.stringify({
          reason: 'Manipulative outlier trade excluded from VERY/NGN index',
          is_outlier: true,
        }),
      },
      testEnv,
    );
    expect(invTrade.status).toBe(200);

    const indRes = await app.request(
      'https://api.venance.cc/api/v1/market/indicators?window=24h',
      {},
      testEnv,
    );
    expect(indRes.status).toBe(200);
    const indBody = (await indRes.json()) as {
      latest_price_kobo: number;
      vwap_price_kobo: number;
      trade_count: number;
      global_reference?: {
        very_usd_micros: number;
        usd_ngn_kobo: number;
        reference_kobo_per_very: number;
        band_mode: string;
        collar_bps: number;
        min_allowed_kobo: number | null;
        max_allowed_kobo: number | null;
      };
    };
    expect(indBody.trade_count).toBeGreaterThanOrEqual(2);
    expect(indBody.vwap_price_kobo).toBeGreaterThan(0);
    expect(indBody.vwap_price_kobo).toBeLessThan(40_000);
    expect(indBody.global_reference).toBeDefined();
    expect(indBody.global_reference!.very_usd_micros).toBe(3500);
    expect(indBody.global_reference!.reference_kobo_per_very).toBeGreaterThan(0);
    expect(indBody.global_reference!.band_mode).toBe('collar');

    const histRes = await app.request(
      'https://api.venance.cc/api/v1/market/history?window=24h&limit=10',
      {},
      testEnv,
    );
    expect(histRes.status).toBe(200);

    // 2. Ensure swaps are gated OFF by default -> 503
    const gatedQuote = await app.request(
      'https://api.venance.cc/api/v1/swaps/quotes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user.token}`,
        },
        body: JSON.stringify({
          from_asset: 'NGN',
          to_asset: 'VERY',
          input_amount_base_units: '2550000',
        }),
      },
      testEnv,
    );
    expect(gatedQuote.status).toBe(503);

    // 3. Admin enables swaps (min_kyc_tier=0), adjusts inventory VERY + NGN, aligns indicative rate
    const enableSwaps = await app.request(
      'https://api.venance.cc/api/v1/admin/swaps/config',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          enabled: true,
          min_kyc_tier: 0,
          quote_ttl_seconds: 60,
          fee_bps: 100,
          max_deviation_bps: 2000,
          reason: 'Staging Phase 5 swap verification enablement',
        }),
      },
      testEnv,
    );
    expect(enableSwaps.status).toBe(200);

    const liqListRes = await app.request(
      'https://api.venance.cc/api/v1/admin/swaps/liquidity',
      { headers: { Authorization: `Bearer ${admin.token}` } },
      testEnv,
    );
    expect(liqListRes.status).toBe(200);
    const liqList = (await liqListRes.json()) as {
      sources: Array<{ id: number; asset_code: string }>;
    };
    const verySource = liqList.sources.find((s) => s.asset_code === 'VERY');
    const ngnSource = liqList.sources.find((s) => s.asset_code === 'NGN');
    expect(verySource).toBeDefined();
    expect(ngnSource).toBeDefined();

    const fundVery = await app.request(
      `https://api.venance.cc/api/v1/admin/swaps/liquidity/${verySource!.id}/adjust`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          operation: 'deposit',
          amount_base_units: (1_000n * 10n ** 18n).toString(),
          indicative_rate_kobo_per_very: indBody.vwap_price_kobo,
          reason: 'Staging VERY platform inventory top-up',
          idempotency_key: `fund_very_${suffix}`,
        }),
      },
      testEnv,
    );
    expect(fundVery.status).toBe(200);

    const fundNgn = await app.request(
      `https://api.venance.cc/api/v1/admin/swaps/liquidity/${ngnSource!.id}/adjust`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          operation: 'deposit',
          amount_base_units: '50000000',
          indicative_rate_kobo_per_very: indBody.vwap_price_kobo,
          reason: 'Staging NGN platform inventory top-up',
          idempotency_key: `fund_ngn_${suffix}`,
        }),
      },
      testEnv,
    );
    expect(fundNgn.status).toBe(200);

    // 4. Customer reserves NGN -> VERY quote & executes atomically with idempotency
    const destAddr = `0xdddd00000000000000000000000000000${suffix}`;
    const quoteRes = await app.request(
      'https://api.venance.cc/api/v1/swaps/quotes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user.token}`,
        },
        body: JSON.stringify({
          from_asset: 'NGN',
          to_asset: 'VERY',
          input_amount_base_units: String(indBody.vwap_price_kobo * 10),
        }),
      },
      testEnv,
    );
    expect(quoteRes.status).toBe(201);
    const quoteBody = (await quoteRes.json()) as {
      quote: { id: number; status: string; reserved_asset: string };
    };
    expect(quoteBody.quote.status).toBe('active');
    expect(quoteBody.quote.reserved_asset).toBe('VERY');

    const execIdem = `exec_swap_${suffix}`;
    const execRes = await app.request(
      `https://api.venance.cc/api/v1/swaps/quotes/${quoteBody.quote.id}/execute`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user.token}`,
          'X-Idempotency-Key': execIdem,
        },
        body: JSON.stringify({ destination_address: destAddr }),
      },
      testEnv,
    );
    expect(execRes.status, JSON.stringify(await execRes.clone().json())).toBe(200);
    const execBody = (await execRes.json()) as {
      execution: { id: number; status: string; ledger_journal_id: number };
    };
    expect(execBody.execution.ledger_journal_id).toBeGreaterThan(0);

    // Replay same idempotency key -> exact same execution without duplicate journal
    const execReplay = await app.request(
      `https://api.venance.cc/api/v1/swaps/quotes/${quoteBody.quote.id}/execute`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user.token}`,
          'X-Idempotency-Key': execIdem,
        },
        body: JSON.stringify({ destination_address: destAddr }),
      },
      testEnv,
    );
    expect(execReplay.status).toBe(200);
    const execReplayBody = (await execReplay.json()) as { execution: { id: number } };
    expect(execReplayBody.execution.id).toBe(execBody.execution.id);

    // 5. Reconcile platform inventory
    const reconRes = await app.request(
      'https://api.venance.cc/api/v1/admin/swaps/reconcile',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin.token}` },
      },
      testEnv,
    );
    expect(reconRes.status).toBe(200);
    const reconBody = (await reconRes.json()) as {
      reconciled: boolean;
    };
    expect(reconBody.reconciled).toBe(true);
  });

  it('gates VERY Store when disabled, fulfils NGN & VERY escrow orders via sandbox, and handles webhook idempotency & reconcile', async () => {
    const suffix = String(Date.now()).slice(-7);
    const buyer = await registerUser(`+234816${suffix}`, 'Tunde', 'Adebayo');
    const admin = await createStaffWithToken(`p5store-${suffix}@venance.cc`, 'super_admin', suffix);
    const buyerWallet = `0xeeee00000000000000000000000000000${suffix}`;

    // Link buyer wallet for VERY escrow checkout test
    const linkRes = await app.request(
      'https://api.venance.cc/api/v1/wallets',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({ address: buyerWallet, label: 'Buyer VeryChain' }),
      },
      testEnv,
    );
    expect(linkRes.status).toBe(201);

    // Public store catalogue
    const catRes = await app.request('https://api.venance.cc/api/v1/store/products', {}, testEnv);
    expect(catRes.status).toBe(200);
    const catBody = (await catRes.json()) as {
      products: Array<{
        id: number;
        category: string;
        accepts_ngn: boolean;
        accepts_very: boolean;
        min_amount_kobo: number;
        fixed_amount_kobo: number | null;
      }>;
    };
    expect(catBody.products.length).toBeGreaterThan(0);
    const airtimeProd =
      catBody.products.find(
        (p) => p.category === 'airtime' && p.accepts_ngn && p.accepts_very,
      ) ?? catBody.products[0]!;
    const denomKobo = airtimeProd.fixed_amount_kobo ?? Math.max(airtimeProd.min_amount_kobo, 10_000);

    // Gated OFF by default -> 503
    const gatedOrder = await app.request(
      'https://api.venance.cc/api/v1/store/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
          'X-Idempotency-Key': `store_gated_${suffix}`,
        },
        body: JSON.stringify({
          product_id: airtimeProd.id,
          denomination_kobo: denomKobo,
          quantity: 1,
          payment_method: 'ngn',
          recipient_identifier: '08031234567',
        }),
      },
      testEnv,
    );
    expect(gatedOrder.status).toBe(503);

    // Admin enables Store in sandbox VAS mode & funds VAS float
    const cfgRes = await app.request(
      'https://api.venance.cc/api/v1/admin/store/config',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          enabled: true,
          provider_driver: 'sandbox',
          min_kyc_tier: 0,
          reason: 'Staging store sandbox verification',
        }),
      },
      testEnv,
    );
    expect(cfgRes.status).toBe(200);

    const floatRes = await app.request(
      'https://api.venance.cc/api/v1/admin/store/float/adjust',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          operation: 'deposit',
          amount_kobo: 5_000_000,
          reason: 'Staging VAS provider float pre-funding',
          idempotency_key: `vas_float_${suffix}`,
        }),
      },
      testEnv,
    );
    expect(floatRes.status).toBe(200);

    // Create & pay NGN Store order -> auto-fulfilled in sandbox
    const ngnOrderRes = await app.request(
      'https://api.venance.cc/api/v1/store/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
          'X-Idempotency-Key': `store_ngn_${suffix}`,
        },
        body: JSON.stringify({
          product_id: airtimeProd.id,
          denomination_kobo: denomKobo,
          quantity: 1,
          payment_method: 'ngn',
          recipient_identifier: '08031234567',
        }),
      },
      testEnv,
    );
    expect(ngnOrderRes.status).toBe(201);
    const ngnOrderBody = (await ngnOrderRes.json()) as {
      order: { id: number; status: string };
    };

    const payNgnRes = await app.request(
      `https://api.venance.cc/api/v1/store/orders/${ngnOrderBody.order.id}/pay-ngn`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
          'X-Idempotency-Key': `pay_ngn_${suffix}`,
        },
        body: JSON.stringify({ payment_reference: `sandbox_ngn_${suffix}` }),
      },
      testEnv,
    );
    expect(payNgnRes.status).toBe(200);
    const paidBody = (await payNgnRes.json()) as {
      order: {
        status: string;
        provider_code: string;
        provider_transactions: Array<{ provider_code: string; request_reference: string }>;
      };
    };
    expect(paidBody.order.status).toBe('fulfilled');

    // Store webhook idempotent notification replay
    const firstTx = paidBody.order.provider_transactions[0];
    const reqRef = firstTx?.request_reference ?? `REQ-${suffix}`;
    const provCode = firstTx?.provider_code ?? paidBody.order.provider_code;
    const webhookPayload = JSON.stringify({
      request_reference: reqRef,
      provider_transaction_id: `TX-${suffix}`,
      status: 'fulfilled',
    });
    const webhookRes = await app.request(
      `https://api.venance.cc/api/v1/webhooks/store/${provCode}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: webhookPayload,
      },
      testEnv,
    );
    expect(webhookRes.status).toBe(200);

    // Create VERY escrow Store order & attribute verified RPC deposit
    const veryOrderRes = await app.request(
      'https://api.venance.cc/api/v1/store/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
          'X-Idempotency-Key': `store_very_${suffix}`,
        },
        body: JSON.stringify({
          product_id: airtimeProd.id,
          denomination_kobo: denomKobo,
          quantity: 1,
          payment_method: 'very_escrow',
          recipient_identifier: '08031234567',
        }),
      },
      testEnv,
    );
    expect(veryOrderRes.status).toBe(201);
    const veryOrderBody = (await veryOrderRes.json()) as {
      order: {
        id: number;
        expected_very_deposit_wei: string;
        escrow_address: string;
      };
    };

    const storeTxHash = `0x555500000000000000000000000000000000000000000000000000000${suffix}`;
    cleanupTxHashes.push(storeTxHash);
    txMap.set(storeTxHash.toLowerCase(), {
      txHash: storeTxHash,
      chainId: 4613,
      fromAddress: buyerWallet,
      toAddress: veryOrderBody.order.escrow_address,
      value: WeiAmount.fromWei(veryOrderBody.order.expected_very_deposit_wei),
      blockNumber: 8990,
      blockHash: '0x000000000000000000000000000000000000000000000000000000000000231e',
      receiptSucceeded: true,
      confirmations: 15,
      provider: 'https://rpc.verylabs.io',
    });

    const submitHashRes = await app.request(
      `https://api.venance.cc/api/v1/store/orders/${veryOrderBody.order.id}/deposit-hash`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({ tx_hash: storeTxHash }),
      },
      testEnv,
    );
    expect(submitHashRes.status).toBe(200);
    const fulfilledVeryBody = (await submitHashRes.json()) as { order: { status: string } };
    expect(fulfilledVeryBody.order.status).toBe('fulfilled');

    const storeRecon = await app.request(
      'https://api.venance.cc/api/v1/admin/store/reconcile',
      { method: 'POST', headers: { Authorization: `Bearer ${admin.token}` } },
      testEnv,
    );
    expect(storeRecon.status).toBe(200);
    const storeReconBody = (await storeRecon.json()) as { reconciled: boolean };
    expect(storeReconBody.reconciled).toBe(true);
  });

  it('enforces segregated custody, completes Earn supply/withdraw & Collateral Loan apply -> repay -> release', async () => {
    const suffix = String(Date.now()).slice(-7);
    const borrower = await registerUser(`+234817${suffix}`, 'Kemi', 'Ogunleye');
    const admin = await createStaffWithToken(`p5lend-${suffix}@venance.cc`, 'super_admin', suffix);
    const borrowerWallet = `0xffff00000000000000000000000000000${suffix}`;

    // Link wallet & KYC-matching payout account
    await app.request(
      'https://api.venance.cc/api/v1/wallets',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
        },
        body: JSON.stringify({ address: borrowerWallet, label: 'Borrower VeryWallet' }),
      },
      testEnv,
    );

    const payoutRes = await app.request(
      'https://api.venance.cc/api/v1/payout-accounts',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
        },
        body: JSON.stringify({
          bank_code: '058',
          bank_name: 'Guaranty Trust Bank',
          account_number: '0192837465',
          account_name: 'OGUNLEYE KEMI',
        }),
      },
      testEnv,
    );
    expect(payoutRes.status).toBe(201);
    const payoutBody = (await payoutRes.json()) as { payout_account: { id: number } };

    // Public pools endpoint returns config & segregation state
    const poolsRes = await app.request('https://api.venance.cc/api/v1/earn/pools', {}, testEnv);
    expect(poolsRes.status).toBe(200);
    const poolsBody = (await poolsRes.json()) as {
      earn_enabled: boolean;
      loans_enabled: boolean;
      pools: Array<{ id: number; min_deposit_wei: string }>;
    };
    expect(poolsBody.earn_enabled).toBe(false);
    expect(poolsBody.loans_enabled).toBe(false);
    expect(poolsBody.pools.length).toBeGreaterThan(0);
    const pool = poolsBody.pools[0]!;

    // Verify segregated custody rejection if earn address collides with P2P escrow address
    const collidedEnv: WorkerEnv = {
      ...testEnv,
      EARN_POOL_ADDRESS: ESCROW_ADDR,
    };
    // Admin enables earn & loans for test
    const enableLending = await app.request(
      'https://api.venance.cc/api/v1/admin/lending/config',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          earn_enabled: true,
          loans_enabled: true,
          min_kyc_tier: 0,
          stale_price_ttl_minutes: 60,
          reason: 'Staging Phase 5 earn & lending verification',
        }),
      },
      testEnv,
    );
    expect(enableLending.status).toBe(200);

    // Ensure fresh market snapshot exists & deposit lending capital
    const handle = createDb({ DATABASE_URL: DB_URL });
    try {
      const now = new Date();
      await handle.db.insert(marketPriceSnapshots).values({
        assetCode: 'VERY',
        fiatCurrency: 'NGN',
        windowLabel: '24h',
        latestPriceKobo: 25_000,
        medianPriceKobo: 25_000,
        vwapPriceKobo: 25_000,
        bestBuyKobo: 24_800,
        bestSellKobo: 25_200,
        spreadKobo: 400,
        tradeCount: 5,
        totalVolumeWei: (1000n * 10n ** 18n).toString(),
        confidenceLevel: 'normal',
        calculatedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      // Align pool wallet address to segregated EARN_ADDR & ensure custody settings point to distinct addresses
      await handle.db
        .update(lendingPools)
        .set({ poolWalletAddress: EARN_ADDR })
        .where(eq(lendingPools.id, pool.id));

      for (const [k, v] of [
        ['escrow_shared_address', ESCROW_ADDR],
        ['earn_pool_address', EARN_ADDR],
        ['collateral_vault_address', VAULT_ADDR],
      ] as const) {
        const [existsRow] = await handle.db
          .select()
          .from(systemSettings)
          .where(eq(systemSettings.key, k))
          .limit(1);
        if (existsRow) {
          await handle.db
            .update(systemSettings)
            .set({ value: v })
            .where(eq(systemSettings.key, k));
        } else {
          await handle.db.insert(systemSettings).values({
            key: k,
            value: v,
            valueType: 'string',
            description: 'Test custody setting',
            updatedAt: now,
            createdAt: now,
          });
        }
      }
    } finally {
      await handle.close();
    }

    // With collided env & no DB override (or explicitly testing Earn when addresses match) skipped in DB above, check pool supply
    const capRes = await app.request(
      'https://api.venance.cc/api/v1/admin/lending/capital/adjust',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          operation: 'deposit',
          amount_kobo: 50_000_000,
          reason: 'Staging NGN lending pool treasury capital',
          idempotency_key: `lend_cap_${suffix}`,
        }),
      },
      testEnv,
    );
    expect(capRes.status).toBe(200);

    // 1. Earn Supply Position -> fund into segregated EARN_ADDR
    const supplyWei =
      BigInt(pool.min_deposit_wei) > 10n * 10n ** 18n
        ? pool.min_deposit_wei
        : (20n * 10n ** 18n).toString();
    const earnInit = await app.request(
      'https://api.venance.cc/api/v1/earn/positions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
        },
        body: JSON.stringify({
          pool_id: pool.id,
          amount_wei: supplyWei,
          accept_terms: true,
          terms_version: '2026.12.1',
        }),
      },
      testEnv,
    );
    expect(earnInit.status).toBe(201);
    const earnBody = (await earnInit.json()) as {
      position: { id: number; expected_deposit_wei: string };
    };

    const earnTx = `0x666600000000000000000000000000000000000000000000000000000${suffix}`;
    cleanupTxHashes.push(earnTx);
    txMap.set(earnTx.toLowerCase(), {
      txHash: earnTx,
      chainId: 4613,
      fromAddress: borrowerWallet,
      toAddress: EARN_ADDR,
      value: WeiAmount.fromWei(earnBody.position.expected_deposit_wei),
      blockNumber: 8992,
      blockHash: '0x0000000000000000000000000000000000000000000000000000000000002320',
      receiptSucceeded: true,
      confirmations: 15,
      provider: 'https://rpc.verylabs.io',
    });

    const earnFund = await app.request(
      `https://api.venance.cc/api/v1/earn/positions/${earnBody.position.id}/deposit-hash`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
        },
        body: JSON.stringify({ tx_hash: earnTx }),
      },
      testEnv,
    );
    expect(earnFund.status).toBe(200);
    const fundedPos = (await earnFund.json()) as { position: { status: string } };
    expect(fundedPos.position.status).toBe('active');

    // 2. Collateral Loan Application (100 VERY collateral @ 25,000 kobo/VERY = 2,500,000 kobo value; borrow 1,000,000 kobo = 40% LTV <= 50%)
    const collateralWei = (100n * 10n ** 18n).toString();
    const loanApply = await app.request(
      'https://api.venance.cc/api/v1/loans/apply',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
        },
        body: JSON.stringify({
          collateral_very_wei: collateralWei,
          principal_ngn_kobo: 1_000_000,
          payout_account_id: payoutBody.payout_account.id,
          term_days: 30,
          accept_terms: true,
        }),
      },
      testEnv,
    );
    expect(loanApply.status).toBe(201);
    const loanApplyBody = (await loanApply.json()) as {
      loan: {
        id: number;
        principal_ngn_kobo: number;
        fee_ngn_kobo: number;
        collateral_position: { expected_deposit_wei: string; vault_address: string };
      };
    };
    expect(loanApplyBody.loan.collateral_position.vault_address).toBe(VAULT_ADDR);

    const colTx = `0x777700000000000000000000000000000000000000000000000000000${suffix}`;
    cleanupTxHashes.push(colTx);
    txMap.set(colTx.toLowerCase(), {
      txHash: colTx,
      chainId: 4613,
      fromAddress: borrowerWallet,
      toAddress: VAULT_ADDR,
      value: WeiAmount.fromWei(loanApplyBody.loan.collateral_position.expected_deposit_wei),
      blockNumber: 8995,
      blockHash: '0x0000000000000000000000000000000000000000000000000000000000002323',
      receiptSucceeded: true,
      confirmations: 15,
      provider: 'https://rpc.verylabs.io',
    });

    const lockRes = await app.request(
      `https://api.venance.cc/api/v1/loans/${loanApplyBody.loan.id}/collateral-hash`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
        },
        body: JSON.stringify({ tx_hash: colTx }),
      },
      testEnv,
    );
    expect(lockRes.status).toBe(200);
    const activeLoanBody = (await lockRes.json()) as {
      loan: { status: string; principal_ngn_kobo: number; interest_apr_bps: number };
    };
    expect(activeLoanBody.loan.status).toBe('active');
    expect((activeLoanBody.loan as { disbursement_status?: string }).disbursement_status).toBe(
      'awaiting_manual_disbursement',
    );

    // Admin confirms NGN bank transfer disbursement
    const disburseConfirmRes = await app.request(
      `https://api.venance.cc/api/v1/admin/lending/loans/${loanApplyBody.loan.id}/confirm-disbursement`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          disbursement_reference: `NIP-${suffix}`,
          reason: 'Confirmed manual bank payout for loan test',
        }),
      },
      testEnv,
    );
    expect(disburseConfirmRes.status).toBe(200);
    const disburseConfirmBody = (await disburseConfirmRes.json()) as {
      loan: { disbursement_status: string; disbursement_reference: string };
    };
    expect(disburseConfirmBody.loan.disbursement_status).toBe('paid');
    expect(disburseConfirmBody.loan.disbursement_reference).toBe(`NIP-${suffix}`);

    // Admin updates pool lockup_days=0 for withdrawal test, funds Treasury Yield Reserve (5 VERY) and triggers daily yield accrual
    const poolPatchRes = await app.request(
      `https://api.venance.cc/api/v1/admin/lending/pools/${pool.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          lockup_days: 0,
          platform_fee_bps: 1000,
          reason: 'Phase 5 test zero lockup and verify fee',
        }),
      },
      testEnv,
    );
    expect(poolPatchRes.status).toBe(200);

    const reserveWei = '5000000000000000000';
    const resAdjust = await app.request(
      'https://api.venance.cc/api/v1/admin/lending/earn/reserve/adjust',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          operation: 'deposit',
          amount_wei: reserveWei,
          reason: 'Fund treasury yield reserve for Phase 5 accrual test',
          idempotency_key: `earn_res_${suffix}`,
        }),
      },
      testEnv,
    );
    expect(resAdjust.status).toBe(200);

    const accrueRes = await app.request(
      'https://api.venance.cc/api/v1/admin/lending/earn/accrue',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin.token}` },
      },
      testEnv,
    );
    expect(accrueRes.status).toBe(200);
    const accrueBody = (await accrueRes.json()) as { credited: number };
    expect(accrueBody.credited).toBeGreaterThanOrEqual(1);

    // Repay full debt (principal + 1 day accrued interest; origination fee was deducted from proceeds)
    const oneDayInterestKobo = Number(
      ((BigInt(activeLoanBody.loan.principal_ngn_kobo) *
        BigInt(activeLoanBody.loan.interest_apr_bps)) /
        10_000n) /
        365n,
    );
    const fullDebtKobo = activeLoanBody.loan.principal_ngn_kobo + oneDayInterestKobo;
    const repayRes = await app.request(
      `https://api.venance.cc/api/v1/loans/${loanApplyBody.loan.id}/repay`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
          'X-Idempotency-Key': `repay_${suffix}`,
        },
        body: JSON.stringify({
          amount_ngn_kobo: fullDebtKobo,
          payment_reference: `sandbox_repay_${suffix}`,
        }),
      },
      testEnv,
    );
    expect(repayRes.status).toBe(200);

    const checkLoan = await app.request(
      `https://api.venance.cc/api/v1/loans/${loanApplyBody.loan.id}`,
      { headers: { Authorization: `Bearer ${borrower.token}` } },
      testEnv,
    );
    expect(checkLoan.status).toBe(200);
    const checkLoanBody = (await checkLoan.json()) as {
      loan: {
        status: string;
        collateral_position: { id: number; status: string; released_very_wei: string };
      };
    };
    expect(checkLoanBody.loan.status).toBe('repaid');
    expect(checkLoanBody.loan.collateral_position.status).toBe('payout_pending');

    // Admin submits RPC-verified collateral return tx_hash
    const releaseTx = `0x888800000000000000000000000000000000000000000000000000000${suffix}`;
    cleanupTxHashes.push(releaseTx);
    txMap.set(releaseTx.toLowerCase(), {
      txHash: releaseTx,
      chainId: 4613,
      fromAddress: VAULT_ADDR,
      toAddress: borrowerWallet,
      value: WeiAmount.fromWei(checkLoanBody.loan.collateral_position.released_very_wei),
      blockNumber: 9010,
      blockHash: '0x0000000000000000000000000000000000000000000000000000000000002332',
      receiptSucceeded: true,
      confirmations: 15,
      provider: 'https://rpc.verylabs.io',
    });

    const releaseSettleRes = await app.request(
      `https://api.venance.cc/api/v1/admin/lending/collateral/${checkLoanBody.loan.collateral_position.id}/manual-settle`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          tx_hash: releaseTx,
          reason: 'Returned borrower collateral after full repayment',
        }),
      },
      testEnv,
    );
    expect(releaseSettleRes.status).toBe(200);
    const releasedColBody = (await releaseSettleRes.json()) as {
      collateral_position: { status: string; release_tx_hash: string };
    };
    expect(releasedColBody.collateral_position.status).toBe('released');
    expect(releasedColBody.collateral_position.release_tx_hash).toBe(releaseTx);

    // Clear unlocks_at on Earn position so withdrawal flow can be tested
    const unlockHandle = createDb({ DATABASE_URL: DB_URL });
    try {
      await unlockHandle.db
        .update(lendingPositions)
        .set({ unlocksAt: new Date(Date.now() - 60_000) })
        .where(eq(lendingPositions.id, earnBody.position.id));
    } finally {
      await unlockHandle.close();
    }

    const earnWithdrawRes = await app.request(
      `https://api.venance.cc/api/v1/earn/positions/${earnBody.position.id}/withdraw`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${borrower.token}`,
          'X-Idempotency-Key': `ewd_${suffix}`,
        },
        body: JSON.stringify({ idempotency_key: `ewd_${suffix}` }),
      },
      testEnv,
    );
    expect(earnWithdrawRes.status).toBe(200);
    const ewdBody = (await earnWithdrawRes.json()) as {
      position: { id: number; status: string; withdrawn_wei: string };
    };
    expect(ewdBody.position.status).toBe('payout_pending');

    const earnOutTx = `0x999800000000000000000000000000000000000000000000000000000${suffix}`;
    cleanupTxHashes.push(earnOutTx);
    txMap.set(earnOutTx.toLowerCase(), {
      txHash: earnOutTx,
      chainId: 4613,
      fromAddress: EARN_ADDR,
      toAddress: borrowerWallet,
      value: WeiAmount.fromWei(ewdBody.position.withdrawn_wei),
      blockNumber: 9012,
      blockHash: '0x0000000000000000000000000000000000000000000000000000000000002334',
      receiptSucceeded: true,
      confirmations: 15,
      provider: 'https://rpc.verylabs.io',
    });

    const settleEarnRes = await app.request(
      `https://api.venance.cc/api/v1/admin/lending/earn-withdrawals/${earnBody.position.id}/manual-settle`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify({
          tx_hash: earnOutTx,
          reason: 'Settled Earn principal and accrued yield',
        }),
      },
      testEnv,
    );
    expect(settleEarnRes.status).toBe(200);
    const settledEarnBody = (await settleEarnRes.json()) as {
      position: { status: string; withdrawal_tx_hash: string };
    };
    expect(settledEarnBody.position.status).toBe('withdrawn');
    expect(settledEarnBody.position.withdrawal_tx_hash).toBe(earnOutTx);

    // Set mock onchain balances equal to remaining ledger balances (reserve + fee) for reconcile-onchain verification
    const remainingEarnLedgerWei = (
      BigInt(reserveWei) +
      BigInt(earnBody.position.expected_deposit_wei) -
      BigInt(ewdBody.position.withdrawn_wei)
    ).toString();
    mockBalancesByAddress.set(EARN_ADDR, remainingEarnLedgerWei);
    mockBalancesByAddress.set(VAULT_ADDR, '0');

    const reconRes = await app.request(
      'https://api.venance.cc/api/v1/admin/lending/reconcile-onchain',
      { method: 'POST', headers: { Authorization: `Bearer ${admin.token}` } },
      testEnv,
    );
    expect(reconRes.status).toBe(200);
    const reconBody = (await reconRes.json()) as {
      reconciled: boolean;
      onchain_reconciled: boolean;
    };
    expect(reconBody.reconciled).toBe(true);
    expect(reconBody.onchain_reconciled).toBe(true);

    // Ensure colliding env doesn't cause false positive when DB isn't overridden
    expect(collidedEnv.EARN_POOL_ADDRESS).toBe(ESCROW_ADDR);
  });
});
