import type { Queue } from '@cloudflare/workers-types';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { BlockchainGateway, ChainTransactionData } from '../../clients/verychainRpc';
import type { VeryScanClient } from '../../clients/veryscan';
import type { Database } from '../../db/client';
import {
  blockchainNetworks,
  blockchainTransactionEvents,
  blockchainTransactions,
  escrowDeposits,
  p2pOrders,
  riskAlerts,
} from '../../db/schema';
import { WeiAmount } from '../../lib/precision';
import { throwFieldError } from '../../lib/validation';
import type { CustomerUserRow } from '../../middleware/context';
import { CUSTOMER_TOKENABLE_TYPE } from '../identity/constants';
import { LedgerService } from '../ledger/ledgerService';
import type { OrderStatus } from '../p2p/orderStateMachine';
import { P2POrderService, type P2POrderRow } from '../p2p/p2pService';
import { ZERO_ADDRESS } from '../wallets/walletService';

export type EscrowDepositRow = typeof escrowDeposits.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export function serializeEscrowDeposit(
  row: EscrowDepositRow,
  bt?: typeof blockchainTransactions.$inferSelect | null,
) {
  return {
    id: row.id,
    order_id: row.orderId,
    tx_hash: row.txHash,
    blockchain_transaction_id: row.blockchainTransactionId,
    from_address: row.fromAddress,
    to_address: row.toAddress,
    amount_wei: normalizeInt(row.amountWei),
    status: row.status,
    exception_reason: row.exceptionReason,
    submitted_by_user_id: row.submittedByUserId,
    reviewed_by_staff_id: row.reviewedByStaffId,
    resolution_notes: row.resolutionNotes,
    confirmed_at: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(bt !== undefined
      ? {
          blockchain_transaction: bt
            ? {
                id: bt.id,
                tx_hash: bt.txHash,
                from_address: bt.fromAddress,
                to_address: bt.toAddress,
                value_wei: normalizeInt(bt.valueWei),
                block_number: bt.blockNumber,
                block_hash: bt.blockHash,
                receipt_status: bt.receiptStatus,
                confirmations: bt.confirmations,
                rpc_provider: bt.rpcProvider,
              }
            : null,
        }
      : {}),
  };
}

export class EscrowDepositService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly gateway: BlockchainGateway,
    private readonly orderService: P2POrderService,
    private readonly ledgerService: LedgerService,
    private readonly queue?: Queue,
  ) {}

  public async submitHintAndVerify(
    order: P2POrderRow,
    seller: CustomerUserRow,
    rawTxHash: string,
  ): Promise<EscrowDepositRow> {
    if (seller.id !== order.verySellerId) {
      throwFieldError('order', 'Only the VERY seller can submit a deposit transaction hash.');
    }

    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError(
        'tx_hash',
        'Provide a valid 66-character EVM transaction hash (0x...).',
      );
    }

    const deposit = await this.verifyTransactionForOrder(txHash, order, seller);
    if (
      this.queue &&
      (deposit.status === 'submitted' || deposit.status === 'confirming')
    ) {
      await this.queue
        .send(
          {
            type: 'escrow.deposit.verify',
            depositId: deposit.id,
            orderId: deposit.orderId ?? order.id,
            txHash: deposit.txHash,
            attempt: 1,
          },
          { delaySeconds: 30 },
        )
        .catch(() => undefined);
    }
    return deposit;
  }

  public async verifyTransactionForOrder(
    rawTxHash: string,
    hintedOrder: P2POrderRow | null = null,
    submittedBy: CustomerUserRow | null = null,
  ): Promise<EscrowDepositRow> {
    const txHash = rawTxHash.trim().toLowerCase();
    const chainId = this.resolver.int('verychain_chain_id', 4613);

    const [network] = await this.db
      .select()
      .from(blockchainNetworks)
      .where(eq(blockchainNetworks.chainId, chainId))
      .limit(1);

    if (!network) {
      throw new Error(`Blockchain network missing for chainId ${chainId}`);
    }

    const [existingDeposit] = await this.db
      .select()
      .from(escrowDeposits)
      .where(eq(escrowDeposits.txHash, txHash))
      .limit(1);

    if (
      existingDeposit &&
      hintedOrder &&
      existingDeposit.orderId !== null &&
      existingDeposit.orderId !== hintedOrder.id
    ) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: submittedBy?.id ?? null,
        orderId: hintedOrder.id,
        escrowDepositId: existingDeposit.id,
        alertType: 'duplicate_tx_hash_attempt',
        severity: 'high',
        status: 'open',
        details: { tx_hash: txHash, allocated_order_id: existingDeposit.orderId },
        createdAt: now,
        updatedAt: now,
      });

      throwFieldError('tx_hash', 'This transaction hash is already allocated to another order.');
    }

    // External JSON-RPC read happens strictly OUTSIDE any DB transaction/lock.
    const chainTx = await this.gateway.getTransactionDetails(txHash);
    const escrowAddress = (
      hintedOrder?.escrowAddress || this.resolver.activeEscrowAddress()
    ).toLowerCase();

    if (!chainTx) {
      return this.db.transaction(async (txDb) => {
        if (hintedOrder && hintedOrder.status === 'awaiting_very_deposit') {
          await this.orderService.transition(
            hintedOrder.id,
            'deposit_submitted',
            CUSTOMER_TOKENABLE_TYPE,
            submittedBy?.id ?? null,
            'Transaction hash hint submitted.',
            null,
            txDb,
          );
          await this.orderService.transition(
            hintedOrder.id,
            'awaiting_chain_confirmation',
            CUSTOMER_TOKENABLE_TYPE,
            submittedBy?.id ?? null,
            'Awaiting VeryChain transaction inclusion.',
            null,
            txDb,
          );
        }

        return this.upsertDeposit(txDb, txHash, {
          orderId: hintedOrder?.id ?? null,
          blockchainTransactionId: null,
          fromAddress: hintedOrder?.sellerLinkedAddress ?? ZERO_ADDRESS,
          toAddress: escrowAddress,
          amountWei: '0',
          status: 'submitted',
          exceptionReason: null,
          submittedByUserId: submittedBy?.id ?? null,
          confirmedAt: null,
        });
      });
    }

    // Pre-fetch candidate order + canonical block hash BEFORE opening DB transaction if confirmations met.
    const requiredConfirmations = Math.max(
      1,
      this.resolver.int('verychain_confirmations_required', 12),
    );
    const candidateOrder =
      hintedOrder ?? (await this.findUniqueCandidateOrder(chainTx.fromAddress, chainTx.value));

    const exceptionReason = this.evaluateExceptionReason(
      chainTx.toAddress,
      escrowAddress,
      chainTx.fromAddress,
      chainTx.value,
      chainTx.receiptSucceeded,
      candidateOrder,
    );

    let canonicalBlockHash: string | null = null;
    if (
      exceptionReason === null &&
      chainTx.blockNumber !== null &&
      chainTx.confirmations >= requiredConfirmations
    ) {
      canonicalBlockHash = await this.gateway.getBlockHash(chainTx.blockNumber);
    }

    return this.db.transaction(async (txDb) => {
      const bt = await this.upsertBlockchainTx(txDb, network.id, chainTx);
      const now = new Date();

      await txDb.insert(blockchainTransactionEvents).values({
        blockchainTransactionId: bt.id,
        eventType: 'rpc_observed',
        blockNumber: chainTx.blockNumber,
        blockHash: chainTx.blockHash,
        details: {
          confirmations: chainTx.confirmations,
          receipt_succeeded: chainTx.receiptSucceeded,
        },
        observedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      if (exceptionReason !== null) {
        return this.routeToExceptionQueue(
          txDb,
          chainTx.txHash,
          bt.id,
          chainTx.fromAddress,
          chainTx.toAddress ?? escrowAddress,
          chainTx.value.toWei(),
          exceptionReason,
          candidateOrder,
          submittedBy,
        );
      }

      const order = candidateOrder!;

      if (chainTx.blockNumber === null || chainTx.confirmations < requiredConfirmations) {
        const orderRows = (await txDb.execute(sql`
          SELECT id, status FROM p2p_orders WHERE id = ${order.id} FOR UPDATE
        `)) as unknown as Array<{ id: number; status: OrderStatus }>;
        const lockedStatus = orderRows[0]?.status;

        if (lockedStatus === 'awaiting_very_deposit') {
          await this.orderService.transition(
            order.id,
            'deposit_submitted',
            CUSTOMER_TOKENABLE_TYPE,
            submittedBy?.id ?? null,
            null,
            null,
            txDb,
          );
          await this.orderService.transition(
            order.id,
            'awaiting_chain_confirmation',
            CUSTOMER_TOKENABLE_TYPE,
            submittedBy?.id ?? null,
            `Confirmations ${chainTx.confirmations} below threshold.`,
            null,
            txDb,
          );
        } else if (lockedStatus === 'deposit_submitted') {
          await this.orderService.transition(
            order.id,
            'awaiting_chain_confirmation',
            CUSTOMER_TOKENABLE_TYPE,
            submittedBy?.id ?? null,
            null,
            null,
            txDb,
          );
        }

        return this.upsertDeposit(txDb, chainTx.txHash, {
          orderId: order.id,
          blockchainTransactionId: bt.id,
          fromAddress: chainTx.fromAddress,
          toAddress: chainTx.toAddress ?? escrowAddress,
          amountWei: chainTx.value.toWei(),
          status: 'confirming',
          exceptionReason: null,
          submittedByUserId: submittedBy?.id ?? null,
          confirmedAt: null,
        });
      }

      // Reorg check using canonical block hash retrieved before TX
      if (canonicalBlockHash !== null && chainTx.blockHash !== null && canonicalBlockHash !== chainTx.blockHash) {
        await txDb.insert(blockchainTransactionEvents).values({
          blockchainTransactionId: bt.id,
          eventType: 'reorg_detected',
          blockNumber: chainTx.blockNumber,
          blockHash: canonicalBlockHash,
          details: { expected_block_hash: chainTx.blockHash },
          observedAt: now,
          createdAt: now,
          updatedAt: now,
        });

        return this.routeToExceptionQueue(
          txDb,
          chainTx.txHash,
          bt.id,
          chainTx.fromAddress,
          chainTx.toAddress ?? escrowAddress,
          chainTx.value.toWei(),
          'chain_reorg_detected',
          order,
          submittedBy,
        );
      }

      const lockedRows = (await txDb.execute(sql`
        SELECT id, reference, status FROM p2p_orders WHERE id = ${order.id} FOR UPDATE
      `)) as unknown as Array<{ id: number; reference: string; status: OrderStatus }>;
      const locked = lockedRows[0];
      if (!locked) {
        throwFieldError('order', 'Order not found.');
      }

      const deposit = await this.upsertDeposit(txDb, chainTx.txHash, {
        orderId: locked.id,
        blockchainTransactionId: bt.id,
        fromAddress: chainTx.fromAddress,
        toAddress: chainTx.toAddress ?? escrowAddress,
        amountWei: chainTx.value.toWei(),
        status: 'confirmed',
        exceptionReason: null,
        submittedByUserId: submittedBy?.id ?? null,
        confirmedAt: now,
      });

      let curStatus = locked.status;
      if (curStatus === 'awaiting_very_deposit') {
        const res = await this.orderService.transition(
          locked.id,
          'deposit_submitted',
          CUSTOMER_TOKENABLE_TYPE,
          submittedBy?.id ?? null,
          null,
          null,
          txDb,
        );
        curStatus = res.status as OrderStatus;
      }
      if (curStatus === 'deposit_submitted') {
        const res = await this.orderService.transition(
          locked.id,
          'awaiting_chain_confirmation',
          CUSTOMER_TOKENABLE_TYPE,
          submittedBy?.id ?? null,
          null,
          null,
          txDb,
        );
        curStatus = res.status as OrderStatus;
      }
      if (curStatus === 'awaiting_chain_confirmation') {
        await this.orderService.transition(
          locked.id,
          'escrow_funded',
          'App\\Domains\\Escrow\\Models\\BlockchainTransaction',
          bt.id,
          `Verified ${chainTx.confirmations} confirmations on VeryChain.`,
          { tx_hash: chainTx.txHash, block_number: chainTx.blockNumber },
          txDb,
        );
        await this.orderService.transition(
          locked.id,
          'awaiting_settlement_payment',
          'App\\Domains\\Escrow\\Models\\BlockchainTransaction',
          bt.id,
          'Escrow finality met; NGN settlement payment instructions unlocked.',
          null,
          txDb,
        );
      }

      await this.ledgerService.postJournal(
        {
          idempotencyKey: `escrow_deposit:${chainTx.txHash}`,
          description: `Escrow deposit confirmed for order ${locked.reference}`,
          lines: [
            {
              accountCode: 'escrow_asset_onchain',
              direction: 'debit',
              assetCode: 'VERY',
              amountBaseUnits: chainTx.value.toWei(),
            },
            {
              accountCode: 'escrow_liability_open_orders',
              direction: 'credit',
              assetCode: 'VERY',
              amountBaseUnits: chainTx.value.toWei(),
            },
          ],
          referenceType: 'App\\Domains\\P2PMarketplace\\Models\\P2POrder',
          referenceId: String(locked.id),
        },
        txDb,
      );

      return deposit;
    });
  }

  private evaluateExceptionReason(
    toAddress: string | null,
    escrowAddress: string,
    fromAddress: string,
    value: WeiAmount,
    receiptSucceeded: boolean | null,
    order: P2POrderRow | null,
  ): string | null {
    if (receiptSucceeded === false) {
      return 'failed_onchain_receipt';
    }
    if (!toAddress || toAddress.toLowerCase() !== escrowAddress.toLowerCase()) {
      return 'wrong_recipient';
    }
    if (!order) {
      return 'unmatched_deposit';
    }
    if (fromAddress.toLowerCase() !== order.sellerLinkedAddress.toLowerCase()) {
      return 'unexpected_sender_or_hijack_attempt';
    }
    const expected = WeiAmount.fromWei(normalizeInt(order.expectedDepositWei));
    if (!value.equals(expected)) {
      return value.lt(expected) ? 'short_deposit' : 'overpayment_deposit';
    }
    if (
      order.status === 'expired' ||
      order.status === 'cancelled' ||
      (order.status === 'awaiting_very_deposit' && order.depositDeadlineAt.getTime() < Date.now())
    ) {
      return 'late_deposit_after_deadline';
    }
    return null;
  }

  private async routeToExceptionQueue(
    txDb: Database,
    txHash: string,
    btId: number,
    fromAddress: string,
    toAddress: string,
    amountWei: string,
    reason: string,
    order: P2POrderRow | null,
    submittedBy: CustomerUserRow | null,
  ): Promise<EscrowDepositRow> {
    const unbindOrder =
      reason === 'unexpected_sender_or_hijack_attempt' ||
      reason === 'wrong_recipient' ||
      reason === 'unmatched_deposit';
    const linkedOrderId = unbindOrder ? null : (order?.id ?? null);

    const deposit = await this.upsertDeposit(txDb, txHash, {
      orderId: linkedOrderId,
      blockchainTransactionId: btId,
      fromAddress,
      toAddress,
      amountWei,
      status: 'exception',
      exceptionReason: reason,
      submittedByUserId: submittedBy?.id ?? null,
      confirmedAt: null,
    });

    const now = new Date();
    await txDb.insert(riskAlerts).values({
      userId: submittedBy?.id ?? order?.verySellerId ?? null,
      orderId: order?.id ?? null,
      escrowDepositId: deposit.id,
      alertType: reason,
      severity:
        reason === 'unexpected_sender_or_hijack_attempt' || reason === 'chain_reorg_detected'
          ? 'high'
          : 'medium',
      status: 'open',
      details: {
        tx_hash: txHash,
        from: fromAddress,
        to: toAddress,
        amount_wei: amountWei,
      },
      createdAt: now,
      updatedAt: now,
    });

    return deposit;
  }

  private async findUniqueCandidateOrder(
    fromAddress: string,
    value: WeiAmount,
  ): Promise<P2POrderRow | null> {
    const candidates = await this.db
      .select()
      .from(p2pOrders)
      .where(
        and(
          eq(p2pOrders.sellerLinkedAddress, fromAddress.toLowerCase()),
          eq(p2pOrders.expectedDepositWei, value.toWei()),
          inArray(p2pOrders.status, [
            'awaiting_very_deposit',
            'deposit_submitted',
            'awaiting_chain_confirmation',
          ]),
        ),
      );

    return candidates.length === 1 ? (candidates[0] ?? null) : null;
  }

  private async upsertBlockchainTx(
    txDb: Database,
    networkId: number,
    chainTx: ChainTransactionData,
  ) {
    const now = new Date();
    const [existing] = await txDb
      .select()
      .from(blockchainTransactions)
      .where(eq(blockchainTransactions.txHash, chainTx.txHash))
      .limit(1);

    if (existing) {
      const [updated] = await txDb
        .update(blockchainTransactions)
        .set({
          networkId,
          fromAddress: chainTx.fromAddress,
          toAddress: chainTx.toAddress,
          valueWei: chainTx.value.toWei(),
          blockNumber: chainTx.blockNumber,
          blockHash: chainTx.blockHash,
          receiptStatus: chainTx.receiptSucceeded,
          confirmations: chainTx.confirmations,
          rpcProvider: chainTx.provider.slice(0, 128),
          verifiedAt: chainTx.receiptSucceeded === true ? now : existing.verifiedAt,
          updatedAt: now,
        })
        .where(eq(blockchainTransactions.id, existing.id))
        .returning();
      return updated!;
    }

    const [created] = await txDb
      .insert(blockchainTransactions)
      .values({
        networkId,
        txHash: chainTx.txHash,
        fromAddress: chainTx.fromAddress,
        toAddress: chainTx.toAddress,
        valueWei: chainTx.value.toWei(),
        blockNumber: chainTx.blockNumber,
        blockHash: chainTx.blockHash,
        receiptStatus: chainTx.receiptSucceeded,
        confirmations: chainTx.confirmations,
        rpcProvider: chainTx.provider.slice(0, 128),
        firstSeenAt: now,
        verifiedAt: chainTx.receiptSucceeded === true ? now : null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return created!;
  }

  private async upsertDeposit(
    txDb: Database,
    txHash: string,
    values: {
      orderId: number | null;
      blockchainTransactionId: number | null;
      fromAddress: string;
      toAddress: string;
      amountWei: string;
      status: string;
      exceptionReason: string | null;
      submittedByUserId: number | null;
      confirmedAt: Date | null;
    },
  ): Promise<EscrowDepositRow> {
    const now = new Date();
    const [existing] = await txDb
      .select()
      .from(escrowDeposits)
      .where(eq(escrowDeposits.txHash, txHash))
      .limit(1);

    if (existing) {
      const [updated] = await txDb
        .update(escrowDeposits)
        .set({
          ...values,
          updatedAt: now,
        })
        .where(eq(escrowDeposits.id, existing.id))
        .returning();
      return updated!;
    }

    const [created] = await txDb
      .insert(escrowDeposits)
      .values({
        txHash,
        ...values,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return created!;
  }
}

export class EscrowDiscoveryService {
  public static readonly MAX_PAGES_PER_RUN = 5;

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly explorer: VeryScanClient,
    private readonly depositService: EscrowDepositService,
  ) {}

  public async scanSharedEscrowAddress(): Promise<EscrowDepositRow[]> {
    const escrowAddress = this.resolver.activeEscrowAddress();
    let cursor: Record<string, string> | undefined;
    const processed: EscrowDepositRow[] = [];

    for (let page = 0; page < EscrowDiscoveryService.MAX_PAGES_PER_RUN; page++) {
      const payload = await this.explorer.getAddressTransactions(escrowAddress, cursor);
      const items = payload.items;
      if (!Array.isArray(items) || items.length === 0) {
        break;
      }

      let hitAlreadyFinalized = false;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const txObj = item as Record<string, unknown>;
        if (typeof txObj.hash !== 'string') continue;

        const toObj = txObj.to && typeof txObj.to === 'object'
          ? (txObj.to as Record<string, unknown>)
          : null;
        const toHash = String(toObj?.hash ?? '').toLowerCase();
        if (toHash !== escrowAddress) continue;

        const txHash = txObj.hash.toLowerCase();
        const [existing] = await this.db
          .select({ status: escrowDeposits.status })
          .from(escrowDeposits)
          .where(eq(escrowDeposits.txHash, txHash))
          .limit(1);

        if (existing && (existing.status === 'confirmed' || existing.status === 'refunded')) {
          hitAlreadyFinalized = true;
          continue;
        }

        processed.push(await this.depositService.verifyTransactionForOrder(txHash));
      }

      const nextParams = payload.next_page_params;
      if (
        hitAlreadyFinalized ||
        !nextParams ||
        typeof nextParams !== 'object' ||
        Object.keys(nextParams as Record<string, unknown>).length === 0
      ) {
        break;
      }

      const nextCursor: Record<string, string> = {};
      for (const [k, v] of Object.entries(nextParams as Record<string, unknown>)) {
        nextCursor[k] = String(v);
      }
      cursor = nextCursor;
    }

    return processed;
  }
}
