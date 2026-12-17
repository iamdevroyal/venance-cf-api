import type {
  ExecutionContext,
  KVNamespace,
  Message,
  MessageBatch,
  Queue,
  ScheduledController,
} from '@cloudflare/workers-types';
import { desc, eq, gt, inArray, or } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BlockchainGateway, ChainTransactionData } from '../src/clients/verychainRpc';
import type { VeryScanClient } from '../src/clients/veryscan';
import { createDb } from '../src/db/client';
import {
  adminAuditLogs,
  blockchainTransactionEvents,
  blockchainTransactions,
  escrowDeposits,
  escrowWalletConfiguration,
  failedJobs,
  ledgerAccounts,
  ledgerEntries,
  ledgerJournals,
  liquiditySources,
  marketPriceSnapshots,
  p2pAdvertisements,
  p2pOrderEvents,
  p2pOrders,
  personalAccessTokens,
  riskAlerts,
  swapQuotes,
  systemSettings,
  userPayoutAccounts,
  userWalletAddresses,
  users,
} from '../src/db/schema';
import type { WorkerEnv } from '../src/env';
import { createWorkerHandler } from '../src/index';
import type { VenanceQueueMessage } from '../src/jobs/queueMessages';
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

interface SentQueueEntry {
  body: VenanceQueueMessage;
  delaySeconds?: number;
}

function createMemoryKv(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string, type?: unknown) => {
      const raw = store.get(key) ?? null;
      if (raw === null) return null;
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    put: async (key: string, value: string) => {
      store.set(key, String(value));
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

function createFakeQueue(): { queue: Queue<VenanceQueueMessage>; sent: SentQueueEntry[] } {
  const sent: SentQueueEntry[] = [];
  const queue = {
    send: async (body: VenanceQueueMessage, options?: { delaySeconds?: number }) => {
      sent.push({ body, delaySeconds: options?.delaySeconds });
    },
    sendBatch: async (
      messages: Array<{ body: VenanceQueueMessage; delaySeconds?: number }>,
    ) => {
      for (const m of messages) {
        sent.push({ body: m.body, delaySeconds: m.delaySeconds });
      }
    },
  } as unknown as Queue<VenanceQueueMessage>;
  return { queue, sent };
}

function createFakeBatch<T>(
  queueName: string,
  items: Array<{ id: string; body: T; attempts?: number }>,
) {
  const ackedIds: string[] = [];
  const retriedIds: Array<{ id: string; delaySeconds?: number }> = [];

  const messages: Message<T>[] = items.map(
    (item) =>
      ({
        id: item.id,
        timestamp: new Date(),
        body: item.body,
        attempts: item.attempts ?? 1,
        ack: () => {
          ackedIds.push(item.id);
        },
        retry: (opts?: { delaySeconds?: number }) => {
          retriedIds.push({ id: item.id, delaySeconds: opts?.delaySeconds });
        },
      }) as unknown as Message<T>,
  );

  const batch: MessageBatch<T> = {
    queue: queueName,
    messages,
    ackAll: () => {
      for (const m of items) ackedIds.push(m.id);
    },
    retryAll: (opts?: { delaySeconds?: number }) => {
      for (const m of items) retriedIds.push({ id: m.id, delaySeconds: opts?.delaySeconds });
    },
  } as unknown as MessageBatch<T>;

  return { batch, ackedIds, retriedIds };
}

let initialMaxJournalId = 0;
let initialMaxRiskAlertId = 0;
let initialMaxFailedJobId = 0;
let initialMaxSnapshotId = 0;
const initialLedgerBalances = new Map<number, string>();
const initialLiquidity = new Map<
  number,
  { available: string; reserved: string; rate: number | null }
>();
const initialEscrowConfigs = new Map<number, string>();

const cleanupUserIds: number[] = [];
const cleanupAdIds: number[] = [];
const cleanupOrderIds: number[] = [];
const cleanupTxHashes: string[] = [];
const cleanupQuoteIds: number[] = [];

beforeAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    const [maxJ] = await handle.db
      .select({ id: ledgerJournals.id })
      .from(ledgerJournals)
      .orderBy(desc(ledgerJournals.id))
      .limit(1);
    initialMaxJournalId = maxJ?.id ?? 0;

    const [maxRa] = await handle.db
      .select({ id: riskAlerts.id })
      .from(riskAlerts)
      .orderBy(desc(riskAlerts.id))
      .limit(1);
    initialMaxRiskAlertId = maxRa?.id ?? 0;

    const [maxFj] = await handle.db
      .select({ id: failedJobs.id })
      .from(failedJobs)
      .orderBy(desc(failedJobs.id))
      .limit(1);
    initialMaxFailedJobId = maxFj?.id ?? 0;

    const [maxSnap] = await handle.db
      .select({ id: marketPriceSnapshots.id })
      .from(marketPriceSnapshots)
      .orderBy(desc(marketPriceSnapshots.id))
      .limit(1);
    initialMaxSnapshotId = maxSnap?.id ?? 0;

    const accts = await handle.db.select().from(ledgerAccounts);
    for (const a of accts) initialLedgerBalances.set(a.id, a.balanceBaseUnits);

    const liqs = await handle.db.select().from(liquiditySources);
    for (const l of liqs) {
      initialLiquidity.set(l.id, {
        available: l.availableBalanceBaseUnits,
        reserved: l.reservedBalanceBaseUnits,
        rate: l.indicativeRateKoboPerVery,
      });
    }

    const escrows = await handle.db.select().from(escrowWalletConfiguration);
    for (const e of escrows) initialEscrowConfigs.set(e.id, e.currentOpenLiabilityWei);
  } finally {
    await handle.close();
  }
});

afterAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    await handle.db.delete(failedJobs).where(gt(failedJobs.id, initialMaxFailedJobId));
    await handle.db.delete(riskAlerts).where(gt(riskAlerts.id, initialMaxRiskAlertId));
    await handle.db
      .delete(marketPriceSnapshots)
      .where(gt(marketPriceSnapshots.id, initialMaxSnapshotId));

    if (cleanupQuoteIds.length > 0) {
      await handle.db.delete(swapQuotes).where(inArray(swapQuotes.id, cleanupQuoteIds));
    }

    if (cleanupOrderIds.length > 0) {
      await handle.db
        .delete(escrowDeposits)
        .where(inArray(escrowDeposits.orderId, cleanupOrderIds));
      await handle.db
        .delete(p2pOrderEvents)
        .where(inArray(p2pOrderEvents.orderId, cleanupOrderIds));
      await handle.db.delete(p2pOrders).where(inArray(p2pOrders.id, cleanupOrderIds));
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

    for (const [id, liab] of initialEscrowConfigs.entries()) {
      await handle.db
        .update(escrowWalletConfiguration)
        .set({ currentOpenLiabilityWei: liab })
        .where(eq(escrowWalletConfiguration.id, id));
    }

    if (cleanupUserIds.length > 0) {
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
  } finally {
    await handle.close();
  }
});

describe('Phase 6 Cloudflare Queues, DLQ & Cron Triggers', () => {
  const txMap = new Map<string, ChainTransactionData>();
  let failRpcOnNextCall = false;

  const mockGateway: BlockchainGateway = {
    assertChainId: async () => 4613,
    getHeadBlockNumber: async () => 12_000,
    getNativeBalance: async () => ({
      balance: WeiAmount.fromWei('10000000000000000000000'),
      blockNumber: 12_000,
      provider: 'https://rpc.verylabs.io',
    }),
    getTransactionDetails: async (hash: string) => {
      if (failRpcOnNextCall) {
        throw new Error('Simulated transient VeryChain RPC outage');
      }
      return txMap.get(hash.toLowerCase()) ?? null;
    },
    getBlockHash: async (blockNumber: number) =>
      `0x${blockNumber.toString(16).padStart(64, '0')}`,
  };

  const mockExplorer = {
    getAddressDetails: async () => null,
    getAddressTransactions: async () => ({ items: [], next_page_params: null }),
    getMultiBalances: async () => [],
  } as unknown as VeryScanClient;

  const worker = createWorkerHandler({
    blockchainGatewayFactory: () => mockGateway,
    explorerFactory: () => mockExplorer,
  });

  async function registerUser(env: WorkerEnv, phone: string, first: string, last: string) {
    const res = await worker.fetch(
      new Request('https://api.venance.cc/api/v1/auth/register', {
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
      }),
      env,
      {} as ExecutionContext,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: string; user: { id: number } };
    cleanupUserIds.push(body.user.id);
    return body;
  }

  it('queues confirming deposit verification, re-enqueues at 30s, confirms idempotently on replay, and handles retry & DLQ', async () => {
    const suffix = String(Date.now()).slice(-7);
    const { kv } = createMemoryKv();
    const { queue, sent } = createFakeQueue();

    const env: WorkerEnv = {
      APP_ENV: 'local',
      DATABASE_URL: DB_URL,
      APP_MASTER_KEY: MASTER_KEY,
      ESCROW_SIGNER_MODE: 'manual',
      VENANCE_CACHE: kv,
      JOBS_QUEUE: queue as unknown as Queue,
    };

    const seller = await registerUser(env, `+234818${suffix}`, 'Sadiq', 'Musa');
    const buyer = await registerUser(env, `+234819${suffix}`, 'Damilola', 'Cole');

    const sellerAddr = `0xaa1100000000000000000000000000000${suffix}`;
    const buyerAddr = `0xbb2200000000000000000000000000000${suffix}`;

    await worker.fetch(
      new Request('https://api.venance.cc/api/v1/wallets', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({ address: sellerAddr, label: 'Seller Queue Wallet' }),
      }),
      env,
      {} as ExecutionContext,
    );

    await worker.fetch(
      new Request('https://api.venance.cc/api/v1/wallets', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({ address: buyerAddr, label: 'Buyer Queue Wallet' }),
      }),
      env,
      {} as ExecutionContext,
    );

    const payoutRes = await worker.fetch(
      new Request('https://api.venance.cc/api/v1/payout-accounts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          bank_code: '058',
          bank_name: 'Guaranty Trust Bank',
          account_number: '0123456791',
          account_name: 'MUSA SADIQ',
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(payoutRes.status).toBe(201);
    const payoutBody = (await payoutRes.json()) as { payout_account: { id: number } };

    const adRes = await worker.fetch(
      new Request('https://api.venance.cc/api/v1/p2p/ads', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          side: 'sell',
          price_kobo_per_very: 20_000,
          total_quantity_wei: '500000000000000000000',
          min_order_wei: '1000000000000000000',
          max_order_wei: '500000000000000000000',
          payout_account_id: payoutBody.payout_account.id,
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(adRes.status).toBe(201);
    const adBody = (await adRes.json()) as { advertisement: { id: number } };
    cleanupAdIds.push(adBody.advertisement.id);

    const ordRes = await worker.fetch(
      new Request('https://api.venance.cc/api/v1/p2p/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({
          advertisement_id: adBody.advertisement.id,
          amount_wei: '50000000000000000000',
          buyer_destination_address: buyerAddr,
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(ordRes.status).toBe(201);
    const ordBody = (await ordRes.json()) as {
      order: {
        id: number;
        escrow_address: string;
        expected_deposit_wei: string;
      };
    };
    const order = ordBody.order;
    cleanupOrderIds.push(order.id);

    // 1. Deposit submitted with 2 confirmations (< 12) -> confirming + enqueued with delaySeconds=30
    const txHash = `0x999900000000000000000000000000000000000000000000000000000${suffix}`;
    cleanupTxHashes.push(txHash);
    txMap.set(txHash, {
      txHash,
      chainId: 4613,
      fromAddress: sellerAddr,
      toAddress: order.escrow_address,
      value: WeiAmount.fromWei(order.expected_deposit_wei),
      blockNumber: 11_990,
      blockHash: `0x${(11_990).toString(16).padStart(64, '0')}`,
      receiptSucceeded: true,
      confirmations: 2,
      provider: 'https://rpc.verylabs.io',
    });

    const hintRes = await worker.fetch(
      new Request(`https://api.venance.cc/api/v1/p2p/orders/${order.id}/deposit-hash`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({ tx_hash: txHash }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(hintRes.status).toBe(200);
    const hintBody = (await hintRes.json()) as {
      deposit: { id: number; status: string };
      order: { status: string };
    };
    expect(hintBody.deposit.status).toBe('confirming');
    expect(hintBody.order.status).toBe('awaiting_chain_confirmation');

    expect(sent.length).toBe(1);
    expect(sent[0]!.delaySeconds).toBe(30);
    expect(sent[0]!.body).toMatchObject({
      type: 'escrow.deposit.verify',
      depositId: hintBody.deposit.id,
      orderId: order.id,
      txHash,
      attempt: 1,
    });

    // 2. Transient RPC failure in queue consumer -> msg.retry({ delaySeconds: 30 })
    failRpcOnNextCall = true;
    const failBatch = createFakeBatch<VenanceQueueMessage>('venance-jobs', [
      { id: `msg-fail-${suffix}`, body: sent[0]!.body, attempts: 1 },
    ]);
    await worker.queue(failBatch.batch, env);
    failRpcOnNextCall = false;
    expect(failBatch.ackedIds.length).toBe(0);
    expect(failBatch.retriedIds).toEqual([{ id: `msg-fail-${suffix}`, delaySeconds: 30 }]);

    // 3. Re-deliver at 5 confirmations (< 12) -> acks current message and schedules attempt 2 at 30s
    txMap.get(txHash)!.confirmations = 5;
    const midBatch = createFakeBatch<VenanceQueueMessage>('venance-jobs', [
      { id: `msg-mid-${suffix}`, body: sent[0]!.body, attempts: 1 },
    ]);
    await worker.queue(midBatch.batch, env);
    expect(midBatch.ackedIds).toEqual([`msg-mid-${suffix}`]);
    expect(sent.length).toBe(2);
    expect(sent[1]!.delaySeconds).toBe(30);
    expect(sent[1]!.body).toMatchObject({
      type: 'escrow.deposit.verify',
      attempt: 2,
    });

    // 4. Advance to 15 confirmations + simulate duplicate delivery in same batch -> confirmed once, no duplicate journals!
    txMap.get(txHash)!.confirmations = 15;
    const dupBatch = createFakeBatch<VenanceQueueMessage>('venance-jobs', [
      { id: `msg-conf-a-${suffix}`, body: sent[1]!.body, attempts: 1 },
      { id: `msg-conf-b-${suffix}`, body: sent[1]!.body, attempts: 1 },
    ]);
    await worker.queue(dupBatch.batch, env);
    expect(dupBatch.ackedIds).toEqual([`msg-conf-a-${suffix}`, `msg-conf-b-${suffix}`]);
    expect(dupBatch.retriedIds.length).toBe(0);
    // Should NOT enqueue a 3rd verify once confirmed
    expect(sent.length).toBe(2);

    const handle = createDb({ DATABASE_URL: DB_URL });
    try {
      const [ordAfter] = await handle.db
        .select()
        .from(p2pOrders)
        .where(eq(p2pOrders.id, order.id))
        .limit(1);
      expect(ordAfter!.status).toBe('awaiting_settlement_payment');

      const journals = await handle.db
        .select()
        .from(ledgerJournals)
        .where(eq(ledgerJournals.idempotencyKey, `escrow_deposit:${txHash}`));
      expect(journals.length).toBe(1);
    } finally {
      await handle.close();
    }

    // 5. Dead-letter queue message writes failed_jobs + risk_alerts & acks safely
    const dlqId = `dlq-${suffix}`;
    const dlqBatch = createFakeBatch<VenanceQueueMessage>('venance-dlq', [
      {
        id: dlqId,
        body: { type: 'escrow.scan_deposits' },
        attempts: 3,
      },
    ]);
    await worker.queue(dlqBatch.batch, env);
    expect(dlqBatch.ackedIds).toEqual([dlqId]);

    const checkHandle = createDb({ DATABASE_URL: DB_URL });
    try {
      const [fj] = await checkHandle.db
        .select()
        .from(failedJobs)
        .where(eq(failedJobs.uuid, dlqId))
        .limit(1);
      expect(fj).toBeDefined();
      expect(fj!.queue).toBe('venance-dlq');
    } finally {
      await checkHandle.close();
    }
  });

  it('executes cron sweeps idempotently: expires stale orders & swap quotes, refreshes market & reconciles', async () => {
    const suffix = String(Date.now()).slice(-7);
    const { kv, store } = createMemoryKv();
    const { queue } = createFakeQueue();

    const env: WorkerEnv = {
      APP_ENV: 'local',
      DATABASE_URL: DB_URL,
      APP_MASTER_KEY: MASTER_KEY,
      ESCROW_SIGNER_MODE: 'manual',
      VENANCE_CACHE: kv,
      JOBS_QUEUE: queue as unknown as Queue,
    };

    const seller = await registerUser(env, `+234701${suffix}`, 'Ibrahim', 'Bello');
    const buyer = await registerUser(env, `+234901${suffix}`, 'Ngozi', 'Okafor');

    const sellerAddr = `0xaa3300000000000000000000000000000${suffix}`;
    const buyerAddr = `0xbb4400000000000000000000000000000${suffix}`;

    await worker.fetch(
      new Request('https://api.venance.cc/api/v1/wallets', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({ address: sellerAddr, label: 'Seller Cron Wallet' }),
      }),
      env,
      {} as ExecutionContext,
    );

    await worker.fetch(
      new Request('https://api.venance.cc/api/v1/wallets', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({ address: buyerAddr, label: 'Buyer Cron Wallet' }),
      }),
      env,
      {} as ExecutionContext,
    );

    const payoutRes = await worker.fetch(
      new Request('https://api.venance.cc/api/v1/payout-accounts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          bank_code: '058',
          bank_name: 'Guaranty Trust Bank',
          account_number: '0123456792',
          account_name: 'BELLO IBRAHIM',
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(payoutRes.status).toBe(201);
    const payoutBody = (await payoutRes.json()) as { payout_account: { id: number } };

    const adRes = await worker.fetch(
      new Request('https://api.venance.cc/api/v1/p2p/ads', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seller.token}`,
        },
        body: JSON.stringify({
          side: 'sell',
          price_kobo_per_very: 20_000,
          total_quantity_wei: '100000000000000000000',
          min_order_wei: '1000000000000000000',
          max_order_wei: '100000000000000000000',
          payout_account_id: payoutBody.payout_account.id,
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(adRes.status).toBe(201);
    const adBody = (await adRes.json()) as { advertisement: { id: number } };
    cleanupAdIds.push(adBody.advertisement.id);

    // Order consumes full 100 VERY so ad becomes paused
    const ordRes = await worker.fetch(
      new Request('https://api.venance.cc/api/v1/p2p/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${buyer.token}`,
        },
        body: JSON.stringify({
          advertisement_id: adBody.advertisement.id,
          amount_wei: '100000000000000000000',
          buyer_destination_address: buyerAddr,
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(ordRes.status).toBe(201);
    const ordBody = (await ordRes.json()) as { order: { id: number } };
    cleanupOrderIds.push(ordBody.order.id);

    // Backdate order deadline & insert an expired active swap quote reserving 25,000 kobo
    const handle = createDb({ DATABASE_URL: DB_URL });
    let expiredQuoteId = 0;
    try {
      const past = new Date(Date.now() - 10 * 60_000);
      await handle.db
        .update(p2pOrders)
        .set({ depositDeadlineAt: past })
        .where(eq(p2pOrders.id, ordBody.order.id));

      const [ngnSrc] = await handle.db
        .select()
        .from(liquiditySources)
        .where(eq(liquiditySources.assetCode, 'NGN'))
        .limit(1);
      if (ngnSrc) {
        const curAvail = BigInt(ngnSrc.availableBalanceBaseUnits.split('.')[0] || '0');
        const curRes = BigInt(ngnSrc.reservedBalanceBaseUnits.split('.')[0] || '0');
        await handle.db
          .update(liquiditySources)
          .set({
            availableBalanceBaseUnits: curAvail.toString(),
            reservedBalanceBaseUnits: (curRes + 25_000n).toString(),
          })
          .where(eq(liquiditySources.id, ngnSrc.id));

        const [q] = await handle.db
          .insert(swapQuotes)
          .values({
            reference: `SWQ-CRON-${suffix}`,
            userId: buyer.user.id,
            liquiditySourceId: ngnSrc.id,
            fromAsset: 'VERY',
            toAsset: 'NGN',
            rateKoboPerVery: 25_000,
            inputAmountBaseUnits: (1n * 10n ** 18n).toString(),
            grossOutputBaseUnits: '25000',
            feeBaseUnits: '0',
            netOutputBaseUnits: '25000',
            feeAsset: 'NGN',
            reservedAmountBaseUnits: '25000',
            reservedAsset: 'NGN',
            status: 'active',
            expiresAt: past,
            createdAt: past,
            updatedAt: past,
          })
          .returning({ id: swapQuotes.id });
        expiredQuoteId = q!.id;
        cleanupQuoteIds.push(expiredQuoteId);
      }
    } finally {
      await handle.close();
    }

    const waitPromises: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        waitPromises.push(p);
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;

    // Overlap lock check: if lock is held, */30 * * * * skips safely
    store.set('cron:lock:*/30 * * * *', '1');
    await worker.scheduled({ cron: '*/30 * * * *', scheduledTime: Date.now(), noRetry: () => {} } as ScheduledController, env, ctx);
    await Promise.all(waitPromises.splice(0));

    // Order should still be awaiting_very_deposit because overlap lock skipped it
    const checkHandle1 = createDb({ DATABASE_URL: DB_URL });
    try {
      const [stillOpen] = await checkHandle1.db
        .select({ status: p2pOrders.status })
        .from(p2pOrders)
        .where(eq(p2pOrders.id, ordBody.order.id))
        .limit(1);
      expect(stillOpen!.status).toBe('awaiting_very_deposit');
    } finally {
      await checkHandle1.close();
    }

    // Release overlap lock & run both free-tier scheduled crons (*/30 * * * * and 0 1 * * *)
    store.delete('cron:lock:*/30 * * * *');
    await worker.scheduled({ cron: '*/30 * * * *', scheduledTime: Date.now(), noRetry: () => {} } as ScheduledController, env, ctx);
    await worker.scheduled({ cron: '0 1 * * *', scheduledTime: Date.now(), noRetry: () => {} } as ScheduledController, env, ctx);
    await Promise.all(waitPromises);

    const checkHandle2 = createDb({ DATABASE_URL: DB_URL });
    try {
      const [expiredOrder] = await checkHandle2.db
        .select()
        .from(p2pOrders)
        .where(eq(p2pOrders.id, ordBody.order.id))
        .limit(1);
      expect(expiredOrder!.status).toBe('expired');
      expect(expiredOrder!.openExpectedDepositLock).toBeNull();

      const [restoredAd] = await checkHandle2.db
        .select()
        .from(p2pAdvertisements)
        .where(eq(p2pAdvertisements.id, adBody.advertisement.id))
        .limit(1);
      expect(restoredAd!.status).toBe('active');
      expect(restoredAd!.availableQuantityWei.split('.')[0]).toBe('100000000000000000000');

      if (expiredQuoteId > 0) {
        const [qAfter] = await checkHandle2.db
          .select()
          .from(swapQuotes)
          .where(eq(swapQuotes.id, expiredQuoteId))
          .limit(1);
        expect(qAfter!.status).toBe('expired');
      }

      // KV lock must have been released after completion
      expect(store.has('cron:lock:*/30 * * * *')).toBe(false);
      // Market refresh cron populates 24h KV cache
      expect(store.has('market:indicators:24h')).toBe(true);
    } finally {
      await checkHandle2.close();
    }
  });
});
