import { and, desc, eq, gt, isNotNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import { blockchainNetworks, userWalletAddresses } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { WeiAmount } from '../../lib/precision';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireCustomerActive, requireCustomerAuth } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import {
  BalanceSyncService,
  type NetworkRow,
  type SnapshotRow,
  WalletRegistryService,
  type WalletRow,
} from './walletService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

function normalizeIntegerString(numeric: string): string {
  const clean = numeric.trim();
  if (clean.includes('.')) {
    return clean.split('.')[0] || '0';
  }
  return clean === '' ? '0' : clean;
}

function formatWallet(
  wallet: WalletRow,
  snapshot: SnapshotRow,
  network: NetworkRow | null,
  resolver: SettingsResolver,
) {
  const weiString = normalizeIntegerString(String(snapshot.balanceWei));
  const wei = WeiAmount.fromWei(weiString);

  return {
    id: wallet.id,
    network: network?.name ?? resolver.string('verychain_network_name', 'Verychain'),
    chain_id: network?.chainId ?? resolver.int('verychain_chain_id', 4613),
    address: wallet.address,
    label: wallet.label,
    is_primary: wallet.isPrimary,
    is_read_only: true,
    balance_wei: wei.toWei(),
    balance_very: wei.toVeryString(),
    is_stale: snapshot.isStale,
    status_note: snapshot.errorMessage,
    block_number: snapshot.blockNumber,
    last_synced_at: snapshot.syncedAt ? snapshot.syncedAt.toISOString() : null,
    cooling_off_until: wallet.coolingOffUntil ? wallet.coolingOffUntil.toISOString() : null,
    balance_semantics_notice:
      'Read-only on-chain VeryChain balance. Not held by Venance and cannot be spent internally.',
  };
}

export function createWalletRoutes(gatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway) {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireCustomerAuth, requireCustomerActive);

  router.get('/', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const resolver = await SettingsResolver.load(db, c.env);
    const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
    const balanceSync = new BalanceSyncService(db, resolver, gateway);

    const activeRows = await db
      .select({ wallet: userWalletAddresses, network: blockchainNetworks })
      .from(userWalletAddresses)
      .leftJoin(blockchainNetworks, eq(blockchainNetworks.id, userWalletAddresses.networkId))
      .where(and(eq(userWalletAddresses.userId, user.id), eq(userWalletAddresses.isActive, true)));

    const wallets = [];
    for (const { wallet, network } of activeRows) {
      const snapshot = await balanceSync.sync(wallet, false);
      wallets.push(formatWallet(wallet, snapshot, network, resolver));
    }

    const now = new Date();
    const [deactivated] = await db
      .select({ coolingOffUntil: userWalletAddresses.coolingOffUntil })
      .from(userWalletAddresses)
      .where(
        and(
          eq(userWalletAddresses.userId, user.id),
          eq(userWalletAddresses.isActive, false),
          isNotNull(userWalletAddresses.coolingOffUntil),
          gt(userWalletAddresses.coolingOffUntil, now),
        ),
      )
      .orderBy(desc(userWalletAddresses.coolingOffUntil))
      .limit(1);

    const candidates: Date[] = [];
    if (user.recoveryCooldownUntil && user.recoveryCooldownUntil.getTime() > now.getTime()) {
      candidates.push(user.recoveryCooldownUntil);
    }
    if (deactivated?.coolingOffUntil && deactivated.coolingOffUntil.getTime() > now.getTime()) {
      candidates.push(deactivated.coolingOffUntil);
    }

    let relinkCooldownUntil: Date | null = null;
    for (const candidate of candidates) {
      if (!relinkCooldownUntil || candidate.getTime() > relinkCooldownUntil.getTime()) {
        relinkCooldownUntil = candidate;
      }
    }

    return c.json({
      wallets,
      poll_interval_seconds: Math.max(10, resolver.int('wallet_poll_interval_seconds', 30)),
      change_cooldown_hours: resolver.int('wallet_change_cooldown_hours', 4),
      relink_cooling_off_until: relinkCooldownUntil ? relinkCooldownUntil.toISOString() : null,
    });
  });

  router.post('/', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const resolver = await SettingsResolver.load(db, c.env);

    const input = parseOrThrow422(
      z.object({
        address: z.string().min(1).max(64),
        label: z.string().trim().max(64).optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const registry = new WalletRegistryService(db, resolver);
    const { wallet, network } = await registry.registerOrReplace(
      user,
      input.address,
      input.label ?? null,
      { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
    );

    const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
    const balanceSync = new BalanceSyncService(db, resolver, gateway);
    const snapshot = await balanceSync.sync(wallet, true);

    return c.json({ wallet: formatWallet(wallet, snapshot, network, resolver) }, 201);
  });

  router.post('/:wallet/refresh', rateLimitMiddleware('wallet-refresh', 20, 60), async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const walletId = Number.parseInt(c.req.param('wallet'), 10);
    if (!Number.isFinite(walletId) || walletId <= 0) {
      return c.json({ message: 'Linked wallet not found.' }, 404);
    }

    const [row] = await db
      .select({ wallet: userWalletAddresses, network: blockchainNetworks })
      .from(userWalletAddresses)
      .leftJoin(blockchainNetworks, eq(blockchainNetworks.id, userWalletAddresses.networkId))
      .where(
        and(
          eq(userWalletAddresses.id, walletId),
          eq(userWalletAddresses.userId, user.id),
          eq(userWalletAddresses.isActive, true),
        ),
      )
      .limit(1);

    if (!row) {
      return c.json({ message: 'Linked wallet not found.' }, 404);
    }

    const resolver = await SettingsResolver.load(db, c.env);
    const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
    const balanceSync = new BalanceSyncService(db, resolver, gateway);
    const snapshot = await balanceSync.sync(row.wallet, true);

    return c.json({ wallet: formatWallet(row.wallet, snapshot, row.network, resolver) });
  });

  router.delete('/:wallet', async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const walletId = Number.parseInt(c.req.param('wallet'), 10);
    if (!Number.isFinite(walletId) || walletId <= 0) {
      return c.json({ message: 'Linked wallet not found.' }, 404);
    }

    const resolver = await SettingsResolver.load(db, c.env);
    const registry = new WalletRegistryService(db, resolver);
    await registry.remove(user, walletId, {
      ipAddress: c.get('clientIp'),
      userAgent: c.get('userAgent'),
    });

    return c.body(null, 204);
  });

  return router;
}
