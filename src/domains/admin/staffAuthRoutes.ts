import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { staffUsers } from '../../db/schema';
import type { WorkerEnv } from '../../env';
import {
  decryptSecretValue,
  encryptSecretValue,
  generateBase32TotpSecret,
  verifySecret,
  verifyTotpCode,
} from '../../lib/crypto';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422, throwFieldError } from '../../lib/validation';
import {
  createPersonalAccessToken,
  requireStaffAuth,
  requireStaffRoles,
  revokeTokenById,
} from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import { STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { recordAdminAudit } from './auditService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

async function resolvePlainTotpSecret(stored: string | null, env: WorkerEnv): Promise<string | null> {
  if (!stored) return null;
  if (stored.startsWith('enc:v1:')) {
    const key = env.APP_MASTER_KEY || 'local-dev-master-key-change-me';
    return decryptSecretValue(stored, key);
  }
  return stored;
}

export function createStaffAuthRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.post('/login', rateLimitMiddleware('auth-login', 20, 60), async (c) => {
    const db = getDb(c);
    const input = parseOrThrow422(
      z.object({
        email: z.string().trim().email(),
        password: z.string().min(1),
        totp_code: z.string().regex(/^\d{6}$/).optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const [staff] = await db
      .select()
      .from(staffUsers)
      .where(eq(staffUsers.email, input.email.trim().toLowerCase()))
      .limit(1);

    const validPassword = staff ? await verifySecret(input.password, staff.password) : false;
    if (!staff || !validPassword) {
      throwFieldError('email', 'Invalid staff credentials.');
    }

    if (!staff.isActive) {
      return c.json({ message: 'Staff account is disabled.' }, 403);
    }

    const isProd = (c.env.APP_ENV ?? 'local').toLowerCase() === 'production';
    if (staff.totpEnabledAt === null && isProd) {
      return c.json(
        { message: 'Staff MFA must be enrolled before signing in to production.' },
        403,
      );
    }

    if (staff.totpEnabledAt !== null && staff.totpSecret !== null) {
      const plainSecret = await resolvePlainTotpSecret(staff.totpSecret, c.env);
      const code = String(input.totp_code ?? '');
      if (!plainSecret || !(await verifyTotpCode(plainSecret, code))) {
        throwFieldError('totp_code', 'Valid 6-digit MFA code is required.');
      }
    }

    const now = new Date();
    await db
      .update(staffUsers)
      .set({ lastLoginAt: now, updatedAt: now })
      .where(eq(staffUsers.id, staff.id));

    await recordAdminAudit(db, {
      actorType: STAFF_TOKENABLE_TYPE,
      actorId: staff.id,
      action: 'staff.login',
      targetType: STAFF_TOKENABLE_TYPE,
      targetId: staff.id,
      ipAddress: c.get('clientIp'),
      userAgent: c.get('userAgent'),
    });

    const token = await createPersonalAccessToken(
      db,
      STAFF_TOKENABLE_TYPE,
      staff.id,
      'staff-api',
      ['staff', `role:${staff.role}`],
    );

    return c.json({
      token,
      token_type: 'Bearer',
      staff: {
        id: staff.id,
        name: staff.name,
        email: staff.email,
        role: staff.role,
        mfa_enabled: staff.totpEnabledAt !== null,
      },
    });
  });

  const authed = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();
  authed.use('*', requireStaffAuth, requireStaffRoles(), rateLimitMiddleware('admin-api', 120, 60));

  authed.get('/me', async (c) => {
    const staff = c.get('staff')!;
    return c.json({
      staff: {
        id: staff.id,
        name: staff.name,
        email: staff.email,
        role: staff.role,
        mfa_enabled: staff.totpEnabledAt !== null,
        last_login_at: staff.lastLoginAt ? staff.lastLoginAt.toISOString() : null,
      },
    });
  });

  authed.post('/logout', async (c) => {
    const db = getDb(c);
    const tokenId = c.get('staffTokenId');
    if (tokenId) {
      await revokeTokenById(db, tokenId);
    }
    return c.body(null, 204);
  });

  authed.post('/mfa/setup', async (c) => {
    const db = getDb(c);
    const staff = c.get('staff')!;
    if (staff.totpEnabledAt !== null) {
      throwFieldError('mfa', 'TOTP MFA is already enabled on this staff account.');
    }

    const plainSecret = generateBase32TotpSecret(20);
    const storedSecret = c.env.APP_MASTER_KEY
      ? await encryptSecretValue(plainSecret, c.env.APP_MASTER_KEY)
      : plainSecret;

    await db
      .update(staffUsers)
      .set({ totpSecret: storedSecret, updatedAt: new Date() })
      .where(eq(staffUsers.id, staff.id));

    const issuer = encodeURIComponent('Venance Admin');
    const account = encodeURIComponent(staff.email);

    return c.json({
      secret: plainSecret,
      otpauth_uri: `otpauth://totp/${issuer}:${account}?secret=${plainSecret}&issuer=${issuer}&digits=6&period=30`,
    });
  });

  authed.post('/mfa/confirm', async (c) => {
    const db = getDb(c);
    const staff = c.get('staff')!;
    const input = parseOrThrow422(
      z.object({
        totp_code: z.string().regex(/^\d{6}$/, 'Invalid 6-digit authenticator verification code.'),
      }),
      await readJsonBody(c),
    );

    const plainSecret = await resolvePlainTotpSecret(staff.totpSecret, c.env);
    if (!plainSecret || !(await verifyTotpCode(plainSecret, input.totp_code))) {
      throwFieldError('totp_code', 'Invalid 6-digit authenticator verification code.');
    }

    const now = new Date();
    await db
      .update(staffUsers)
      .set({ totpEnabledAt: now, updatedAt: now })
      .where(eq(staffUsers.id, staff.id));

    await recordAdminAudit(db, {
      actorType: STAFF_TOKENABLE_TYPE,
      actorId: staff.id,
      action: 'staff.mfa_enabled',
      targetType: STAFF_TOKENABLE_TYPE,
      targetId: staff.id,
      ipAddress: c.get('clientIp'),
      userAgent: c.get('userAgent'),
    });

    return c.json({
      mfa_enabled: true,
      totp_enabled_at: now.toISOString(),
    });
  });

  router.route('/', authed);

  return router;
}
