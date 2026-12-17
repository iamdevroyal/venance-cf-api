import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { KoboAmount, WeiAmount } from '../src/lib/precision';
import {
  decryptSecretValue,
  encryptSecretValue,
  generateTotpCode,
  hashSecret,
  hmacHex,
  maskSecretValue,
  sha256Hex,
  verifySecret,
  verifyTotpCode,
} from '../src/lib/crypto';
import { buildPaginatedResponse, normalizePagination } from '../src/lib/pagination';
import { AppHttpError, formatZodErrors } from '../src/lib/validation';
import { z } from 'zod';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

function resolveLocalTestDbUrl(): string | null {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }
  const envPath = resolve(process.cwd(), '../api/.env');
  if (!existsSync(envPath)) {
    return null;
  }
  const content = readFileSync(envPath, 'utf8');
  const vars: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
  }
  if (vars.DB_CONNECTION === 'pgsql' && vars.DB_DATABASE) {
    const auth = vars.DB_PASSWORD
      ? `${encodeURIComponent(vars.DB_USERNAME || 'postgres')}:${encodeURIComponent(vars.DB_PASSWORD)}`
      : encodeURIComponent(vars.DB_USERNAME || 'postgres');
    return `postgres://${auth}@${vars.DB_HOST || '127.0.0.1'}:${vars.DB_PORT || '5432'}/${vars.DB_DATABASE}`;
  }
  return null;
}

describe('Phase 1 Precision, Crypto, Validation & Health', () => {
  it('handles exact 18-decimal WeiAmount and 2-decimal KoboAmount math without floats', () => {
    const oneAndHalf = WeiAmount.fromVeryString('1.500001');
    expect(oneAndHalf.toWei()).toBe('1500001000000000000');
    expect(oneAndHalf.toVeryString()).toBe('1.500001');

    const fee = oneAndHalf.mulBps(50);
    expect(fee.toWei()).toBe('7500005000000000');

    const fromHex = WeiAmount.fromHex('0x0de0b6b3a7640000');
    expect(fromHex.toWei()).toBe('1000000000000000000');

    const naira = KoboAmount.fromNairaString('12500.50');
    expect(naira.toKobo()).toBe('1250050');
    expect(naira.toNairaString()).toBe('12500.50');
    expect(() => naira.sub(KoboAmount.fromKobo('2000000'))).toThrow();
  });

  it('hashes and verifies secrets with PBKDF2, AES-256-GCM, HMAC, and RFC 6238 TOTP', async () => {
    const hashed = await hashSecret('2580', 10_000);
    expect(hashed.startsWith('pbkdf2:sha256:10000:')).toBe(true);
    expect(await verifySecret('2580', hashed)).toBe(true);
    expect(await verifySecret('9999', hashed)).toBe(false);

    const masterKey = 'dGhpc2lzYTMyYnl0ZWJhc2U2NGtleWZvcndlYmNyeXA=';
    const encrypted = await encryptSecretValue('sk_live_verychain_secret_9911', masterKey);
    expect(encrypted.startsWith('enc:v1:')).toBe(true);
    expect(await decryptSecretValue(encrypted, masterKey)).toBe('sk_live_verychain_secret_9911');
    expect(maskSecretValue('sk_live_verychain_secret_9911')).toBe('••••9911');

    const sha = await sha256Hex('token-plain');
    expect(sha).toHaveLength(64);
    const sig = await hmacHex('SHA-512', 'secret', '{"event":"charge.success"}');
    expect(sig).toHaveLength(128);

    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const now = Date.now();
    const code = await generateTotpCode(totpSecret, now);
    expect(await verifyTotpCode(totpSecret, code, 1, now)).toBe(true);
    expect(await verifyTotpCode(totpSecret, '000000', 0, now)).toBe(false);
  });

  it('formats Zod 422 validation errors and pagination metadata matching Laravel', () => {
    const schema = z.object({ phone: z.string().min(10), pin: z.string().length(4) });
    const res = schema.safeParse({ phone: '123', pin: '1' });
    expect(res.success).toBe(false);
    if (!res.success) {
      const formatted = formatZodErrors(res.error);
      expect(formatted.errors.phone?.length).toBe(1);
      expect(formatted.message).toBe(formatted.errors.phone?.[0]);
    }

    const pg = normalizePagination('2', '10');
    expect(pg).toEqual({ page: 2, perPage: 10, offset: 10 });
    expect(buildPaginatedResponse(['a', 'b'], 12, 2, 10)).toEqual({
      data: ['a', 'b'],
      current_page: 2,
      per_page: 10,
      total: 12,
      last_page: 2,
      from: 11,
      to: 12,
    });

    const err = new AppHttpError(409, 'Conflict');
    expect(err.status).toBe(409);
  });

  it('serves GET /api/v1/health with CORS headers against local PostgreSQL', async () => {
    const dbUrl = resolveLocalTestDbUrl();
    if (!dbUrl) {
      return;
    }

    const app = createApp();
    const res = await app.request(
      'https://api.venance.cc/api/v1/health',
      {
        headers: {
          Origin: 'https://app.venance.cc',
        },
      },
      {
        APP_ENV: 'local',
        DATABASE_URL: dbUrl,
        CORS_ALLOW_PAGES_PREVIEW_PATTERNS: 'true',
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.venance.cc');
    const body = (await res.json()) as {
      status: string;
      checks: { database: boolean; cache: boolean; segregated_custody: boolean };
    };
    expect(body.status).toBe('ok');
    expect(body.checks.database).toBe(true);
    expect(body.checks.segregated_custody).toBe(true);
  });
});
