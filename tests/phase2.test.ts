import { eq, inArray } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import {
  adminAuditLogs,
  kycCases,
  personalAccessTokens,
  staffUsers,
  systemSettings,
  users,
} from '../src/db/schema';
import type { WorkerEnv } from '../src/env';
import { createApp } from '../src/index';
import { generateTotpCode, hashSecret } from '../src/lib/crypto';
import { CUSTOMER_TOKENABLE_TYPE, STAFF_TOKENABLE_TYPE } from '../src/domains/identity/constants';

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
  CORS_ALLOW_PAGES_PREVIEW_PATTERNS: 'true',
};

const createdUserIds: number[] = [];
const createdStaffIds: number[] = [];

afterAll(async () => {
  const handle = createDb({ DATABASE_URL: DB_URL });
  try {
    if (createdUserIds.length > 0) {
      await handle.db
        .delete(personalAccessTokens)
        .where(inArray(personalAccessTokens.tokenableId, createdUserIds));
      await handle.db.delete(users).where(inArray(users.id, createdUserIds));
    }
    if (createdStaffIds.length > 0) {
      await handle.db
        .delete(personalAccessTokens)
        .where(inArray(personalAccessTokens.tokenableId, createdStaffIds));
      await handle.db
        .delete(adminAuditLogs)
        .where(inArray(adminAuditLogs.actorId, createdStaffIds));
      await handle.db.delete(staffUsers).where(inArray(staffUsers.id, createdStaffIds));
    }
    await handle.db
      .delete(systemSettings)
      .where(eq(systemSettings.key, 'termii_api_key'));
  } finally {
    await handle.close();
  }
});

describe('Phase 2 Identity, Sanctum Tokens, Staff MFA & Settings Catalog', () => {
  const app = createApp();
  const suffix = String(Date.now()).slice(-7);
  const testPhone = `+234809${suffix}`;
  const testEmail = `customer.${suffix}@venance.cc`;
  let customerToken = '';
  let customerId = 0;

  it('exposes auth config and registers, logs in, updates profile, updates PIN, and submits KYC', async () => {
    const cfgRes = await app.request('https://api.venance.cc/api/v1/auth/config', {}, testEnv);
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as { otp_enabled: boolean; pin_length: number };
    expect(cfgBody.pin_length).toBe(6);

    const regRes = await app.request(
      'https://api.venance.cc/api/v1/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: testPhone,
          pin: '246810',
          first_name: 'Adaobi',
          last_name: 'Okafor',
          recovery_email: testEmail,
          consents: {
            tos_version: '2026.12.1',
            privacy_version: '2026.12.1',
            risk_disclosure_version: '2026.12.1',
          },
        }),
      },
      testEnv,
    );

    expect(regRes.status).toBe(201);
    const regBody = (await regRes.json()) as {
      token: string;
      token_type: string;
      user: { id: number; phone: string; status: string; profile: { first_name: string } };
    };
    expect(regBody.token_type).toBe('Bearer');
    expect(regBody.token).toContain('|');
    expect(regBody.user.status).toBe('active');
    expect(regBody.user.profile.first_name).toBe('Adaobi');
    customerId = regBody.user.id;
    createdUserIds.push(customerId);

    const loginRes = await app.request(
      'https://api.venance.cc/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: `0809${suffix}`, pin: '246810' }),
      },
      testEnv,
    );
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { token: string };
    customerToken = loginBody.token;

    const patchRes = await app.request(
      'https://api.venance.cc/api/v1/me',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({
          first_name: 'Adaobi',
          middle_name: 'Chidinma',
          last_name: 'Okafor',
          recovery_email: testEmail,
          date_of_birth: '1997-04-12',
        }),
      },
      testEnv,
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      user: { profile: { middle_name: string; date_of_birth: string } };
    };
    expect(patchBody.user.profile.middle_name).toBe('Chidinma');
    expect(patchBody.user.profile.date_of_birth).toBe('1997-04-12');

    const kycRes = await app.request(
      'https://api.venance.cc/api/v1/kyc',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({
          target_tier: 1,
          id_type: 'nin',
          id_number: '12345678901',
        }),
      },
      testEnv,
    );
    expect(kycRes.status).toBe(201);
    const kycBody = (await kycRes.json()) as { kyc_case: { status: string; target_tier: number } };
    expect(kycBody.kyc_case.status).toBe('pending');
    expect(kycBody.kyc_case.target_tier).toBe(1);

    const kycListRes = await app.request(
      'https://api.venance.cc/api/v1/kyc',
      {
        headers: { Authorization: `Bearer ${customerToken}` },
      },
      testEnv,
    );
    expect(kycListRes.status).toBe(200);
    const kycListBody = (await kycListRes.json()) as { cases: Array<{ status: string }> };
    expect(kycListBody.cases.length).toBeGreaterThanOrEqual(1);

    const pinRes = await app.request(
      'https://api.venance.cc/api/v1/me/pin',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({ current_pin: '246810', new_pin: '135790' }),
      },
      testEnv,
    );
    expect(pinRes.status).toBe(200);

    const logoutRes = await app.request(
      'https://api.venance.cc/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${customerToken}` },
      },
      testEnv,
    );
    expect(logoutRes.status).toBe(204);

    // Token revocation check
    const meAfterLogout = await app.request(
      'https://api.venance.cc/api/v1/me',
      {
        headers: { Authorization: `Bearer ${customerToken}` },
      },
      testEnv,
    );
    expect(meAfterLogout.status).toBe(401);
  });

  it('authenticates staff, enrolls TOTP MFA, enforces RBAC, reviews KYC, and updates encrypted settings', async () => {
    const handle = createDb({ DATABASE_URL: DB_URL });
    const staffEmail = `ops.${suffix}@venance.cc`;
    const staffPass = 'SuperSecureOpsPass123!';
    const now = new Date();

    const [insertedStaff] = await handle.db
      .insert(staffUsers)
      .values({
        name: 'Workers Ops Admin',
        email: staffEmail,
        password: await hashSecret(staffPass, 10_000),
        role: 'super_admin',
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await handle.close();

    expect(insertedStaff).toBeDefined();
    createdStaffIds.push(insertedStaff!.id);

    // Initial login before MFA enrollment (allowed in local, blocked in prod)
    const loginRes = await app.request(
      'https://api.venance.cc/api/v1/admin/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: staffEmail, password: staffPass }),
      },
      testEnv,
    );
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as {
      token: string;
      staff: { role: string; mfa_enabled: boolean };
    };
    expect(loginBody.staff.role).toBe('super_admin');
    expect(loginBody.staff.mfa_enabled).toBe(false);
    const staffToken = loginBody.token;

    // Enroll MFA
    const setupRes = await app.request(
      'https://api.venance.cc/api/v1/admin/auth/mfa/setup',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${staffToken}` },
      },
      testEnv,
    );
    expect(setupRes.status).toBe(200);
    const setupBody = (await setupRes.json()) as { secret: string; otpauth_uri: string };
    expect(setupBody.otpauth_uri).toContain('Venance%20Admin');

    const totpCode = await generateTotpCode(setupBody.secret);
    const confirmRes = await app.request(
      'https://api.venance.cc/api/v1/admin/auth/mfa/confirm',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ totp_code: totpCode }),
      },
      testEnv,
    );
    expect(confirmRes.status).toBe(200);

    // Now even with APP_ENV=production, staff login with valid TOTP succeeds
    const prodLoginRes = await app.request(
      'https://api.venance.cc/api/v1/admin/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: staffEmail,
          password: staffPass,
          totp_code: await generateTotpCode(setupBody.secret),
        }),
      },
      { ...testEnv, APP_ENV: 'production' },
    );
    expect(prodLoginRes.status).toBe(200);

    // Overview & Users search
    const overviewRes = await app.request(
      'https://api.venance.cc/api/v1/admin/overview',
      { headers: { Authorization: `Bearer ${staffToken}` } },
      testEnv,
    );
    expect(overviewRes.status).toBe(200);
    const overviewBody = (await overviewRes.json()) as {
      swaps_enabled: boolean;
      counts: { users: number; pending_kyc: number };
    };
    expect(overviewBody.swaps_enabled).toBe(false);
    expect(overviewBody.counts.users).toBeGreaterThanOrEqual(1);

    // Review KYC case submitted in test 1
    const kycCasesRes = await app.request(
      'https://api.venance.cc/api/v1/admin/kyc/cases?status=pending',
      { headers: { Authorization: `Bearer ${staffToken}` } },
      testEnv,
    );
    expect(kycCasesRes.status).toBe(200);
    const kycCasesBody = (await kycCasesRes.json()) as {
      data: Array<{ id: number; user_id: number }>;
    };
    const targetCase = kycCasesBody.data.find((c) => c.user_id === customerId);
    expect(targetCase).toBeDefined();

    const reviewRes = await app.request(
      `https://api.venance.cc/api/v1/admin/kyc/${targetCase!.id}/review`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({ decision: 'approved', notes: 'NIN verified cleanly.' }),
      },
      testEnv,
    );
    expect(reviewRes.status).toBe(200);

    // Reject duplicate custody addresses & store encrypted secret cleanly
    const badCustodyRes = await app.request(
      'https://api.venance.cc/api/v1/admin/settings',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({
          settings: [
            {
              key: 'escrow_shared_address',
              value: '0x1111111111111111111111111111111111111111',
            },
            {
              key: 'earn_pool_address',
              value: '0x1111111111111111111111111111111111111111',
            },
          ],
          reason: 'Attempt invalid overlapping custody addresses',
        }),
      },
      testEnv,
    );
    expect(badCustodyRes.status).toBe(422);

    const secretUpdateRes = await app.request(
      'https://api.venance.cc/api/v1/admin/settings',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({
          settings: [{ key: 'termii_api_key', value: 'TL_live_test_secret_7788' }],
          reason: 'Configure Termii credential encrypted at rest',
        }),
      },
      testEnv,
    );
    expect(secretUpdateRes.status).toBe(200);
    const secretUpdateBody = (await secretUpdateRes.json()) as {
      updated: Record<string, string>;
    };
    expect(secretUpdateBody.updated.termii_api_key).toBe('[REDACTED]');

    const settingsGetRes = await app.request(
      'https://api.venance.cc/api/v1/admin/settings',
      { headers: { Authorization: `Bearer ${staffToken}` } },
      testEnv,
    );
    expect(settingsGetRes.status).toBe(200);
    const settingsGetBody = (await settingsGetRes.json()) as {
      settings: Array<{
        key: string;
        value: string;
        has_value: boolean;
        masked_preview: string | null;
      }>;
    };
    const termiiRow = settingsGetBody.settings.find((s) => s.key === 'termii_api_key');
    expect(termiiRow?.value).toBe('');
    expect(termiiRow?.has_value).toBe(true);
    expect(termiiRow?.masked_preview).toBe('••••7788');
  });

  it('prevents cross-guard token usage between customer and staff Sanctum tokens', async () => {
    expect(CUSTOMER_TOKENABLE_TYPE).toBe('App\\Models\\User');
    expect(STAFF_TOKENABLE_TYPE).toBe('App\\Domains\\IdentityAccess\\Models\\StaffUser');

    // Login customer with updated PIN and grab token
    const custLogin = await app.request(
      'https://api.venance.cc/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: testPhone, pin: '135790' }),
      },
      testEnv,
    );
    expect(custLogin.status).toBe(200);
    const { token: custToken } = (await custLogin.json()) as { token: string };

    // Customer token must NOT authenticate admin endpoints
    const adminWithCustToken = await app.request(
      'https://api.venance.cc/api/v1/admin/overview',
      { headers: { Authorization: `Bearer ${custToken}` } },
      testEnv,
    );
    expect(adminWithCustToken.status).toBe(401);

    // Ensure KYC approval bumped user kyc_tier to 1
    const meRes = await app.request(
      'https://api.venance.cc/api/v1/me',
      { headers: { Authorization: `Bearer ${custToken}` } },
      testEnv,
    );
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as { user: { kyc_tier: number } };
    expect(meBody.user.kyc_tier).toBe(1);
  });
});
