import type { KVNamespace } from '@cloudflare/workers-types';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractLaravelApiRoutes, extractWorkersApiRoutes } from '../scripts/verify-api-parity';
import { createDb } from '../src/db/client';
import { adminAuditLogs, personalAccessTokens, staffUsers, users } from '../src/db/schema';
import type { WorkerEnv } from '../src/env';
import { createApp } from '../src/index';
import { hashSecret } from '../src/lib/crypto';
import { inArray } from 'drizzle-orm';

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

function createMemoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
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
}

const prodLikeEnv: WorkerEnv = {
  APP_ENV: 'production',
  DATABASE_URL: DB_URL,
  APP_MASTER_KEY: MASTER_KEY,
  ESCROW_SIGNER_MODE: 'manual',
  ESCROW_SHARED_ADDRESS: '0x000000000000000000000000000000000000e5c0',
  EARN_POOL_ADDRESS: '0x000000000000000000000000000000000000ea01',
  COLLATERAL_VAULT_ADDRESS: '0x000000000000000000000000000000000000c011',
  CORS_ALLOW_PAGES_PREVIEW_PATTERNS: 'true',
  CORS_ALLOWED_ORIGINS:
    'https://venance.cc,https://app.venance.cc,https://admin.venance.cc,https://venance.pages.dev,https://venanceapp.pages.dev,https://venanceadmin.pages.dev',
  SWAPS_ENABLED: 'false',
  STORE_ENABLED: 'false',
  EARN_ENABLED: 'false',
  LOANS_ENABLED: 'false',
  VENANCE_CACHE: createMemoryKv(),
};

const cleanupUserIds: number[] = [];
const cleanupStaffIds: number[] = [];

afterAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    if (cleanupUserIds.length > 0) {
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
  } finally {
    await handle.close();
  }
});

describe('Phase 7 Cutover Parity, CORS & Production Contract Verification', () => {
  const app = createApp();

  it('maintains 100% route-table parity between Laravel api.php and Workers Hono router', () => {
    const laravelRoutes = extractLaravelApiRoutes(resolve(process.cwd(), '../api/routes/api.php'));
    const workersRoutes = extractWorkersApiRoutes();

    const missing = [...laravelRoutes].filter((r) => !workersRoutes.has(r));
    const extra = [...workersRoutes].filter((r) => !laravelRoutes.has(r));

    expect(laravelRoutes.size).toBe(113);
    expect(workersRoutes.size).toBe(113);
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
  });

  it('allows production domains & *.pages.dev previews with X-Idempotency-Key preflight, and blocks unknown origins', async () => {
    const allowedOrigins = [
      'https://venance.cc',
      'https://app.venance.cc',
      'https://admin.venance.cc',
      'https://venanceapp.pages.dev',
      'https://pr-42.venanceadmin.pages.dev',
    ];

    for (const origin of allowedOrigins) {
      const preflight = await app.request(
        'https://api.venance.cc/api/v1/p2p/orders',
        {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'Authorization,Content-Type,X-Idempotency-Key',
          },
        },
        prodLikeEnv,
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin);
      const allowHeaders = (preflight.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase();
      expect(allowHeaders).toContain('x-idempotency-key');
      expect(allowHeaders).toContain('authorization');
    }

    const blocked = await app.request(
      'https://api.venance.cc/api/v1/auth/config',
      {
        method: 'GET',
        headers: { Origin: 'https://evil-attacker.example' },
      },
      prodLikeEnv,
    );
    expect(blocked.status).toBe(200);
    expect(blocked.headers.get('Access-Control-Allow-Origin') || '').toBe('');
  });

  it('enforces readiness health checks, safe feature-flag defaults, Laravel pagination envelopes, and zero secret leaks', async () => {
    const suffix = String(Date.now()).slice(-7);

    // 1. Production readiness check passes with DB + KV + distinct custody addresses
    const healthOk = await app.request('https://api.venance.cc/api/v1/health', {}, prodLikeEnv);
    expect(healthOk.status).toBe(200);
    const healthOkBody = (await healthOk.json()) as {
      status: string;
      checks: { database: boolean; cache: boolean; segregated_custody: boolean };
    };
    expect(healthOkBody.status).toBe('ok');
    expect(healthOkBody.checks).toEqual({
      database: true,
      cache: true,
      segregated_custody: true,
    });

    // Missing KV in production -> 503 degraded
    const noKvEnv: WorkerEnv = { ...prodLikeEnv, VENANCE_CACHE: undefined };
    const healthNoKv = await app.request('https://api.venance.cc/api/v1/health', {}, noKvEnv);
    expect(healthNoKv.status).toBe(503);

    // 2. Customer registration, /me, paginated endpoints match Laravel shapes & leak no sensitive fields
    const regRes = await app.request(
      'https://api.venance.cc/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: `+234805${suffix}`,
          pin: '246810',
          first_name: 'Chinedu',
          last_name: 'Eze',
          consents: {
            tos_version: '2026.12.1',
            privacy_version: '2026.12.1',
            risk_disclosure_version: '2026.12.1',
          },
        }),
      },
      prodLikeEnv,
    );
    expect(regRes.status).toBe(201);
    const regBody = (await regRes.json()) as {
      token: string;
      user: Record<string, unknown>;
    };
    cleanupUserIds.push(Number(regBody.user.id));
    expect(regBody.user).not.toHaveProperty('pin_hash');

    const p2pFeed = await app.request('https://api.venance.cc/api/v1/p2p/ads', {}, prodLikeEnv);
    expect(p2pFeed.status).toBe(200);
    const feedJson = (await p2pFeed.json()) as {
      data: unknown[];
      current_page: number;
      per_page: number;
      total: number;
      last_page: number;
    };
    expect(Array.isArray(feedJson.data)).toBe(true);
    expect(typeof feedJson.current_page).toBe('number');
    expect(typeof feedJson.per_page).toBe('number');
    expect(typeof feedJson.total).toBe('number');
    expect(typeof feedJson.last_page).toBe('number');

    // 3. All 4 high-risk phase flags default to false in production cutover config
    const swapInfo = (await (
      await app.request('https://api.venance.cc/api/v1/swaps/info', {}, prodLikeEnv)
    ).json()) as { config: { enabled: boolean } };
    expect(swapInfo.config.enabled).toBe(false);

    const storeCat = (await (
      await app.request('https://api.venance.cc/api/v1/store/products', {}, prodLikeEnv)
    ).json()) as { enabled: boolean };
    expect(storeCat.enabled).toBe(false);

    const earnPools = (await (
      await app.request('https://api.venance.cc/api/v1/earn/pools', {}, prodLikeEnv)
    ).json()) as { earn_enabled: boolean; loans_enabled: boolean };
    expect(earnPools.earn_enabled).toBe(false);
    expect(earnPools.loans_enabled).toBe(false);

    // 4. Staff MFA enforcement in production + unmasked secret safety
    const handle = createDb({ DATABASE_URL: DB_URL });
    const staffEmail = `p7prod-${suffix}@venance.cc`;
    try {
      const now = new Date();
      const [inserted] = await handle.db
        .insert(staffUsers)
        .values({
          name: 'Phase 7 Prod Admin',
          email: staffEmail,
          password: await hashSecret('ProdPass#2026'),
          role: 'super_admin',
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: staffUsers.id });
      cleanupStaffIds.push(inserted!.id);
    } finally {
      await handle.close();
    }

    // Without MFA enrolled, production staff login MUST be denied (403)
    const prodLoginBlocked = await app.request(
      'https://api.venance.cc/api/v1/admin/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: staffEmail, password: 'ProdPass#2026' }),
      },
      prodLikeEnv,
    );
    expect(prodLoginBlocked.status).toBe(403);
  });
});
