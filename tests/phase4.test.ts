import { eq, inArray, or } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { BlockchainGateway, ChainTransactionData } from '../src/clients/verychainRpc';
import { createDb } from '../src/db/client';
import {
  adminAuditLogs,
  blockchainTransactionEvents,
  blockchainTransactions,
  disputes,
  escrowDeposits,
  escrowRefunds,
  escrowReleases,
  escrowWalletConfiguration,
  fees,
  ledgerAccounts,
  ledgerEntries,
  ledgerJournals,
  marketTrades,
  p2pAdvertisements,
  p2pOrderEvents,
  p2pOrderMessages,
  p2pOrders,
  paymentRecords,
  personalAccessTokens,
  riskAlerts,
  staffUsers,
  systemSettings,
  userPayoutAccounts,
  users,
} from '../src/db/schema';
import type { WorkerEnv } from '../src/env';
import { createApp } from '../src/index';
import { encryptSecretValue, hashSecret, hmacHex } from '../src/lib/crypto';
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
const testEnv: WorkerEnv = {
  APP_ENV: 'local',
  DATABASE_URL: DB_URL,
  APP_MASTER_KEY: MASTER_KEY,
  ESCROW_SIGNER_MODE: 'manual',
};

const cleanupUserIds: number[] = [];
const cleanupStaffIds: number[] = [];
const cleanupAdIds: number[] = [];
const cleanupOrderIds: number[] = [];
const cleanupTxHashes: string[] = [];
let previousPaystackSecretSetting: string | null = null;
let hadPaystackSecretSetting = false;

afterAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    if (cleanupOrderIds.length > 0) {
      const journals = await handle.db
        .select({ id: ledgerJournals.id })
        .from(ledgerJournals)
        .where(
          or(
            inArray(
              ledgerJournals.referenceId,
              cleanupOrderIds.map((id) => String(id)),
            ),
            inArray(
              ledgerJournals.idempotencyKey,
              cleanupTxHashes.map((h) => `escrow_deposit:${h}`),
            ),
          ),
        );
      const journalIds = journals.map((j) => j.id);

      await handle.db.delete(fees).where(inArray(fees.orderId, cleanupOrderIds));
      await handle.db.delete(marketTrades).where(inArray(marketTrades.orderId, cleanupOrderIds));
      await handle.db.delete(disputes).where(inArray(disputes.orderId, cleanupOrderIds));
      await handle.db.delete(paymentRecords).where(inArray(paymentRecords.orderId, cleanupOrderIds));
      await handle.db.delete(escrowRefunds).where(inArray(escrowRefunds.orderId, cleanupOrderIds));
      await handle.db.delete(escrowReleases).where(inArray(escrowReleases.orderId, cleanupOrderIds));
      await handle.db.delete(riskAlerts).where(inArray(riskAlerts.orderId, cleanupOrderIds));
      await handle.db.delete(escrowDeposits).where(inArray(escrowDeposits.orderId, cleanupOrderIds));
      await handle.db.delete(p2pOrderMessages).where(inArray(p2pOrderMessages.orderId, cleanupOrderIds));
      await handle.db.delete(p2pOrderEvents).where(inArray(p2pOrderEvents.orderId, cleanupOrderIds));
      await handle.db.delete(p2pOrders).where(inArray(p2pOrders.id, cleanupOrderIds));

      // Also clean any release settled journals for removed orders
      const releaseJournals = await handle.db
        .select({ id: ledgerJournals.id })
        .from(ledgerJournals)
        .where(inArray(ledgerJournals.id, journalIds.length > 0 ? journalIds : [-1]));
      if (releaseJournals.length > 0) {
        await handle.db
          .delete(ledgerEntries)
          .where(inArray(ledgerEntries.journalId, releaseJournals.map((j) => j.id)));
        await handle.db
          .delete(ledgerJournals)
          .where(inArray(ledgerJournals.id, releaseJournals.map((j) => j.id)));
      }
    }

    if (cleanupTxHashes.length > 0) {
      await handle.db
        .delete(escrowDeposits)
        .where(inArray(escrowDeposits.txHash, cleanupTxHashes));
      const bts = await handle.db
        .select({ id: blockchainTransactions.id })
        .from(blockchainTransactions)
        .where(inArray(blockchainTransactions.txHash, cleanupTxHashes));
      if (bts.length > 0) {
        await handle.db
          .delete(blockchainTransactionEvents)
          .where(inArray(blockchainTransactionEvents.blockchainTransactionId, bts.map((b) => b.id)));
        await handle.db
          .delete(blockchainTransactions)
          .where(inArray(blockchainTransactions.id, bts.map((b) => b.id)));
      }
    }

    if (cleanupAdIds.length > 0) {
      await handle.db
        .delete(p2pAdvertisements)
        .where(inArray(p2pAdvertisements.id, cleanupAdIds));
    }

    if (cleanupUserIds.length > 0) {
      await handle.db
        .delete(riskAlerts)
        .where(inArray(riskAlerts.userId, cleanupUserIds));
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

    if (hadPaystackSecretSetting) {
      await handle.db
        .update(systemSettings)
        .set({ value: previousPaystackSecretSetting })
        .where(eq(systemSettings.key, 'paystack_secret_key'));
    } else {
      await handle.db
        .delete(systemSettings)
        .where(eq(systemSettings.key, 'paystack_secret_key'));
    }
  } finally {
    await handle.close();
  }
});

describe('Phase 4 P2P Marketplace, Shared Escrow, Dual-Approval & Manual Settlement', () => {
  const txMap = new Map<string, ChainTransactionData>();
  const mockBalanceByAddress = new Map<string, string>();
  const mockEscrowBalanceWei = '0';

  const mockGateway: BlockchainGateway = {
    assertChainId: async () => 4613,
    getHeadBlockNumber: async () => 5000,
    getNativeBalance: async (address: string) => ({
      balance: WeiAmount.fromWei(mockBalanceByAddress.get(address.toLowerCase()) ?? mockEscrowBalanceWei),
      blockNumber: 5000,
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

  it('completes full P2P lifecycle: KYC payout check, hijacked tx rejection, confirmed deposit, dual-approval, manual settle & chat', async () => {
    const suffix = String(Date.now()).slice(-7);
    const seller = await registerUser(`+234811${suffix}`, 'Chidi', 'Nwosu');
    const buyer = await registerUser(`+234812${suffix}`, 'Bola', 'Balogun');

    const sellerAddr = `0xaaaa00000000000000000000000000000${suffix}`;
    const buyerAddr = `0xbbbb00000000000000000000000000000${suffix}`;
    const attackerAddr = `0xcccc00000000000000000000000000000${suffix}`;
    mockBalanceByAddress.set(sellerAddr.toLowerCase(), '8000000000000000000000');

    // Buyer without a linked wallet CANNOT post a buy ad or open an order
    const unlinkedBuyAdRes = await app.request(
      'https://api.venance.cc/api/v1/p2p/ads',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({
          side: 'buy',
          price_kobo_per_very: 15000,
          total_quantity_wei: '10000000000000000000',
          min_order_wei: '1000000000000000000',
          max_order_wei: '10000000000000000000',
        }),
      },
      testEnv,
    );
    expect(unlinkedBuyAdRes.status).toBe(422);

    // Link seller and buyer wallets
    const linkSeller = await app.request(
      'https://api.venance.cc/api/v1/wallets',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({ address: sellerAddr, label: 'Seller Wallet' }),
      },
      testEnv,
    );
    expect(linkSeller.status).toBe(201);

    // Banks directory works
    const banksRes = await app.request(
      'https://api.venance.cc/api/v1/payout-accounts/banks',
      { headers: { Authorization: `Bearer ${seller.token}` } },
      testEnv,
    );
    expect(banksRes.status).toBe(200);
    const banksBody = (await banksRes.json()) as { banks: Array<{ code: string }> };
    expect(banksBody.banks.length).toBeGreaterThan(5);

    // Third-party payout account name MUST fail KYC match check
    const badPayout = await app.request(
      'https://api.venance.cc/api/v1/payout-accounts',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          bank_code: '058',
          bank_name: 'Guaranty Trust Bank',
          account_number: '0123456789',
          account_name: 'SOMEBODY ELSE',
        }),
      },
      testEnv,
    );
    expect(badPayout.status).toBe(422);

    // KYC-matched payout account succeeds
    const goodPayout = await app.request(
      'https://api.venance.cc/api/v1/payout-accounts',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          bank_code: '058',
          bank_name: 'Guaranty Trust Bank',
          account_number: '0123456789',
          account_name: 'NWOSU CHIDI',
        }),
      },
      testEnv,
    );
    expect(goodPayout.status).toBe(201);
    const payoutBody = (await goodPayout.json()) as { payout_account: { id: number } };

    // Link buyer wallet before trading
    const linkBuyer = await app.request(
      'https://api.venance.cc/api/v1/wallets',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({ address: buyerAddr, label: 'Buyer Wallet' }),
      },
      testEnv,
    );
    expect(linkBuyer.status).toBe(201);

    // Seller cannot list 9,000 VERY when linked wallet holds 8,000 VERY (using valid price in collar)
    const overBalanceAdRes = await app.request(
      'https://api.venance.cc/api/v1/p2p/ads',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          side: 'sell',
          price_kobo_per_very: 500,
          total_quantity_wei: '9000000000000000000000',
          min_order_wei: '1000000000000000000',
          max_order_wei: '9000000000000000000000',
          payout_account_id: payoutBody.payout_account.id,
        }),
      },
      testEnv,
    );
    expect(overBalanceAdRes.status).toBe(422);

    // Price far outside global USD-anchored collar (~479 kobo +-35% => 311..646 kobo) MUST be rejected with 422
    const outOfCollarAdRes = await app.request(
      'https://api.venance.cc/api/v1/p2p/ads',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          side: 'sell',
          price_kobo_per_very: 15000,
          total_quantity_wei: '100000000000000000000',
          min_order_wei: '1000000000000000000',
          max_order_wei: '100000000000000000000',
          payout_account_id: payoutBody.payout_account.id,
        }),
      },
      testEnv,
    );
    expect(outOfCollarAdRes.status).toBe(422);

    // Create high-value Sell Ad (6,000 VERY > default 5,000 VERY dual-approval threshold) inside global collar
    const adRes = await app.request(
      'https://api.venance.cc/api/v1/p2p/ads',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          side: 'sell',
          price_kobo_per_very: 500,
          total_quantity_wei: '6000000000000000000000',
          min_order_wei: '1000000000000000000',
          max_order_wei: '6000000000000000000000',
          payout_account_id: payoutBody.payout_account.id,
          terms: 'Fast NGN transfer only',
        }),
      },
      testEnv,
    );
    expect(adRes.status).toBe(201);
    const adBody = (await adRes.json()) as { advertisement: { id: number } };
    cleanupAdIds.push(adBody.advertisement.id);

    // Public feed lists active sell ad
    const feedRes = await app.request('https://api.venance.cc/api/v1/p2p/ads?side=sell', {}, testEnv);
    expect(feedRes.status).toBe(200);

    // Buyer creates 5,500 VERY order (triggers dual-approval at >= 5,000 VERY)
    const ordRes = await app.request(
      'https://api.venance.cc/api/v1/p2p/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({
          advertisement_id: adBody.advertisement.id,
          amount_wei: '5500000000000000000000',
          buyer_destination_address: buyerAddr,
        }),
      },
      testEnv,
    );
    expect(ordRes.status).toBe(201);
    const ordBody = (await ordRes.json()) as {
      order: {
        id: number;
        reference: string;
        status: string;
        escrow_address: string;
        expected_deposit_wei: string;
        fee_wei: string;
        ngn_payout_instructions: unknown;
      };
    };
    const order = ordBody.order;
    cleanupOrderIds.push(order.id);
    expect(order.reference).toMatch(/^VN-/);
    expect(order.status).toBe('awaiting_very_deposit');
    expect(order.ngn_payout_instructions).toBeNull();

    // Lookup order room by human reference (VN-...)
    const refLookupRes = await app.request(
      `https://api.venance.cc/api/v1/p2p/orders/${order.reference}`,
      { headers: { Authorization: `Bearer ${buyer.token}` } },
      testEnv,
    );
    expect(refLookupRes.status).toBe(200);
    const refLookupBody = (await refLookupRes.json()) as { order: { id: number; reference: string } };
    expect(refLookupBody.order.id).toBe(order.id);

    // Order chat message using reference
    const chatRes = await app.request(
      `https://api.venance.cc/api/v1/p2p/orders/${order.reference}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({ body: 'Ready to pay once escrow is funded.' }),
      },
      testEnv,
    );
    expect(chatRes.status).toBe(201);

    // Adversarial: Hijack tx from attacker address must route to exception & NOT fund order
    const hijackHash = `0x111111111111111111111111111111111111111111111111111111111${suffix}`;
    cleanupTxHashes.push(hijackHash);
    txMap.set(hijackHash, {
      txHash: hijackHash,
      chainId: 4613,
      fromAddress: attackerAddr,
      toAddress: order.escrow_address,
      value: WeiAmount.fromWei(order.expected_deposit_wei),
      blockNumber: 4950,
      blockHash: `0x${(4950).toString(16).padStart(64, '0')}`,
      receiptSucceeded: true,
      confirmations: 20,
      provider: 'https://rpc.verylabs.io',
    });

    const hijackSubmit = await app.request(
      `https://api.venance.cc/api/v1/p2p/orders/${order.id}/deposit-hash`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({ tx_hash: hijackHash }),
      },
      testEnv,
    );
    expect(hijackSubmit.status).toBe(200);
    const hijackBody = (await hijackSubmit.json()) as {
      deposit: { status: string; exception_reason: string };
      order: { status: string };
    };
    expect(hijackBody.deposit.status).toBe('exception');
    expect(hijackBody.deposit.exception_reason).toBe('unexpected_sender_or_hijack_attempt');
    expect(hijackBody.order.status).toBe('awaiting_very_deposit');

    // Valid deposit from seller with 15 confirmations unlocks NGN instructions
    const depositHash = `0x222222222222222222222222222222222222222222222222222222222${suffix}`;
    cleanupTxHashes.push(depositHash);
    txMap.set(depositHash, {
      txHash: depositHash,
      chainId: 4613,
      fromAddress: sellerAddr,
      toAddress: order.escrow_address,
      value: WeiAmount.fromWei(order.expected_deposit_wei),
      blockNumber: 4980,
      blockHash: `0x${(4980).toString(16).padStart(64, '0')}`,
      receiptSucceeded: true,
      confirmations: 15,
      provider: 'https://rpc.verylabs.io',
    });

    const validSubmit = await app.request(
      `https://api.venance.cc/api/v1/p2p/orders/${order.id}/deposit-hash`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({ tx_hash: depositHash }),
      },
      testEnv,
    );
    expect(validSubmit.status).toBe(200);
    const validBody = (await validSubmit.json()) as {
      deposit: { status: string };
      order: {
        status: string;
        ngn_payout_instructions: { account_number: string; account_name: string } | null;
      };
    };
    expect(validBody.deposit.status).toBe('confirmed');
    expect(validBody.order.status).toBe('awaiting_settlement_payment');
    expect(validBody.order.ngn_payout_instructions?.account_name).toBe('NWOSU CHIDI');

    // Buyer marks NGN payment sent
    const paidRes = await app.request(
      `https://api.venance.cc/api/v1/p2p/orders/${order.id}/payment-sent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({ payment_reference: `NIP-${suffix}` }),
      },
      testEnv,
    );
    expect(paidRes.status).toBe(200);
    const paidBody = (await paidRes.json()) as { order: { status: string } };
    expect(paidBody.order.status).toBe('payment_under_verification');

    // Seller confirms NGN receipt -> high-value release sits at approval_required
    const relRes = await app.request(
      `https://api.venance.cc/api/v1/p2p/orders/${order.id}/confirm-release`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${seller.token}` },
      },
      testEnv,
    );
    expect(relRes.status).toBe(200);
    const relBody = (await relRes.json()) as {
      release: { id: number; status: string; requires_dual_approval: boolean; net_amount_wei: string };
    };
    expect(relBody.release.status).toBe('approval_required');
    expect(relBody.release.requires_dual_approval).toBe(true);

    // Seed finance_operator staff account for dual approval + manual settle
    const handle = createDb({ DATABASE_URL: DB_URL });
    const staffEmail = `fin.${suffix}@venance.cc`;
    const staffPass = 'FinanceOpsSecret123!';
    const now = new Date();
    const [finStaff] = await handle.db
      .insert(staffUsers)
      .values({
        name: 'Finance Operator',
        email: staffEmail,
        password: await hashSecret(staffPass, 10_000),
        role: 'finance_operator',
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await handle.close();
    cleanupStaffIds.push(finStaff!.id);

    const staffLoginRes = await app.request(
      'https://api.venance.cc/api/v1/admin/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: staffEmail, password: staffPass }),
      },
      testEnv,
    );
    expect(staffLoginRes.status).toBe(200);
    const staffToken = ((await staffLoginRes.json()) as { token: string }).token;

    // Premature manual settle before dual approval must fail 422
    const payoutTxHash = `0x333333333333333333333333333333333333333333333333333333333${suffix}`;
    txMap.set(payoutTxHash, {
      txHash: payoutTxHash,
      chainId: 4613,
      fromAddress: order.escrow_address,
      toAddress: buyerAddr,
      value: WeiAmount.fromWei(relBody.release.net_amount_wei),
      blockNumber: 4999,
      blockHash: `0x${(4999).toString(16).padStart(64, '0')}`,
      receiptSucceeded: true,
      confirmations: 2,
      provider: 'https://rpc.verylabs.io',
    });

    const blockedSettle = await app.request(
      `https://api.venance.cc/api/v1/admin/escrow/releases/${relBody.release.id}/manual-settle`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ tx_hash: payoutTxHash, notes: 'Too early settle attempt' }),
      },
      testEnv,
    );
    expect(blockedSettle.status).toBe(422);

    // Approve release -> moves to awaiting_manual_payout (D1 manual mode)
    const approveRes = await app.request(
      `https://api.venance.cc/api/v1/admin/escrow/releases/${relBody.release.id}/approve`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${staffToken}` },
      },
      testEnv,
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as { release: { status: string } };
    expect(approveBody.release.status).toBe('awaiting_manual_payout');

    // Operator records on-chain manual release payout -> verified on mocked VeryChain JSON-RPC
    const settleRes = await app.request(
      `https://api.venance.cc/api/v1/admin/escrow/releases/${relBody.release.id}/manual-settle`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({
          tx_hash: payoutTxHash,
          notes: 'Signed from hardware multisig and confirmed on VeryChain.',
        }),
      },
      testEnv,
    );
    expect(settleRes.status).toBe(200);
    const settleBody = (await settleRes.json()) as {
      release: { status: string; tx_hash: string };
    };
    expect(settleBody.release.status).toBe('confirmed');
    expect(settleBody.release.tx_hash).toBe(payoutTxHash);

    // Verify order is completed
    const finalOrderRes = await app.request(
      `https://api.venance.cc/api/v1/p2p/orders/${order.id}`,
      { headers: { Authorization: `Bearer ${buyer.token}` } },
      testEnv,
    );
    expect(finalOrderRes.status).toBe(200);
    const finalOrderBody = (await finalOrderRes.json()) as { order: { status: string } };
    expect(finalOrderBody.order.status).toBe('completed');
  });

  it('verifies Paystack webhook HMAC-SHA512 signatures strictly', async () => {
    const handle = createDb({ DATABASE_URL: DB_URL });
    const [existing] = await handle.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'paystack_secret_key'))
      .limit(1);

    if (existing) {
      hadPaystackSecretSetting = true;
      previousPaystackSecretSetting = existing.value;
    }

    const secret = 'sk_test_webhook_hmac_verifier_2026';
    const encrypted = await encryptSecretValue(secret, MASTER_KEY);
    if (existing) {
      await handle.db
        .update(systemSettings)
        .set({ value: encrypted })
        .where(eq(systemSettings.key, 'paystack_secret_key'));
    } else {
      await handle.db.insert(systemSettings).values({
        key: 'paystack_secret_key',
        value: encrypted,
        valueType: 'string',
        description: 'Test paystack secret',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    await handle.close();

    const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'ref_123' } });

    const badRes = await app.request(
      'https://api.venance.cc/api/v1/webhooks/paystack',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Paystack-Signature': 'deadbeef',
        },
        body: payload,
      },
      testEnv,
    );
    expect(badRes.status).toBe(401);

    const validSig = await hmacHex('SHA-512', secret, payload);
    const goodRes = await app.request(
      'https://api.venance.cc/api/v1/webhooks/paystack',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Paystack-Signature': validSig,
        },
        body: payload,
      },
      testEnv,
    );
    expect(goodRes.status).toBe(200);
  });
});
