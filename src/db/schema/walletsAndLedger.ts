import {
  AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  index,
  numeric,
  pgTable,
  smallint,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './identity';

export const blockchainNetworks = pgTable('blockchain_networks', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  code: varchar('code', { length: 32 }).notNull().unique(),
  name: varchar('name', { length: 64 }).notNull(),
  chainId: bigint('chain_id', { mode: 'number' }).notNull().unique(),
  nativeSymbol: varchar('native_symbol', { length: 16 }).notNull(),
  nativeDecimals: smallint('native_decimals').notNull().default(18),
  rpcUrl: varchar('rpc_url', { length: 255 }).notNull(),
  explorerUrl: varchar('explorer_url', { length: 255 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
});

export const userWalletAddresses = pgTable(
  'user_wallet_addresses',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: bigint('user_id', { mode: 'number' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    networkId: bigint('network_id', { mode: 'number' })
      .notNull()
      .references(() => blockchainNetworks.id),
    address: varchar('address', { length: 42 }).notNull(),
    activeAddressLock: varchar('active_address_lock', { length: 42 }).unique(),
    label: varchar('label', { length: 64 }),
    isPrimary: boolean('is_primary').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
    coolingOffUntil: timestamp('cooling_off_until', { withTimezone: false, mode: 'date' }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: false, mode: 'date' }),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: false, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('user_wallet_addresses_address_index').on(table.address),
    index('user_wallet_addresses_is_active_index').on(table.isActive),
    index('user_wallet_addresses_user_id_is_active_index').on(table.userId, table.isActive),
  ],
);

export const walletBalanceSnapshots = pgTable(
  'wallet_balance_snapshots',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    walletAddressId: bigint('wallet_address_id', { mode: 'number' })
      .notNull()
      .references(() => userWalletAddresses.id, { onDelete: 'cascade' }),
    balanceWei: numeric('balance_wei', { precision: 38, scale: 0 }).notNull(),
    blockNumber: bigint('block_number', { mode: 'number' }),
    rpcProvider: varchar('rpc_provider', { length: 64 }).notNull(),
    isStale: boolean('is_stale').notNull().default(false),
    errorMessage: varchar('error_message', { length: 255 }),
    syncedAt: timestamp('synced_at', { withTimezone: false, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('wallet_balance_snapshots_wallet_address_id_synced_at_index').on(
      table.walletAddressId,
      table.syncedAt,
    ),
  ],
);

export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: varchar('code', { length: 64 }).notNull().unique(),
    name: varchar('name', { length: 128 }).notNull(),
    assetCode: varchar('asset_code', { length: 16 }).notNull(),
    normalBalance: varchar('normal_balance', { length: 8 }).notNull(),
    balanceBaseUnits: numeric('balance_base_units', { precision: 38, scale: 0 }).notNull().default('0'),
    isSystem: boolean('is_system').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [index('ledger_accounts_asset_code_index').on(table.assetCode)],
);

export const ledgerJournals = pgTable(
  'ledger_journals',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    journalType: varchar('journal_type', { length: 16 }).notNull().default('standard'),
    reversesJournalId: bigint('reverses_journal_id', { mode: 'number' }).references(
      (): AnyPgColumn => ledgerJournals.id,
    ),
    referenceType: varchar('reference_type', { length: 64 }),
    referenceId: varchar('reference_id', { length: 64 }),
    description: varchar('description', { length: 255 }).notNull(),
    postedByType: varchar('posted_by_type', { length: 64 }),
    postedById: bigint('posted_by_id', { mode: 'number' }),
    postedAt: timestamp('posted_at', { withTimezone: false, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: false, mode: 'date' }),
  },
  (table) => [
    index('ledger_journals_reference_type_reference_id_index').on(
      table.referenceType,
      table.referenceId,
    ),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    journalId: bigint('journal_id', { mode: 'number' })
      .notNull()
      .references(() => ledgerJournals.id),
    accountId: bigint('account_id', { mode: 'number' })
      .notNull()
      .references(() => ledgerAccounts.id),
    direction: varchar('direction', { length: 8 }).notNull(),
    assetCode: varchar('asset_code', { length: 16 }).notNull(),
    amountBaseUnits: numeric('amount_base_units', { precision: 38, scale: 0 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: false, mode: 'date' }).notNull(),
  },
  (table) => [
    index('ledger_entries_account_id_created_at_index').on(table.accountId, table.createdAt),
    index('ledger_entries_journal_id_direction_index').on(table.journalId, table.direction),
  ],
);
