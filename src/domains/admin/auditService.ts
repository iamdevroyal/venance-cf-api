import type { Database } from '../../db/client';
import { adminAuditLogs } from '../../db/schema';

export interface AuditEntryInput {
  actorType: string;
  actorId?: number | null;
  action: string;
  targetType?: string | null;
  targetId?: string | number | null;
  reason?: string | null;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export async function recordAdminAudit(db: Database, input: AuditEntryInput): Promise<void> {
  const targetIdStr =
    input.targetId !== undefined && input.targetId !== null
      ? String(input.targetId).slice(0, 64)
      : null;

  await db.insert(adminAuditLogs).values({
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    action: input.action.slice(0, 100),
    targetType: input.targetType ? input.targetType.slice(0, 64) : null,
    targetId: targetIdStr,
    reason: input.reason ? input.reason.slice(0, 255) : null,
    beforeState: input.beforeState ?? null,
    afterState: input.afterState ?? null,
    ipAddress: input.ipAddress ? input.ipAddress.slice(0, 45) : null,
    userAgent: input.userAgent ?? null,
    createdAt: new Date(),
  });
}

export function serializeAuditLogRow(row: typeof adminAuditLogs.$inferSelect) {
  return {
    id: row.id,
    actor_type: row.actorType,
    actor_id: row.actorId,
    action: row.action,
    target_type: row.targetType,
    target_id: row.targetId,
    reason: row.reason,
    before_state: row.beforeState,
    after_state: row.afterState,
    ip_address: row.ipAddress,
    user_agent: row.userAgent,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
  };
}
