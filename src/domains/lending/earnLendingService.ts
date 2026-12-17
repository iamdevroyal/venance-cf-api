import { and, asc, desc, eq, inArray, lte, ne, or, sql } from 'drizzle-orm';
import type { KVNamespace } from '@cloudflare/workers-types';
import {
  type SettingsResolver,
  storeEncryptedOrPlainSetting,
} from '../../catalog/settingsCatalog';
import { PaystackPaymentGateway } from '../../clients/paystack';
import { type BlockchainGateway, VeryChainRpcClient } from '../../clients/verychainRpc';
import type { Database } from '../../db/client';
import {
  collateralPositions,
  escrowDeposits,
  ledgerAccounts,
  lendingPools,
  lendingPositions,
  liquidationEvents,
  loanRepayments,
  loans,
  p2pOrders,
  riskAlerts,
  storeOrders,
  userPayoutAccounts,
  userWalletAddresses,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { randomHex } from '../../lib/crypto';
import { AppHttpError, parsePgTimestamp, throwFieldError } from '../../lib/validation';
import type { CustomerUserRow, StaffUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { CUSTOMER_TOKENABLE_TYPE, STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { type LedgerPostingLine, LedgerService } from '../ledger/ledgerService';
import { MarketDataService } from '../market/marketService';
import { PriceOracleService } from '../market/priceOracleService';

const WEI_PER_VERY = 10n ** 18n;

export type LendingPoolRow = typeof lendingPools.$inferSelect;
export type LendingPositionRow = typeof lendingPositions.$inferSelect;
export type LoanRow = typeof loans.$inferSelect;
export type CollateralPositionRow = typeof collateralPositions.$inferSelect;
export type LoanRepaymentRow = typeof loanRepayments.$inferSelect;
export type LiquidationEventRow = typeof liquidationEvents.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export function serializeLendingPool(pool: LendingPoolRow) {
  const supplied = BigInt(normalizeInt(pool.totalSuppliedWei));
  const borrowed = BigInt(normalizeInt(pool.totalBorrowedWei));
  const utilBps = supplied > 0n ? Number((borrowed * 10_000n) / supplied) : 0;
  const indicativeAprBps =
    pool.baseAprBps + Math.round((utilBps / 10_000) * pool.utilizationMultiplierBps);

  return {
    id: pool.id,
    code: pool.code,
    name: pool.name,
    asset_code: pool.assetCode,
    pool_wallet_address: pool.poolWalletAddress,
    product_terms_version: pool.productTermsVersion,
    risk_disclosure_summary: pool.riskDisclosureSummary,
    yield_model: pool.yieldModel,
    base_apr_bps: pool.baseAprBps,
    utilization_multiplier_bps: pool.utilizationMultiplierBps,
    utilization_bps: utilBps,
    current_indicative_apr_bps: indicativeAprBps,
    platform_fee_bps: pool.platformFeeBps,
    capacity_wei: normalizeInt(pool.capacityWei),
    total_supplied_wei: supplied.toString(),
    total_borrowed_wei: borrowed.toString(),
    accrued_yield_wei: normalizeInt(pool.accruedYieldWei),
    min_deposit_wei: normalizeInt(pool.minDepositWei),
    max_user_concentration_bps: pool.maxUserConcentrationBps,
    lockup_days: pool.lockupDays,
    is_active: pool.isActive,
  };
}

export function serializeLendingPosition(
  row: LendingPositionRow,
  pool?: LendingPoolRow | null,
) {
  return {
    id: row.id,
    reference: row.reference,
    user_id: row.userId,
    pool_id: row.poolId,
    sender_linked_address: row.senderLinkedAddress,
    base_very_amount_wei: normalizeInt(row.baseVeryAmountWei),
    unique_suffix_wei: normalizeInt(row.uniqueSuffixWei),
    expected_deposit_wei: normalizeInt(row.expectedDepositWei),
    deposit_tx_hash: row.depositTxHash,
    withdrawal_tx_hash: row.withdrawalTxHash,
    principal_wei: normalizeInt(row.principalWei),
    accrued_yield_wei: normalizeInt(row.accruedYieldWei),
    withdrawn_wei: normalizeInt(row.withdrawnWei),
    status: row.status,
    terms_version: row.termsVersion,
    consent_accepted_at: row.consentAcceptedAt.toISOString(),
    unlocks_at: row.unlocksAt ? row.unlocksAt.toISOString() : null,
    deposit_deadline_at: row.depositDeadlineAt.toISOString(),
    funded_at: row.fundedAt ? row.fundedAt.toISOString() : null,
    withdrawal_requested_at: row.withdrawalRequestedAt
      ? row.withdrawalRequestedAt.toISOString()
      : null,
    withdrawn_at: row.withdrawnAt ? row.withdrawnAt.toISOString() : null,
    deposit_journal_id: row.depositJournalId,
    withdrawal_journal_id: row.withdrawalJournalId,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(pool !== undefined ? { pool: pool ? serializeLendingPool(pool) : null } : {}),
  };
}

export function serializeCollateralPosition(row: CollateralPositionRow) {
  return {
    id: row.id,
    reference: row.reference,
    loan_id: row.loanId,
    user_id: row.userId,
    vault_address: row.vaultAddress,
    sender_linked_address: row.senderLinkedAddress,
    base_very_amount_wei: normalizeInt(row.baseVeryAmountWei),
    unique_suffix_wei: normalizeInt(row.uniqueSuffixWei),
    expected_deposit_wei: normalizeInt(row.expectedDepositWei),
    deposit_tx_hash: row.depositTxHash,
    release_tx_hash: row.releaseTxHash,
    locked_very_wei: normalizeInt(row.lockedVeryWei),
    released_very_wei: normalizeInt(row.releasedVeryWei),
    liquidated_very_wei: normalizeInt(row.liquidatedVeryWei),
    status: row.status,
    deposit_deadline_at: row.depositDeadlineAt.toISOString(),
    locked_at: row.lockedAt ? row.lockedAt.toISOString() : null,
    released_at: row.releasedAt ? row.releasedAt.toISOString() : null,
    collateral_journal_id: row.collateralJournalId,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export function serializeLoanRepayment(row: LoanRepaymentRow) {
  return {
    id: row.id,
    reference: row.reference,
    loan_id: row.loanId,
    user_id: row.userId,
    idempotency_key: row.idempotencyKey,
    amount_ngn_kobo: row.amountNgnKobo,
    principal_component_kobo: row.principalComponentKobo,
    interest_component_kobo: row.interestComponentKobo,
    payment_reference: row.paymentReference,
    ledger_journal_id: row.ledgerJournalId,
    paid_at: row.paidAt.toISOString(),
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
  };
}

export function serializeLiquidationEvent(
  row: LiquidationEventRow,
  relations?: {
    loan?: { id: number; reference: string; user_id: number; status: string; user?: { id: number; phone: string } | null } | null;
    collateralPosition?: CollateralPositionRow | null;
  },
) {
  return {
    id: row.id,
    reference: row.reference,
    loan_id: row.loanId,
    collateral_position_id: row.collateralPositionId,
    triggered_by_staff_id: row.triggeredByStaffId,
    approved_by_staff_id: row.approvedByStaffId,
    status: row.status,
    liquidation_type: row.liquidationType,
    ltv_bps_at_trigger: row.ltvBpsAtTrigger,
    valuation_rate_kobo_per_very: row.valuationRateKoboPerVery,
    collateral_liquidated_wei: normalizeInt(row.collateralLiquidatedWei),
    gross_ngn_proceeds_kobo: row.grossNgnProceedsKobo,
    debt_settled_kobo: row.debtSettledKobo,
    penalty_kobo: row.penaltyKobo,
    surplus_very_wei: normalizeInt(row.surplusVeryWei),
    reason: row.reason,
    ledger_journal_id: row.ledgerJournalId,
    executed_at: row.executedAt ? row.executedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(relations?.loan !== undefined ? { loan: relations.loan } : {}),
    ...(relations?.collateralPosition !== undefined
      ? {
          collateral_position: relations.collateralPosition
            ? serializeCollateralPosition(relations.collateralPosition)
            : null,
        }
      : {}),
  };
}

export function serializeLoan(
  row: LoanRow,
  relations?: {
    collateral?: CollateralPositionRow | null;
    repayments?: LoanRepaymentRow[];
    liquidations?: LiquidationEventRow[];
  },
) {
  return {
    id: row.id,
    reference: row.reference,
    user_id: row.userId,
    payout_account_id: row.payoutAccountId,
    loan_currency: row.loanCurrency,
    principal_ngn_kobo: row.principalNgnKobo,
    fee_ngn_kobo: row.feeNgnKobo,
    interest_accrued_ngn_kobo: row.interestAccruedNgnKobo,
    repaid_ngn_kobo: row.repaidNgnKobo,
    interest_apr_bps: row.interestAprBps,
    term_days: row.termDays,
    initial_ltv_bps: row.initialLtvBps,
    margin_call_ltv_bps: row.marginCallLtvBps,
    liquidation_ltv_bps: row.liquidationLtvBps,
    current_ltv_bps: row.currentLtvBps,
    valuation_rate_kobo_per_very: row.valuationRateKoboPerVery,
    last_valuated_at: row.lastValuatedAt.toISOString(),
    status: row.status,
    disbursement_status: row.disbursementStatus,
    disbursement_reference: row.disbursementReference,
    terms_version: row.termsVersion,
    consent_accepted_at: row.consentAcceptedAt.toISOString(),
    disbursed_at: row.disbursedAt ? row.disbursedAt.toISOString() : null,
    due_at: row.dueAt ? row.dueAt.toISOString() : null,
    cure_deadline_at: row.cureDeadlineAt ? row.cureDeadlineAt.toISOString() : null,
    repaid_at: row.repaidAt ? row.repaidAt.toISOString() : null,
    disbursement_journal_id: row.disbursementJournalId,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(relations?.collateral !== undefined
      ? {
          collateral_position: relations.collateral
            ? serializeCollateralPosition(relations.collateral)
            : null,
        }
      : {}),
    ...(relations?.repayments !== undefined
      ? { repayments: relations.repayments.map(serializeLoanRepayment) }
      : {}),
    ...(relations?.liquidations !== undefined
      ? {
          liquidation_events: relations.liquidations.map((l) => serializeLiquidationEvent(l)),
        }
      : {}),
  };
}

export class LendingConfigService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
  ) {}

  public current() {
    const earnAddress = this.resolver.earnPoolAddress();
    const vaultAddress = this.resolver.collateralVaultAddress();
    const p2pEscrowAddress = this.resolver.activeEscrowAddress();

    return {
      earn_enabled: this.resolver.bool('earn_enabled', false),
      loans_enabled: this.resolver.bool('loans_enabled', false),
      min_kyc_tier: this.resolver.int('lending_min_kyc_tier', 1),
      initial_ltv_bps: this.resolver.int('loans_initial_ltv_bps', 5000),
      margin_call_ltv_bps: this.resolver.int('loans_margin_call_ltv_bps', 6500),
      liquidation_ltv_bps: this.resolver.int('loans_liquidation_ltv_bps', 7500),
      base_apr_bps: this.resolver.int('loans_base_apr_bps', 1800),
      origination_fee_bps: this.resolver.int('loans_origination_fee_bps', 100),
      liquidation_penalty_bps: this.resolver.int('loans_liquidation_penalty_bps', 500),
      cure_period_hours: this.resolver.int('loans_cure_period_hours', 24),
      stale_price_ttl_minutes: this.resolver.int('loans_stale_price_ttl_minutes', 30),
      earn_platform_fee_bps: this.resolver.int('earn_platform_fee_bps', 1000),
      min_loan_ngn_kobo: this.resolver.int('loans_min_ngn_kobo', 500_000),
      max_loan_ngn_kobo: this.resolver.int('loans_max_ngn_kobo', 500_000_000),
      fallback_rate_kobo_per_very: this.resolver.int('loans_fallback_rate_kobo_per_very', 0),
      custody_segregation: {
        p2p_escrow_address: p2pEscrowAddress,
        earn_pool_address: earnAddress,
        collateral_vault_address: vaultAddress,
        strictly_segregated:
          earnAddress !== p2pEscrowAddress &&
          vaultAddress !== p2pEscrowAddress &&
          earnAddress !== vaultAddress,
      },
    };
  }

  public assertSegregatedCustody(): void {
    const cfg = this.current().custody_segregation;
    if (!cfg.strictly_segregated) {
      throwFieldError(
        'custody',
        'Earn pool and collateral vault wallet addresses MUST be strictly segregated from P2P shared escrow.',
      );
    }
  }

  public async updateSettings(
    updates: Record<string, unknown>,
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const before = this.current();
    const nextInitial = Number(updates.initial_ltv_bps ?? before.initial_ltv_bps);
    const nextMargin = Number(updates.margin_call_ltv_bps ?? before.margin_call_ltv_bps);
    const nextLiq = Number(updates.liquidation_ltv_bps ?? before.liquidation_ltv_bps);

    if (!(nextInitial < nextMargin && nextMargin < nextLiq && nextLiq <= 9000)) {
      throwFieldError(
        'initial_ltv_bps',
        'LTV thresholds must strictly satisfy initial_ltv < margin_call_ltv < liquidation_ltv <= 9000 bps.',
      );
    }

    const nextMinLoan = Number(updates.min_loan_ngn_kobo ?? before.min_loan_ngn_kobo);
    const nextMaxLoan = Number(updates.max_loan_ngn_kobo ?? before.max_loan_ngn_kobo);
    if (nextMinLoan <= 0 || nextMaxLoan < nextMinLoan) {
      throwFieldError(
        'min_loan_ngn_kobo',
        'Loan limits must satisfy 0 < min_loan_ngn_kobo <= max_loan_ngn_kobo.',
      );
    }

    const mapping: Record<string, { key: string; type: 'boolean' | 'integer' }> = {
      earn_enabled: { key: 'earn_enabled', type: 'boolean' },
      loans_enabled: { key: 'loans_enabled', type: 'boolean' },
      min_kyc_tier: { key: 'lending_min_kyc_tier', type: 'integer' },
      initial_ltv_bps: { key: 'loans_initial_ltv_bps', type: 'integer' },
      margin_call_ltv_bps: { key: 'loans_margin_call_ltv_bps', type: 'integer' },
      liquidation_ltv_bps: { key: 'loans_liquidation_ltv_bps', type: 'integer' },
      base_apr_bps: { key: 'loans_base_apr_bps', type: 'integer' },
      origination_fee_bps: { key: 'loans_origination_fee_bps', type: 'integer' },
      liquidation_penalty_bps: { key: 'loans_liquidation_penalty_bps', type: 'integer' },
      cure_period_hours: { key: 'loans_cure_period_hours', type: 'integer' },
      stale_price_ttl_minutes: { key: 'loans_stale_price_ttl_minutes', type: 'integer' },
      earn_platform_fee_bps: { key: 'earn_platform_fee_bps', type: 'integer' },
      min_loan_ngn_kobo: { key: 'loans_min_ngn_kobo', type: 'integer' },
      max_loan_ngn_kobo: { key: 'loans_max_ngn_kobo', type: 'integer' },
      fallback_rate_kobo_per_very: {
        key: 'loans_fallback_rate_kobo_per_very',
        type: 'integer',
      },
    };

    const nextConfig = { ...before };

    await this.db.transaction(async (txDb) => {
      for (const [inputKey, meta] of Object.entries(mapping)) {
        if (!(inputKey in updates) || updates[inputKey] === undefined) continue;
        const raw = updates[inputKey];
        const stored =
          meta.type === 'boolean' ? (raw ? 'true' : 'false') : String(raw);

        await storeEncryptedOrPlainSetting(
          txDb,
          this.env,
          staff.id,
          meta.key,
          stored,
          meta.type,
          null,
          false,
        );

        (nextConfig as Record<string, unknown>)[inputKey] =
          meta.type === 'boolean' ? Boolean(raw) : Number(raw);
      }

      if (updates.earn_platform_fee_bps !== undefined) {
        await txDb
          .update(lendingPools)
          .set({
            platformFeeBps: Number(updates.earn_platform_fee_bps),
            updatedAt: new Date(),
          });
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'lending.config_updated',
        targetType: 'App\\Domains\\AdminAudit\\Models\\SystemSetting',
        targetId: 'lending',
        reason,
        beforeState: before,
        afterState: nextConfig,
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });
    });

    return nextConfig;
  }
}

async function isTxHashUsedElsewhere(
  db: Database,
  txHash: string,
  currentTable: 'lending_position' | 'collateral_position',
  currentId: number,
): Promise<boolean> {
  const [inEscrow] = await db
    .select({ id: escrowDeposits.id })
    .from(escrowDeposits)
    .where(eq(escrowDeposits.txHash, txHash))
    .limit(1);
  if (inEscrow) return true;

  const [inStore] = await db
    .select({ id: storeOrders.id })
    .from(storeOrders)
    .where(eq(storeOrders.depositTxHash, txHash))
    .limit(1);
  if (inStore) return true;

  const [inEarn] = await db
    .select({ id: lendingPositions.id })
    .from(lendingPositions)
    .where(
      and(
        or(
          eq(lendingPositions.depositTxHash, txHash),
          eq(lendingPositions.withdrawalTxHash, txHash),
        ),
        currentTable === 'lending_position' ? ne(lendingPositions.id, currentId) : sql`TRUE`,
      ),
    )
    .limit(1);
  if (inEarn) return true;

  const [inCol] = await db
    .select({ id: collateralPositions.id })
    .from(collateralPositions)
    .where(
      and(
        or(
          eq(collateralPositions.depositTxHash, txHash),
          eq(collateralPositions.releaseTxHash, txHash),
        ),
        currentTable === 'collateral_position' ? ne(collateralPositions.id, currentId) : sql`TRUE`,
      ),
    )
    .limit(1);
  return Boolean(inCol);
}

async function allocateUniqueVeryAcrossAll(
  db: Database,
  baseVeryWei: string,
  errorField: string,
): Promise<[string, string]> {
  const base = BigInt(baseVeryWei);
  const bytes = new Uint32Array(1);
  for (let i = 0; i < 25; i++) {
    crypto.getRandomValues(bytes);
    const suffix = (1000 + ((bytes[0] ?? 0) % 999_000)).toString();
    const candidate = (base + BigInt(suffix)).toString();

    const [p1] = await db
      .select({ id: p2pOrders.id })
      .from(p2pOrders)
      .where(eq(p2pOrders.openExpectedDepositLock, candidate))
      .limit(1);
    const [p2] = await db
      .select({ id: storeOrders.id })
      .from(storeOrders)
      .where(eq(storeOrders.openExpectedDepositLock, candidate))
      .limit(1);
    const [p3] = await db
      .select({ id: lendingPositions.id })
      .from(lendingPositions)
      .where(eq(lendingPositions.openExpectedDepositLock, candidate))
      .limit(1);
    const [p4] = await db
      .select({ id: collateralPositions.id })
      .from(collateralPositions)
      .where(eq(collateralPositions.openExpectedDepositLock, candidate))
      .limit(1);

    if (!p1 && !p2 && !p3 && !p4) {
      return [suffix, candidate];
    }
  }
  throwFieldError(errorField, 'Unable to allocate unique deposit amount; retry.');
}

export class EarnPoolService {
  private readonly config: LendingConfigService;
  private readonly gateway: BlockchainGateway;
  private readonly ledger: LedgerService;

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
    gateway?: BlockchainGateway,
  ) {
    this.config = new LendingConfigService(db, resolver, env);
    this.gateway = gateway ?? new VeryChainRpcClient(resolver);
    this.ledger = new LedgerService(db);
  }

  public async listPools() {
    const pools = await this.db
      .select()
      .from(lendingPools)
      .where(eq(lendingPools.isActive, true))
      .orderBy(asc(lendingPools.id));
    return pools.map(serializeLendingPool);
  }

  public async initiateSupply(
    user: CustomerUserRow,
    pool: LendingPoolRow,
    amountWei: string,
    acceptTerms: boolean,
    termsVersion: string,
  ) {
    this.assertEarnOperational(user);
    this.config.assertSegregatedCustody();

    if (!pool.isActive) {
      throwFieldError('pool_id', 'Selected lending pool is inactive.');
    }

    if (!acceptTerms || termsVersion !== pool.productTermsVersion) {
      throwFieldError(
        'terms_version',
        `You must explicitly accept pool terms version ${pool.productTermsVersion}.`,
      );
    }

    const [activeWallet] = await this.db
      .select()
      .from(userWalletAddresses)
      .where(
        and(eq(userWalletAddresses.userId, user.id), eq(userWalletAddresses.isActive, true)),
      )
      .limit(1);
    if (!activeWallet) {
      throwFieldError(
        'wallet',
        'You must bind an active read-only VeryChain wallet before supplying VERY.',
      );
    }

    const baseWei = amountWei.trim();
    const minDeposit = normalizeInt(pool.minDepositWei);
    if (!/^\d+$/.test(baseWei) || BigInt(baseWei) < BigInt(minDeposit)) {
      throwFieldError('amount_wei', `Supply amount must be at least ${minDeposit} wei.`);
    }

    const [suffix, expectedWei] = await allocateUniqueVeryAcrossAll(
      this.db,
      baseWei,
      'amount_wei',
    );

    const createdPos = await this.db.transaction(async (txDb) => {
      const poolRows = (await txDb.execute(sql`
        SELECT id, capacity_wei, total_supplied_wei, max_user_concentration_bps
        FROM lending_pools WHERE id = ${pool.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedPool = poolRows[0];
      if (!lockedPool) {
        throwFieldError('pool_id', 'Selected lending pool not found.');
      }

      const cap = BigInt(normalizeInt(String(lockedPool.capacity_wei)));
      const supplied = BigInt(normalizeInt(String(lockedPool.total_supplied_wei)));
      const baseBig = BigInt(baseWei);

      if (supplied + baseBig > cap) {
        throwFieldError('amount_wei', 'Supply would exceed approved lending pool capacity.');
      }

      const userPos = await txDb
        .select({ principal: lendingPositions.principalWei })
        .from(lendingPositions)
        .where(
          and(
            eq(lendingPositions.poolId, pool.id),
            eq(lendingPositions.userId, user.id),
            inArray(lendingPositions.status, ['active', 'withdrawal_queued']),
          ),
        );

      const userCurrent = userPos.reduce(
        (acc, p) => acc + BigInt(normalizeInt(p.principal)),
        0n,
      );
      const maxPerUser =
        (cap * BigInt(Number(lockedPool.max_user_concentration_bps))) / 10_000n;

      if (userCurrent + baseBig > maxPerUser) {
        throwFieldError(
          'amount_wei',
          `Supply exceeds per-user pool concentration cap of ${maxPerUser.toString()} wei.`,
        );
      }

      const now = new Date();
      const [created] = await txDb
        .insert(lendingPositions)
        .values({
          reference: `ERN-${randomHex(5).toUpperCase()}`,
          userId: user.id,
          poolId: pool.id,
          senderLinkedAddress: activeWallet.address.toLowerCase(),
          baseVeryAmountWei: baseWei,
          uniqueSuffixWei: suffix,
          expectedDepositWei: expectedWei,
          openExpectedDepositLock: expectedWei,
          status: 'awaiting_deposit',
          termsVersion,
          consentAcceptedAt: now,
          depositDeadlineAt: new Date(now.getTime() + 30 * 60_000),
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return created!;
    });

    return serializeLendingPosition(createdPos, pool);
  }

  public async confirmSupplyDepositHash(
    user: CustomerUserRow,
    position: LendingPositionRow,
    rawTxHash: string,
  ) {
    if (position.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this lending position.');
    }

    this.assertEarnOperational(user);
    this.config.assertSegregatedCustody();

    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError('tx_hash', 'Provide a valid 66-character VeryChain tx hash (0x...).');
    }

    if (await isTxHashUsedElsewhere(this.db, txHash, 'lending_position', position.id)) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: user.id,
        alertType: 'duplicate_tx_hash_attempt',
        severity: 'high',
        status: 'open',
        details: { tx_hash: txHash, lending_position_id: position.id },
        createdAt: now,
        updatedAt: now,
      });
      throwFieldError('tx_hash', 'This transaction hash is already allocated to another deposit.');
    }

    const [pool] = await this.db
      .select()
      .from(lendingPools)
      .where(eq(lendingPools.id, position.poolId))
      .limit(1);

    if (['active', 'withdrawal_queued', 'withdrawn'].includes(position.status)) {
      return serializeLendingPosition(position, pool ?? null);
    }

    if (
      position.status !== 'awaiting_deposit' ||
      position.depositDeadlineAt.getTime() <= Date.now()
    ) {
      throwFieldError('position', 'Lending position is expired or cannot accept a deposit.');
    }

    const chainTx = await this.gateway.getTransactionDetails(txHash);
    if (!chainTx) {
      throwFieldError('tx_hash', 'Transaction not yet found on VeryChain RPC.');
    }

    const requiredChainId = this.resolver.int('verychain_chain_id', 4613);
    if (chainTx.chainId !== requiredChainId || chainTx.receiptSucceeded !== true) {
      throwFieldError(
        'tx_hash',
        'Transaction failed or does not match VeryChain Chain ID 4613.',
      );
    }

    if (!pool || (chainTx.toAddress ?? '').toLowerCase() !== pool.poolWalletAddress.toLowerCase()) {
      throwFieldError(
        'tx_hash',
        'Deposit recipient must match the segregated Earn pool wallet address (never P2P escrow).',
      );
    }

    if (chainTx.fromAddress.toLowerCase() !== position.senderLinkedAddress.toLowerCase()) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: user.id,
        alertType: 'earn_wrong_sender_deposit',
        severity: 'high',
        status: 'open',
        details: { lending_position_id: position.id, tx_hash: txHash },
        createdAt: now,
        updatedAt: now,
      });
      throwFieldError('tx_hash', 'Deposit sender does not match your linked VeryChain wallet.');
    }

    const expectedWei = normalizeInt(position.expectedDepositWei);
    if (chainTx.value.toWei() !== expectedWei) {
      throwFieldError('tx_hash', `Expected exact deposit ${expectedWei} wei.`);
    }

    const requiredConfs = Math.max(
      1,
      this.resolver.int('verychain_confirmations_required', 12),
    );
    if (chainTx.confirmations < requiredConfs) {
      throwFieldError(
        'tx_hash',
        `Needs ${requiredConfs} confirmations (currently ${chainTx.confirmations}).`,
      );
    }

    const updated = await this.db.transaction(async (txDb) => {
      const posRows = (await txDb.execute(sql`
        SELECT id, status, pool_id, reference FROM lending_positions WHERE id = ${position.id} FOR UPDATE
      `)) as unknown as Array<{ id: number; status: string; pool_id: number; reference: string }>;
      const lockedPos = posRows[0];
      if (!lockedPos || lockedPos.status !== 'awaiting_deposit') {
        const [cur] = await txDb
          .select()
          .from(lendingPositions)
          .where(eq(lendingPositions.id, position.id))
          .limit(1);
        return cur!;
      }

      const poolRows = (await txDb.execute(sql`
        SELECT id, total_supplied_wei, lockup_days FROM lending_pools WHERE id = ${lockedPos.pool_id} FOR UPDATE
      `)) as unknown as Array<{ id: number; total_supplied_wei: string; lockup_days: number }>;
      const lockedPool = poolRows[0]!;

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `earn_supply:${position.id}:${txHash}`,
          description: `VERY Earn pool supply ${lockedPos.reference}`,
          lines: [
            {
              accountCode: 'earn_pool_asset_very',
              direction: 'debit',
              assetCode: 'VERY',
              amountBaseUnits: expectedWei,
            },
            {
              accountCode: 'earn_user_principal_liability',
              direction: 'credit',
              assetCode: 'VERY',
              amountBaseUnits: expectedWei,
            },
          ],
          referenceType: 'App\\Domains\\EarnLending\\Models\\LendingPosition',
          referenceId: String(position.id),
          postedByType: CUSTOMER_TOKENABLE_TYPE,
          postedById: user.id,
        },
        txDb,
      );

      const now = new Date();
      const unlocksAt = new Date(now.getTime() + lockedPool.lockup_days * 86_400_000);
      const [savedPos] = await txDb
        .update(lendingPositions)
        .set({
          depositTxHash: txHash,
          openExpectedDepositLock: null,
          principalWei: expectedWei,
          status: 'active',
          fundedAt: now,
          unlocksAt,
          depositJournalId: journal.id,
          updatedAt: now,
        })
        .where(eq(lendingPositions.id, position.id))
        .returning();

      const nextSupplied = (
        BigInt(normalizeInt(lockedPool.total_supplied_wei)) + BigInt(expectedWei)
      ).toString();
      await txDb
        .update(lendingPools)
        .set({ totalSuppliedWei: nextSupplied, updatedAt: now })
        .where(eq(lendingPools.id, lockedPool.id));

      return savedPos!;
    });

    const [freshPool] = await this.db
      .select()
      .from(lendingPools)
      .where(eq(lendingPools.id, updated.poolId))
      .limit(1);

    return serializeLendingPosition(updated, freshPool ?? null);
  }

  public async requestWithdrawal(
    user: CustomerUserRow,
    position: LendingPositionRow,
    idempotencyKey: string,
  ) {
    if (position.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this lending position.');
    }

    this.assertEarnOperational(user);

    const updated = await this.db.transaction(async (txDb) => {
      const posRows = (await txDb.execute(sql`
        SELECT * FROM lending_positions WHERE id = ${position.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedPos = posRows[0];
      if (!lockedPos) {
        throwFieldError('position', 'Position not found.');
      }

      const curStatus = String(lockedPos.status);
      if (curStatus === 'withdrawn') {
        const [cur] = await txDb
          .select()
          .from(lendingPositions)
          .where(eq(lendingPositions.id, position.id))
          .limit(1);
        return cur!;
      }

      if (curStatus !== 'active' && curStatus !== 'withdrawal_queued') {
        throwFieldError('position', `Position status ${curStatus} cannot withdraw.`);
      }

      if (lockedPos.unlocks_at) {
        const unlockDate = parsePgTimestamp(lockedPos.unlocks_at);
        if (unlockDate.getTime() > Date.now()) {
          throwFieldError(
            'position',
            `Position is within lock-up until ${unlockDate.toISOString()}.`,
          );
        }
      }

      const poolRows = (await txDb.execute(sql`
        SELECT id, total_supplied_wei, total_borrowed_wei
        FROM lending_pools WHERE id = ${Number(lockedPos.pool_id)} FOR UPDATE
      `)) as unknown as Array<{
        id: number;
        total_supplied_wei: string;
        total_borrowed_wei: string;
      }>;
      const lockedPool = poolRows[0]!;

      const principal = BigInt(normalizeInt(String(lockedPos.principal_wei)));
      const accruedYield = BigInt(normalizeInt(String(lockedPos.accrued_yield_wei)));
      const totalPayout = principal + accruedYield;

      const supplied = BigInt(normalizeInt(lockedPool.total_supplied_wei));
      const borrowed = BigInt(normalizeInt(lockedPool.total_borrowed_wei));
      const headroom = supplied - borrowed;
      const now = new Date();

      if (headroom < principal) {
        const [queued] = await txDb
          .update(lendingPositions)
          .set({
            status: 'withdrawal_queued',
            withdrawalRequestedAt: lockedPos.withdrawal_requested_at
              ? parsePgTimestamp(lockedPos.withdrawal_requested_at)
              : now,
            updatedAt: now,
          })
          .where(eq(lendingPositions.id, position.id))
          .returning();
        return queued!;
      }

      const lines: LedgerPostingLine[] = [
        {
          accountCode: 'earn_user_principal_liability',
          direction: 'debit',
          assetCode: 'VERY',
          amountBaseUnits: principal.toString(),
        },
        {
          accountCode: 'earn_pool_asset_very',
          direction: 'credit',
          assetCode: 'VERY',
          amountBaseUnits: totalPayout.toString(),
        },
      ];
      if (accruedYield > 0n) {
        lines.push({
          accountCode: 'earn_user_yield_payable',
          direction: 'debit',
          assetCode: 'VERY',
          amountBaseUnits: accruedYield.toString(),
        });
      }

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `earn_withdraw:${position.id}:${idempotencyKey}`,
          description: `VERY Earn pool withdrawal ${String(lockedPos.reference)}`,
          lines,
          referenceType: 'App\\Domains\\EarnLending\\Models\\LendingPosition',
          referenceId: String(position.id),
          postedByType: CUSTOMER_TOKENABLE_TYPE,
          postedById: user.id,
        },
        txDb,
      );

      await txDb
        .update(lendingPools)
        .set({ totalSuppliedWei: (supplied - principal).toString(), updatedAt: now })
        .where(eq(lendingPools.id, lockedPool.id));

      const [withdrawn] = await txDb
        .update(lendingPositions)
        .set({
          withdrawnWei: totalPayout.toString(),
          status: 'payout_pending',
          withdrawalRequestedAt: lockedPos.withdrawal_requested_at
            ? parsePgTimestamp(lockedPos.withdrawal_requested_at)
            : now,
          withdrawalJournalId: journal.id,
          updatedAt: now,
        })
        .where(eq(lendingPositions.id, position.id))
        .returning();

      return withdrawn!;
    });

    const [pool] = await this.db
      .select()
      .from(lendingPools)
      .where(eq(lendingPools.id, updated.poolId))
      .limit(1);

    return serializeLendingPosition(updated, pool ?? null);
  }

  public async updatePool(
    poolId: number,
    updates: {
      base_apr_bps?: number;
      utilization_multiplier_bps?: number;
      platform_fee_bps?: number;
      capacity_wei?: string;
      min_deposit_wei?: string;
      max_user_concentration_bps?: number;
      lockup_days?: number;
      is_active?: boolean;
    },
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    return this.db.transaction(async (txDb) => {
      const [existing] = await txDb
        .select()
        .from(lendingPools)
        .where(eq(lendingPools.id, poolId))
        .limit(1);

      if (!existing) {
        throw new AppHttpError(404, 'Lending pool not found.');
      }

      const now = new Date();
      const patch: Partial<typeof lendingPools.$inferInsert> = { updatedAt: now };
      if (updates.base_apr_bps !== undefined) patch.baseAprBps = updates.base_apr_bps;
      if (updates.utilization_multiplier_bps !== undefined) {
        patch.utilizationMultiplierBps = updates.utilization_multiplier_bps;
      }
      if (updates.platform_fee_bps !== undefined) {
        patch.platformFeeBps = updates.platform_fee_bps;
        await storeEncryptedOrPlainSetting(
          txDb,
          this.env,
          staff.id,
          'earn_platform_fee_bps',
          String(updates.platform_fee_bps),
          'integer',
          null,
          false,
        );
      }
      if (updates.capacity_wei !== undefined) patch.capacityWei = updates.capacity_wei;
      if (updates.min_deposit_wei !== undefined) patch.minDepositWei = updates.min_deposit_wei;
      if (updates.max_user_concentration_bps !== undefined) {
        patch.maxUserConcentrationBps = updates.max_user_concentration_bps;
      }
      if (updates.lockup_days !== undefined) patch.lockupDays = updates.lockup_days;
      if (updates.is_active !== undefined) patch.isActive = updates.is_active;

      const [updated] = await txDb
        .update(lendingPools)
        .set(patch)
        .where(eq(lendingPools.id, poolId))
        .returning();

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'earn.pool_updated',
        targetType: 'App\\Domains\\EarnLending\\Models\\LendingPool',
        targetId: poolId,
        reason,
        beforeState: serializeLendingPool(existing),
        afterState: serializeLendingPool(updated!),
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return serializeLendingPool(updated!);
    });
  }

  public async adjustTreasuryYieldReserve(
    operation: 'deposit' | 'withdraw',
    amountWei: string,
    staff: StaffUserRow,
    reason: string,
    idempotencyKey: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const cleanWei = normalizeInt(amountWei);
    if (!/^\d+$/.test(cleanWei) || BigInt(cleanWei) <= 0n) {
      throwFieldError('amount_wei', 'Specify positive amount_wei for Earn treasury reserve.');
    }

    return this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT id, code, balance_base_units FROM ledger_accounts WHERE code = 'earn_yield_reserve_very' FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const acct = rows[0];
      if (!acct) {
        throw new Error('earn_yield_reserve_very account missing.');
      }

      const beforeBal = normalizeInt(String(acct.balance_base_units));
      if (operation === 'withdraw' && BigInt(beforeBal) < BigInt(cleanWei)) {
        throwFieldError('amount_wei', 'Insufficient Earn treasury yield reserve balance for withdrawal.');
      }

      const lines: LedgerPostingLine[] =
        operation === 'deposit'
          ? [
              {
                accountCode: 'earn_pool_asset_very',
                direction: 'debit',
                assetCode: 'VERY',
                amountBaseUnits: cleanWei,
              },
              {
                accountCode: 'earn_yield_reserve_very',
                direction: 'credit',
                assetCode: 'VERY',
                amountBaseUnits: cleanWei,
              },
            ]
          : [
              {
                accountCode: 'earn_yield_reserve_very',
                direction: 'debit',
                assetCode: 'VERY',
                amountBaseUnits: cleanWei,
              },
              {
                accountCode: 'earn_pool_asset_very',
                direction: 'credit',
                assetCode: 'VERY',
                amountBaseUnits: cleanWei,
              },
            ];

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `earn_treasury_reserve:${operation}:${idempotencyKey}`,
          description: `Earn treasury yield reserve ${operation}: ${reason}`,
          lines,
          referenceType: 'App\\Domains\\Ledger\\Models\\LedgerAccount',
          referenceId: String(acct.id),
          postedByType: STAFF_TOKENABLE_TYPE,
          postedById: staff.id,
        },
        txDb,
      );

      const [updated] = await txDb
        .select()
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.id, Number(acct.id)))
        .limit(1);
      const afterBal = normalizeInt(updated?.balanceBaseUnits);

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: `earn.treasury_reserve_${operation}`,
        targetType: 'App\\Domains\\Ledger\\Models\\LedgerAccount',
        targetId: 'earn_yield_reserve_very',
        reason,
        beforeState: { balance_wei: beforeBal },
        afterState: { balance_wei: afterBal, journal_id: journal.id },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return {
        account_code: 'earn_yield_reserve_very',
        balance_wei: afterBal,
        journal_id: journal.id,
      };
    });
  }

  public async accrueDailyTreasuryYield(staffId?: number | null, dateKey?: string) {
    const dayKey = dateKey?.trim() || new Date().toISOString().slice(0, 10);
    const activePositions = await this.db
      .select()
      .from(lendingPositions)
      .where(eq(lendingPositions.status, 'active'))
      .orderBy(asc(lendingPositions.id));

    let credited = 0;
    let skipped = 0;
    let insufficientReserve = false;

    for (const pos of activePositions) {
      const principal = BigInt(normalizeInt(pos.principalWei));
      if (principal <= 0n) {
        skipped++;
        continue;
      }

      const idempKey = `earn_daily_yield:${dayKey}:${pos.id}`;
      const res = await this.db.transaction(async (txDb) => {
        const posRows = (await txDb.execute(sql`
          SELECT id, pool_id, status, principal_wei, accrued_yield_wei FROM lending_positions WHERE id = ${pos.id} FOR UPDATE
        `)) as unknown as Array<{
          id: number;
          pool_id: number;
          status: string;
          principal_wei: string;
          accrued_yield_wei: string;
        }>;
        const lockedPos = posRows[0];
        if (!lockedPos || lockedPos.status !== 'active') {
          return 'skip' as const;
        }

        const poolRows = (await txDb.execute(sql`
          SELECT * FROM lending_pools WHERE id = ${lockedPos.pool_id} FOR UPDATE
        `)) as unknown as Array<Record<string, unknown>>;
        const rawPool = poolRows[0];
        if (!rawPool) return 'skip' as const;

        const existingJournal = (await txDb.execute(sql`
          SELECT id FROM ledger_journals WHERE idempotency_key = ${idempKey} LIMIT 1
        `)) as unknown as Array<{ id: number }>;
        if (existingJournal[0]) {
          return 'skip' as const;
        }

        const supplied = BigInt(normalizeInt(String(rawPool.total_supplied_wei)));
        const borrowed = BigInt(normalizeInt(String(rawPool.total_borrowed_wei)));
        const baseAprBps = Number(rawPool.base_apr_bps);
        const multBps = Number(rawPool.utilization_multiplier_bps);
        const poolPlatformFeeBps = Number(rawPool.platform_fee_bps);
        const utilBps = supplied > 0n ? Number((borrowed * 10_000n) / supplied) : 0;
        const indicativeAprBps = baseAprBps + Math.round((utilBps / 10_000) * multBps);
        if (indicativeAprBps <= 0) return 'skip' as const;

        const grossWei = ((principal * BigInt(indicativeAprBps)) / 10_000n) / 365n;
        if (grossWei <= 0n) return 'skip' as const;

        const feeBps = Math.max(
          0,
          Math.min(5000, this.resolver.int('earn_platform_fee_bps', poolPlatformFeeBps)),
        );
        const feeWei = (grossWei * BigInt(feeBps)) / 10_000n;
        const netWei = grossWei - feeWei;

        const resRows = (await txDb.execute(sql`
          SELECT id, balance_base_units FROM ledger_accounts WHERE code = 'earn_yield_reserve_very' FOR UPDATE
        `)) as unknown as Array<{ id: number; balance_base_units: string }>;
        const reserveWei = BigInt(normalizeInt(resRows[0]?.balance_base_units));
        if (reserveWei < grossWei) {
          return 'insufficient' as const;
        }

        const lines: LedgerPostingLine[] = [
          {
            accountCode: 'earn_yield_reserve_very',
            direction: 'debit',
            assetCode: 'VERY',
            amountBaseUnits: grossWei.toString(),
          },
        ];
        if (netWei > 0n) {
          lines.push({
            accountCode: 'earn_user_yield_payable',
            direction: 'credit',
            assetCode: 'VERY',
            amountBaseUnits: netWei.toString(),
          });
        }
        if (feeWei > 0n) {
          lines.push({
            accountCode: 'earn_fee_revenue_very',
            direction: 'credit',
            assetCode: 'VERY',
            amountBaseUnits: feeWei.toString(),
          });
        }

        await this.ledger.postJournal(
          {
            idempotencyKey: idempKey,
            description: `Daily Earn yield accrual (${dayKey}) for position #${pos.id}`,
            lines,
            referenceType: 'App\\Domains\\EarnLending\\Models\\LendingPosition',
            referenceId: String(pos.id),
            postedByType: staffId ? STAFF_TOKENABLE_TYPE : 'System',
            postedById: staffId ?? null,
          },
          txDb,
        );

        const now = new Date();
        const nextPosYield = BigInt(normalizeInt(String(lockedPos.accrued_yield_wei))) + netWei;
        const nextPoolYield =
          BigInt(normalizeInt(String(rawPool.accrued_yield_wei))) + netWei;
        await txDb
          .update(lendingPositions)
          .set({ accruedYieldWei: nextPosYield.toString(), updatedAt: now })
          .where(eq(lendingPositions.id, pos.id));
        await txDb
          .update(lendingPools)
          .set({ accruedYieldWei: nextPoolYield.toString(), updatedAt: now })
          .where(eq(lendingPools.id, Number(rawPool.id)));

        return 'credited' as const;
      });

      if (res === 'credited') credited++;
      else if (res === 'insufficient') {
        insufficientReserve = true;
        skipped++;
      } else skipped++;
    }

    if (insufficientReserve) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        alertType: 'earn_treasury_yield_reserve_low',
        severity: 'high',
        status: 'open',
        details: { date: dayKey, credited, skipped },
        createdAt: now,
        updatedAt: now,
      });
    }

    return { date: dayKey, credited, skipped, insufficient_reserve: insufficientReserve };
  }

  public async manualSettleWithdrawal(
    positionId: number,
    rawTxHash: string,
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError('tx_hash', 'Provide a valid 66-character VeryChain tx hash (0x...).');
    }

    const [position] = await this.db
      .select()
      .from(lendingPositions)
      .where(eq(lendingPositions.id, positionId))
      .limit(1);
    if (!position) {
      throw new AppHttpError(404, 'Lending position not found.');
    }

    if (position.status === 'withdrawn' && position.withdrawalTxHash === txHash) {
      const [pool] = await this.db
        .select()
        .from(lendingPools)
        .where(eq(lendingPools.id, position.poolId))
        .limit(1);
      return serializeLendingPosition(position, pool ?? null);
    }

    if (position.status !== 'payout_pending') {
      throwFieldError(
        'position',
        `Position status ${position.status} is not awaiting manual Earn payout settlement.`,
      );
    }

    if (await isTxHashUsedElsewhere(this.db, txHash, 'lending_position', position.id)) {
      throwFieldError('tx_hash', 'This transaction hash is already allocated elsewhere.');
    }

    const earnPoolAddress = this.config.current().custody_segregation.earn_pool_address;
    const expectedWei = normalizeInt(position.withdrawnWei);
    const chainTx = await this.gateway.getTransactionDetails(txHash);
    if (!chainTx) {
      throwFieldError('tx_hash', 'Payout transaction not yet found on VeryChain RPC.');
    }

    const requiredChainId = this.resolver.int('verychain_chain_id', 4613);
    if (chainTx.chainId !== requiredChainId || chainTx.receiptSucceeded !== true) {
      throwFieldError('tx_hash', 'Payout transaction failed or does not match VeryChain Chain ID 4613.');
    }
    if (chainTx.fromAddress.toLowerCase() !== earnPoolAddress.toLowerCase()) {
      throwFieldError('tx_hash', 'Payout must originate from the segregated EARN_POOL_ADDRESS.');
    }
    if ((chainTx.toAddress ?? '').toLowerCase() !== position.senderLinkedAddress.toLowerCase()) {
      throwFieldError('tx_hash', 'Payout destination does not match customer linked wallet.');
    }
    if (chainTx.value.toWei() !== expectedWei) {
      throwFieldError('tx_hash', `Payout amount mismatch: expected exact ${expectedWei} wei.`);
    }

    const requiredConfs = Math.max(1, this.resolver.int('verychain_confirmations_required', 12));
    if (chainTx.confirmations < requiredConfs) {
      throwFieldError(
        'tx_hash',
        `Transaction needs ${requiredConfs} confirmations (currently ${chainTx.confirmations}).`,
      );
    }

    const updated = await this.db.transaction(async (txDb) => {
      const now = new Date();
      const [saved] = await txDb
        .update(lendingPositions)
        .set({
          withdrawalTxHash: txHash,
          status: 'withdrawn',
          withdrawnAt: now,
          updatedAt: now,
        })
        .where(and(eq(lendingPositions.id, position.id), eq(lendingPositions.status, 'payout_pending')))
        .returning();

      if (!saved) {
        throwFieldError('position', 'Earn withdrawal is no longer awaiting settlement.');
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'earn.withdrawal_settled',
        targetType: 'App\\Domains\\EarnLending\\Models\\LendingPosition',
        targetId: position.id,
        reason,
        beforeState: { status: 'payout_pending' },
        afterState: { status: 'withdrawn', withdrawal_tx_hash: txHash, withdrawn_wei: expectedWei },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return saved;
    });

    const [pool] = await this.db
      .select()
      .from(lendingPools)
      .where(eq(lendingPools.id, updated.poolId))
      .limit(1);

    return serializeLendingPosition(updated, pool ?? null);
  }

  private assertEarnOperational(user: CustomerUserRow) {
    if (this.resolver.bool('emergency_pause', false)) {
      throw new AppHttpError(503, 'Platform operations are currently paused for maintenance.');
    }
    const settings = this.config.current();
    if (!settings.earn_enabled) {
      throw new AppHttpError(
        503,
        'VERY Earn pools are coming soon once final regulatory reviews are complete.',
      );
    }
    if (user.kycTier < settings.min_kyc_tier) {
      throw new AppHttpError(
        403,
        `Minimum KYC tier ${settings.min_kyc_tier} is required for VERY Earn.`,
      );
    }
    return settings;
  }
}

export class CollateralLoanService {
  private readonly config: LendingConfigService;
  private readonly gateway: BlockchainGateway;
  private readonly marketData: MarketDataService;
  private readonly ledger: LedgerService;
  private readonly paymentGateway: PaystackPaymentGateway;

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
    private readonly kv?: KVNamespace,
    gateway?: BlockchainGateway,
  ) {
    this.config = new LendingConfigService(db, resolver, env);
    this.gateway = gateway ?? new VeryChainRpcClient(resolver);
    this.marketData = new MarketDataService(db, resolver, kv, env.APP_ENV);
    this.ledger = new LedgerService(db);
    this.paymentGateway = new PaystackPaymentGateway(resolver, env);
  }

  public async applyForLoan(
    user: CustomerUserRow,
    collateralVeryWei: string,
    principalNgnKobo: number,
    payoutAccountId: number,
    termDays: number,
    acceptTerms: boolean,
  ) {
    const settings = this.assertLoansOperational(user);
    this.config.assertSegregatedCustody();

    if (!acceptTerms) {
      throwFieldError(
        'accept_terms',
        'Explicit acceptance of loan and liquidation risk terms is required.',
      );
    }

    if (termDays < 7 || termDays > 365) {
      throwFieldError('term_days', 'Loan term must be between 7 and 365 days.');
    }

    if (
      principalNgnKobo < settings.min_loan_ngn_kobo ||
      principalNgnKobo > settings.max_loan_ngn_kobo
    ) {
      throwFieldError(
        'principal_ngn_kobo',
        `Loan principal must be between ${settings.min_loan_ngn_kobo} and ${settings.max_loan_ngn_kobo} kobo.`,
      );
    }

    const [activeWallet] = await this.db
      .select()
      .from(userWalletAddresses)
      .where(
        and(eq(userWalletAddresses.userId, user.id), eq(userWalletAddresses.isActive, true)),
      )
      .limit(1);
    if (!activeWallet) {
      throwFieldError(
        'wallet',
        'You must bind an active read-only VeryChain wallet before posting collateral.',
      );
    }

    const [payout] = await this.db
      .select()
      .from(userPayoutAccounts)
      .where(
        and(
          eq(userPayoutAccounts.id, payoutAccountId),
          eq(userPayoutAccounts.userId, user.id),
          eq(userPayoutAccounts.isActive, true),
        ),
      )
      .limit(1);
    if (!payout || !payout.isVerified || !payout.kycNameMatched) {
      throwFieldError(
        'payout_account_id',
        'Loan disbursement requires an active, verified, KYC name-matched NGN payout account.',
      );
    }

    const baseWei = collateralVeryWei.trim();
    if (!/^\d+$/.test(baseWei) || BigInt(baseWei) < WEI_PER_VERY) {
      throwFieldError('collateral_very_wei', 'Collateral must be at least 1 VERY (10^18 wei).');
    }

    const rate = await this.resolveFreshMarketRateOrFail(settings.stale_price_ttl_minutes);
    const collateralValKobo = (BigInt(baseWei) * BigInt(rate)) / WEI_PER_VERY;
    if (collateralValKobo <= 0n) {
      throwFieldError('collateral_very_wei', 'Collateral NGN valuation must be positive.');
    }

    const maxBorrowKobo =
      (collateralValKobo * BigInt(settings.initial_ltv_bps)) / 10_000n;
    if (BigInt(principalNgnKobo) > maxBorrowKobo) {
      throwFieldError(
        'principal_ngn_kobo',
        `Requested loan exceeds maximum initial LTV (${settings.initial_ltv_bps} bps -> ${maxBorrowKobo.toString()} kobo max against posted collateral).`,
      );
    }

    const currentLtvBps = Number(
      (BigInt(principalNgnKobo) * 10_000n) / collateralValKobo,
    );
    const vaultAddress = settings.custody_segregation.collateral_vault_address;
    const [suffix, expectedDepositWei] = await allocateUniqueVeryAcrossAll(
      this.db,
      baseWei,
      'collateral_very_wei',
    );

    const created = await this.db.transaction(async (txDb) => {
      await this.assertSufficientLendingCapital(txDb, principalNgnKobo);

      const now = new Date();
      const [loan] = await txDb
        .insert(loans)
        .values({
          reference: `LON-${randomHex(5).toUpperCase()}`,
          userId: user.id,
          payoutAccountId: payout.id,
          loanCurrency: 'NGN',
          principalNgnKobo,
          feeNgnKobo: 0,
          interestAccruedNgnKobo: 0,
          repaidNgnKobo: 0,
          interestAprBps: settings.base_apr_bps,
          termDays,
          initialLtvBps: settings.initial_ltv_bps,
          marginCallLtvBps: settings.margin_call_ltv_bps,
          liquidationLtvBps: settings.liquidation_ltv_bps,
          currentLtvBps,
          valuationRateKoboPerVery: rate,
          lastValuatedAt: now,
          status: 'awaiting_collateral',
          termsVersion: '2026.12.1',
          consentAcceptedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const [collateral] = await txDb
        .insert(collateralPositions)
        .values({
          reference: `COL-${randomHex(5).toUpperCase()}`,
          loanId: loan!.id,
          userId: user.id,
          vaultAddress,
          senderLinkedAddress: activeWallet.address.toLowerCase(),
          baseVeryAmountWei: baseWei,
          uniqueSuffixWei: suffix,
          expectedDepositWei,
          openExpectedDepositLock: expectedDepositWei,
          status: 'awaiting_deposit',
          depositDeadlineAt: new Date(now.getTime() + 30 * 60_000),
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return { loan: loan!, collateral: collateral! };
    });

    return serializeLoan(created.loan, { collateral: created.collateral });
  }

  public async submitCollateralDepositHash(
    user: CustomerUserRow,
    loan: LoanRow,
    rawTxHash: string,
  ) {
    if (loan.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this loan.');
    }

    const settings = this.assertLoansOperational(user);
    this.config.assertSegregatedCustody();

    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError('tx_hash', 'Provide a valid 66-character VeryChain transaction hash (0x...).');
    }

    const [collateral] = await this.db
      .select()
      .from(collateralPositions)
      .where(eq(collateralPositions.loanId, loan.id))
      .limit(1);
    if (!collateral) {
      throw new AppHttpError(404, 'Collateral position not found.');
    }

    if (await isTxHashUsedElsewhere(this.db, txHash, 'collateral_position', collateral.id)) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: user.id,
        alertType: 'duplicate_tx_hash_attempt',
        severity: 'high',
        status: 'open',
        details: { tx_hash: txHash, loan_id: loan.id },
        createdAt: now,
        updatedAt: now,
      });
      throwFieldError('tx_hash', 'This transaction hash is already allocated to another deposit.');
    }

    if (loan.status !== 'awaiting_collateral' || collateral.status !== 'awaiting_deposit') {
      if (['active', 'margin_call', 'liquidating', 'repaid', 'liquidated'].includes(loan.status)) {
        return this.loadLoanWithRelations(loan.id);
      }
      throwFieldError('loan', `Loan status ${loan.status} cannot accept collateral.`);
    }

    if (collateral.depositDeadlineAt.getTime() <= Date.now()) {
      throwFieldError('loan', 'Collateral deposit deadline has expired.');
    }

    const chainTx = await this.gateway.getTransactionDetails(txHash);
    if (!chainTx) {
      throwFieldError('tx_hash', 'Transaction not yet found on VeryChain RPC.');
    }

    const requiredChainId = this.resolver.int('verychain_chain_id', 4613);
    if (chainTx.chainId !== requiredChainId || chainTx.receiptSucceeded !== true) {
      throwFieldError(
        'tx_hash',
        'Transaction failed or does not match VeryChain Chain ID 4613.',
      );
    }

    if ((chainTx.toAddress ?? '').toLowerCase() !== collateral.vaultAddress.toLowerCase()) {
      throwFieldError(
        'tx_hash',
        'Collateral must be sent strictly to the segregated COLLATERAL_VAULT_ADDRESS (never P2P escrow).',
      );
    }

    if (chainTx.fromAddress.toLowerCase() !== collateral.senderLinkedAddress.toLowerCase()) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        userId: user.id,
        alertType: 'collateral_wrong_sender_deposit',
        severity: 'high',
        status: 'open',
        details: { loan_id: loan.id, tx_hash: txHash },
        createdAt: now,
        updatedAt: now,
      });
      throwFieldError(
        'tx_hash',
        'Deposit sender address does not match your linked VeryChain wallet.',
      );
    }

    const expectedWei = normalizeInt(collateral.expectedDepositWei);
    if (chainTx.value.toWei() !== expectedWei) {
      throwFieldError('tx_hash', `Deposit mismatch: expected exact ${expectedWei} wei.`);
    }

    const requiredConfs = Math.max(
      1,
      this.resolver.int('verychain_confirmations_required', 12),
    );
    if (chainTx.confirmations < requiredConfs) {
      throwFieldError(
        'tx_hash',
        `Transaction needs ${requiredConfs} confirmations (currently ${chainTx.confirmations}).`,
      );
    }

    const principal = loan.principalNgnKobo;
    const feeKobo = Number(
      (BigInt(principal) * BigInt(settings.origination_fee_bps)) / 10_000n,
    );
    const netDisbursement = principal - feeKobo;

    await this.db.transaction(async (txDb) => {
      const loanRows = (await txDb.execute(sql`
        SELECT id, status, term_days, reference, payout_account_id
        FROM loans WHERE id = ${loan.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedLoan = loanRows[0];
      if (!lockedLoan || String(lockedLoan.status) !== 'awaiting_collateral') {
        return;
      }

      await txDb.execute(
        sql`SELECT id FROM collateral_positions WHERE id = ${collateral.id} FOR UPDATE`,
      );
      await this.assertSufficientLendingCapital(txDb, principal);

      const lines: LedgerPostingLine[] = [
        {
          accountCode: 'collateral_vault_asset_very',
          direction: 'debit',
          assetCode: 'VERY',
          amountBaseUnits: expectedWei,
        },
        {
          accountCode: 'collateral_user_liability_very',
          direction: 'credit',
          assetCode: 'VERY',
          amountBaseUnits: expectedWei,
        },
        {
          accountCode: 'loans_receivable_ngn',
          direction: 'debit',
          assetCode: 'NGN',
          amountBaseUnits: String(principal),
        },
        {
          accountCode: 'lending_capital_ngn',
          direction: 'credit',
          assetCode: 'NGN',
          amountBaseUnits: String(netDisbursement),
        },
      ];
      if (feeKobo > 0) {
        lines.push({
          accountCode: 'loans_fee_revenue_ngn',
          direction: 'credit',
          assetCode: 'NGN',
          amountBaseUnits: String(feeKobo),
        });
      }

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `loan_activate:${loan.id}:${txHash}`,
          description: `Collateral lock & NGN loan disbursement for ${String(lockedLoan.reference)}`,
          lines,
          referenceType: 'App\\Domains\\EarnLending\\Models\\Loan',
          referenceId: String(loan.id),
          postedByType: CUSTOMER_TOKENABLE_TYPE,
          postedById: user.id,
        },
        txDb,
      );

      const now = new Date();
      await txDb
        .update(collateralPositions)
        .set({
          depositTxHash: txHash,
          openExpectedDepositLock: null,
          lockedVeryWei: expectedWei,
          status: 'locked',
          lockedAt: now,
          collateralJournalId: journal.id,
          updatedAt: now,
        })
        .where(eq(collateralPositions.id, collateral.id));

      const dueAt = new Date(now.getTime() + Number(lockedLoan.term_days) * 86_400_000);
      await txDb
        .update(loans)
        .set({
          feeNgnKobo: feeKobo,
          status: 'active',
          disbursementStatus: 'awaiting_manual_disbursement',
          disbursedAt: now,
          dueAt,
          disbursementJournalId: journal.id,
          updatedAt: now,
        })
        .where(eq(loans.id, loan.id));
    });

    if (this.resolver.string('payment_gateway_driver', 'sandbox').toLowerCase() === 'paystack') {
      const [payout] = await this.db
        .select()
        .from(userPayoutAccounts)
        .where(eq(userPayoutAccounts.id, loan.payoutAccountId))
        .limit(1);
      if (payout) {
        try {
          const transfer = await this.paymentGateway.sendNgnPayout(
            payout.bankCode,
            payout.accountNumber,
            payout.accountName,
            netDisbursement,
            `lon_${loan.reference.toLowerCase()}`,
            `Venance Collateral Loan ${loan.reference}`,
          );
          await this.db
            .update(loans)
            .set({
              disbursementStatus: 'paid',
              disbursementReference: transfer.transfer_code || transfer.reference,
              updatedAt: new Date(),
            })
            .where(eq(loans.id, loan.id));
        } catch (err) {
          const now = new Date();
          await this.db.insert(riskAlerts).values({
            userId: loan.userId,
            alertType: 'loan_paystack_disbursement_failed',
            severity: 'high',
            status: 'open',
            details: {
              loan_id: loan.id,
              reference: loan.reference,
              error: err instanceof Error ? err.message : String(err),
            },
            createdAt: now,
            updatedAt: now,
          });
        }
      }
    }

    return this.loadLoanWithRelations(loan.id);
  }

  public async initializeRepayment(user: CustomerUserRow, loan: LoanRow, amountNgnKobo: number) {
    if (loan.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this loan.');
    }

    this.assertLoansOperational(user);

    if ((loan.status !== 'active' && loan.status !== 'margin_call') || amountNgnKobo <= 0) {
      throwFieldError('loan', 'Loan is not eligible for repayment or amount is non-positive.');
    }

    const reference = `PSK-REP-${loan.id}-${randomHex(3).toUpperCase()}`;
    const email = user.recoveryEmail || `customer-${user.id}@venance.cc`;

    const init = await this.paymentGateway.initializeTransaction(
      email,
      amountNgnKobo,
      reference,
      {
        domain: 'loan_repayment',
        loan_id: loan.id,
        user_id: user.id,
      },
    );

    return {
      reference: init.reference,
      authorization_url: init.authorization_url,
      access_code: init.access_code,
      amount_kobo: amountNgnKobo,
      provider: init.provider,
    };
  }

  public async repayLoan(
    user: CustomerUserRow,
    loan: LoanRow,
    amountNgnKobo: number,
    idempotencyKey: string,
    paymentReference: string | null = null,
  ) {
    const trimmedKey = idempotencyKey.trim();
    if (!trimmedKey) {
      throwFieldError('idempotency_key', 'Idempotency key is required for loan repayment.');
    }

    const [existing] = await this.db
      .select()
      .from(loanRepayments)
      .where(eq(loanRepayments.idempotencyKey, trimmedKey))
      .limit(1);

    if (existing) {
      if (existing.userId !== user.id) {
        throw new AppHttpError(403, 'Idempotency key belongs to another borrower.');
      }
      return serializeLoanRepayment(existing);
    }

    if (loan.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this loan.');
    }

    this.assertLoansOperational(user);

    if (amountNgnKobo <= 0) {
      throwFieldError('amount_ngn_kobo', 'Repayment amount must be positive.');
    }

    const driver = this.resolver
      .string('payment_gateway_driver', 'sandbox')
      .toLowerCase();
    let verifiedRef = paymentReference;
    if (driver === 'paystack') {
      if (!verifiedRef || !verifiedRef.trim()) {
        throwFieldError(
          'payment_reference',
          'A verified Paystack payment reference is required for NGN loan repayment.',
        );
      }
      const verified = await this.paymentGateway.verifyTransaction(verifiedRef);
      if (
        !verified.verified ||
        verified.currency !== 'NGN' ||
        verified.amount_kobo !== amountNgnKobo
      ) {
        throwFieldError(
          'payment_reference',
          'Paystack repayment verification failed or amount mismatch.',
        );
      }
      verifiedRef = verified.reference;
    }

    const repRow = await this.db.transaction(async (txDb) => {
      const [existingLocked] = await txDb
        .select()
        .from(loanRepayments)
        .where(eq(loanRepayments.idempotencyKey, trimmedKey))
        .limit(1);
      if (existingLocked) return existingLocked;

      const loanRows = (await txDb.execute(sql`
        SELECT * FROM loans WHERE id = ${loan.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedLoan = loanRows[0];
      if (
        !lockedLoan ||
        (String(lockedLoan.status) !== 'active' && String(lockedLoan.status) !== 'margin_call')
      ) {
        throwFieldError(
          'loan',
          `Loan in status ${String(lockedLoan?.status ?? 'missing')} cannot accept normal repayments.`,
        );
      }

      const colRows = (await txDb.execute(sql`
        SELECT * FROM collateral_positions WHERE loan_id = ${loan.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedCol = colRows[0]!;

      const principalNgn = Number(lockedLoan.principal_ngn_kobo);
      const disbursedAt = lockedLoan.disbursed_at
        ? parsePgTimestamp(lockedLoan.disbursed_at)
        : null;
      const accruedInterest = this.calculateCurrentInterest(
        principalNgn,
        Number(lockedLoan.interest_apr_bps),
        disbursedAt,
      );

      const priorReps = await txDb
        .select({
          p: loanRepayments.principalComponentKobo,
          i: loanRepayments.interestComponentKobo,
        })
        .from(loanRepayments)
        .where(eq(loanRepayments.loanId, loan.id));

      const priorPrincipal = priorReps.reduce((a, r) => a + r.p, 0);
      const priorInterest = priorReps.reduce((a, r) => a + r.i, 0);

      const remainingInterest = Math.max(0, accruedInterest - priorInterest);
      const remainingPrincipal = Math.max(0, principalNgn - priorPrincipal);
      const totalOwed = remainingInterest + remainingPrincipal;

      if (amountNgnKobo > totalOwed) {
        throwFieldError(
          'amount_ngn_kobo',
          `Repayment (${amountNgnKobo}) exceeds total remaining owed (${totalOwed} kobo).`,
        );
      }

      const interestComponent = Math.min(amountNgnKobo, remainingInterest);
      const principalComponent = amountNgnKobo - interestComponent;

      const lines: LedgerPostingLine[] = [
        {
          accountCode: 'lending_capital_ngn',
          direction: 'debit',
          assetCode: 'NGN',
          amountBaseUnits: String(amountNgnKobo),
        },
      ];
      if (principalComponent > 0) {
        lines.push({
          accountCode: 'loans_receivable_ngn',
          direction: 'credit',
          assetCode: 'NGN',
          amountBaseUnits: String(principalComponent),
        });
      }
      if (interestComponent > 0) {
        lines.push({
          accountCode: 'loans_interest_revenue_ngn',
          direction: 'credit',
          assetCode: 'NGN',
          amountBaseUnits: String(interestComponent),
        });
      }

      const alreadyRepaid = Number(lockedLoan.repaid_ngn_kobo);
      const isFullSettlement = alreadyRepaid + amountNgnKobo >= principalNgn + accruedInterest;
      const lockedWei = normalizeInt(String(lockedCol.locked_very_wei));

      if (isFullSettlement && BigInt(lockedWei) > 0n) {
        lines.push({
          accountCode: 'collateral_user_liability_very',
          direction: 'debit',
          assetCode: 'VERY',
          amountBaseUnits: lockedWei,
        });
        lines.push({
          accountCode: 'collateral_vault_asset_very',
          direction: 'credit',
          assetCode: 'VERY',
          amountBaseUnits: lockedWei,
        });
      }

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `loan_repay:${loan.id}:${trimmedKey}`,
          description: `NGN loan repayment for ${String(lockedLoan.reference)}`,
          lines,
          referenceType: 'App\\Domains\\EarnLending\\Models\\Loan',
          referenceId: String(loan.id),
          postedByType: CUSTOMER_TOKENABLE_TYPE,
          postedById: user.id,
        },
        txDb,
      );

      const now = new Date();
      if (isFullSettlement) {
        await txDb
          .update(loans)
          .set({
            interestAccruedNgnKobo: accruedInterest,
            repaidNgnKobo: alreadyRepaid + amountNgnKobo,
            status: 'repaid',
            repaidAt: now,
            cureDeadlineAt: null,
            currentLtvBps: 0,
            updatedAt: now,
          })
          .where(eq(loans.id, loan.id));

        await txDb
          .update(collateralPositions)
          .set({
            releasedVeryWei: lockedWei,
            lockedVeryWei: '0',
            status: 'payout_pending',
            releasedAt: null,
            updatedAt: now,
          })
          .where(eq(collateralPositions.id, Number(lockedCol.id)));
      } else {
        const valKobo =
          (BigInt(lockedWei) * BigInt(Number(lockedLoan.valuation_rate_kobo_per_very))) /
          WEI_PER_VERY;
        const newRemPrincipal = Math.max(0, remainingPrincipal - principalComponent);
        const newLtv =
          valKobo > 0n
            ? Number((BigInt(newRemPrincipal) * 10_000n) / valKobo)
            : Number(lockedLoan.current_ltv_bps);

        const clearMarginCall =
          String(lockedLoan.status) === 'margin_call' &&
          newLtv < Number(lockedLoan.margin_call_ltv_bps);

        await txDb
          .update(loans)
          .set({
            interestAccruedNgnKobo: accruedInterest,
            repaidNgnKobo: alreadyRepaid + amountNgnKobo,
            currentLtvBps: newLtv,
            ...(clearMarginCall ? { status: 'active', cureDeadlineAt: null } : {}),
            updatedAt: now,
          })
          .where(eq(loans.id, loan.id));
      }

      const [repayment] = await txDb
        .insert(loanRepayments)
        .values({
          reference: `REP-${randomHex(5).toUpperCase()}`,
          loanId: loan.id,
          userId: user.id,
          idempotencyKey: trimmedKey,
          amountNgnKobo,
          principalComponentKobo: principalComponent,
          interestComponentKobo: interestComponent,
          paymentReference: verifiedRef || `LON-REP-${randomHex(4).toUpperCase()}`,
          ledgerJournalId: journal.id,
          paidAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return repayment!;
    });

    return serializeLoanRepayment(repRow);
  }

  public async evaluateCollateralHealth() {
    const settings = this.config.current();
    let rate: number;
    try {
      rate = await this.resolveFreshMarketRateOrFail(settings.stale_price_ttl_minutes);
    } catch {
      const [existingAlert] = await this.db
        .select({ id: riskAlerts.id })
        .from(riskAlerts)
        .where(
          and(
            eq(riskAlerts.alertType, 'lending_stale_price_feed'),
            eq(riskAlerts.status, 'open'),
          ),
        )
        .limit(1);

      if (!existingAlert) {
        const now = new Date();
        await this.db.insert(riskAlerts).values({
          alertType: 'lending_stale_price_feed',
          severity: 'medium',
          status: 'open',
          details: { reason: 'Market median price stale or thin during collateral health check.' },
          createdAt: now,
          updatedAt: now,
        });
      }

      return { evaluated: 0, margin_calls: 0, liquidations_triggered: 0 };
    }

    const activeLoans = await this.db
      .select({ id: loans.id })
      .from(loans)
      .where(inArray(loans.status, ['active', 'margin_call']));

    let marginCalls = 0;
    let liquidationsTriggered = 0;

    for (const item of activeLoans) {
      await this.db.transaction(async (txDb) => {
        const loanRows = (await txDb.execute(sql`
          SELECT * FROM loans WHERE id = ${item.id} FOR UPDATE
        `)) as unknown as Array<Record<string, unknown>>;
        const loan = loanRows[0];
        if (!loan || (loan.status !== 'active' && loan.status !== 'margin_call')) return;

        const colRows = (await txDb.execute(sql`
          SELECT id, locked_very_wei FROM collateral_positions WHERE loan_id = ${item.id} FOR UPDATE
        `)) as unknown as Array<{ id: number; locked_very_wei: string }>;
        const col = colRows[0];
        if (!col) return;

        const priorReps = await txDb
          .select({
            p: loanRepayments.principalComponentKobo,
            i: loanRepayments.interestComponentKobo,
          })
          .from(loanRepayments)
          .where(eq(loanRepayments.loanId, item.id));

        const priorPaid = priorReps.reduce((a, r) => a + r.p + r.i, 0);
        const accruedInterest = this.calculateCurrentInterest(
          Number(loan.principal_ngn_kobo),
          Number(loan.interest_apr_bps),
          loan.disbursed_at ? parsePgTimestamp(loan.disbursed_at) : null,
        );
        const outstandingDebt = Math.max(
          0,
          Number(loan.principal_ngn_kobo) + accruedInterest - priorPaid,
        );

        const lockedWei = BigInt(normalizeInt(col.locked_very_wei));
        const colValKobo = (lockedWei * BigInt(rate)) / WEI_PER_VERY;
        const currentLtvBps =
          colValKobo > 0n
            ? Number((BigInt(outstandingDebt) * 10_000n) / colValKobo)
            : 10_000;

        const now = new Date();
        const cureExpired =
          loan.status === 'margin_call' &&
          loan.cure_deadline_at !== null &&
          parsePgTimestamp(loan.cure_deadline_at).getTime() <= now.getTime();

        if (currentLtvBps >= Number(loan.liquidation_ltv_bps) || cureExpired) {
          await txDb
            .update(loans)
            .set({
              interestAccruedNgnKobo: accruedInterest,
              currentLtvBps,
              valuationRateKoboPerVery: rate,
              lastValuatedAt: now,
              status: 'liquidating',
              updatedAt: now,
            })
            .where(eq(loans.id, item.id));

          await txDb.insert(liquidationEvents).values({
            reference: `LIQ-${randomHex(5).toUpperCase()}`,
            loanId: item.id,
            collateralPositionId: col.id,
            status: 'pending_approval',
            liquidationType: 'full',
            ltvBpsAtTrigger: currentLtvBps,
            valuationRateKoboPerVery: rate,
            reason: cureExpired
              ? 'Margin call cure period expired.'
              : `LTV (${currentLtvBps} bps) breached liquidation threshold (${String(loan.liquidation_ltv_bps)} bps).`,
            createdAt: now,
            updatedAt: now,
          });

          await txDb.insert(riskAlerts).values({
            userId: Number(loan.user_id),
            alertType: 'loan_liquidation_triggered',
            severity: 'critical',
            status: 'open',
            details: { loan_id: item.id, ltv_bps: currentLtvBps, rate_kobo: rate },
            createdAt: now,
            updatedAt: now,
          });
          liquidationsTriggered++;
        } else if (
          currentLtvBps >= Number(loan.margin_call_ltv_bps) &&
          loan.status === 'active'
        ) {
          const cureDeadline = new Date(
            now.getTime() + settings.cure_period_hours * 3600_000,
          );
          await txDb
            .update(loans)
            .set({
              interestAccruedNgnKobo: accruedInterest,
              currentLtvBps,
              valuationRateKoboPerVery: rate,
              lastValuatedAt: now,
              status: 'margin_call',
              cureDeadlineAt: cureDeadline,
              updatedAt: now,
            })
            .where(eq(loans.id, item.id));

          await txDb.insert(riskAlerts).values({
            userId: Number(loan.user_id),
            alertType: 'loan_margin_call',
            severity: 'high',
            status: 'open',
            details: {
              loan_id: item.id,
              ltv_bps: currentLtvBps,
              cure_deadline: cureDeadline.toISOString(),
            },
            createdAt: now,
            updatedAt: now,
          });
          marginCalls++;
        } else {
          await txDb
            .update(loans)
            .set({
              interestAccruedNgnKobo: accruedInterest,
              currentLtvBps,
              valuationRateKoboPerVery: rate,
              lastValuatedAt: now,
              updatedAt: now,
            })
            .where(eq(loans.id, item.id));
        }
      });
    }

    return {
      evaluated: activeLoans.length,
      margin_calls: marginCalls,
      liquidations_triggered: liquidationsTriggered,
    };
  }

  public async approveAndExecuteLiquidation(
    eventId: number,
    staff: StaffUserRow,
    reason: string,
    idempotencyKey: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const settings = this.config.current();

    const updatedEvent = await this.db.transaction(async (txDb) => {
      const evRows = (await txDb.execute(sql`
        SELECT * FROM liquidation_events WHERE id = ${eventId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedEv = evRows[0];
      if (!lockedEv) {
        throw new AppHttpError(404, 'Liquidation event not found.');
      }

      if (String(lockedEv.status) === 'executed') {
        const [already] = await txDb
          .select()
          .from(liquidationEvents)
          .where(eq(liquidationEvents.id, eventId))
          .limit(1);
        return already!;
      }

      if (String(lockedEv.status) !== 'pending_approval') {
        throwFieldError(
          'liquidation',
          `Liquidation in status ${String(lockedEv.status)} cannot execute.`,
        );
      }

      const loanId = Number(lockedEv.loan_id);
      const colId = Number(lockedEv.collateral_position_id);

      const loanRows = (await txDb.execute(sql`
        SELECT * FROM loans WHERE id = ${loanId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedLoan = loanRows[0]!;

      const colRows = (await txDb.execute(sql`
        SELECT * FROM collateral_positions WHERE id = ${colId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedCol = colRows[0]!;

      const priorReps = await txDb
        .select({
          p: loanRepayments.principalComponentKobo,
          i: loanRepayments.interestComponentKobo,
        })
        .from(loanRepayments)
        .where(eq(loanRepayments.loanId, loanId));

      const priorP = priorReps.reduce((a, r) => a + r.p, 0);
      const priorI = priorReps.reduce((a, r) => a + r.i, 0);
      const remPrincipal = Math.max(0, Number(lockedLoan.principal_ngn_kobo) - priorP);
      const remInterest = Math.max(0, Number(lockedLoan.interest_accrued_ngn_kobo) - priorI);
      const outstandingDebt = remPrincipal + remInterest;

      const penaltyTarget = Number(
        (BigInt(outstandingDebt) * BigInt(settings.liquidation_penalty_bps)) / 10_000n,
      );
      const totalTarget = outstandingDebt + penaltyTarget;

      const rate = Math.max(1, Number(lockedEv.valuation_rate_kobo_per_very));
      const lockedWei = BigInt(normalizeInt(String(lockedCol.locked_very_wei)));
      const neededWei = (BigInt(totalTarget) * WEI_PER_VERY) / BigInt(rate);
      const liquidatedWei = neededWei >= lockedWei ? lockedWei : neededWei;
      const surplusWei = lockedWei - liquidatedWei;
      const grossProceedsKobo = Number((liquidatedWei * BigInt(rate)) / WEI_PER_VERY);

      const principalSettled = Math.min(remPrincipal, grossProceedsKobo);
      const interestSettled = Math.min(
        remInterest,
        Math.max(0, grossProceedsKobo - principalSettled),
      );
      const penaltySettled = Math.min(
        penaltyTarget,
        Math.max(0, grossProceedsKobo - principalSettled - interestSettled),
      );
      const totalSettledNgn = principalSettled + interestSettled + penaltySettled;

      const lines: LedgerPostingLine[] = [
        {
          accountCode: 'collateral_user_liability_very',
          direction: 'debit',
          assetCode: 'VERY',
          amountBaseUnits: lockedWei.toString(),
        },
        {
          accountCode: 'collateral_vault_asset_very',
          direction: 'credit',
          assetCode: 'VERY',
          amountBaseUnits: lockedWei.toString(),
        },
      ];

      if (totalSettledNgn > 0) {
        lines.push({
          accountCode: 'liquidation_clearing_ngn',
          direction: 'debit',
          assetCode: 'NGN',
          amountBaseUnits: String(totalSettledNgn),
        });
        if (principalSettled > 0) {
          lines.push({
            accountCode: 'loans_receivable_ngn',
            direction: 'credit',
            assetCode: 'NGN',
            amountBaseUnits: String(principalSettled),
          });
        }
        if (interestSettled > 0) {
          lines.push({
            accountCode: 'loans_interest_revenue_ngn',
            direction: 'credit',
            assetCode: 'NGN',
            amountBaseUnits: String(interestSettled),
          });
        }
        if (penaltySettled > 0) {
          lines.push({
            accountCode: 'loans_fee_revenue_ngn',
            direction: 'credit',
            assetCode: 'NGN',
            amountBaseUnits: String(penaltySettled),
          });
        }
      }

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `loan_liquidation:${eventId}:${idempotencyKey}`,
          description: `Staff-approved collateral liquidation for ${String(lockedLoan.reference)}: ${reason}`,
          lines,
          referenceType: 'App\\Domains\\EarnLending\\Models\\LiquidationEvent',
          referenceId: String(eventId),
          postedByType: STAFF_TOKENABLE_TYPE,
          postedById: staff.id,
        },
        txDb,
      );

      const now = new Date();
      await txDb
        .update(collateralPositions)
        .set({
          liquidatedVeryWei: liquidatedWei.toString(),
          releasedVeryWei: surplusWei.toString(),
          lockedVeryWei: '0',
          status: surplusWei > 0n ? 'payout_pending' : 'liquidated',
          releasedAt: null,
          updatedAt: now,
        })
        .where(eq(collateralPositions.id, colId));

      await txDb
        .update(loans)
        .set({
          repaidNgnKobo: Number(lockedLoan.repaid_ngn_kobo) + principalSettled + interestSettled,
          status: 'liquidated',
          updatedAt: now,
        })
        .where(eq(loans.id, loanId));

      const [savedEv] = await txDb
        .update(liquidationEvents)
        .set({
          approvedByStaffId: staff.id,
          status: 'executed',
          collateralLiquidatedWei: liquidatedWei.toString(),
          grossNgnProceedsKobo: grossProceedsKobo,
          debtSettledKobo: principalSettled + interestSettled,
          penaltyKobo: penaltySettled,
          surplusVeryWei: surplusWei.toString(),
          reason,
          ledgerJournalId: journal.id,
          executedAt: now,
          updatedAt: now,
        })
        .where(eq(liquidationEvents.id, eventId))
        .returning();

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'loan.liquidated',
        targetType: 'App\\Domains\\EarnLending\\Models\\LiquidationEvent',
        targetId: eventId,
        reason,
        beforeState: { loan_status: 'liquidating', locked_wei: lockedWei.toString() },
        afterState: {
          loan_status: 'liquidated',
          liquidated_wei: liquidatedWei.toString(),
          surplus_wei: surplusWei.toString(),
        },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return savedEv!;
    });

    const [loan] = await this.db.select().from(loans).where(eq(loans.id, updatedEvent.loanId)).limit(1);
    const [col] = await this.db
      .select()
      .from(collateralPositions)
      .where(eq(collateralPositions.id, updatedEvent.collateralPositionId))
      .limit(1);

    return serializeLiquidationEvent(updatedEvent, {
      loan: loan
        ? { id: loan.id, reference: loan.reference, user_id: loan.userId, status: loan.status }
        : null,
      collateralPosition: col ?? null,
    });
  }

  public async adjustLendingCapital(
    operation: 'deposit' | 'withdraw',
    amountKobo: number,
    staff: StaffUserRow,
    reason: string,
    idempotencyKey: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    if (amountKobo <= 0) {
      throwFieldError('operation', 'Specify deposit or withdraw with positive amount_kobo.');
    }

    return this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT id, code, balance_base_units FROM ledger_accounts WHERE code = 'lending_capital_ngn' FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const acct = rows[0];
      if (!acct) {
        throw new Error('lending_capital_ngn account missing.');
      }

      const beforeBal = normalizeInt(String(acct.balance_base_units));
      const amountStr = String(amountKobo);
      if (operation === 'withdraw' && BigInt(beforeBal) < BigInt(amountStr)) {
        throwFieldError('amount_kobo', 'Insufficient lending capital balance for withdrawal.');
      }

      const lines: LedgerPostingLine[] =
        operation === 'deposit'
          ? [
              {
                accountCode: 'lending_capital_ngn',
                direction: 'debit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
              {
                accountCode: 'lending_funding_equity_ngn',
                direction: 'credit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
            ]
          : [
              {
                accountCode: 'lending_funding_equity_ngn',
                direction: 'debit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
              {
                accountCode: 'lending_capital_ngn',
                direction: 'credit',
                assetCode: 'NGN',
                amountBaseUnits: amountStr,
              },
            ];

      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `lending_capital:${operation}:${idempotencyKey}`,
          description: `Lending NGN capital ${operation}: ${reason}`,
          lines,
          referenceType: 'App\\Domains\\Ledger\\Models\\LedgerAccount',
          referenceId: String(acct.id),
          postedByType: STAFF_TOKENABLE_TYPE,
          postedById: staff.id,
        },
        txDb,
      );

      const [updated] = await txDb
        .select()
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.id, Number(acct.id)))
        .limit(1);
      const afterBal = normalizeInt(updated?.balanceBaseUnits);

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: `lending.capital_${operation}`,
        targetType: 'App\\Domains\\Ledger\\Models\\LedgerAccount',
        targetId: 'lending_capital_ngn',
        reason,
        beforeState: { balance_kobo: beforeBal },
        afterState: { balance_kobo: afterBal, journal_id: journal.id },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return {
        account_code: 'lending_capital_ngn',
        balance_kobo: afterBal,
        journal_id: journal.id,
      };
    });
  }

  public async reconcile() {
    const codes = [
      'earn_pool_asset_very',
      'earn_user_principal_liability',
      'earn_yield_reserve_very',
      'earn_user_yield_payable',
      'earn_fee_revenue_very',
      'collateral_vault_asset_very',
      'collateral_user_liability_very',
      'lending_capital_ngn',
      'loans_receivable_ngn',
      'loans_interest_revenue_ngn',
      'loans_fee_revenue_ngn',
    ];

    const accounts = await this.db
      .select()
      .from(ledgerAccounts)
      .where(inArray(ledgerAccounts.code, codes));
    const byCode = new Map(accounts.map((a) => [a.code, normalizeInt(a.balanceBaseUnits)]));
    const bal = (c: string) => byCode.get(c) ?? '0';

    const earnPos = await this.db
      .select({ principal: lendingPositions.principalWei })
      .from(lendingPositions)
      .where(inArray(lendingPositions.status, ['active', 'withdrawal_queued']));
    const activeEarnPrincipal = earnPos.reduce(
      (a, p) => a + BigInt(normalizeInt(p.principal)),
      0n,
    );

    const lockedCols = await this.db
      .select({ wei: collateralPositions.lockedVeryWei })
      .from(collateralPositions)
      .where(eq(collateralPositions.status, 'locked'));
    const lockedCollateral = lockedCols.reduce((a, c) => a + BigInt(normalizeInt(c.wei)), 0n);

    const openLoans = await this.db
      .select({ id: loans.id, principal: loans.principalNgnKobo })
      .from(loans)
      .where(inArray(loans.status, ['active', 'margin_call', 'liquidating']));

    let openLoanPrincipal = 0;
    for (const l of openLoans) {
      const reps = await this.db
        .select({ p: loanRepayments.principalComponentKobo })
        .from(loanRepayments)
        .where(eq(loanRepayments.loanId, l.id));
      const paidP = reps.reduce((a, r) => a + r.p, 0);
      openLoanPrincipal += Math.max(0, l.principal - paidP);
    }

    return {
      reconciled:
        BigInt(bal('earn_user_principal_liability')) === activeEarnPrincipal &&
        BigInt(bal('collateral_vault_asset_very')) === lockedCollateral &&
        BigInt(bal('collateral_user_liability_very')) === lockedCollateral &&
        BigInt(bal('loans_receivable_ngn')) === BigInt(openLoanPrincipal),
      balances: {
        earn_pool_asset_very_wei: bal('earn_pool_asset_very'),
        earn_user_principal_liability_wei: bal('earn_user_principal_liability'),
        earn_yield_reserve_very_wei: bal('earn_yield_reserve_very'),
        earn_user_yield_payable_wei: bal('earn_user_yield_payable'),
        earn_fee_revenue_very_wei: bal('earn_fee_revenue_very'),
        collateral_vault_asset_very_wei: bal('collateral_vault_asset_very'),
        collateral_user_liability_very_wei: bal('collateral_user_liability_very'),
        lending_capital_ngn_kobo: bal('lending_capital_ngn'),
        loans_receivable_ngn_kobo: bal('loans_receivable_ngn'),
        loans_interest_revenue_ngn_kobo: bal('loans_interest_revenue_ngn'),
        loans_fee_revenue_ngn_kobo: bal('loans_fee_revenue_ngn'),
      },
      checked_at: new Date().toISOString(),
    };
  }

  public async reconcileOnchainCustody() {
    const dbReport = await this.reconcile();
    const cfg = this.config.current().custody_segregation;
    const earnAddress = cfg.earn_pool_address;
    const vaultAddress = cfg.collateral_vault_address;

    const earnOnchainWei = (await this.gateway.getNativeBalance(earnAddress)).balance.toWei();
    const vaultOnchainWei = (await this.gateway.getNativeBalance(vaultAddress)).balance.toWei();

    const earnLedgerWei = dbReport.balances.earn_pool_asset_very_wei;
    const vaultLedgerWei = dbReport.balances.collateral_vault_asset_very_wei;

    const earnVariance = BigInt(earnOnchainWei) - BigInt(earnLedgerWei);
    const vaultVariance = BigInt(vaultOnchainWei) - BigInt(vaultLedgerWei);

    const custodyBalanced =
      earnVariance >= 0n && vaultVariance >= 0n && dbReport.reconciled;

    if (!custodyBalanced) {
      const now = new Date();
      await this.db.insert(riskAlerts).values({
        alertType: 'custody_reconciliation_mismatch',
        severity: 'critical',
        status: 'open',
        details: {
          earn_onchain_wei: earnOnchainWei,
          earn_ledger_wei: earnLedgerWei,
          vault_onchain_wei: vaultOnchainWei,
          vault_ledger_wei: vaultLedgerWei,
        },
        createdAt: now,
        updatedAt: now,
      });
    }

    return {
      ...dbReport,
      onchain_reconciled: custodyBalanced,
      custody: {
        earn_pool_address: earnAddress,
        earn_onchain_wei: earnOnchainWei,
        earn_ledger_wei: earnLedgerWei,
        earn_variance_wei: earnVariance.toString(),
        collateral_vault_address: vaultAddress,
        vault_onchain_wei: vaultOnchainWei,
        vault_ledger_wei: vaultLedgerWei,
        vault_variance_wei: vaultVariance.toString(),
      },
    };
  }

  public async expireUnfundedCollateralAndEarn() {
    const now = new Date();
    const expiredEarn = await this.db
      .select({ id: lendingPositions.id })
      .from(lendingPositions)
      .where(
        and(
          eq(lendingPositions.status, 'awaiting_deposit'),
          lte(lendingPositions.depositDeadlineAt, now),
        ),
      );

    let earnCancelled = 0;
    for (const row of expiredEarn) {
      const done = await this.db.transaction(async (txDb) => {
        const res = (await txDb.execute(sql`
          SELECT id, status, deposit_deadline_at FROM lending_positions WHERE id = ${row.id} FOR UPDATE
        `)) as unknown as Array<{ id: number; status: string; deposit_deadline_at: Date | string }>;
        const locked = res[0];
        if (!locked || locked.status !== 'awaiting_deposit') return false;
        if (parsePgTimestamp(locked.deposit_deadline_at).getTime() > Date.now()) return false;

        await txDb
          .update(lendingPositions)
          .set({
            status: 'cancelled',
            openExpectedDepositLock: null,
            updatedAt: new Date(),
          })
          .where(eq(lendingPositions.id, row.id));
        return true;
      });
      if (done) earnCancelled++;
    }

    const expiredCol = await this.db
      .select({ id: collateralPositions.id })
      .from(collateralPositions)
      .where(
        and(
          eq(collateralPositions.status, 'awaiting_deposit'),
          lte(collateralPositions.depositDeadlineAt, now),
        ),
      );

    let collateralCancelled = 0;
    for (const row of expiredCol) {
      const done = await this.db.transaction(async (txDb) => {
        const res = (await txDb.execute(sql`
          SELECT id, loan_id, status, deposit_deadline_at FROM collateral_positions WHERE id = ${row.id} FOR UPDATE
        `)) as unknown as Array<{
          id: number;
          loan_id: number;
          status: string;
          deposit_deadline_at: Date | string;
        }>;
        const col = res[0];
        if (!col || col.status !== 'awaiting_deposit') return false;
        if (parsePgTimestamp(col.deposit_deadline_at).getTime() > Date.now()) return false;

        const lRows = (await txDb.execute(sql`
          SELECT id, status FROM loans WHERE id = ${col.loan_id} FOR UPDATE
        `)) as unknown as Array<{ id: number; status: string }>;

        await txDb
          .update(collateralPositions)
          .set({
            status: 'cancelled',
            openExpectedDepositLock: null,
            updatedAt: new Date(),
          })
          .where(eq(collateralPositions.id, col.id));

        if (lRows[0]?.status === 'awaiting_collateral') {
          await txDb
            .update(loans)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(eq(loans.id, col.loan_id));
        }
        return true;
      });
      if (done) collateralCancelled++;
    }

    return {
      earn_cancelled: earnCancelled,
      collateral_cancelled: collateralCancelled,
    };
  }

  public async loadLoanWithRelations(loanId: number) {
    const [loan] = await this.db.select().from(loans).where(eq(loans.id, loanId)).limit(1);
    if (!loan) {
      throw new AppHttpError(404, 'Loan not found.');
    }
    const [collateral] = await this.db
      .select()
      .from(collateralPositions)
      .where(eq(collateralPositions.loanId, loan.id))
      .limit(1);
    const repayments = await this.db
      .select()
      .from(loanRepayments)
      .where(eq(loanRepayments.loanId, loan.id))
      .orderBy(asc(loanRepayments.id));
    const liquidations = await this.db
      .select()
      .from(liquidationEvents)
      .where(eq(liquidationEvents.loanId, loan.id))
      .orderBy(desc(liquidationEvents.id));

    return serializeLoan(loan, {
      collateral: collateral ?? null,
      repayments,
      liquidations,
    });
  }

  private calculateCurrentInterest(
    principalKobo: number,
    aprBps: number,
    disbursedAt: Date | null,
  ): number {
    if (!disbursedAt) return 0;
    const elapsedDays = Math.max(
      1,
      Math.floor((Date.now() - disbursedAt.getTime()) / 86_400_000),
    );
    const annual = (BigInt(principalKobo) * BigInt(aprBps)) / 10_000n;
    return Number((annual * BigInt(elapsedDays)) / 365n);
  }

  public async confirmLoanDisbursement(
    loanId: number,
    bankReference: string,
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const cleanRef = bankReference.trim();
    if (!cleanRef) {
      throwFieldError('disbursement_reference', 'Provide the bank transfer reference.');
    }

    await this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT id, reference, status, disbursement_status FROM loans WHERE id = ${loanId} FOR UPDATE
      `)) as unknown as Array<{
        id: number;
        reference: string;
        status: string;
        disbursement_status: string;
      }>;
      const locked = rows[0];
      if (!locked) {
        throw new AppHttpError(404, 'Loan not found.');
      }
      if (locked.disbursement_status === 'paid') {
        return;
      }
      if (locked.status !== 'active' && locked.status !== 'margin_call') {
        throwFieldError('loan', `Loan status ${locked.status} cannot confirm NGN disbursement.`);
      }

      const now = new Date();
      await txDb
        .update(loans)
        .set({
          disbursementStatus: 'paid',
          disbursementReference: cleanRef,
          updatedAt: now,
        })
        .where(eq(loans.id, loanId));

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'loan.disbursement_confirmed',
        targetType: 'App\\Domains\\EarnLending\\Models\\Loan',
        targetId: loanId,
        reason,
        beforeState: { disbursement_status: locked.disbursement_status },
        afterState: { disbursement_status: 'paid', disbursement_reference: cleanRef },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });
    });

    return this.loadLoanWithRelations(loanId);
  }

  public async manualSettleCollateralRelease(
    collateralPositionId: number,
    rawTxHash: string,
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const txHash = rawTxHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throwFieldError('tx_hash', 'Provide a valid 66-character VeryChain tx hash (0x...).');
    }

    const [col] = await this.db
      .select()
      .from(collateralPositions)
      .where(eq(collateralPositions.id, collateralPositionId))
      .limit(1);
    if (!col) {
      throw new AppHttpError(404, 'Collateral position not found.');
    }

    if (col.status === 'released' && col.releaseTxHash === txHash) {
      return serializeCollateralPosition(col);
    }

    if (col.status !== 'payout_pending') {
      throwFieldError(
        'collateral',
        `Collateral status ${col.status} is not awaiting manual release settlement.`,
      );
    }

    if (await isTxHashUsedElsewhere(this.db, txHash, 'collateral_position', col.id)) {
      throwFieldError('tx_hash', 'This transaction hash is already allocated elsewhere.');
    }

    const vaultAddress = this.config.current().custody_segregation.collateral_vault_address;
    const expectedReleaseWei = normalizeInt(col.releasedVeryWei);
    if (BigInt(expectedReleaseWei) <= 0n) {
      throwFieldError('collateral', 'Pending collateral release amount is zero.');
    }

    const chainTx = await this.gateway.getTransactionDetails(txHash);
    if (!chainTx) {
      throwFieldError('tx_hash', 'Release transaction not yet found on VeryChain RPC.');
    }

    const requiredChainId = this.resolver.int('verychain_chain_id', 4613);
    if (chainTx.chainId !== requiredChainId || chainTx.receiptSucceeded !== true) {
      throwFieldError('tx_hash', 'Release transaction failed or does not match VeryChain Chain ID 4613.');
    }
    if (chainTx.fromAddress.toLowerCase() !== vaultAddress.toLowerCase()) {
      throwFieldError('tx_hash', 'Release must originate from COLLATERAL_VAULT_ADDRESS.');
    }
    if ((chainTx.toAddress ?? '').toLowerCase() !== col.senderLinkedAddress.toLowerCase()) {
      throwFieldError('tx_hash', 'Release destination does not match borrower linked wallet.');
    }
    if (chainTx.value.toWei() !== expectedReleaseWei) {
      throwFieldError('tx_hash', `Release amount mismatch: expected exact ${expectedReleaseWei} wei.`);
    }

    const requiredConfs = Math.max(1, this.resolver.int('verychain_confirmations_required', 12));
    if (chainTx.confirmations < requiredConfs) {
      throwFieldError(
        'tx_hash',
        `Transaction needs ${requiredConfs} confirmations (currently ${chainTx.confirmations}).`,
      );
    }

    const updated = await this.db.transaction(async (txDb) => {
      const now = new Date();
      const [saved] = await txDb
        .update(collateralPositions)
        .set({
          releaseTxHash: txHash,
          status: 'released',
          releasedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(collateralPositions.id, col.id),
            eq(collateralPositions.status, 'payout_pending'),
          ),
        )
        .returning();

      if (!saved) {
        throwFieldError('collateral', 'Collateral position is no longer awaiting release.');
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'loan.collateral_released',
        targetType: 'App\\Domains\\EarnLending\\Models\\CollateralPosition',
        targetId: col.id,
        reason,
        beforeState: { status: 'payout_pending' },
        afterState: {
          status: 'released',
          release_tx_hash: txHash,
          released_very_wei: expectedReleaseWei,
        },
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return saved;
    });

    return serializeCollateralPosition(updated);
  }

  public async getValuationSummary(stalePriceTtlMinutes?: number): Promise<{
    rate_kobo_per_very: number | null;
    source: 'market_24h' | 'admin_fallback' | 'global_oracle' | 'unavailable';
    trade_count: number;
    calculated_at: string | null;
  }> {
    const ttl = stalePriceTtlMinutes ?? this.resolver.int('loans_stale_price_ttl_minutes', 30);
    const snapshot = await this.marketData.getCachedIndicators('24h');
    const rate = snapshot.median_price_kobo ? Number(snapshot.median_price_kobo) : 0;
    const tradeCount = Number(snapshot.trade_count ?? 0);
    const calculatedAtIso = snapshot.calculated_at ? String(snapshot.calculated_at) : null;
    const calculatedAt = calculatedAtIso ? new Date(calculatedAtIso) : null;
    const cutoff = Date.now() - Math.max(1, ttl) * 60_000;
    const isFresh = calculatedAt !== null && calculatedAt.getTime() >= cutoff;

    if (rate > 0 && tradeCount >= 3 && isFresh) {
      return {
        rate_kobo_per_very: rate,
        source: 'market_24h',
        trade_count: tradeCount,
        calculated_at: calculatedAtIso,
      };
    }

    const fallbackRate = this.resolver.int('loans_fallback_rate_kobo_per_very', 0);
    if (fallbackRate > 0) {
      return {
        rate_kobo_per_very: fallbackRate,
        source: 'admin_fallback',
        trade_count: tradeCount,
        calculated_at: calculatedAtIso,
      };
    }

    const oracle = new PriceOracleService(
      this.db,
      this.resolver,
      this.kv,
      undefined,
      this.env.APP_ENV,
    );
    const globalRef = await oracle.getGlobalReference(false);
    if (globalRef.reference_kobo_per_very > 0) {
      return {
        rate_kobo_per_very: globalRef.reference_kobo_per_very,
        source: 'global_oracle',
        trade_count: tradeCount,
        calculated_at: calculatedAtIso,
      };
    }

    return {
      rate_kobo_per_very: null,
      source: 'unavailable',
      trade_count: tradeCount,
      calculated_at: calculatedAtIso,
    };
  }

  private async resolveFreshMarketRateOrFail(stalePriceTtlMinutes: number): Promise<number> {
    const val = await this.getValuationSummary(stalePriceTtlMinutes);
    if (val.rate_kobo_per_very === null || val.rate_kobo_per_very <= 0) {
      throwFieldError(
        'valuation',
        'Collateral market price feed is thin or stale and no admin fallback rate is configured.',
      );
    }

    return val.rate_kobo_per_very;
  }

  private async assertSufficientLendingCapital(
    txDb: Database,
    requiredKobo: number,
  ): Promise<void> {
    const rows = (await txDb.execute(sql`
      SELECT balance_base_units FROM ledger_accounts WHERE code = 'lending_capital_ngn' FOR UPDATE
    `)) as unknown as Array<{ balance_base_units: string }>;
    const bal = BigInt(normalizeInt(rows[0]?.balance_base_units));
    if (bal < BigInt(requiredKobo)) {
      throwFieldError(
        'capital',
        'Platform NGN lending capital pool is currently insufficient for this loan amount.',
      );
    }
  }

  private assertLoansOperational(user: CustomerUserRow) {
    if (this.resolver.bool('emergency_pause', false)) {
      throw new AppHttpError(503, 'Platform operations are currently paused for maintenance.');
    }
    const settings = this.config.current();
    if (!settings.loans_enabled) {
      throw new AppHttpError(
        503,
        'Collateralized VERY borrowing is coming soon once final regulatory and security reviews are complete.',
      );
    }
    if (user.kycTier < settings.min_kyc_tier) {
      throw new AppHttpError(
        403,
        `Minimum KYC tier ${settings.min_kyc_tier} is required for collateral borrowing.`,
      );
    }
    return settings;
  }
}
