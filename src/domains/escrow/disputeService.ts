import { eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client';
import { disputes } from '../../db/schema';
import { throwFieldError } from '../../lib/validation';
import type { CustomerUserRow, StaffUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { CUSTOMER_TOKENABLE_TYPE, STAFF_TOKENABLE_TYPE } from '../identity/constants';
import type { OrderStatus } from '../p2p/orderStateMachine';
import { P2POrderService, type P2POrderRow } from '../p2p/p2pService';

export type DisputeRow = typeof disputes.$inferSelect;

export function serializeDispute(
  row: DisputeRow,
  order?: {
    id: number;
    reference: string;
    status: string;
    expectedDepositWei: string;
    fiatAmountKobo: number;
  } | null,
) {
  return {
    id: row.id,
    order_id: row.orderId,
    opened_by_user_id: row.openedByUserId,
    assigned_staff_id: row.assignedStaffId,
    reason_code: row.reasonCode,
    description: row.description,
    status: row.status,
    resolution_note: row.resolutionNote,
    resolved_at: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(order !== undefined
      ? {
          order: order
            ? {
                id: order.id,
                reference: order.reference,
                status: order.status,
                expected_deposit_wei: order.expectedDepositWei.split('.')[0] || '0',
                fiat_amount_kobo: order.fiatAmountKobo,
              }
            : null,
        }
      : {}),
  };
}

export class DisputeService {
  constructor(
    private readonly db: Database,
    private readonly orderService: P2POrderService,
  ) {}

  public async open(
    order: P2POrderRow,
    actor: CustomerUserRow,
    reasonCode: string,
    description: string,
  ): Promise<DisputeRow> {
    if (actor.id !== order.makerId && actor.id !== order.takerId) {
      throwFieldError('order', 'Only order participants can open a dispute.');
    }

    return this.db.transaction(async (txDb) => {
      await txDb.execute(sql`SELECT id FROM p2p_orders WHERE id = ${order.id} FOR UPDATE`);

      await this.orderService.transition(
        order.id,
        'disputed',
        CUSTOMER_TOKENABLE_TYPE,
        actor.id,
        `Dispute opened (${reasonCode}).`,
        null,
        txDb,
      );

      const now = new Date();
      const [created] = await txDb
        .insert(disputes)
        .values({
          orderId: order.id,
          openedByUserId: actor.id,
          reasonCode: reasonCode.trim(),
          description: description.trim(),
          status: 'open',
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return created!;
    });
  }

  public async escalate(
    disputeId: number,
    officer: StaffUserRow,
    note: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<DisputeRow> {
    return this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM disputes WHERE id = ${disputeId} FOR UPDATE
      `)) as unknown as Array<{ id: number; order_id: number }>;
      const lockedDispute = rows[0];
      if (!lockedDispute) {
        throwFieldError('dispute', 'Dispute not found.');
      }

      const now = new Date();
      const [updated] = await txDb
        .update(disputes)
        .set({
          assignedStaffId: officer.id,
          status: 'escalated',
          resolutionNote: note.trim(),
          updatedAt: now,
        })
        .where(eq(disputes.id, disputeId))
        .returning();

      const orderRows = (await txDb.execute(sql`
        SELECT id, status FROM p2p_orders WHERE id = ${lockedDispute.order_id} FOR UPDATE
      `)) as unknown as Array<{ id: number; status: OrderStatus }>;

      if (orderRows[0]?.status === 'disputed') {
        await this.orderService.transition(
          lockedDispute.order_id,
          'escalated',
          STAFF_TOKENABLE_TYPE,
          officer.id,
          note,
          null,
          txDb,
        );
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: officer.id,
        action: 'dispute.escalated',
        targetType: 'App\\Domains\\Disputes\\Models\\Dispute',
        targetId: disputeId,
        reason: note,
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return updated!;
    });
  }
}
