import { and, count, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  formatSettingsResponse,
  SETTINGS_BY_KEY,
  SettingsResolver,
  storeEncryptedOrPlainSetting,
  URL_SETTING_KEYS,
  validateAndSyncCustody,
} from '../../catalog/settingsCatalog';
import {
  adminAuditLogs,
  disputes,
  escrowDeposits,
  escrowRefunds,
  escrowReleases,
  kycCases,
  riskAlerts,
  systemSettings,
  userProfiles,
  users,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { AppHttpError, parseOrThrow422, throwFieldError } from '../../lib/validation';
import { requireStaffAuth, requireStaffRoles } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import { ACCOUNT_STATUSES, STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { recordAdminAudit, serializeAuditLogRow } from './auditService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createStaffOpsRoutes() {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireStaffAuth, requireStaffRoles(), rateLimitMiddleware('admin-api', 120, 60));

  router.get('/overview', async (c) => {
    const db = getDb(c);
    const resolver = await SettingsResolver.load(db, c.env);

    const pendingStatuses = [
      'approval_required',
      'pending_approval',
      'pending',
      'queued',
      'broadcasting',
      'awaiting_manual_payout',
    ];

    const [
      usersCount,
      kycCount,
      exceptionsCount,
      releasesCount,
      refundsCount,
      disputesCount,
      riskCount,
    ] = await Promise.all([
      db.select({ n: count() }).from(users),
      db.select({ n: count() }).from(kycCases).where(eq(kycCases.status, 'pending')),
      db.select({ n: count() }).from(escrowDeposits).where(eq(escrowDeposits.status, 'exception')),
      db
        .select({ n: count() })
        .from(escrowReleases)
        .where(inArray(escrowReleases.status, pendingStatuses)),
      db
        .select({ n: count() })
        .from(escrowRefunds)
        .where(inArray(escrowRefunds.status, pendingStatuses)),
      db
        .select({ n: count() })
        .from(disputes)
        .where(inArray(disputes.status, ['open', 'under_review', 'escalated'])),
      db.select({ n: count() }).from(riskAlerts).where(eq(riskAlerts.status, 'open')),
    ]);

    return c.json({
      emergency_pause: resolver.bool('emergency_pause', false),
      swaps_enabled: resolver.bool('swaps_enabled', false),
      store_enabled: resolver.bool('store_enabled', false),
      earn_enabled: resolver.bool('earn_enabled', false),
      loans_enabled: resolver.bool('loans_enabled', false),
      counts: {
        users: Number(usersCount[0]?.n ?? 0),
        pending_kyc: Number(kycCount[0]?.n ?? 0),
        escrow_exceptions: Number(exceptionsCount[0]?.n ?? 0),
        pending_releases: Number(releasesCount[0]?.n ?? 0),
        pending_refunds: Number(refundsCount[0]?.n ?? 0),
        open_disputes: Number(disputesCount[0]?.n ?? 0),
        open_risk_alerts: Number(riskCount[0]?.n ?? 0),
      },
    });
  });

  router.get(
    '/users',
    requireStaffRoles('support_agent', 'compliance_officer', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const q = (c.req.query('q') ?? '').trim();
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const conditions = [];
      if (q !== '') {
        const needle = `%${q}%`;
        conditions.push(
          or(
            ilike(users.phone, needle),
            ilike(sql`COALESCE(${users.recoveryEmail}, '')`, needle),
            ilike(sql`COALESCE(${userProfiles.firstName}, '')`, needle),
            ilike(sql`COALESCE(${userProfiles.middleName}, '')`, needle),
            ilike(sql`COALESCE(${userProfiles.lastName}, '')`, needle),
          ),
        );
      }
      if (status !== '') {
        conditions.push(eq(users.status, status));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [totalRow] = await db
        .select({ n: count() })
        .from(users)
        .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
        .where(whereClause);

      const rows = await db
        .select({
          user: users,
          profile: {
            userId: userProfiles.userId,
            firstName: userProfiles.firstName,
            middleName: userProfiles.middleName,
            lastName: userProfiles.lastName,
            countryCode: userProfiles.countryCode,
          },
        })
        .from(users)
        .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
        .where(whereClause)
        .orderBy(desc(users.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ user, profile }) => ({
        id: user.id,
        phone: user.phone,
        recovery_email: user.recoveryEmail,
        status: user.status,
        kyc_tier: user.kycTier,
        phone_verified_at: user.phoneVerifiedAt ? user.phoneVerifiedAt.toISOString() : null,
        recovery_cooldown_until: user.recoveryCooldownUntil
          ? user.recoveryCooldownUntil.toISOString()
          : null,
        created_at: user.createdAt ? user.createdAt.toISOString() : null,
        updated_at: user.updatedAt ? user.updatedAt.toISOString() : null,
        profile:
          profile && profile.userId
            ? {
                user_id: profile.userId,
                first_name: profile.firstName,
                middle_name: profile.middleName,
                last_name: profile.lastName,
                country_code: profile.countryCode,
              }
            : null,
      }));

      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.patch(
    '/users/:user/status',
    requireStaffRoles('compliance_officer', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const userId = Number.parseInt(c.req.param('user'), 10);
      if (!Number.isFinite(userId) || userId <= 0) {
        return c.json({ message: 'User not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          status: z.enum(ACCOUNT_STATUSES),
          reason: z.string().trim().min(5).max(255),
        }),
        await readJsonBody(c),
      );

      const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!user) {
        return c.json({ message: 'User not found.' }, 404);
      }

      const before = { status: user.status };
      await db
        .update(users)
        .set({ status: input.status, updatedAt: new Date() })
        .where(eq(users.id, user.id));

      await recordAdminAudit(db, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'user.status_updated',
        targetType: 'App\\Models\\User',
        targetId: user.id,
        reason: input.reason,
        beforeState: before,
        afterState: { status: input.status },
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      return c.json({
        user_id: user.id,
        status: input.status,
      });
    },
  );

  router.get(
    '/kyc/cases',
    requireStaffRoles('compliance_officer', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause = ['pending', 'approved', 'rejected'].includes(status)
        ? eq(kycCases.status, status)
        : undefined;

      const [totalRow] = await db.select({ n: count() }).from(kycCases).where(whereClause);

      const rows = await db
        .select({
          kyc: kycCases,
          user: {
            id: users.id,
            phone: users.phone,
            kycTier: users.kycTier,
            status: users.status,
          },
          profile: {
            userId: userProfiles.userId,
            firstName: userProfiles.firstName,
            lastName: userProfiles.lastName,
          },
        })
        .from(kycCases)
        .leftJoin(users, eq(users.id, kycCases.userId))
        .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
        .where(whereClause)
        .orderBy(desc(kycCases.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ kyc, user, profile }) => ({
        id: kyc.id,
        user_id: kyc.userId,
        target_tier: kyc.targetTier,
        status: kyc.status,
        verification_provider: kyc.verificationProvider,
        provider_reference: kyc.providerReference,
        reviewed_by_staff_id: kyc.reviewedByStaffId,
        review_notes: kyc.reviewNotes,
        reviewed_at: kyc.reviewedAt ? kyc.reviewedAt.toISOString() : null,
        created_at: kyc.createdAt ? kyc.createdAt.toISOString() : null,
        updated_at: kyc.updatedAt ? kyc.updatedAt.toISOString() : null,
        user:
          user && user.id
            ? {
                id: user.id,
                phone: user.phone,
                kyc_tier: user.kycTier,
                status: user.status,
                profile:
                  profile && profile.userId
                    ? {
                        user_id: profile.userId,
                        first_name: profile.firstName,
                        last_name: profile.lastName,
                      }
                    : null,
              }
            : null,
      }));

      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/kyc/:kycCase/review',
    requireStaffRoles('compliance_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const caseId = Number.parseInt(c.req.param('kycCase'), 10);
      if (!Number.isFinite(caseId) || caseId <= 0) {
        return c.json({ message: 'KYC case not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          decision: z.enum(['approved', 'rejected']),
          notes: z.string().trim().min(3).max(500),
        }),
        await readJsonBody(c),
      );

      const updatedCase = await db.transaction(async (txDb) => {
        const lockedRows = (await txDb.execute(sql`
          SELECT id, user_id, status, target_tier
          FROM kyc_cases
          WHERE id = ${caseId}
          FOR UPDATE
        `)) as unknown as Array<{
          id: number;
          user_id: number;
          status: string;
          target_tier: number;
        }>;
        const locked = lockedRows[0];
        if (!locked) {
          throw new AppHttpError(404, 'KYC case not found.');
        }

        const before = { status: locked.status };
        const now = new Date();

        const [saved] = await txDb
          .update(kycCases)
          .set({
            status: input.decision,
            reviewedByStaffId: staff.id,
            reviewNotes: input.notes,
            reviewedAt: now,
            updatedAt: now,
          })
          .where(eq(kycCases.id, locked.id))
          .returning();

        if (input.decision === 'approved') {
          const userRows = (await txDb.execute(sql`
            SELECT id, kyc_tier FROM users WHERE id = ${locked.user_id} FOR UPDATE
          `)) as unknown as Array<{ id: number; kyc_tier: number }>;
          const targetUser = userRows[0];
          if (targetUser && locked.target_tier > targetUser.kyc_tier) {
            await txDb
              .update(users)
              .set({ kycTier: locked.target_tier, updatedAt: now })
              .where(eq(users.id, targetUser.id));
          }
        }

        await recordAdminAudit(txDb, {
          actorType: STAFF_TOKENABLE_TYPE,
          actorId: staff.id,
          action: 'kyc.reviewed',
          targetType: 'App\\Domains\\IdentityAccess\\Models\\KycCase',
          targetId: locked.id,
          reason: input.notes,
          beforeState: before,
          afterState: { status: input.decision, target_tier: locked.target_tier },
          ipAddress: c.get('clientIp'),
          userAgent: c.get('userAgent'),
        });

        return saved!;
      });

      return c.json({
        kyc_case: {
          id: updatedCase.id,
          user_id: updatedCase.userId,
          target_tier: updatedCase.targetTier,
          status: updatedCase.status,
          reviewed_by_staff_id: updatedCase.reviewedByStaffId,
          review_notes: updatedCase.reviewNotes,
          reviewed_at: updatedCase.reviewedAt ? updatedCase.reviewedAt.toISOString() : null,
          created_at: updatedCase.createdAt ? updatedCase.createdAt.toISOString() : null,
          updated_at: updatedCase.updatedAt ? updatedCase.updatedAt.toISOString() : null,
        },
      });
    },
  );

  router.get(
    '/risk/alerts',
    requireStaffRoles('compliance_officer', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 50);

      const whereClause = status !== '' ? eq(riskAlerts.status, status) : undefined;
      const [totalRow] = await db.select({ n: count() }).from(riskAlerts).where(whereClause);

      const rows = await db
        .select()
        .from(riskAlerts)
        .where(whereClause)
        .orderBy(desc(riskAlerts.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map((row) => ({
        id: row.id,
        user_id: row.userId,
        order_id: row.orderId,
        escrow_deposit_id: row.escrowDepositId,
        alert_type: row.alertType,
        severity: row.severity,
        status: row.status,
        details: row.details,
        resolved_by_staff_id: row.resolvedByStaffId,
        resolved_at: row.resolvedAt ? row.resolvedAt.toISOString() : null,
        created_at: row.createdAt ? row.createdAt.toISOString() : null,
        updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
      }));

      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/risk/alerts/:alert/resolve',
    requireStaffRoles('compliance_officer', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const alertId = Number.parseInt(c.req.param('alert'), 10);
      if (!Number.isFinite(alertId) || alertId <= 0) {
        return c.json({ message: 'Risk alert not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ notes: z.string().trim().min(5).max(500) }),
        await readJsonBody(c),
      );

      const [alert] = await db
        .select()
        .from(riskAlerts)
        .where(eq(riskAlerts.id, alertId))
        .limit(1);
      if (!alert) {
        return c.json({ message: 'Risk alert not found.' }, 404);
      }

      const before = { status: alert.status };
      const details =
        alert.details && typeof alert.details === 'object' ? { ...alert.details } : {};
      details.resolution_notes = input.notes.trim();
      const now = new Date();

      const [updated] = await db
        .update(riskAlerts)
        .set({
          status: 'resolved',
          resolvedByStaffId: staff.id,
          resolvedAt: now,
          details,
          updatedAt: now,
        })
        .where(eq(riskAlerts.id, alert.id))
        .returning();

      await recordAdminAudit(db, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'risk_alert.resolved',
        targetType: 'App\\Domains\\RiskCompliance\\Models\\RiskAlert',
        targetId: alert.id,
        reason: input.notes,
        beforeState: before,
        afterState: { status: 'resolved' },
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      const row = updated ?? alert;
      return c.json({
        alert: {
          id: row.id,
          user_id: row.userId,
          order_id: row.orderId,
          escrow_deposit_id: row.escrowDepositId,
          alert_type: row.alertType,
          severity: row.severity,
          status: row.status,
          details: row.details,
          resolved_by_staff_id: row.resolvedByStaffId,
          resolved_at: row.resolvedAt ? row.resolvedAt.toISOString() : null,
          created_at: row.createdAt ? row.createdAt.toISOString() : null,
          updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
        },
      });
    },
  );

  router.get(
    '/audit-logs',
    requireStaffRoles('compliance_officer', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 50);

      const [totalRow] = await db.select({ n: count() }).from(adminAuditLogs);
      const rows = await db
        .select()
        .from(adminAuditLogs)
        .orderBy(desc(adminAuditLogs.id))
        .limit(perPage)
        .offset(offset);

      return c.json(
        buildPaginatedResponse(rows.map(serializeAuditLogRow), Number(totalRow?.n ?? 0), page, perPage),
      );
    },
  );

  router.post(
    '/system/emergency-pause',
    requireStaffRoles('risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const resolver = await SettingsResolver.load(db, c.env);

      const input = parseOrThrow422(
        z.object({
          paused: z.boolean(),
          reason: z.string().trim().min(5).max(255),
        }),
        await readJsonBody(c),
      );

      const previous = resolver.bool('emergency_pause', false);
      const nextValue = input.paused ? 'true' : 'false';

      await storeEncryptedOrPlainSetting(
        db,
        c.env,
        staff.id,
        'emergency_pause',
        nextValue,
        'boolean',
        'Global emergency pause halting new orders and escrow settlements.',
        false,
      );

      await recordAdminAudit(db, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'system.emergency_pause_updated',
        targetType: 'App\\Domains\\AdminAudit\\Models\\SystemSetting',
        targetId: 'emergency_pause',
        reason: input.reason,
        beforeState: { emergency_pause: previous },
        afterState: { emergency_pause: input.paused },
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      return c.json({ emergency_pause: input.paused });
    },
  );

  router.get(
    '/settings',
    requireStaffRoles('finance_operator', 'risk_officer', 'compliance_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      return c.json(await formatSettingsResponse(db, c.env));
    },
  );

  router.patch(
    '/settings',
    requireStaffRoles('admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;

      const input = parseOrThrow422(
        z.object({
          settings: z
            .array(
              z.object({
                key: z
                  .string()
                  .min(1)
                  .max(128)
                  .regex(/^[a-z0-9_]+$/),
                value: z.union([z.string().max(1000), z.null()]),
                value_type: z.enum(['boolean', 'integer', 'string']).optional(),
                description: z.string().max(500).optional().nullable(),
                clear_secret: z.boolean().optional(),
              }),
            )
            .min(1),
          reason: z.string().trim().min(5).max(255),
        }),
        await readJsonBody(c),
      );

      const updated = await db.transaction(async (txDb) => {
        const before: Record<string, string | null> = {};
        const after: Record<string, string> = {};
        const pendingCustody: Record<string, string> = {};

        for (const item of input.settings) {
          const def = SETTINGS_BY_KEY.get(item.key);
          const [existing] = await txDb
            .select()
            .from(systemSettings)
            .where(eq(systemSettings.key, item.key))
            .limit(1);

          const isSecret = Boolean(def?.is_secret);
          const valueType = item.value_type ?? existing?.valueType ?? def?.value_type ?? 'string';
          let rawValue = String(item.value ?? '').trim();
          const description = item.description ?? existing?.description ?? def?.description ?? null;

          if (isSecret) {
            const clearSecret = Boolean(item.clear_secret);
            if (rawValue === '' && !clearSecret) {
              continue;
            }

            before[item.key] =
              existing && String(existing.value ?? '').trim() !== '' ? '[REDACTED]' : null;
            after[item.key] = clearSecret ? '[CLEARED]' : '[REDACTED]';

            await storeEncryptedOrPlainSetting(
              txDb,
              c.env,
              staff.id,
              item.key,
              clearSecret ? '' : rawValue,
              'string',
              description,
              !clearSecret,
            );
            continue;
          }

          if (valueType === 'boolean') {
            rawValue = ['1', 'true', 'yes', 'on'].includes(rawValue.toLowerCase())
              ? 'true'
              : 'false';
          } else if (valueType === 'integer') {
            if (!/^-?\d+$/.test(rawValue)) {
              throwFieldError(`settings.${item.key}`, `Setting ${item.key} must be an integer.`);
            }
            rawValue = String(Number.parseInt(rawValue, 10));
          }

          if (def?.options) {
            const lower = rawValue.toLowerCase();
            if (!def.options.includes(lower)) {
              throwFieldError(
                `settings.${item.key}`,
                `Setting ${item.key} must be one of: ${def.options.join(', ')}.`,
              );
            }
            rawValue = lower;
          }

          if (URL_SETTING_KEYS.has(item.key) && rawValue !== '') {
            try {
              const parsedUrl = new URL(rawValue);
              if (!parsedUrl.protocol.startsWith('http')) {
                throw new Error('non-http');
              }
            } catch {
              throwFieldError(`settings.${item.key}`, `Setting ${item.key} must be a valid URL.`);
            }
          }

          if (
            item.key === 'escrow_shared_address' ||
            item.key === 'earn_pool_address' ||
            item.key === 'collateral_vault_address'
          ) {
            rawValue = rawValue.toLowerCase();
          }

          if (
            item.key === 'escrow_shared_address' ||
            item.key === 'escrow_max_liability_wei' ||
            item.key === 'escrow_high_value_threshold_wei' ||
            item.key === 'earn_pool_address' ||
            item.key === 'collateral_vault_address'
          ) {
            pendingCustody[item.key] = rawValue;
          }

          before[item.key] = existing?.value ?? null;
          after[item.key] = rawValue;

          await storeEncryptedOrPlainSetting(
            txDb,
            c.env,
            staff.id,
            item.key,
            rawValue,
            valueType,
            description,
            false,
          );
        }

        if (Object.keys(pendingCustody).length > 0) {
          await validateAndSyncCustody(txDb, c.env, pendingCustody);
        }

        const keys = Object.keys(after);
        const targetSummary =
          keys.length === 1
            ? keys[0]!
            : `batch(${keys.length}):${keys.join(',')}`.slice(0, 64);

        await recordAdminAudit(txDb, {
          actorType: STAFF_TOKENABLE_TYPE,
          actorId: staff.id,
          action: 'system.settings_updated',
          targetType: 'App\\Domains\\AdminAudit\\Models\\SystemSetting',
          targetId: targetSummary,
          reason: input.reason,
          beforeState: before,
          afterState: after,
          ipAddress: c.get('clientIp'),
          userAgent: c.get('userAgent'),
        });

        return after;
      });

      return c.json({
        message: 'System settings updated.',
        updated,
      });
    },
  );

  return router;
}
