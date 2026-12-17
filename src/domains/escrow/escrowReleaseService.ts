import { and, desc, eq, ne, sql } from 'drizzle-orm';
import type { Queue } from '@cloudflare/workers-types';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { BlockchainGateway } from '../../clients/verychainRpc';
import type { Database } from '../../db/client';
import {
  escrowDeposits,
  escrowRefunds,
  escrowReleases,
  escrowWalletConfiguration,
  fees,
  marketTrades,
  paymentRecords,
} from '../../db/schema';
import { WeiAmount } from '../../lib/precision';
import { throwFieldError } from '../../lib/validation';
import type { StaffUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { CUSTOMER_TOKENABLE_TYPE, STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { LedgerService } from '../ledger/ledgerService';
import type { OrderStatus } from '../p2p/orderStateMachine';
import { P2POrderService, type P2POrderRow } from '../p2p/p2pService';

export type EscrowReleaseRow = typeof escrowReleases.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export function serializeEscrowRelease(
  row: EscrowReleaseRow,
  relations?: {
    order?: { id: number; reference: string; status: string; buyerDestinationAddress: string } | null;
    approvedBy?: { id: number; name: string; email: string } | null;
  },
) {
  return {
    id: row.id,
    order_id: row.orderId,
    idempotency_key: row.idempotencyKey,
    destination_address: row.destinationAddress,
    gross_amount_wei: normalizeInt(row.grossAmountWei),
    fee_wei: normalizeInt(row.feeWei),
    net_amount_wei: normalizeInt(row.netAmountWei),
    gas_cost_wei: normalizeInt(row.gasCostWei),
    tx_hash: row.txHash,
    status: row.status,
    requires_dual_approval: row.requiresDualApproval,
    initiated_by_type: row.initiatedByType,
    initiated_by_id: row.initiatedById,
    approved_by_staff_id: row.approvedByStaffId,
    approved_at: row.approvedAt ? row.approvedAt.toISOString() : null,
    broadcast_at: row.broadcastAt ? row.broadcastAt.toISOString() : null,
    confirmed_at: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(relations?.order !== undefined
      ? {
          order: relations.order
            ? {
                id: relations.order.id,
                reference: relations.order.reference,
                status: relations.order.status,
                buyer_destination_address: relations.order.buyerDestinationAddress,
              }
            : null,
        }
      : {}),
    ...(relations?.approvedBy !== undefined ? { approved_by: relations.approvedBy } : {}),
  };
}

export class EscrowReleaseService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly gateway: BlockchainGateway,
    private readonly ledgerService: LedgerService,
    private readonly orderService: P2POrderService,
    private readonly queue?: Queue,
  ) {}

  public async confirmPaymentAndRelease(
    order: P2POrderRow,
    actorType: string,
    actorId: number,
    idempotencyKey: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<EscrowReleaseRow> {
    if (this.resolver.bool('emergency_pause', false)) {
      throwFieldError('escrow', 'Escrow releases are halted while emergency pause is active.');
    }

    if (actorType === CUSTOMER_TOKENABLE_TYPE && actorId !== order.verySellerId) {
      throwFieldError(
        'order',
        'Only the VERY seller (NGN recipient) or an authorized dispute/finance officer can confirm NGN settlement.',
      );
    }

    const signerMode = this.resolver.signerMode();

    const release = await this.db.transaction(async (txDb) => {
      const [existingByKey] = await txDb
        .select()
        .from(escrowReleases)
        .where(eq(escrowReleases.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existingByKey) {
        return existingByKey;
      }

      const orderRows = (await txDb.execute(sql`
        SELECT * FROM p2p_orders WHERE id = ${order.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = orderRows[0];
      if (!locked) {
        throwFieldError('order', 'Order not found.');
      }

      const [existingByOrder] = await txDb
        .select()
        .from(escrowReleases)
        .where(eq(escrowReleases.orderId, order.id))
        .limit(1);
      if (existingByOrder) {
        return existingByOrder;
      }

      const curStatus = String(locked.status) as OrderStatus;
      if (
        curStatus !== 'payment_under_verification' &&
        curStatus !== 'disputed' &&
        curStatus !== 'escalated'
      ) {
        throwFieldError('order', `Order cannot release escrow from status ${curStatus}.`);
      }

      const [latestPayment] = await txDb
        .select()
        .from(paymentRecords)
        .where(eq(paymentRecords.orderId, order.id))
        .orderBy(desc(paymentRecords.id))
        .limit(1);

      if (!latestPayment && curStatus === 'payment_under_verification') {
        throwFieldError('order', 'No NGN payment record exists for this order.');
      }

      const now = new Date();
      if (latestPayment) {
        await txDb
          .update(paymentRecords)
          .set({
            status: 'verified',
            verifiedByType: actorType,
            verifiedById: actorId,
            verifiedAt: now,
            updatedAt: now,
          })
          .where(eq(paymentRecords.id, latestPayment.id));
      }

      const gross = WeiAmount.fromWei(normalizeInt(String(locked.expected_deposit_wei)));
      const fee = WeiAmount.fromWei(normalizeInt(String(locked.fee_wei)));
      const net = gross.sub(fee);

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

      const [created] = await txDb
        .insert(escrowReleases)
        .values({
          orderId: order.id,
          idempotencyKey,
          destinationAddress: String(locked.buyer_destination_address),
          grossAmountWei: gross.toWei(),
          feeWei: fee.toWei(),
          netAmountWei: net.toWei(),
          gasCostWei: '0',
          status: initialStatus,
          requiresDualApproval: requiresDual,
          initiatedByType: actorType,
          initiatedById: actorId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!created) {
        throw new Error('Failed to create escrow release.');
      }

      await this.ledgerService.postJournal(
        {
          idempotencyKey: `escrow_release_reserve:${order.id}`,
          description: `Move open order liability to pending release for ${String(locked.reference)}`,
          lines: [
            {
              accountCode: 'escrow_liability_open_orders',
              direction: 'debit',
              assetCode: 'VERY',
              amountBaseUnits: gross.toWei(),
            },
            {
              accountCode: 'escrow_pending_release_liability',
              direction: 'credit',
              assetCode: 'VERY',
              amountBaseUnits: gross.toWei(),
            },
          ],
          referenceType: 'App\\Domains\\P2PMarketplace\\Models\\P2POrder',
          referenceId: String(order.id),
          postedByType: actorType,
          postedById: actorId,
        },
        txDb,
      );

      if (requiresDual) {
        await recordAdminAudit(txDb, {
          actorType,
          actorId,
          action: 'escrow_release.dual_approval_required',
          targetType: 'App\\Domains\\Escrow\\Models\\EscrowRelease',
          targetId: created.id,
          afterState: { gross_amount_wei: gross.toWei() },
          ipAddress: auditContext?.ipAddress,
          userAgent: auditContext?.userAgent,
        });
      }

      return created;
    });

    if (!release.requiresDualApproval && signerMode === 'remote' && this.queue) {
      await this.queue.send({ type: 'escrow.release.broadcast', releaseId: release.id });
    }

    return release;
  }

  public async approveHighValueRelease(
    releaseId: number,
    approver: StaffUserRow,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<EscrowReleaseRow> {
    if (this.resolver.bool('emergency_pause', false)) {
      throwFieldError('escrow', 'Escrow releases are halted while emergency pause is active.');
    }

    const signerMode = this.resolver.signerMode();
    const targetStatus = signerMode === 'manual' ? 'awaiting_manual_payout' : 'pending';

    const updated = await this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM escrow_releases WHERE id = ${releaseId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = rows[0];
      if (!locked) {
        throwFieldError('release', 'Escrow release not found.');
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
          .from(escrowReleases)
          .where(eq(escrowReleases.id, releaseId))
          .limit(1);
        return existing!;
      }

      if (curStatus !== 'approval_required') {
        throwFieldError('release', 'Release is not awaiting dual approval.');
      }

      if (
        String(locked.initiated_by_type) === STAFF_TOKENABLE_TYPE &&
        Number(locked.initiated_by_id) === approver.id
      ) {
        throwFieldError(
          'release',
          'Dual approval requires a different staff member than the initiator.',
        );
      }

      const before = {
        status: curStatus,
        approved_by_staff_id: locked.approved_by_staff_id ?? null,
      };
      const now = new Date();

      const [saved] = await txDb
        .update(escrowReleases)
        .set({
          approvedByStaffId: approver.id,
          approvedAt: now,
          status: targetStatus,
          updatedAt: now,
        })
        .where(eq(escrowReleases.id, releaseId))
        .returning();

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: approver.id,
        action: 'escrow_release.approved',
        targetType: 'App\\Domains\\Escrow\\Models\\EscrowRelease',
        targetId: releaseId,
        beforeState: before,
        afterState: { status: targetStatus, approved_by_staff_id: approver.id },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return saved!;
    });

    if (signerMode === 'remote' && this.queue) {
      await this.queue.send({ type: 'escrow.release.broadcast', releaseId: updated.id });
    }

    return updated;
  }

  /**
   * Option 2 (D1): Operator-signed manual payout workflow verified live on VeryChain JSON-RPC.
   */
  public async recordManualSettlement(
    releaseId: number,
    operator: StaffUserRow,
    rawTxHash: string,
    notes: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<EscrowReleaseRow> {
    if (this.resolver.bool('emergency_pause', false)) {
      throwFieldError('escrow', 'Escrow releases are halted while emergency pause is active.');
    }

    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError('tx_hash', 'Provide a valid 66-character VeryChain tx hash (0x...).');
    }

    const [fresh] = await this.db
      .select()
      .from(escrowReleases)
      .where(eq(escrowReleases.id, releaseId))
      .limit(1);

    if (!fresh) {
      throwFieldError('release', 'Escrow release not found.');
    }

    if (fresh.status === 'confirmed' && (fresh.txHash ?? '').toLowerCase() === txHash) {
      return fresh;
    }

    if (fresh.status === 'approval_required') {
      throwFieldError(
        'release',
        'High-value release must pass dual approval before manual settlement.',
      );
    }

    if (
      fresh.status !== 'awaiting_manual_payout' &&
      fresh.status !== 'failed' &&
      fresh.status !== 'pending'
    ) {
      throwFieldError('release', `Release in status ${fresh.status} cannot be manually settled.`);
    }

    const [dupRelease] = await this.db
      .select({ id: escrowReleases.id })
      .from(escrowReleases)
      .where(and(eq(escrowReleases.txHash, txHash), ne(escrowReleases.id, fresh.id)))
      .limit(1);
    const [dupRefund] = await this.db
      .select({ id: escrowRefunds.id })
      .from(escrowRefunds)
      .where(eq(escrowRefunds.txHash, txHash))
      .limit(1);
    const [dupDeposit] = await this.db
      .select({ id: escrowDeposits.id })
      .from(escrowDeposits)
      .where(eq(escrowDeposits.txHash, txHash))
      .limit(1);

    if (dupRelease || dupRefund || dupDeposit) {
      throwFieldError(
        'tx_hash',
        'Transaction hash is already recorded on another escrow operation.',
      );
    }

    // Verify outbound payout strictly on VeryChain JSON-RPC OUTSIDE DB transaction.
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
        'Release transaction not found or not yet confirmed succeeded on VeryChain JSON-RPC.',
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
        'Transaction recipient does not match locked buyer destination address.',
      );
    }

    const net = WeiAmount.fromWei(normalizeInt(fresh.netAmountWei));
    if (chainTx.value.toWei() !== net.toWei()) {
      throwFieldError(
        'tx_hash',
        `Transaction value (${chainTx.value.toWei()} wei) does not match net release amount (${net.toWei()} wei).`,
      );
    }

    const gross = WeiAmount.fromWei(normalizeInt(fresh.grossAmountWei));
    const fee = WeiAmount.fromWei(normalizeInt(fresh.feeWei));

    return this.db.transaction(async (txDb) => {
      const relRows = (await txDb.execute(sql`
        SELECT * FROM escrow_releases WHERE id = ${fresh.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedRel = relRows[0];
      if (!lockedRel) {
        throwFieldError('release', 'Escrow release not found.');
      }

      if (String(lockedRel.status) === 'confirmed') {
        const [already] = await txDb
          .select()
          .from(escrowReleases)
          .where(eq(escrowReleases.id, fresh.id))
          .limit(1);
        return already!;
      }

      const orderRows = (await txDb.execute(sql`
        SELECT * FROM p2p_orders WHERE id = ${fresh.orderId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedOrder = orderRows[0];
      if (!lockedOrder) {
        throwFieldError('order', 'Order not found.');
      }

      const now = new Date();
      const [saved] = await txDb
        .update(escrowReleases)
        .set({
          txHash,
          gasCostWei: '0',
          status: 'confirmed',
          broadcastAt: now,
          confirmedAt: now,
          updatedAt: now,
        })
        .where(eq(escrowReleases.id, fresh.id))
        .returning();

      const lines = [
        {
          accountCode: 'escrow_pending_release_liability',
          direction: 'debit' as const,
          assetCode: 'VERY' as const,
          amountBaseUnits: gross.toWei(),
        },
        {
          accountCode: 'escrow_asset_onchain',
          direction: 'credit' as const,
          assetCode: 'VERY' as const,
          amountBaseUnits: net.toWei(),
        },
      ];
      if (!fee.isZero()) {
        lines.push({
          accountCode: 'platform_fee_revenue',
          direction: 'credit' as const,
          assetCode: 'VERY' as const,
          amountBaseUnits: fee.toWei(),
        });
      }

      const { journal } = await this.ledgerService.postJournal(
        {
          idempotencyKey: `escrow_release_settled:${fresh.id}`,
          description: `Escrow released to ${fresh.destinationAddress} for order ${String(lockedOrder.reference)}`,
          lines,
          referenceType: 'App\\Domains\\Escrow\\Models\\EscrowRelease',
          referenceId: String(fresh.id),
          postedByType: STAFF_TOKENABLE_TYPE,
          postedById: operator.id,
        },
        txDb,
      );

      if (!fee.isZero()) {
        await txDb.insert(fees).values({
          orderId: fresh.orderId,
          assetCode: 'VERY',
          feeWei: fee.toWei(),
          ledgerJournalId: journal.id,
          recordedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }

      await this.orderService.transition(
        fresh.orderId,
        'completed',
        STAFF_TOKENABLE_TYPE,
        operator.id,
        'Escrow released on-chain to locked buyer destination.',
        { release_tx_hash: txHash },
        txDb,
      );

      const [existingTrade] = await txDb
        .select({ id: marketTrades.id })
        .from(marketTrades)
        .where(eq(marketTrades.orderId, fresh.orderId))
        .limit(1);

      if (!existingTrade) {
        await txDb.insert(marketTrades).values({
          orderId: fresh.orderId,
          assetCode: 'VERY',
          fiatCurrency: 'NGN',
          priceKoboPerVery: Number(lockedOrder.price_kobo_per_very),
          volumeWei: normalizeInt(String(lockedOrder.base_very_amount_wei)),
          fiatAmountKobo: Number(lockedOrder.fiat_amount_kobo),
          isValidForIndex: true,
          executedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: operator.id,
        action: 'escrow_release.manual_settled',
        targetType: 'App\\Domains\\Escrow\\Models\\EscrowRelease',
        targetId: fresh.id,
        reason: notes.trim(),
        afterState: { tx_hash: txHash, net_amount_wei: net.toWei() },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return saved!;
    });
  }
}
