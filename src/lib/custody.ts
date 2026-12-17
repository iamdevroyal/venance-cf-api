import { inArray } from 'drizzle-orm';
import type { Database } from '../db/client';
import { systemSettings } from '../db/schema';
import type { WorkerEnv } from '../env';

export interface CustodyAddresses {
  escrowSharedAddress: string;
  earnPoolAddress: string;
  collateralVaultAddress: string;
  strictlySegregated: boolean;
}

const DEFAULT_ESCROW = '0x000000000000000000000000000000000000e5c0';
const DEFAULT_EARN = '0x000000000000000000000000000000000000ea01';
const DEFAULT_COLLATERAL = '0x000000000000000000000000000000000000c011';

export function isValidHexAddress(value: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(value.trim()) && value.trim().toLowerCase() !== '0x0000000000000000000000000000000000000000';
}

export async function resolveCustodyAddresses(
  db: Database,
  env: WorkerEnv,
): Promise<CustodyAddresses> {
  const rows = await db
    .select({ key: systemSettings.key, value: systemSettings.value })
    .from(systemSettings)
    .where(
      inArray(systemSettings.key, [
        'escrow_shared_address',
        'earn_pool_address',
        'collateral_vault_address',
      ]),
    );

  const byKey = new Map(rows.map((r) => [r.key, r.value ?? '']));

  const escrowSharedAddress = (
    byKey.get('escrow_shared_address') ||
    env.ESCROW_SHARED_ADDRESS ||
    DEFAULT_ESCROW
  )
    .trim()
    .toLowerCase();

  const earnPoolAddress = (
    byKey.get('earn_pool_address') ||
    env.EARN_POOL_ADDRESS ||
    DEFAULT_EARN
  )
    .trim()
    .toLowerCase();

  const collateralVaultAddress = (
    byKey.get('collateral_vault_address') ||
    env.COLLATERAL_VAULT_ADDRESS ||
    DEFAULT_COLLATERAL
  )
    .trim()
    .toLowerCase();

  const valid =
    isValidHexAddress(escrowSharedAddress) &&
    isValidHexAddress(earnPoolAddress) &&
    isValidHexAddress(collateralVaultAddress);

  const uniqueCount = new Set([escrowSharedAddress, earnPoolAddress, collateralVaultAddress]).size;

  return {
    escrowSharedAddress,
    earnPoolAddress,
    collateralVaultAddress,
    strictlySegregated: valid && uniqueCount === 3,
  };
}
