import { and, eq, ne, sql } from 'drizzle-orm';
import type { Queue } from '@cloudflare/workers-types';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { BlockchainGateway } from '../../clients/verychainRpc';
import type { Database } from '../../db/client';
import {
  escrowDeposits,
  escrowRefunds,
  escrowReleases,
  escrowWalletConfiguration,
} from '../../db/schema';
import { WeiAmount } from '../../lib/precision';
import { throwFieldError } from '../../lib/validation';
import type { StaffUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { LedgerService } from '../ledger/ledgerService';
import { canTransitionOrder, type OrderStatus } from '../p2p/orderStateMachine';
import { P2POrderService } from '../p2p/p2pService';

export type EscrowRefundRow = typeof escrowRefunds.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export function serializeEscrowRefund(
  row: EscrowRefundRow,
  relations?: {
    order?: { id: number; reference: string; status: string } | null;
    deposit?: { id: number; txHash: string; amountWei: string; status: string } | null;
    initiatedBy?: { id: number; name: string; email: string } | null;
    approvedBy?: { id: number; name: string; email: string } | null;
  },
) {
  return {
    id: row.id,
    order_id: row.orderId,
    escrow_deposit_id: row.escrowDepositId,
    idempotency_key: row.idempotencyKey,
    destination_address: row.destinationAddress,
    amount_wei: normalizeInt(row.amountWei),
    gas_deducted_wei: normalizeInt(row.gasDeductedWei),
    tx_hash: row.txHash,
    status: row.status,
    reason: row.reason,
    requires_dual_approval: row.requiresDualApproval,
    initiated_by_staff_id: row.initiatedByStaffId,
    approved_by_staff_id: row.approvedByStaffId,
    approved_at: row.approvedAt ? row.approvedAt.toISOString() : null,
    confirmed_at: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(relations?.order !== undefined ? { order: relations.order } : {}),
    ...(relations?.deposit !== undefined
      ? {
          deposit: relations.deposit
            ? {
                id: relations.deposit.id,
                tx_hash: relations.deposit.txHash,
                amount_wei: normalizeInt(relations.deposit.amountWei),
                status: relations.deposit.status,
              }
            : null,
        }
      : {}),
    ...(relations?.initiatedBy !== undefined ? { initiated_by: relations.initiatedBy } : {}),
    ...(relations?.approvedBy !== undefined ? { approved_by: relations.approvedBy } : {}),
  };
}

export class EscrowRefundService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly gateway: BlockchainGateway,
    private readonly ledgerService: LedgerService,
    private readonly orderService: P2POrderService,
    private readonly queue?: Queue,
  ) {}

  public async initiateAndExecuteRefund(
    depositId: number,
    staff: StaffUserRow,
    reason: string,
    idempotencyKey: string,
    deductRefundGas = false,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<EscrowRefundRow> {
    if (this.resolver.bool('emergency_pause', false)) {
      throwFieldError('escrow', 'Escrow refunds are halted while emergency pause is active.');
    }

    const signerMode = this.resolver.signerMode();

    const refund = await this.db.transaction(async (txDb) => {
      const [existing] = await txDb
        .select()
        .from(escrowRefunds)
        .where(eq(escrowRefunds.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing) {
        return existing;
      }

      const depRows = (await txDb.execute(sql`
        SELECT * FROM escrow_deposits WHERE id = ${depositId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedDeposit = depRows[0];
      if (!lockedDeposit) {
        throwFieldError('deposit', 'Escrow deposit not found.');
      }

      if (String(lockedDeposit.status) === 'refunded') {
        throwFieldError('deposit', 'Deposit has already been refunded.');
      }

      const gross = WeiAmount.fromWei(normalizeInt(String(lockedDeposit.amount_wei)));
      const gasDeduction = deductRefundGas
        ? WeiAmount.fromWei(this.resolver.string('p2p_refund_gas_deduction_wei', '0'))
        : WeiAmount.zero();

      const refundAmount = gross.gt(gasDeduction) ? gross.sub(gasDeduction) : gross;
      const actualGasDeducted = gross.gt(gasDeduction) ? gasDeduction : WeiAmount.zero();

      const [escrowConfig] = await txDb
        .select()
        .from(escrowWalletConfiguration)
        .where(eq(escrowWalletConfiguration.isActive, true))
        .limit(1);

      const threshold = WeiAmount.fromWei(
        normalizeInt(
          escrowConfig?.highValueThresholdWei ??
            this.resolver.string('escrow_high_value_threshold_wei', '5000000000000000000000'),
        ),
      );
      const requiresDual = gross.gte(threshold);

      const initialStatus = requiresDual
        ? 'approval_required'
        : signerMode === 'manual'
          ? 'awaiting_manual_payout'
          : 'pending';

      const now = new Date();
      const orderId = lockedDeposit.order_id ? Number(lockedDeposit.order_id) : null;

      const [created] = await txDb
        .insert(escrowRefunds)
        .values({
          orderId,
          escrowDepositId: depositId,
          idempotencyKey,
          destinationAddress: String(lockedDeposit.from_address),
          amountWei: refundAmount.toWei(),
          gasDeductedWei: actualGasDeducted.toWei(),
          status: initialStatus,
          reason,
          requiresDualApproval: requiresDual,
          initiatedByStaffId: staff.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!created) {
        throw new Error('Failed to initiate escrow refund.');
      }

      if (orderId !== null) {
        const orderRows = (await txDb.execute(sql`
          SELECT id, status FROM p2p_orders WHERE id = ${orderId} FOR UPDATE
        `)) as unknown as Array<{ id: number; status: OrderStatus }>;
        const orderRow = orderRows[0];
        if (
          orderRow &&
          orderRow.status !== 'refund_pending' &&
          canTransitionOrder(orderRow.status, 'refund_pending')
        ) {
          await this.orderService.transition(
            orderId,
            'refund_pending',
            STAFF_TOKENABLE_TYPE,
            staff.id,
            reason,
            null,
            txDb,
          );
        }
      }

      if (requiresDual) {
        await recordAdminAudit(txDb, {
          actorType: STAFF_TOKENABLE_TYPE,
          actorId: staff.id,
          action: 'escrow_refund.dual_approval_required',
          targetType: 'App\\Domains\\Escrow\\Models\\EscrowRefund',
          targetId: created.id,
          reason,
          ipAddress: auditContext?.ipAddress,
          userAgent: auditContext?.userAgent,
        });
      }

      return created;
    });

    if (!refund.requiresDualApproval && signerMode === 'remote' && this.queue) {
      await this.queue.send({ type: 'escrow.refund.broadcast', refundId: refund.id });
    }

    return refund;
  }

  public async approveHighValueRefund(
    refundId: number,
    approver: StaffUserRow,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<EscrowRefundRow> {
    if (this.resolver.bool('emergency_pause', false)) {
      throwFieldError('escrow', 'Escrow refunds are halted while emergency pause is active.');
    }

    const signerMode = this.resolver.signerMode();
    const targetStatus = signerMode === 'manual' ? 'awaiting_manual_payout' : 'pending';

    const updated = await this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM escrow_refunds WHERE id = ${refundId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = rows[0];
      if (!locked) {
        throwFieldError('refund', 'Escrow refund not found.');
      }

      const curStatus = String(locked.status);
      if (
        curStatus === 'confirmed' ||
        curStatus === 'broadcasting' ||
        curStatus === 'pending' ||
        curStatus === 'awaiting_manual_payout'
      ) {
        const [existing] = await txDb
          .select()
          .from(escrowRefunds)
          .where(eq(escrowRefunds.id, refundId))
          .limit(1);
        return existing!;
      }

      if (curStatus !== 'approval_required') {
        throwFieldError('refund', 'Refund is not awaiting dual approval.');
      }

      if (Number(locked.initiated_by_staff_id) === approver.id) {
        throwFieldError('refund', 'Dual approval requires a second distinct staff member.');
      }

      const before = {
        status: curStatus,
        approved_by_staff_id: locked.approved_by_staff_id ?? null,
      };
      const now = new Date();

      const [saved] = await txDb
        .update(escrowRefunds)
        .set({
          approvedByStaffId: approver.id,
          approvedAt: now,
          status: targetStatus,
          updatedAt: now,
        })
        .where(eq(escrowRefunds.id, refundId))
        .returning();

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: approver.id,
        action: 'escrow_refund.approved',
        targetType: 'App\\Domains\\Escrow\\Models\\EscrowRefund',
        targetId: refundId,
        beforeState: before,
        afterState: { status: targetStatus, approved_by_staff_id: approver.id },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return saved!;
    });

    if (signerMode === 'remote' && this.queue) {
      await this.queue.send({ type: 'escrow.refund.broadcast', refundId: updated.id });
    }

    return updated;
  }

  public async recordManualRefund(
    refundId: number,
    operator: StaffUserRow,
    rawTxHash: string,
    notes: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<EscrowRefundRow> {
    if (this.resolver.bool('emergency_pause', false)) {
      throwFieldError('escrow', 'Escrow refunds are halted while emergency pause is active.');
    }

    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError('tx_hash', 'Provide a valid 66-character VeryChain tx hash (0x...).');
    }

    const [fresh] = await this.db
      .select()
      .from(escrowRefunds)
      .where(eq(escrowRefunds.id, refundId))
      .limit(1);

    if (!fresh) {
      throwFieldError('refund', 'Escrow refund not found.');
    }

    if (fresh.status === 'confirmed' && (fresh.txHash ?? '').toLowerCase() === txHash) {
      return fresh;
    }

    if (fresh.status === 'approval_required') {
      throwFieldError(
        'refund',
        'High-value refund must pass dual approval before manual settlement.',
      );
    }

    if (
      fresh.status !== 'awaiting_manual_payout' &&
      fresh.status !== 'failed' &&
      fresh.status !== 'pending'
    ) {
      throwFieldError('refund', `Refund in status ${fresh.status} cannot be manually settled.`);
    }

    const [dupRefund] = await this.db
      .select({ id: escrowRefunds.id })
      .from(escrowRefunds)
      .where(and(eq(escrowRefunds.txHash, txHash), ne(escrowRefunds.id, fresh.id)))
      .limit(1);
    const [dupRelease] = await this.db
      .select({ id: escrowReleases.id })
      .from(escrowReleases)
      .where(eq(escrowReleases.txHash, txHash))
      .limit(1);
    const [dupDeposit] = await this.db
      .select({ id: escrowDeposits.id })
      .from(escrowDeposits)
      .where(eq(escrowDeposits.txHash, txHash))
      .limit(1);

    if (dupRefund || dupRelease || dupDeposit) {
      throwFieldError(
        'tx_hash',
        'Transaction hash is already recorded on another escrow operation.',
      );
    }

    // Verify outbound refund strictly on VeryChain JSON-RPC OUTSIDE DB transaction.
    const chainTx = await this.gateway.getTransactionDetails(txHash);
    const expectedChainId = this.resolver.int('verychain_chain_id', 4613);

    if (
      !chainTx ||
      chainTx.chainId !== expectedChainId ||
      chainTx.receiptSucceeded !== true ||
      chainTx.confirmations < 1
    ) {
      throwFieldError(
        'tx_hash',
        'Refund transaction not found or not yet confirmed succeeded on VeryChain JSON-RPC.',
      );
    }

    const expectedFrom = this.resolver.activeEscrowAddress().toLowerCase();
    if (chainTx.fromAddress.toLowerCase() !== expectedFrom) {
      throwFieldError(
        'tx_hash',
        `Transaction sender (${chainTx.fromAddress}) does not match shared escrow wallet (${expectedFrom}).`,
      );
    }

    if ((chainTx.toAddress ?? '').toLowerCase() !== fresh.destinationAddress.toLowerCase()) {
      throwFieldError(
        'tx_hash',
        'Transaction recipient does not match original sender refund address.',
      );
    }

    const amount = WeiAmount.fromWei(normalizeInt(fresh.amountWei));
    if (chainTx.value.toWei() !== amount.toWei()) {
      throwFieldError(
        'tx_hash',
        `Transaction value (${chainTx.value.toWei()} wei) does not match net refund amount (${amount.toWei()} wei).`,
      );
    }

    const gasDeducted = WeiAmount.fromWei(normalizeInt(fresh.gasDeductedWei));
    const gross = amount.add(gasDeducted);

    return this.db.transaction(async (txDb) => {
      const refRows = (await txDb.execute(sql`
        SELECT * FROM escrow_refunds WHERE id = ${fresh.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedRef = refRows[0];
      if (!lockedRef) {
        throwFieldError('refund', 'Escrow refund not found.');
      }
      if (String(lockedRef.status) === 'confirmed') {
        const [already] = await txDb
          .select()
          .from(escrowRefunds)
          .where(eq(escrowRefunds.id, fresh.id))
          .limit(1);
        return already!;
      }

      const now = new Date();
      const [saved] = await txDb
        .update(escrowRefunds)
        .set({
          txHash,
          status: 'confirmed',
          confirmedAt: now,
          updatedAt: now,
        })
        .where(eq(escrowRefunds.id, fresh.id))
        .returning();

      let depositConfirmedAt: Date | string | null = null;
      if (fresh.escrowDepositId !== null) {
        const depRows = (await txDb.execute(sql`
          SELECT id, confirmed_at FROM escrow_deposits WHERE id = ${fresh.escrowDepositId} FOR UPDATE
        `)) as unknown as Array<{ id: number; confirmed_at: Date | string | null }>;
        depositConfirmedAt = depRows[0]?.confirmed_at ?? null;

        await txDb
          .update(escrowDeposits)
          .set({
            status: 'refunded',
            reviewedByStaffId: operator.id,
            resolutionNotes: notes.trim() || fresh.reason,
            updatedAt: now,
          })
          .where(eq(escrowDeposits.id, fresh.escrowDepositId));
      }

      if (fresh.orderId !== null) {
        const orderRows = (await txDb.execute(sql`
          SELECT id, reference, status FROM p2p_orders WHERE id = ${fresh.orderId} FOR UPDATE
        `)) as unknown as Array<{ id: number; reference: string; status: OrderStatus }>;
        const orderRow = orderRows[0];

        if (orderRow?.status === 'refund_pending') {
          await this.orderService.transition(
            fresh.orderId,
            'refunded',
            STAFF_TOKENABLE_TYPE,
            operator.id,
            fresh.reason,
            { refund_tx_hash: txHash },
            txDb,
          );
        }

        if (depositConfirmedAt !== null && orderRow) {
          const lines = [
            {
              accountCode: 'escrow_liability_open_orders',
              direction: 'debit' as const,
              assetCode: 'VERY' as const,
              amountBaseUnits: gross.toWei(),
            },
            {
              accountCode: 'escrow_asset_onchain',
              direction: 'credit' as const,
              assetCode: 'VERY' as const,
              amountBaseUnits: amount.toWei(),
            },
          ];
          if (!gasDeducted.isZero()) {
            lines.push({
              accountCode: 'platform_fee_revenue',
              direction: 'credit' as const,
              assetCode: 'VERY' as const,
              amountBaseUnits: gasDeducted.toWei(),
            });
          }

          await this.ledgerService.postJournal(
            {
              idempotencyKey: `escrow_refund:${fresh.id}`,
              description: `Escrow refunded to ${fresh.destinationAddress} for order ${orderRow.reference}`,
              lines,
              referenceType: 'App\\Domains\\Escrow\\Models\\EscrowRefund',
              referenceId: String(fresh.id),
              postedByType: STAFF_TOKENABLE_TYPE,
              postedById: operator.id,
            },
            txDb,
          );
        }
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: operator.id,
        action: 'escrow_refund.manual_settled',
        targetType: 'App\\Domains\\Escrow\\Models\\EscrowRefund',
        targetId: fresh.id,
        reason: notes.trim() || fresh.reason,
        afterState: { tx_hash: txHash, amount_wei: amount.toWei() },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return saved!;
    });
  }
}
