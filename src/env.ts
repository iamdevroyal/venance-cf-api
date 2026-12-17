import type { Hyperdrive, KVNamespace, Queue } from '@cloudflare/workers-types';

export interface WorkerEnv {
  HYPERDRIVE?: Hyperdrive;
  VENANCE_CACHE?: KVNamespace;
  JOBS_QUEUE?: Queue;

  // Optional direct URL used by local Vitest / CLI scripts outside Wrangler Hyperdrive.
  DATABASE_URL?: string;

  APP_ENV?: string;
  APP_MASTER_KEY?: string;

  VENANCE_INITIAL_MARKET?: string;
  ESCROW_SIGNER_MODE?: string;
  ESCROW_SHARED_ADDRESS?: string;
  EARN_POOL_ADDRESS?: string;
  COLLATERAL_VAULT_ADDRESS?: string;

  SWAPS_ENABLED?: string;
  STORE_ENABLED?: string;
  EARN_ENABLED?: string;
  LOANS_ENABLED?: string;
  VENANCE_EMERGENCY_PAUSE?: string;

  VERYCHAIN_NETWORK_NAME?: string;
  VERYCHAIN_CHAIN_ID?: string;
  VERYCHAIN_RPC_URL?: string;
  VERYCHAIN_FALLBACK_RPC_URL?: string;
  VERYCHAIN_CONFIRMATIONS?: string;
  VERYSCAN_BASE_URL?: string;

  CORS_ALLOWED_ORIGINS?: string;
  CORS_ALLOW_PAGES_PREVIEW_PATTERNS?: string;

  TERMII_API_KEY?: string;
  PAYSTACK_PUBLIC_KEY?: string;
  PAYSTACK_SECRET_KEY?: string;
  STORE_WEBHOOK_SECRET?: string;
  STORE_VTPASS_API_KEY?: string;
  STORE_VTPASS_SECRET_KEY?: string;
  STORE_RELOADLY_CLIENT_ID?: string;
  STORE_RELOADLY_CLIENT_SECRET?: string;
}

export function parseEnvBool(value: string | undefined, fallback = false): boolean {
  if (value === undefined || value === '') {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(normalized);
}

export function parseEnvInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function resolveAllowedOrigins(env: WorkerEnv): string[] {
  const defaults = [
    'https://venance.cc',
    'https://www.venance.cc',
    'https://app.venance.cc',
    'https://admin.venance.cc',
    'https://venance.pages.dev',
    'https://venanceapp.pages.dev',
    'https://venanceadmin.pages.dev',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
    'http://localhost:5173',
    'http://localhost:5174',
  ];

  if (!env.CORS_ALLOWED_ORIGINS) {
    return defaults;
  }

  return Array.from(
    new Set(
      env.CORS_ALLOWED_ORIGINS.split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

export function isOriginAllowed(origin: string | undefined, env: WorkerEnv): string | null {
  if (!origin) {
    return null;
  }

  const allowed = resolveAllowedOrigins(env);
  if (allowed.includes(origin)) {
    return origin;
  }

  if (parseEnvBool(env.CORS_ALLOW_PAGES_PREVIEW_PATTERNS, true)) {
    if (/^https:\/\/([a-z0-9-]+\.)+pages\.dev$/i.test(origin)) {
      return origin;
    }
  }

  return null;
}
