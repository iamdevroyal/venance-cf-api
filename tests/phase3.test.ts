import { eq, inArray } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SettingsResolver } from '../src/catalog/settingsCatalog';
import {
  type BlockchainGateway,
  BlockchainGatewayError,
  ChainMismatchError,
  type FetchLike,
  VeryChainRpcClient,
} from '../src/clients/verychainRpc';
import { VeryScanClient } from '../src/clients/veryscan';
import { createDb } from '../src/db/client';
import {
  adminAuditLogs,
  ledgerAccounts,
  ledgerEntries,
  ledgerJournals,
  personalAccessTokens,
  userWalletAddresses,
  users,
} from '../src/db/schema';
import { LedgerInvariantError, LedgerService } from '../src/domains/ledger/ledgerService';
import type { WorkerEnv } from '../src/env';
import { createApp } from '../src/index';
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
const testEnv: WorkerEnv = {
  APP_ENV: 'local',
  DATABASE_URL: DB_URL,
  APP_MASTER_KEY: 'dGhpc2lzYTMyYnl0ZWJhc2U2NGtleWZvcndlYmNyeXA=',
};

const createdUserIds: number[] = [];
const createdAccountIds: number[] = [];
const createdJournalIds: number[] = [];

afterAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    if (createdJournalIds.length > 0) {
      await handle.db
        .delete(ledgerEntries)
        .where(inArray(ledgerEntries.journalId, createdJournalIds));
      await handle.db
        .delete(ledgerJournals)
        .where(inArray(ledgerJournals.id, createdJournalIds));
    }
    if (createdAccountIds.length > 0) {
      await handle.db
        .delete(ledgerAccounts)
        .where(inArray(ledgerAccounts.id, createdAccountIds));
    }
    if (createdUserIds.length > 0) {
      await handle.db
        .delete(personalAccessTokens)
        .where(inArray(personalAccessTokens.tokenableId, createdUserIds));
      await handle.db
        .delete(adminAuditLogs)
        .where(inArray(adminAuditLogs.actorId, createdUserIds));
      await handle.db.delete(users).where(inArray(users.id, createdUserIds));
    }
  } finally {
    await handle.close();
  }
});

describe('Phase 3 VeryChain Gateway, Wallet Registry, Balance Sync & Ledger', () => {
  it('enforces chain ID, falls back across RPC endpoints, parses tx confirmations, and queries VeryScan', async () => {
    const resolver = new SettingsResolver([], {
      VERYCHAIN_CHAIN_ID: '4613',
      VERYCHAIN_RPC_URL: 'https://primary.rpc.test',
      VERYCHAIN_FALLBACK_RPC_URL: 'https://fallback.rpc.test',
      VERYSCAN_BASE_URL: 'https://veryscan.test',
    });

    const wrongChainFetch: FetchLike = async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }), { status: 200 });
    const badChainClient = new VeryChainRpcClient(resolver, wrongChainFetch);
    await expect(badChainClient.assertChainId()).rejects.toThrow(ChainMismatchError);

    const fallbackFetch: FetchLike = async (url, init) => {
      if (url.includes('primary.rpc.test')) {
        throw new Error('ECONNREFUSED');
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string };
      const results: Record<string, unknown> = {
        eth_chainId: '0x1205',
        eth_getTransactionByHash: {
          hash: '0x' + 'a'.repeat(64),
          from: '0x' + '1'.repeat(40),
          to: '0x' + '2'.repeat(40),
          value: '0x0de0b6b3a7640000',
          blockNumber: '0x64',
          blockHash: '0x' + 'b'.repeat(64),
        },
        eth_getTransactionReceipt: { status: '0x1' },
        eth_blockNumber: '0x6f',
      };
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: results[body.method] }),
        { status: 200 },
      );
    };

    const rpc = new VeryChainRpcClient(resolver, fallbackFetch);
    const tx = await rpc.getTransactionDetails('0x' + 'a'.repeat(64));
    expect(tx).not.toBeNull();
    expect(tx?.chainId).toBe(4613);
    expect(tx?.provider).toBe('https://fallback.rpc.test');
    expect(tx?.value.toWei()).toBe('1000000000000000000');
    expect(tx?.confirmations).toBe(12);
    expect(tx?.receiptSucceeded).toBe(true);

    const scanFetch: FetchLike = async (url) => {
      if (url.includes('missing')) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          status: '1',
          result: [{ account: '0xABC', balance: '100', stale: false }],
        }),
        { status: 200 },
      );
    };
    const scan = new VeryScanClient(resolver, scanFetch);
    const multi = await scan.getMultiBalances(['0xABC']);
    expect(multi[0]?.account).toBe('0xabc');
    expect(await scan.getTransactionInfo('0xmissing')).toBeNull();
  });

  it('links read-only wallets, prevents duplicate addresses, preserves stale snapshots, and enforces cooldown', async () => {
    let shouldFailRpc = false;
    let currentBalance = '25000000000000000000';

    const mockGateway: BlockchainGateway = {
      assertChainId: async () => 4613,
      getHeadBlockNumber: async () => 1200,
      getNativeBalance: async () => {
        if (shouldFailRpc) {
          throw new BlockchainGatewayError('RPC timeout');
        }
        return {
          balance: WeiAmount.fromWei(currentBalance),
          blockNumber: 1200,
          provider: 'https://rpc.verylabs.io',
        };
      },
      getTransactionDetails: async () => null,
      getBlockHash: async () => null,
    };

    const app = createApp({ blockchainGatewayFactory: () => mockGateway });
    const uniq = String(Date.now()).slice(-7);
    const phoneA = `+234805${uniq}`;
    const phoneB = `+234806${uniq}`;
    const addrA = `0x999999999999999999999999999999999${uniq}`;

    const regA = await app.request(
      'https://api.venance.cc/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: phoneA,
          pin: '246810',
          first_name: 'Tunde',
          last_name: 'Bakare',
          consents: {
            tos_version: '2026.12.1',
            privacy_version: '2026.12.1',
            risk_disclosure_version: '2026.12.1',
          },
        }),
      },
      testEnv,
    );
    expect(regA.status).toBe(201);
    const bodyA = (await regA.json()) as { token: string; user: { id: number } };
    createdUserIds.push(bodyA.user.id);

    const regB = await app.request(
      'https://api.venance.cc/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: phoneB,
          pin: '246810',
          first_name: 'Kemi',
          last_name: 'Adeyemi',
          consents: {
            tos_version: '2026.12.1',
            privacy_version: '2026.12.1',
            risk_disclosure_version: '2026.12.1',
          },
        }),
      },
      testEnv,
    );
    expect(regB.status).toBe(201);
    const bodyB = (await regB.json()) as { token: string; user: { id: number } };
    createdUserIds.push(bodyB.user.id);

    // User A links wallet
    const linkRes = await app.request(
      'https://api.venance.cc/api/v1/wallets',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bodyA.token}`,
        },
        body: JSON.stringify({ address: addrA, label: 'Primary VeryWallet' }),
      },
      testEnv,
    );
    expect(linkRes.status).toBe(201);
    const linkBody = (await linkRes.json()) as {
      wallet: { id: number; balance_very: string; is_read_only: boolean; is_stale: boolean };
    };
    expect(linkBody.wallet.is_read_only).toBe(true);
    expect(linkBody.wallet.balance_very).toBe('25');
    expect(linkBody.wallet.is_stale).toBe(false);

    // User B cannot hijack User A's active address
    const hijackRes = await app.request(
      'https://api.venance.cc/api/v1/wallets',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bodyB.token}`,
        },
        body: JSON.stringify({ address: addrA }),
      },
      testEnv,
    );
    expect(hijackRes.status).toBe(422);

    // RPC outage during force refresh preserves previous balance with is_stale = true
    shouldFailRpc = true;
    currentBalance = '0';
    const refreshRes = await app.request(
      `https://api.venance.cc/api/v1/wallets/${linkBody.wallet.id}/refresh`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${bodyA.token}` },
      },
      testEnv,
    );
    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as {
      wallet: { balance_very: string; is_stale: boolean };
    };
    expect(refreshBody.wallet.balance_very).toBe('25');
    expect(refreshBody.wallet.is_stale).toBe(true);

    // Cooldown prevents immediate deletion
    const delBlocked = await app.request(
      `https://api.venance.cc/api/v1/wallets/${linkBody.wallet.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${bodyA.token}` },
      },
      testEnv,
    );
    expect(delBlocked.status).toBe(422);

    // Clear cooldown in DB and allow deletion -> sets deactivated cooldown
    const handle = createDb({ DATABASE_URL: DB_URL });
    await handle.db
      .update(userWalletAddresses)
      .set({ coolingOffUntil: new Date(Date.now() - 1000) })
      .where(eq(userWalletAddresses.id, linkBody.wallet.id));
    await handle.close();

    const delOk = await app.request(
      `https://api.venance.cc/api/v1/wallets/${linkBody.wallet.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${bodyA.token}` },
      },
      testEnv,
    );
    expect(delOk.status).toBe(204);
  });

  it('posts idempotent balanced double-entry journals and reverses them atomically', async () => {
    const handle = createDb({ DATABASE_URL: DB_URL });
    const ledger = new LedgerService(handle.db);
    const codeSuffix = String(Date.now()).slice(-6);
    const assetAcctCode = `test_escrow_asset_${codeSuffix}`;
    const liabAcctCode = `test_escrow_liab_${codeSuffix}`;
    const feeAcctCode = `test_fee_rev_${codeSuffix}`;

    try {
      const insertedAccounts = await handle.db
        .insert(ledgerAccounts)
        .values([
          {
            code: assetAcctCode,
            name: 'Test Escrow Asset',
            assetCode: 'VERY',
            normalBalance: 'debit',
            balanceBaseUnits: '0',
            isSystem: true,
          },
          {
            code: liabAcctCode,
            name: 'Test Order Liability',
            assetCode: 'VERY',
            normalBalance: 'credit',
            balanceBaseUnits: '0',
            isSystem: true,
          },
          {
            code: feeAcctCode,
            name: 'Test Fee Revenue',
            assetCode: 'VERY',
            normalBalance: 'credit',
            balanceBaseUnits: '0',
            isSystem: true,
          },
        ])
        .returning();

      for (const a of insertedAccounts) createdAccountIds.push(a.id);

      // Unbalanced lines must throw LedgerInvariantError
      await expect(
        ledger.postJournal({
          idempotencyKey: `unbal-${codeSuffix}`,
          description: 'Bad journal',
          lines: [
            {
              accountCode: assetAcctCode,
              direction: 'debit',
              assetCode: 'VERY',
              amountBaseUnits: '1000',
            },
            {
              accountCode: liabAcctCode,
              direction: 'credit',
              assetCode: 'VERY',
              amountBaseUnits: '900',
            },
          ],
        }),
      ).rejects.toThrow(LedgerInvariantError);

      // Post balanced journal twice with same idempotencyKey
      const idempKey = `deposit-${codeSuffix}`;
      const first = await ledger.postJournal({
        idempotencyKey: idempKey,
        description: 'Escrow funded + fee allocation',
        referenceType: 'test_order',
        referenceId: codeSuffix,
        lines: [
          {
            accountCode: assetAcctCode,
            direction: 'debit',
            assetCode: 'VERY',
            amountBaseUnits: '10000000000000000000',
          },
          {
            accountCode: liabAcctCode,
            direction: 'credit',
            assetCode: 'VERY',
            amountBaseUnits: '9950000000000000000',
          },
          {
            accountCode: feeAcctCode,
            direction: 'credit',
            assetCode: 'VERY',
            amountBaseUnits: '50000000000000000',
          },
        ],
      });
      createdJournalIds.push(first.journal.id);

      const second = await ledger.postJournal({
        idempotencyKey: idempKey,
        description: 'Duplicate retry',
        lines: [
          {
            accountCode: assetAcctCode,
            direction: 'debit',
            assetCode: 'VERY',
            amountBaseUnits: '10000000000000000000',
          },
          {
            accountCode: liabAcctCode,
            direction: 'credit',
            assetCode: 'VERY',
            amountBaseUnits: '10000000000000000000',
          },
        ],
      });
      expect(second.journal.id).toBe(first.journal.id);

      // Reverse original journal -> all 3 balances return to 0
      const reversal = await ledger.reverseJournal(
        first.journal.id,
        `rev-${codeSuffix}`,
        'Order cancelled',
      );
      createdJournalIds.push(reversal.journal.id);
      expect(reversal.journal.journalType).toBe('reversing');
      expect(reversal.journal.reversesJournalId).toBe(first.journal.id);

      const finalAccounts = await handle.db
        .select()
        .from(ledgerAccounts)
        .where(inArray(ledgerAccounts.id, createdAccountIds));

      for (const acct of finalAccounts) {
        expect(String(acct.balanceBaseUnits)).toBe('0');
      }

      // Duplicate reversal with a different idempotency key fails
      await expect(
        ledger.reverseJournal(first.journal.id, `rev2-${codeSuffix}`, 'Second attempt'),
      ).rejects.toThrow(LedgerInvariantError);
    } finally {
      await handle.close();
    }
  });
});
