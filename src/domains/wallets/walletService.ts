import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { BlockchainGateway } from '../../clients/verychainRpc';
import type { Database } from '../../db/client';
import {
  blockchainNetworks,
  userWalletAddresses,
  walletBalanceSnapshots,
} from '../../db/schema';
import type { CustomerUserRow } from '../../middleware/context';
import { parsePgTimestamp, throwFieldError } from '../../lib/validation';
import { recordAdminAudit } from '../admin/auditService';
import { CUSTOMER_TOKENABLE_TYPE } from '../identity/constants';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export type WalletRow = typeof userWalletAddresses.$inferSelect;
export type NetworkRow = typeof blockchainNetworks.$inferSelect;
export type SnapshotRow = typeof walletBalanceSnapshots.$inferSelect;

export function normalizeAddress(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(normalized) || normalized === ZERO_ADDRESS) {
    throwFieldError(
      'address',
      'Provide a valid non-zero EVM VeryChain address (0x followed by 40 hex characters).',
    );
  }
  return normalized;
}

function sanitizeProviderName(provider: string): string {
  try {
    const parsed = new URL(provider);
    if (parsed.hostname) {
      return parsed.hostname.slice(0, 64);
    }
  } catch {
    // Non-URL provider identifiers (e.g. test double labels) pass through cleanly.
  }
  return provider.slice(0, 64);
}

export class WalletRegistryService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
  ) {}

  public async registerOrReplace(
    user: CustomerUserRow,
    rawAddress: string,
    label: string | null,
    auditContext: { ipAddress: string; userAgent: string | null },
  ): Promise<{ wallet: WalletRow; network: NetworkRow }> {
    const address = normalizeAddress(rawAddress);
    const chainId = this.resolver.int('verychain_chain_id', 4613);

    if (user.recoveryCooldownUntil && user.recoveryCooldownUntil.getTime() > Date.now()) {
      throwFieldError(
        'address',
        `Wallet changes are temporarily locked during account recovery cooldown until ${user.recoveryCooldownUntil.toISOString()}.`,
      );
    }

    const [network] = await this.db
      .select()
      .from(blockchainNetworks)
      .where(and(eq(blockchainNetworks.chainId, chainId), eq(blockchainNetworks.isActive, true)))
      .limit(1);

    if (!network) {
      throwFieldError('address', 'VeryChain network configuration is unavailable.');
    }

    const wallet = await this.db.transaction(async (txDb) => {
      const [conflict] = await txDb
        .select()
        .from(userWalletAddresses)
        .where(eq(userWalletAddresses.activeAddressLock, address))
        .limit(1);

      if (conflict && conflict.userId !== user.id) {
        throwFieldError(
          'address',
          'This public VeryChain address is already linked to another account.',
        );
      }

      if (conflict && conflict.userId === user.id) {
        if (label !== null && label !== conflict.label) {
          const [updated] = await txDb
            .update(userWalletAddresses)
            .set({ label, updatedAt: new Date() })
            .where(eq(userWalletAddresses.id, conflict.id))
            .returning();
          return updated ?? conflict;
        }
        return conflict;
      }

      const activeWallets = (await txDb.execute(sql`
        SELECT id, address, cooling_off_until
        FROM user_wallet_addresses
        WHERE user_id = ${user.id} AND is_active = true
        FOR UPDATE
      `)) as unknown as Array<{
        id: number;
        address: string;
        cooling_off_until: Date | string | null;
      }>;

      const cooldownHours = this.resolver.int('wallet_change_cooldown_hours', 4);

      const [latestDeactivated] = await txDb
        .select()
        .from(userWalletAddresses)
        .where(
          and(
            eq(userWalletAddresses.userId, user.id),
            eq(userWalletAddresses.isActive, false),
            isNotNull(userWalletAddresses.coolingOffUntil),
          ),
        )
        .orderBy(desc(userWalletAddresses.coolingOffUntil))
        .limit(1);

      if (
        latestDeactivated?.coolingOffUntil &&
        latestDeactivated.coolingOffUntil.getTime() > Date.now()
      ) {
        throwFieldError(
          'address',
          `Wallet address changes are in a security cooling-off window until ${latestDeactivated.coolingOffUntil.toISOString()}.`,
        );
      }

      const maxActive = Math.max(1, this.resolver.int('wallet_max_active_per_user', 1));
      let beforeState: Record<string, unknown> | null = null;
      const now = new Date();

      if (activeWallets.length >= maxActive) {
        for (const existing of activeWallets) {
          const coolUntil = existing.cooling_off_until
            ? parsePgTimestamp(existing.cooling_off_until)
            : null;
          if (coolUntil && coolUntil.getTime() > Date.now()) {
            throwFieldError(
              'address',
              `Existing linked wallet is within its cooling-off window until ${coolUntil.toISOString()}.`,
            );
          }

          beforeState = { previous_address: existing.address };
          await txDb
            .update(userWalletAddresses)
            .set({
              isActive: false,
              isPrimary: false,
              activeAddressLock: null,
              deactivatedAt: now,
              updatedAt: now,
            })
            .where(eq(userWalletAddresses.id, existing.id));
        }
      }

      const coolingOffUntil =
        cooldownHours > 0 ? new Date(now.getTime() + cooldownHours * 3600_000) : null;

      const [created] = await txDb
        .insert(userWalletAddresses)
        .values({
          userId: user.id,
          networkId: network.id,
          address,
          activeAddressLock: address,
          label,
          isPrimary: true,
          isActive: true,
          coolingOffUntil,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!created) {
        throw new Error('Failed to create linked wallet.');
      }

      await recordAdminAudit(txDb, {
        actorType: CUSTOMER_TOKENABLE_TYPE,
        actorId: user.id,
        action: 'wallet.linked',
        targetType: 'App\\Domains\\WalletRegistry\\Models\\UserWalletAddress',
        targetId: created.id,
        beforeState,
        afterState: { address: created.address, chain_id: network.chainId },
        ipAddress: auditContext.ipAddress,
        userAgent: auditContext.userAgent,
      });

      return created;
    });

    return { wallet, network };
  }

  public async remove(
    user: CustomerUserRow,
    walletId: number,
    auditContext: { ipAddress: string; userAgent: string | null },
  ): Promise<void> {
    const [wallet] = await this.db
      .select()
      .from(userWalletAddresses)
      .where(
        and(
          eq(userWalletAddresses.id, walletId),
          eq(userWalletAddresses.userId, user.id),
          eq(userWalletAddresses.isActive, true),
        ),
      )
      .limit(1);

    if (!wallet) {
      throwFieldError('wallet', 'Active linked wallet not found.');
    }

    if (wallet.coolingOffUntil && wallet.coolingOffUntil.getTime() > Date.now()) {
      throwFieldError(
        'wallet',
        `Wallet cannot be removed during the security cooling-off window until ${wallet.coolingOffUntil.toISOString()}.`,
      );
    }

    await this.db.transaction(async (txDb) => {
      const cooldownHours = this.resolver.int('wallet_change_cooldown_hours', 4);
      const now = new Date();
      const coolingOffUntil =
        cooldownHours > 0 ? new Date(now.getTime() + cooldownHours * 3600_000) : null;

      await txDb
        .update(userWalletAddresses)
        .set({
          isActive: false,
          isPrimary: false,
          activeAddressLock: null,
          deactivatedAt: now,
          coolingOffUntil,
          updatedAt: now,
        })
        .where(eq(userWalletAddresses.id, wallet.id));

      await recordAdminAudit(txDb, {
        actorType: CUSTOMER_TOKENABLE_TYPE,
        actorId: user.id,
        action: 'wallet.removed',
        targetType: 'App\\Domains\\WalletRegistry\\Models\\UserWalletAddress',
        targetId: wallet.id,
        beforeState: { address: wallet.address },
        afterState: { deactivated_at: now.toISOString() },
        ipAddress: auditContext.ipAddress,
        userAgent: auditContext.userAgent,
      });
    });
  }
}

export class BalanceSyncService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly gateway: BlockchainGateway,
  ) {}

  public async sync(wallet: WalletRow, forceRefresh = false): Promise<SnapshotRow> {
    const [latest] = await this.db
      .select()
      .from(walletBalanceSnapshots)
      .where(eq(walletBalanceSnapshots.walletAddressId, wallet.id))
      .orderBy(desc(walletBalanceSnapshots.syncedAt), desc(walletBalanceSnapshots.id))
      .limit(1);

    const cacheTtlSeconds = Math.max(5, this.resolver.int('wallet_balance_cache_ttl_seconds', 15));
    const freshCutoff = Date.now() - cacheTtlSeconds * 1000;

    if (
      !forceRefresh &&
      latest &&
      !latest.isStale &&
      latest.syncedAt &&
      latest.syncedAt.getTime() > freshCutoff
    ) {
      return latest;
    }

    const now = new Date();

    try {
      const result = await this.gateway.getNativeBalance(wallet.address);

      const [snapshot] = await this.db
        .insert(walletBalanceSnapshots)
        .values({
          walletAddressId: wallet.id,
          balanceWei: result.balance.toWei(),
          blockNumber: result.blockNumber,
          rpcProvider: sanitizeProviderName(result.provider),
          isStale: false,
          errorMessage: null,
          syncedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await this.db
        .update(userWalletAddresses)
        .set({ lastSyncedAt: now, updatedAt: now })
        .where(eq(userWalletAddresses.id, wallet.id));

      return snapshot!;
    } catch {
      const [staleSnapshot] = await this.db
        .insert(walletBalanceSnapshots)
        .values({
          walletAddressId: wallet.id,
          balanceWei: latest ? String(latest.balanceWei) : '0',
          blockNumber: latest?.blockNumber ?? null,
          rpcProvider: latest?.rpcProvider ?? 'verychain-rpc',
          isStale: true,
          errorMessage: 'VeryChain balance read unavailable; showing last known snapshot.',
          syncedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return staleSnapshot!;
    }
  }
}
