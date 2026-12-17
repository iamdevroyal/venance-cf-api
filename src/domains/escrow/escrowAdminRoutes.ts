import { count, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { SettingsResolver } from '../../catalog/settingsCatalog';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import {
  blockchainTransactions,
  disputes,
  escrowDeposits,
  escrowRefunds,
  escrowReleases,
  p2pOrders,
  staffUsers,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { buildPaginatedResponse, normalizePagination } from '../../lib/pagination';
import { rateLimitMiddleware } from '../../lib/rateLimit';
import { parseOrThrow422 } from '../../lib/validation';
import { requireStaffAuth, requireStaffRoles } from '../../middleware/auth';
import { getDb, type AppVariables } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { LedgerService } from '../ledger/ledgerService';
import { P2POrderService } from '../p2p/p2pService';
import { DisputeService, serializeDispute } from './disputeService';
import { serializeEscrowDeposit } from './escrowDepositService';
import { EscrowReconciliationService } from './escrowReconciliationService';
import { EscrowRefundService, serializeEscrowRefund } from './escrowRefundService';
import { EscrowReleaseService, serializeEscrowRelease } from './escrowReleaseService';

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

export function createEscrowAdminRoutes(
  gatewayFactory?: (resolver: SettingsResolver) => BlockchainGateway,
) {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

  router.use('*', requireStaffAuth, requireStaffRoles(), rateLimitMiddleware('admin-api', 120, 60));

  router.get(
    '/escrow/exceptions',
    requireStaffRoles(
      'finance_operator',
      'dispute_officer',
      'compliance_officer',
      'admin',
      'super_admin',
    ),
    async (c) => {
      const db = getDb(c);
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause = eq(escrowDeposits.status, 'exception');
      const [totalRow] = await db.select({ n: count() }).from(escrowDeposits).where(whereClause);

      const rows = await db
        .select({
          deposit: escrowDeposits,
          bt: blockchainTransactions,
        })
        .from(escrowDeposits)
        .leftJoin(
          blockchainTransactions,
          eq(blockchainTransactions.id, escrowDeposits.blockchainTransactionId),
        )
        .where(whereClause)
        .orderBy(desc(escrowDeposits.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ deposit, bt }) => serializeEscrowDeposit(deposit, bt ?? null));
      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.get(
    '/escrow/releases',
    requireStaffRoles(
      'finance_operator',
      'dispute_officer',
      'risk_officer',
      'admin',
      'super_admin',
    ),
    async (c) => {
      const db = getDb(c);
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause = status !== '' ? eq(escrowReleases.status, status) : undefined;
      const [totalRow] = await db.select({ n: count() }).from(escrowReleases).where(whereClause);

      const rows = await db
        .select({
          release: escrowReleases,
          order: {
            id: p2pOrders.id,
            reference: p2pOrders.reference,
            status: p2pOrders.status,
            buyerDestinationAddress: p2pOrders.buyerDestinationAddress,
          },
          approver: {
            id: staffUsers.id,
            name: staffUsers.name,
            email: staffUsers.email,
          },
        })
        .from(escrowReleases)
        .leftJoin(p2pOrders, eq(p2pOrders.id, escrowReleases.orderId))
        .leftJoin(staffUsers, eq(staffUsers.id, escrowReleases.approvedByStaffId))
        .where(whereClause)
        .orderBy(desc(escrowReleases.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ release, order, approver }) =>
        serializeEscrowRelease(release, {
          order: order && order.id ? order : null,
          approvedBy: approver && approver.id ? approver : null,
        }),
      );

      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.get(
    '/escrow/refunds',
    requireStaffRoles(
      'finance_operator',
      'dispute_officer',
      'risk_officer',
      'admin',
      'super_admin',
    ),
    async (c) => {
      const db = getDb(c);
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause = status !== '' ? eq(escrowRefunds.status, status) : undefined;
      const [totalRow] = await db.select({ n: count() }).from(escrowRefunds).where(whereClause);

      const rows = await db
        .select({
          refund: escrowRefunds,
          order: {
            id: p2pOrders.id,
            reference: p2pOrders.reference,
            status: p2pOrders.status,
          },
          deposit: {
            id: escrowDeposits.id,
            txHash: escrowDeposits.txHash,
            amountWei: escrowDeposits.amountWei,
            status: escrowDeposits.status,
          },
        })
        .from(escrowRefunds)
        .leftJoin(p2pOrders, eq(p2pOrders.id, escrowRefunds.orderId))
        .leftJoin(escrowDeposits, eq(escrowDeposits.id, escrowRefunds.escrowDepositId))
        .where(whereClause)
        .orderBy(desc(escrowRefunds.id))
        .limit(perPage)
        .offset(offset);

      const staffIds = Array.from(
        new Set(
          rows
            .flatMap((r) => [r.refund.initiatedByStaffId, r.refund.approvedByStaffId])
            .filter((v): v is number => typeof v === 'number'),
        ),
      );
      const staffRows =
        staffIds.length > 0
          ? await db
              .select({ id: staffUsers.id, name: staffUsers.name, email: staffUsers.email })
              .from(staffUsers)
          : [];
      const staffMap = new Map(staffRows.map((s) => [s.id, s]));

      const items = rows.map(({ refund, order, deposit }) =>
        serializeEscrowRefund(refund, {
          order: order && order.id ? order : null,
          deposit: deposit && deposit.id ? deposit : null,
          initiatedBy: refund.initiatedByStaffId
            ? (staffMap.get(refund.initiatedByStaffId) ?? null)
            : null,
          approvedBy: refund.approvedByStaffId
            ? (staffMap.get(refund.approvedByStaffId) ?? null)
            : null,
        }),
      );

      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.get(
    '/disputes',
    requireStaffRoles(
      'dispute_officer',
      'support_agent',
      'compliance_officer',
      'admin',
      'super_admin',
    ),
    async (c) => {
      const db = getDb(c);
      const status = (c.req.query('status') ?? '').trim();
      const { page, perPage, offset } = normalizePagination(c.req.query('page'), 25);

      const whereClause = status !== '' ? eq(disputes.status, status) : undefined;
      const [totalRow] = await db.select({ n: count() }).from(disputes).where(whereClause);

      const rows = await db
        .select({
          dispute: disputes,
          order: {
            id: p2pOrders.id,
            reference: p2pOrders.reference,
            status: p2pOrders.status,
            expectedDepositWei: p2pOrders.expectedDepositWei,
            fiatAmountKobo: p2pOrders.fiatAmountKobo,
          },
        })
        .from(disputes)
        .leftJoin(p2pOrders, eq(p2pOrders.id, disputes.orderId))
        .where(whereClause)
        .orderBy(desc(disputes.id))
        .limit(perPage)
        .offset(offset);

      const items = rows.map(({ dispute, order }) =>
        serializeDispute(dispute, order && order.id ? order : null),
      );
      return c.json(buildPaginatedResponse(items, Number(totalRow?.n ?? 0), page, perPage));
    },
  );

  router.post(
    '/escrow/reconcile',
    requireStaffRoles('finance_operator', 'risk_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const reconciliation = new EscrowReconciliationService(db, resolver, gateway);
      return c.json(await reconciliation.reconcile());
    },
  );

  router.post(
    '/escrow/releases/:release/approve',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const releaseId = Number.parseInt(c.req.param('release'), 10);
      if (!Number.isFinite(releaseId) || releaseId <= 0) {
        return c.json({ message: 'Escrow release not found.' }, 404);
      }

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new EscrowReleaseService(
        db,
        resolver,
        gateway,
        new LedgerService(db),
        new P2POrderService(db, resolver),
        c.env.JOBS_QUEUE,
      );

      const updated = await service.approveHighValueRelease(releaseId, staff, {
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      return c.json({ release: serializeEscrowRelease(updated) });
    },
  );

  router.post(
    '/escrow/releases/:release/manual-settle',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const releaseId = Number.parseInt(c.req.param('release'), 10);
      if (!Number.isFinite(releaseId) || releaseId <= 0) {
        return c.json({ message: 'Escrow release not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          tx_hash: z.string().length(66, 'The tx hash field must be 66 characters.'),
          notes: z.string().trim().min(5).max(500),
        }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new EscrowReleaseService(
        db,
        resolver,
        gateway,
        new LedgerService(db),
        new P2POrderService(db, resolver),
        c.env.JOBS_QUEUE,
      );

      const updated = await service.recordManualSettlement(
        releaseId,
        staff,
        input.tx_hash,
        input.notes,
        { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
      );

      return c.json({ release: serializeEscrowRelease(updated) });
    },
  );

  router.post(
    '/escrow/deposits/:deposit/refund',
    requireStaffRoles('dispute_officer', 'finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const depositId = Number.parseInt(c.req.param('deposit'), 10);
      if (!Number.isFinite(depositId) || depositId <= 0) {
        return c.json({ message: 'Escrow deposit not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          reason: z.string().trim().min(5).max(255),
          deduct_gas: z.boolean().optional(),
        }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new EscrowRefundService(
        db,
        resolver,
        gateway,
        new LedgerService(db),
        new P2POrderService(db, resolver),
        c.env.JOBS_QUEUE,
      );

      const key =
        c.req.header('X-Idempotency-Key')?.trim() || `staff_refund:${depositId}`;

      const refund = await service.initiateAndExecuteRefund(
        depositId,
        staff,
        input.reason,
        key,
        Boolean(input.deduct_gas),
        { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
      );

      return c.json({ refund: serializeEscrowRefund(refund) });
    },
  );

  router.post(
    '/escrow/refunds/:refund/approve',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const refundId = Number.parseInt(c.req.param('refund'), 10);
      if (!Number.isFinite(refundId) || refundId <= 0) {
        return c.json({ message: 'Escrow refund not found.' }, 404);
      }

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new EscrowRefundService(
        db,
        resolver,
        gateway,
        new LedgerService(db),
        new P2POrderService(db, resolver),
        c.env.JOBS_QUEUE,
      );

      const updated = await service.approveHighValueRefund(refundId, staff, {
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      return c.json({ refund: serializeEscrowRefund(updated) });
    },
  );

  router.post(
    '/escrow/refunds/:refund/manual-settle',
    requireStaffRoles('finance_operator', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const refundId = Number.parseInt(c.req.param('refund'), 10);
      if (!Number.isFinite(refundId) || refundId <= 0) {
        return c.json({ message: 'Escrow refund not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          tx_hash: z.string().length(66, 'The tx hash field must be 66 characters.'),
          notes: z.string().trim().min(5).max(500),
        }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const gateway = gatewayFactory ? gatewayFactory(resolver) : new VeryChainRpcClient(resolver);
      const service = new EscrowRefundService(
        db,
        resolver,
        gateway,
        new LedgerService(db),
        new P2POrderService(db, resolver),
        c.env.JOBS_QUEUE,
      );

      const updated = await service.recordManualRefund(
        refundId,
        staff,
        input.tx_hash,
        input.notes,
        { ipAddress: c.get('clientIp'), userAgent: c.get('userAgent') },
      );

      return c.json({ refund: serializeEscrowRefund(updated) });
    },
  );

  router.post(
    '/escrow/exceptions/:deposit/resolve',
    requireStaffRoles(
      'finance_operator',
      'dispute_officer',
      'compliance_officer',
      'admin',
      'super_admin',
    ),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const depositId = Number.parseInt(c.req.param('deposit'), 10);
      if (!Number.isFinite(depositId) || depositId <= 0) {
        return c.json({ message: 'Escrow deposit not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({
          resolution: z.enum(['rejected', 'refunded']),
          notes: z.string().trim().min(5).max(500),
        }),
        await readJsonBody(c),
      );

      const [deposit] = await db
        .select()
        .from(escrowDeposits)
        .where(eq(escrowDeposits.id, depositId))
        .limit(1);

      if (!deposit) {
        return c.json({ message: 'Escrow deposit not found.' }, 404);
      }

      if (deposit.status !== 'exception') {
        return c.json({ message: 'Deposit is not in exception status.' }, 422);
      }

      const before = { status: deposit.status };
      const [saved] = await db
        .update(escrowDeposits)
        .set({
          status: input.resolution,
          reviewedByStaffId: staff.id,
          resolutionNotes: input.notes,
          updatedAt: new Date(),
        })
        .where(eq(escrowDeposits.id, deposit.id))
        .returning();

      await recordAdminAudit(db, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'escrow.exception_resolved',
        targetType: 'App\\Domains\\Escrow\\Models\\EscrowDeposit',
        targetId: deposit.id,
        reason: input.notes,
        beforeState: before,
        afterState: { status: input.resolution },
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      return c.json({ deposit: serializeEscrowDeposit(saved ?? deposit) });
    },
  );

  router.post(
    '/disputes/:dispute/escalate',
    requireStaffRoles('dispute_officer', 'admin', 'super_admin'),
    async (c) => {
      const db = getDb(c);
      const staff = c.get('staff')!;
      const disputeId = Number.parseInt(c.req.param('dispute'), 10);
      if (!Number.isFinite(disputeId) || disputeId <= 0) {
        return c.json({ message: 'Dispute not found.' }, 404);
      }

      const input = parseOrThrow422(
        z.object({ note: z.string().trim().min(5).max(500) }),
        await readJsonBody(c),
      );

      const resolver = await SettingsResolver.load(db, c.env);
      const disputeService = new DisputeService(db, new P2POrderService(db, resolver));
      const updated = await disputeService.escalate(disputeId, staff, input.note, {
        ipAddress: c.get('clientIp'),
        userAgent: c.get('userAgent'),
      });

      return c.json({ dispute: serializeDispute(updated) });
    },
  );

  return router;
}
