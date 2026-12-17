import { and, desc, eq, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type Database } from '../../db/client';
import {
  kycCases,
  policyConsents,
  riskAlerts,
  userProfiles,
  users,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { hashSecret, sha256Hex, verifySecret } from '../../lib/crypto';
import { rateLimitMiddleware, SlidingRateLimiter } from '../../lib/rateLimit';
import { AppHttpError, parseOrThrow422, throwFieldError } from '../../lib/validation';
import {
  createPersonalAccessToken,
  requireCustomerAuth,
  revokeAllTokens,
  revokeTokenById,
} from '../../middleware/auth';
import {
  getDb,
  type AppVariables,
  type CustomerUserRow,
} from '../../middleware/context';
import { canCustomerAuthenticate, CUSTOMER_TOKENABLE_TYPE } from './constants';
import { OtpService } from './otpService';

function formatCustomer(
  user: CustomerUserRow,
  profile: typeof userProfiles.$inferSelect | null,
) {
  return {
    id: user.id,
    phone: user.phone,
    recovery_email: user.recoveryEmail,
    status: user.status,
    kyc_tier: user.kycTier,
    phone_verified_at: user.phoneVerifiedAt ? user.phoneVerifiedAt.toISOString() : null,
    profile: profile
      ? {
          first_name: profile.firstName,
          middle_name: profile.middleName,
          last_name: profile.lastName,
          date_of_birth: profile.dateOfBirth ?? null,
          country_code: profile.countryCode,
        }
      : null,
  };
}

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

async function loadProfile(
  db: Database,
  userId: number,
): Promise<typeof userProfiles.$inferSelect | null> {
  const [profile] = await db
    .select()
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId))
    .limit(1);
  return profile ?? null;
}

export function createCustomerAuthRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.get('/auth/config', async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const otpService = new OtpService(db, resolver, c.env);

    return c.json({
      otp_enabled: await otpService.isEnabled(),
      otp_provider: await otpService.providerLabel(),
      pin_length: 6,
      wallet_change_cooldown_hours: resolver.int('wallet_change_cooldown_hours', 4),
    });
  });

  router.post('/auth/otp/request', rateLimitMiddleware('otp', 10, 60), async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const otpService = new OtpService(db, resolver, c.env);

    if (!(await otpService.isEnabled())) {
      return c.json(
        {
          message:
            'SMS verification is currently disabled; you can sign in or create an account with your phone number and PIN.',
        },
        503,
      );
    }

    const input = parseOrThrow422(
      z.object({
        phone: z.string().min(1).max(24),
        purpose: z.enum(['register', 'login', 'recovery']),
      }),
      await readJsonBody(c),
    );

    await otpService.issue(input.phone, input.purpose);

    return c.json(
      {
        message: 'Verification code dispatched if the number is eligible.',
        expires_in_minutes: Math.max(1, resolver.int('otp_ttl_minutes', 10)),
      },
      202,
    );
  });

  router.post('/auth/register', rateLimitMiddleware('auth-login', 20, 60), async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const otpService = new OtpService(db, resolver, c.env);
    const otpEnabled = await otpService.isEnabled();

    const input = parseOrThrow422(
      z.object({
        phone: z.string().min(1).max(24),
        otp_code: otpEnabled
          ? z.string().regex(/^\d{6}$/, 'OTP code must be 6 digits.')
          : z.string().regex(/^\d{6}$/).optional().nullable(),
        pin: z.string().regex(/^\d{6}$/, 'PIN must be exactly 6 digits.'),
        first_name: z.string().trim().min(1).max(80),
        middle_name: z.string().trim().max(80).optional().nullable(),
        last_name: z.string().trim().min(1).max(80),
        recovery_email: z.string().trim().email().max(255).optional().nullable(),
        consents: z.object({
          tos_version: z.string().min(1).max(32),
          privacy_version: z.string().min(1).max(32),
          risk_disclosure_version: z.string().min(1).max(32),
        }),
      }),
      await readJsonBody(c),
    );

    const phone = otpService.normalizeNigerianPhone(input.phone);

    const [existingPhone] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.phone, phone))
      .limit(1);
    if (existingPhone) {
      throwFieldError('phone', 'An account with this phone number already exists.');
    }

    const emailNormalized = input.recovery_email?.trim()
      ? input.recovery_email.trim().toLowerCase()
      : null;

    if (emailNormalized) {
      const [existingEmail] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.recoveryEmail, emailNormalized))
        .limit(1);
      if (existingEmail) {
        throwFieldError('recovery_email', 'The recovery email has already been taken.');
      }
    }

    if (otpEnabled) {
      await otpService.verify(phone, 'register', String(input.otp_code ?? ''));
    }

    const pinHash = await hashSecret(input.pin);
    const countryCode = resolver.string('initial_market', 'NG').slice(0, 2).toUpperCase();
    const clientIp = c.get('clientIp');
    const userAgent = c.get('userAgent');

    const { createdUser, createdProfile } = await db.transaction(async (txDb) => {
      const now = new Date();
      const [created] = await txDb
        .insert(users)
        .values({
          phone,
          recoveryEmail: emailNormalized,
          pinHash,
          status: 'active',
          kycTier: 0,
          phoneVerifiedAt: otpEnabled ? now : null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!created) {
        throw new Error('Failed to create customer user.');
      }

      const [profile] = await txDb
        .insert(userProfiles)
        .values({
          userId: created.id,
          firstName: input.first_name.trim(),
          middleName: input.middle_name?.trim() || null,
          lastName: input.last_name.trim(),
          countryCode,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const policies = [
        { type: 'tos', version: input.consents.tos_version },
        { type: 'privacy', version: input.consents.privacy_version },
        { type: 'risk_disclosure', version: input.consents.risk_disclosure_version },
      ];

      await txDb.insert(policyConsents).values(
        policies.map((p) => ({
          userId: created.id,
          policyType: p.type,
          policyVersion: p.version,
          acceptedAt: now,
          ipAddress: clientIp,
          userAgent,
          createdAt: now,
          updatedAt: now,
        })),
      );

      return { createdUser: created, createdProfile: profile ?? null };
    });

    const token = await createPersonalAccessToken(
      db,
      CUSTOMER_TOKENABLE_TYPE,
      createdUser.id,
      'customer-api',
      ['customer'],
    );

    return c.json(
      {
        token,
        token_type: 'Bearer',
        user: formatCustomer(createdUser, createdProfile),
      },
      201,
    );
  });

  router.post('/auth/login', rateLimitMiddleware('auth-login', 20, 60), async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const otpService = new OtpService(db, resolver, c.env);

    const input = parseOrThrow422(
      z.object({
        phone: z.string().min(1).max(24),
        pin: z.string().regex(/^\d{6}$/, 'PIN must be exactly 6 digits.'),
      }),
      await readJsonBody(c),
    );

    const phone = otpService.normalizeNigerianPhone(input.phone);
    const lockKey = `auth:pin-failures:${await sha256Hex(phone)}`;
    const maxAttempts = Math.max(1, resolver.int('pin_max_attempts', 5));
    const decaySeconds = Math.max(60, resolver.int('pin_lockout_minutes', 15) * 60);

    const limiter = new SlidingRateLimiter(c.env.VENANCE_CACHE);
    const lockStatus = await limiter.check(lockKey, maxAttempts, decaySeconds);
    if (!lockStatus.allowed) {
      const hint = (await otpService.isEnabled()) ? ' or use OTP recovery' : '';
      return c.json(
        {
          message: `Too many failed PIN attempts. Try again in ${lockStatus.retryAfterSeconds} seconds${hint}.`,
          retry_after_seconds: lockStatus.retryAfterSeconds,
        },
        429,
      );
    }

    const [user] = await db.select().from(users).where(eq(users.phone, phone)).limit(1);
    const validPin = user ? await verifySecret(input.pin, user.pinHash) : false;

    if (!user || !validPin) {
      const attemptsNow = await limiter.hit(lockKey, decaySeconds);
      if (user && attemptsNow >= maxAttempts) {
        const now = new Date();
        await db.insert(riskAlerts).values({
          userId: user.id,
          alertType: 'customer_pin_lockout',
          severity: 'high',
          status: 'open',
          details: { phone_tail: phone.slice(-4), ip_address: c.get('clientIp') },
          createdAt: now,
          updatedAt: now,
        });
      }
      throwFieldError('phone', 'Invalid phone number or PIN.');
    }

    await limiter.clear(lockKey);

    if (!canCustomerAuthenticate(user.status)) {
      return c.json(
        {
          message: 'Account is not permitted to sign in.',
          account_status: user.status,
        },
        403,
      );
    }

    const profile = await loadProfile(db, user.id);
    const token = await createPersonalAccessToken(
      db,
      CUSTOMER_TOKENABLE_TYPE,
      user.id,
      'customer-api',
      ['customer'],
    );

    return c.json({
      token,
      token_type: 'Bearer',
      user: formatCustomer(user, profile),
    });
  });

  router.post('/auth/login-otp', rateLimitMiddleware('auth-login', 20, 60), async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const otpService = new OtpService(db, resolver, c.env);

    if (!(await otpService.isEnabled())) {
      return c.json(
        {
          message:
            'OTP login is currently unavailable. Please sign in with your phone number and 6-digit PIN.',
        },
        503,
      );
    }

    const input = parseOrThrow422(
      z.object({
        phone: z.string().min(1).max(24),
        otp_code: z.string().regex(/^\d{6}$/, 'OTP code must be 6 digits.'),
        pin: z.string().regex(/^\d{6}$/, 'PIN must be exactly 6 digits.'),
      }),
      await readJsonBody(c),
    );

    const phone = otpService.normalizeNigerianPhone(input.phone);
    const lockKey = `auth:pin-failures:${await sha256Hex(phone)}`;
    const maxAttempts = Math.max(1, resolver.int('pin_max_attempts', 5));
    const decaySeconds = Math.max(60, resolver.int('pin_lockout_minutes', 15) * 60);

    const limiter = new SlidingRateLimiter(c.env.VENANCE_CACHE);
    const lockStatus = await limiter.check(lockKey, maxAttempts, decaySeconds);
    if (!lockStatus.allowed) {
      return c.json(
        {
          message: 'Too many failed PIN attempts. Use OTP recovery or wait for cooldown.',
          retry_after_seconds: lockStatus.retryAfterSeconds,
        },
        429,
      );
    }

    const [user] = await db.select().from(users).where(eq(users.phone, phone)).limit(1);
    const validPin = user ? await verifySecret(input.pin, user.pinHash) : false;
    if (!user || !validPin) {
      await limiter.hit(lockKey, decaySeconds);
      throwFieldError('phone', 'Invalid phone number or PIN.');
    }

    await limiter.clear(lockKey);

    if (!canCustomerAuthenticate(user.status)) {
      return c.json(
        {
          message: 'Account is not permitted to sign in.',
          account_status: user.status,
        },
        403,
      );
    }

    await otpService.verify(phone, 'login', input.otp_code);

    const profile = await loadProfile(db, user.id);
    const token = await createPersonalAccessToken(
      db,
      CUSTOMER_TOKENABLE_TYPE,
      user.id,
      'customer-api',
      ['customer'],
    );

    return c.json({
      token,
      token_type: 'Bearer',
      user: formatCustomer(user, profile),
    });
  });

  router.post('/auth/recover-pin', rateLimitMiddleware('otp', 10, 60), async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);
    const otpService = new OtpService(db, resolver, c.env);

    if (!(await otpService.isEnabled())) {
      return c.json(
        {
          message:
            'Self-service SMS PIN reset is currently unavailable while SMS verification is offline.',
        },
        503,
      );
    }

    const input = parseOrThrow422(
      z.object({
        phone: z.string().min(1).max(24),
        otp_code: z.string().regex(/^\d{6}$/, 'OTP code must be 6 digits.'),
        new_pin: z.string().regex(/^\d{6}$/, 'New PIN must be exactly 6 digits.'),
        recovery_email: z.string().trim().email().optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const phone = otpService.normalizeNigerianPhone(input.phone);
    const [user] = await db.select().from(users).where(eq(users.phone, phone)).limit(1);
    if (!user) {
      throwFieldError('phone', 'Account not found.');
    }

    if (
      user.recoveryEmail !== null &&
      (input.recovery_email ?? '').trim().toLowerCase() !== user.recoveryEmail.toLowerCase()
    ) {
      throwFieldError('recovery_email', 'Recovery email does not match account records.');
    }

    await otpService.verify(phone, 'recovery', input.otp_code);

    const cooldownHours = resolver.int('wallet_change_cooldown_hours', 4);
    const newPinHash = await hashSecret(input.new_pin);
    const cooldownUntil = new Date(Date.now() + cooldownHours * 3600_000);

    await db.transaction(async (txDb) => {
      await txDb
        .update(users)
        .set({
          pinHash: newPinHash,
          recoveryCooldownUntil: cooldownUntil,
          updatedAt: new Date(),
        })
        .where(eq(users.id, user.id));

      await revokeAllTokens(txDb, CUSTOMER_TOKENABLE_TYPE, user.id);
    });

    return c.json({
      message:
        'PIN updated. Active sessions revoked and sensitive changes placed in security cooling-off period.',
      recovery_cooldown_until: cooldownUntil.toISOString(),
    });
  });

  // Authenticated customer endpoints
  router.get('/me', requireCustomerAuth, async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const profile = await loadProfile(db, user.id);
    const consents = await db
      .select()
      .from(policyConsents)
      .where(eq(policyConsents.userId, user.id));

    return c.json({
      user: formatCustomer(user, profile),
      consents: consents.map((item) => ({
        policy_type: item.policyType,
        policy_version: item.policyVersion,
        accepted_at: item.acceptedAt.toISOString(),
      })),
    });
  });

  router.patch('/me', requireCustomerAuth, async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;
    const resolver = await SettingsResolver.load(db, c.env);

    const input = parseOrThrow422(
      z.object({
        first_name: z.string().trim().min(1).max(80),
        middle_name: z.string().trim().max(80).optional().nullable(),
        last_name: z.string().trim().min(1).max(80),
        recovery_email: z
          .union([z.string().trim().email().max(255), z.literal('')])
          .optional()
          .nullable(),
        date_of_birth: z
          .union([
            z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of birth must use YYYY-MM-DD format.'),
            z.literal(''),
          ])
          .optional()
          .nullable(),
      }),
      await readJsonBody(c),
    );

    if (input.date_of_birth && input.date_of_birth >= new Date().toISOString().slice(0, 10)) {
      throwFieldError('date_of_birth', 'Date of birth must be before today.');
    }

    const emailNormalized =
      input.recovery_email && input.recovery_email.trim() !== ''
        ? input.recovery_email.trim().toLowerCase()
        : null;

    if (emailNormalized) {
      const [conflict] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.recoveryEmail, emailNormalized), ne(users.id, user.id)))
        .limit(1);
      if (conflict) {
        throwFieldError('recovery_email', 'The recovery email has already been taken.');
      }
    }

    const countryCode = resolver.string('initial_market', 'NG').slice(0, 2).toUpperCase();

    const { updatedUser, updatedProfile } = await db.transaction(async (txDb) => {
      const now = new Date();
      const [u] = await txDb
        .update(users)
        .set({ recoveryEmail: emailNormalized, updatedAt: now })
        .where(eq(users.id, user.id))
        .returning();

      const existingProfile = await loadProfile(txDb, user.id);
      let p: typeof userProfiles.$inferSelect | undefined;

      if (existingProfile) {
        [p] = await txDb
          .update(userProfiles)
          .set({
            firstName: input.first_name.trim(),
            middleName: input.middle_name?.trim() || null,
            lastName: input.last_name.trim(),
            ...(input.date_of_birth !== undefined
              ? { dateOfBirth: input.date_of_birth || null }
              : {}),
            updatedAt: now,
          })
          .where(eq(userProfiles.id, existingProfile.id))
          .returning();
      } else {
        [p] = await txDb
          .insert(userProfiles)
          .values({
            userId: user.id,
            firstName: input.first_name.trim(),
            middleName: input.middle_name?.trim() || null,
            lastName: input.last_name.trim(),
            dateOfBirth: input.date_of_birth || null,
            countryCode,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
      }

      return { updatedUser: u ?? user, updatedProfile: p ?? null };
    });

    return c.json({
      message: 'Profile details updated.',
      user: formatCustomer(updatedUser, updatedProfile),
    });
  });

  router.post('/me/pin', requireCustomerAuth, async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;

    const input = parseOrThrow422(
      z.object({
        current_pin: z.string().regex(/^\d{6}$/, 'Current PIN must be 6 digits.'),
        new_pin: z.string().regex(/^\d{6}$/, 'New PIN must be 6 digits.'),
      }),
      await readJsonBody(c),
    );

    if (input.current_pin === input.new_pin) {
      throwFieldError('new_pin', 'The new pin and current pin must be different.');
    }

    const ok = await verifySecret(input.current_pin, user.pinHash);
    if (!ok) {
      throwFieldError('current_pin', 'Current 6-digit PIN is incorrect.');
    }

    const newPinHash = await hashSecret(input.new_pin);
    await db
      .update(users)
      .set({ pinHash: newPinHash, updatedAt: new Date() })
      .where(eq(users.id, user.id));

    return c.json({ message: 'Security PIN updated successfully.' });
  });

  router.post('/auth/logout', requireCustomerAuth, async (c) => {
    const db = getDb(c);
    const tokenId = c.get('customerTokenId');
    if (tokenId) {
      await revokeTokenById(db, tokenId);
    }
    return c.body(null, 204);
  });

  router.get('/kyc', requireCustomerAuth, async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;

    const rows = await db
      .select({
        id: kycCases.id,
        targetTier: kycCases.targetTier,
        status: kycCases.status,
        reviewNotes: kycCases.reviewNotes,
        reviewedAt: kycCases.reviewedAt,
        createdAt: kycCases.createdAt,
      })
      .from(kycCases)
      .where(eq(kycCases.userId, user.id))
      .orderBy(desc(kycCases.id));

    return c.json({
      kyc_tier: user.kycTier,
      cases: rows.map((row) => ({
        id: row.id,
        target_tier: row.targetTier,
        status: row.status,
        review_notes: row.reviewNotes,
        reviewed_at: row.reviewedAt ? row.reviewedAt.toISOString() : null,
        created_at: row.createdAt ? row.createdAt.toISOString() : null,
      })),
    });
  });

  router.post('/kyc', requireCustomerAuth, async (c) => {
    const db = getDb(c);
    const user = c.get('customer')!;

    const input = parseOrThrow422(
      z.object({
        target_tier: z.coerce.number().int().refine((v) => v === 1 || v === 2 || v === 3, {
          message: 'Target tier must be 1, 2, or 3.',
        }),
        id_type: z.enum(['bvn', 'nin']),
        id_number: z.string().regex(/^\d{11}$/, 'ID number must be 11 digits.'),
        date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
      }),
      await readJsonBody(c),
    );

    const hashedId = await hashSecret(input.id_number, 50_000);

    const createdCase = await db.transaction(async (txDb) => {
      const now = new Date();
      const profile = await loadProfile(txDb, user.id);

      if (profile) {
        await txDb
          .update(userProfiles)
          .set({
            ...(input.id_type === 'bvn' ? { bvnHash: hashedId } : { ninHash: hashedId }),
            ...(input.date_of_birth ? { dateOfBirth: input.date_of_birth } : {}),
            updatedAt: now,
          })
          .where(eq(userProfiles.id, profile.id));
      }

      const [kc] = await txDb
        .insert(kycCases)
        .values({
          userId: user.id,
          targetTier: input.target_tier,
          status: 'pending',
          submittedPayloadEncrypted: JSON.stringify({
            id_type: input.id_type,
            id_last4: input.id_number.slice(-4),
          }),
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!kc) {
        throw new AppHttpError(500, 'Failed to create KYC case.');
      }

      return kc;
    });

    return c.json(
      {
        kyc_case: {
          id: createdCase.id,
          target_tier: createdCase.targetTier,
          status: createdCase.status,
        },
      },
      201,
    );
  });

  return router;
}
