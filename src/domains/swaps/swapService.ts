import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import type { KVNamespace } from '@cloudflare/workers-types';
import {
  type SettingsResolver,
  storeEncryptedOrPlainSetting,
} from '../../catalog/settingsCatalog';
import { PaystackPaymentGateway } from '../../clients/paystack';
import type { Database } from '../../db/client';
import {
  ledgerAccounts,
  liquiditySources,
  riskAlerts,
  swapExecutions,
  swapQuotes,
  userPayoutAccounts,
} from '../../db/schema';
import type { WorkerEnv } from '../../env';
import { randomHex } from '../../lib/crypto';
import { AppHttpError, parsePgTimestamp, throwFieldError } from '../../lib/validation';
import type { CustomerUserRow, StaffUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { CUSTOMER_TOKENABLE_TYPE, STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { type LedgerPostingLine, LedgerService } from '../ledger/ledgerService';
import { MarketDataService } from '../market/marketService';
import { ZERO_ADDRESS } from '../wallets/walletService';

const WEI_PER_VERY = 10n ** 18n;

export type LiquiditySourceRow = typeof liquiditySources.$inferSelect;
export type SwapQuoteRow = typeof swapQuotes.$inferSelect;
export type SwapExecutionRow = typeof swapExecutions.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

export function serializeLiquiditySource(row: LiquiditySourceRow) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    source_type: row.sourceType,
    asset_code: row.assetCode,
    available_balance_base_units: normalizeInt(row.availableBalanceBaseUnits),
    reserved_balance_base_units: normalizeInt(row.reservedBalanceBaseUnits),
    indicative_rate_kobo_per_very: row.indicativeRateKoboPerVery,
    is_active: row.isActive,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export function serializeSwapQuote(row: SwapQuoteRow) {
  return {
    id: row.id,
    reference: row.reference,
    user_id: row.userId,
    liquidity_source_id: row.liquiditySourceId,
    from_asset: row.fromAsset,
    to_asset: row.toAsset,
    rate_kobo_per_very: row.rateKoboPerVery,
    input_amount_base_units: normalizeInt(row.inputAmountBaseUnits),
    gross_output_base_units: normalizeInt(row.grossOutputBaseUnits),
    fee_base_units: normalizeInt(row.feeBaseUnits),
    net_output_base_units: normalizeInt(row.netOutputBaseUnits),
    fee_asset: row.feeAsset,
    reserved_amount_base_units: normalizeInt(row.reservedAmountBaseUnits),
    reserved_asset: row.reservedAsset,
    status: row.status,
    expires_at: row.expiresAt.toISOString(),
    executed_at: row.executedAt ? row.executedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export function serializeSwapExecution(
  row: SwapExecutionRow,
  quote?: SwapQuoteRow | null,
) {
  return {
    id: row.id,
    reference: row.reference,
    quote_id: row.quoteId,
    user_id: row.userId,
    liquidity_source_id: row.liquiditySourceId,
    idempotency_key: row.idempotencyKey,
    destination_address: row.destinationAddress,
    payout_account_id: row.payoutAccountId,
    status: row.status,
    settlement_reference: row.settlementReference,
    ledger_journal_id: row.ledgerJournalId,
    failure_reason: row.failureReason,
    completed_at: row.completedAt ? row.completedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
    ...(quote !== undefined ? { quote: quote ? serializeSwapQuote(quote) : null } : {}),
  };
}

export class SwapConfigService {
  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
  ) {}

  public current() {
    return {
      enabled: this.resolver.bool('swaps_enabled', false),
      quote_ttl_seconds: this.resolver.int('swaps_quote_ttl_seconds', 30),
      fee_bps: this.resolver.int('swaps_fee_bps', 50),
      min_kyc_tier: this.resolver.int('swaps_min_kyc_tier', 1),
      min_very_wei: this.resolver.string('swaps_min_very_wei', '1000000000000000000'),
      max_very_wei: this.resolver.string('swaps_max_very_wei', '5000000000000000000000'),
      max_deviation_bps: this.resolver.int('swaps_max_deviation_bps', 500),
      supported_pairs: ['VERY/NGN', 'NGN/VERY'],
      liquidity_model: 'platform_inventory',
    };
  }

  public async updateSettings(
    updates: Record<string, unknown>,
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ) {
    const before = this.current();
    const nextMin = BigInt(String(updates.min_very_wei ?? before.min_very_wei));
    const nextMax = BigInt(String(updates.max_very_wei ?? before.max_very_wei));
    if (nextMin > nextMax) {
      throwFieldError('min_very_wei', 'min_very_wei cannot exceed max_very_wei.');
    }

    const mapping: Record<string, { key: string; type: 'boolean' | 'integer' | 'string' }> = {
      enabled: { key: 'swaps_enabled', type: 'boolean' },
      quote_ttl_seconds: { key: 'swaps_quote_ttl_seconds', type: 'integer' },
      fee_bps: { key: 'swaps_fee_bps', type: 'integer' },
      min_kyc_tier: { key: 'swaps_min_kyc_tier', type: 'integer' },
      min_very_wei: { key: 'swaps_min_very_wei', type: 'string' },
      max_very_wei: { key: 'swaps_max_very_wei', type: 'string' },
      max_deviation_bps: { key: 'swaps_max_deviation_bps', type: 'integer' },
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
          meta.type === 'boolean'
            ? Boolean(raw)
            : meta.type === 'integer'
              ? Number(raw)
              : stored;
      }

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: 'swaps.config_updated',
        targetType: 'App\\Domains\\AdminAudit\\Models\\SystemSetting',
        targetId: 'swaps',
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

export class PlatformInventoryService {
  constructor(
    private readonly db: Database,
    private readonly ledger: LedgerService,
  ) {}

  public async getActiveSourceForAsset(assetCode: string): Promise<LiquiditySourceRow> {
    const [source] = await this.db
      .select()
      .from(liquiditySources)
      .where(
        and(
          eq(liquiditySources.sourceType, 'platform_inventory'),
          eq(liquiditySources.assetCode, assetCode.toUpperCase()),
          eq(liquiditySources.isActive, true),
        ),
      )
      .limit(1);

    if (!source) {
      throwFieldError(
        'liquidity',
        `No active platform inventory liquidity source is configured for ${assetCode}.`,
      );
    }

    return source;
  }

  public async adjustInventory(
    sourceId: number,
    operation: 'deposit' | 'withdraw' | 'set_rate',
    amountBaseUnits: string,
    indicativeRateKoboPerVery: number | null,
    staff: StaffUserRow,
    reason: string,
    idempotencyKey: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<LiquiditySourceRow> {
    return this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT * FROM liquidity_sources WHERE id = ${sourceId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = rows[0];
      if (!locked) {
        throwFieldError('source', 'Liquidity source not found.');
      }

      const before = {
        available_balance_base_units: normalizeInt(String(locked.available_balance_base_units)),
        reserved_balance_base_units: normalizeInt(String(locked.reserved_balance_base_units)),
        indicative_rate_kobo_per_very: locked.indicative_rate_kobo_per_very
          ? Number(locked.indicative_rate_kobo_per_very)
          : null,
      };

      const now = new Date();
      let nextAvailable = BigInt(before.available_balance_base_units);
      let nextRate = before.indicative_rate_kobo_per_very;

      if (indicativeRateKoboPerVery !== null) {
        if (indicativeRateKoboPerVery <= 0) {
          throwFieldError('indicative_rate_kobo_per_very', 'Indicative swap rate must be positive.');
        }
        nextRate = indicativeRateKoboPerVery;
      }

      const assetCode = String(locked.asset_code) as 'VERY' | 'NGN';
      if (operation !== 'set_rate') {
        if (!/^\d+$/.test(amountBaseUnits) || BigInt(amountBaseUnits) <= 0n) {
          throwFieldError(
            'amount_base_units',
            'Adjustment amount must be a positive integer in base units.',
          );
        }

        const delta = BigInt(amountBaseUnits);
        const inventoryAccount =
          assetCode === 'VERY' ? 'swap_inventory_very' : 'swap_inventory_ngn';
        const clearingAccount =
          assetCode === 'VERY' ? 'swap_position_clearing_very' : 'swap_position_clearing_ngn';

        let lines: LedgerPostingLine[];
        if (operation === 'deposit') {
          nextAvailable += delta;
          lines = [
            {
              accountCode: inventoryAccount,
              direction: 'debit',
              assetCode,
              amountBaseUnits,
            },
            {
              accountCode: clearingAccount,
              direction: 'credit',
              assetCode,
              amountBaseUnits,
            },
          ];
        } else {
          if (nextAvailable < delta) {
            throwFieldError(
              'amount_base_units',
              'Cannot withdraw more than unreserved available inventory.',
            );
          }
          nextAvailable -= delta;
          lines = [
            {
              accountCode: clearingAccount,
              direction: 'debit',
              assetCode,
              amountBaseUnits,
            },
            {
              accountCode: inventoryAccount,
              direction: 'credit',
              assetCode,
              amountBaseUnits,
            },
          ];
        }

        await this.ledger.postJournal(
          {
            idempotencyKey: `swap_inventory:${String(locked.code)}:${idempotencyKey}`,
            description: `Platform swap inventory ${operation} (${assetCode}): ${reason}`,
            lines,
            referenceType: 'App\\Domains\\Swaps\\Models\\LiquiditySource',
            referenceId: String(sourceId),
            postedByType: STAFF_TOKENABLE_TYPE,
            postedById: staff.id,
          },
          txDb,
        );
      }

      const [updated] = await txDb
        .update(liquiditySources)
        .set({
          availableBalanceBaseUnits: nextAvailable.toString(),
          indicativeRateKoboPerVery: nextRate,
          updatedAt: now,
        })
        .where(eq(liquiditySources.id, sourceId))
        .returning();

      const after = {
        available_balance_base_units: nextAvailable.toString(),
        reserved_balance_base_units: before.reserved_balance_base_units,
        indicative_rate_kobo_per_very: nextRate,
      };

      await recordAdminAudit(txDb, {
        actorType: STAFF_TOKENABLE_TYPE,
        actorId: staff.id,
        action: `swaps.liquidity_${operation}`,
        targetType: 'App\\Domains\\Swaps\\Models\\LiquiditySource',
        targetId: sourceId,
        reason,
        beforeState: before,
        afterState: after,
        ipAddress: auditContext?.ipAddress,
        userAgent: auditContext?.userAgent,
      });

      return updated!;
    });
  }

  public async reconcileInventory() {
    const sources = await this.db
      .select()
      .from(liquiditySources)
      .where(eq(liquiditySources.sourceType, 'platform_inventory'));
    const byAsset = new Map(sources.map((s) => [s.assetCode, s]));

    const accounts = await this.db
      .select()
      .from(ledgerAccounts)
      .where(
        inArray(ledgerAccounts.code, [
          'swap_inventory_very',
          'swap_inventory_ngn',
          'swap_fee_revenue_very',
          'swap_fee_revenue_ngn',
        ]),
      );
    const byCode = new Map(accounts.map((a) => [a.code, normalizeInt(a.balanceBaseUnits)]));

    const assetsReport: Record<string, unknown> = {};
    let allMatched = true;

    for (const [asset, ledgerCode] of [
      ['VERY', 'swap_inventory_very'],
      ['NGN', 'swap_inventory_ngn'],
    ] as const) {
      const source = byAsset.get(asset);
      const avail = BigInt(source ? normalizeInt(source.availableBalanceBaseUnits) : '0');
      const reserved = BigInt(source ? normalizeInt(source.reservedBalanceBaseUnits) : '0');
      const total = avail + reserved;
      const ledgerBal = BigInt(byCode.get(ledgerCode) ?? '0');
      const delta = ledgerBal - total;
      const matches = delta === 0n;
      if (!matches) allMatched = false;

      assetsReport[asset] = {
        source_code: source?.code ?? null,
        available_base_units: avail.toString(),
        reserved_base_units: reserved.toString(),
        source_total_base_units: total.toString(),
        ledger_balance_base_units: ledgerBal.toString(),
        delta_base_units: delta.toString(),
        matches,
      };
    }

    return {
      reconciled: allMatched,
      assets: assetsReport,
      fee_revenue: {
        VERY_wei: byCode.get('swap_fee_revenue_very') ?? '0',
        NGN_kobo: byCode.get('swap_fee_revenue_ngn') ?? '0',
      },
      checked_at: new Date().toISOString(),
    };
  }
}

export class SwapService {
  private readonly config: SwapConfigService;
  private readonly inventory: PlatformInventoryService;
  private readonly ledger: LedgerService;
  private readonly marketData: MarketDataService;
  private readonly paymentGateway: PaystackPaymentGateway;

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly env: WorkerEnv,
    kv?: KVNamespace,
  ) {
    this.config = new SwapConfigService(db, resolver, env);
    this.ledger = new LedgerService(db);
    this.inventory = new PlatformInventoryService(db, this.ledger);
    this.marketData = new MarketDataService(db, resolver, kv);
    this.paymentGateway = new PaystackPaymentGateway(resolver, env);
  }

  public async info() {
    const sources = await this.db
      .select({
        asset_code: liquiditySources.assetCode,
        name: liquiditySources.name,
        indicative_rate_kobo_per_very: liquiditySources.indicativeRateKoboPerVery,
        is_active: liquiditySources.isActive,
      })
      .from(liquiditySources)
      .where(eq(liquiditySources.isActive, true))
      .orderBy(asc(liquiditySources.id));

    const firstWithRate = sources.find(
      (s) => s.indicative_rate_kobo_per_very !== null && s.indicative_rate_kobo_per_very > 0,
    );

    return {
      config: this.config.current(),
      indicative_rate_kobo_per_very: firstWithRate?.indicative_rate_kobo_per_very ?? null,
      sources,
    };
  }

  public async requestQuote(
    user: CustomerUserRow,
    fromAsset: string,
    toAsset: string,
    inputAmountBaseUnits: string,
  ): Promise<SwapQuoteRow> {
    const settings = this.assertSwapsOperational(user);

    const from = fromAsset.trim().toUpperCase();
    const to = toAsset.trim().toUpperCase();
    const pair = `${from}/${to}`;
    if (pair !== 'VERY/NGN' && pair !== 'NGN/VERY') {
      throwFieldError(
        'pair',
        `Unsupported swap pair ${pair}. Only VERY <-> NGN swaps are enabled.`,
      );
    }

    const input = inputAmountBaseUnits.trim();
    if (!/^\d+$/.test(input) || BigInt(input) <= 0n) {
      throwFieldError(
        'input_amount_base_units',
        'Input amount must be a positive integer in base units (wei or kobo).',
      );
    }

    const outputSource = await this.inventory.getActiveSourceForAsset(to);
    const rateKoboPerVery = await this.resolveAndVerifyRate(
      outputSource,
      settings.max_deviation_bps,
    );

    const inputBig = BigInt(input);
    const rateBig = BigInt(rateKoboPerVery);
    const feeBps = BigInt(settings.fee_bps);

    let veryQuantityWei: bigint;
    let grossOutput: bigint;
    let feeAsset: string;

    if (from === 'VERY') {
      veryQuantityWei = inputBig;
      grossOutput = (inputBig * rateBig) / WEI_PER_VERY;
      feeAsset = 'NGN';
    } else {
      grossOutput = (inputBig * WEI_PER_VERY) / rateBig;
      veryQuantityWei = grossOutput;
      feeAsset = 'VERY';
    }

    const minVery = BigInt(settings.min_very_wei);
    const maxVery = BigInt(settings.max_very_wei);
    if (veryQuantityWei < minVery || veryQuantityWei > maxVery) {
      throwFieldError(
        'input_amount_base_units',
        `Swap VERY quantity (${veryQuantityWei.toString()} wei) is outside permitted bounds [${minVery.toString()}, ${maxVery.toString()}].`,
      );
    }

    const feeBaseUnits = (grossOutput * feeBps) / 10_000n;
    const netOutput = grossOutput - feeBaseUnits;
    if (netOutput <= 0n) {
      throwFieldError(
        'input_amount_base_units',
        'Input amount is too small to produce a positive net swap payout.',
      );
    }

    const ttlSeconds = Math.max(5, settings.quote_ttl_seconds);

    return this.db.transaction(async (txDb) => {
      const rows = (await txDb.execute(sql`
        SELECT id, asset_code, code, is_active, available_balance_base_units, reserved_balance_base_units
        FROM liquidity_sources WHERE id = ${outputSource.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedSource = rows[0];
      if (!lockedSource || lockedSource.is_active !== true) {
        throwFieldError('liquidity', `Liquidity source ${outputSource.code} is inactive.`);
      }

      const avail = BigInt(normalizeInt(String(lockedSource.available_balance_base_units)));
      const reserved = BigInt(normalizeInt(String(lockedSource.reserved_balance_base_units)));
      if (avail < netOutput) {
        throwFieldError(
          'liquidity',
          `Insufficient ${String(lockedSource.asset_code)} platform inventory liquidity for this swap.`,
        );
      }

      const now = new Date();
      await txDb
        .update(liquiditySources)
        .set({
          availableBalanceBaseUnits: (avail - netOutput).toString(),
          reservedBalanceBaseUnits: (reserved + netOutput).toString(),
          updatedAt: now,
        })
        .where(eq(liquiditySources.id, outputSource.id));

      const [quote] = await txDb
        .insert(swapQuotes)
        .values({
          reference: `SWQ-${randomHex(5).toUpperCase()}`,
          userId: user.id,
          liquiditySourceId: outputSource.id,
          fromAsset: from,
          toAsset: to,
          rateKoboPerVery,
          inputAmountBaseUnits: input,
          grossOutputBaseUnits: grossOutput.toString(),
          feeBaseUnits: feeBaseUnits.toString(),
          netOutputBaseUnits: netOutput.toString(),
          feeAsset,
          reservedAmountBaseUnits: netOutput.toString(),
          reservedAsset: to,
          status: 'active',
          expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return quote!;
    });
  }

  public async executeQuote(
    user: CustomerUserRow,
    quote: SwapQuoteRow,
    idempotencyKey: string,
    destinationAddress: string | null = null,
    payoutAccountId: number | null = null,
  ): Promise<{ execution: SwapExecutionRow; quote: SwapQuoteRow }> {
    const trimmedKey = idempotencyKey.trim();
    if (!trimmedKey) {
      throwFieldError('idempotency_key', 'Idempotency key is required to execute a swap quote.');
    }

    const [existing] = await this.db
      .select()
      .from(swapExecutions)
      .where(eq(swapExecutions.idempotencyKey, trimmedKey))
      .limit(1);

    if (existing) {
      if (existing.userId !== user.id) {
        throw new AppHttpError(403, 'Idempotency key belongs to another customer.');
      }
      if (existing.quoteId !== quote.id) {
        throwFieldError(
          'idempotency_key',
          'Idempotency key was already used for a different swap quote.',
        );
      }
      return { execution: existing, quote };
    }

    this.assertSwapsOperational(user);

    if (quote.userId !== user.id) {
      throw new AppHttpError(403, 'You do not own this swap quote.');
    }

    let normalizedDestAddress: string | null = null;
    let validatedPayout: typeof userPayoutAccounts.$inferSelect | null = null;

    if (quote.toAsset === 'VERY') {
      normalizedDestAddress = (destinationAddress ?? '').trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(normalizedDestAddress) || normalizedDestAddress === ZERO_ADDRESS) {
        throwFieldError(
          'destination_address',
          'A valid non-zero VeryChain receiving address is required for NGN -> VERY swaps.',
        );
      }
    } else {
      if (!payoutAccountId) {
        throwFieldError(
          'payout_account_id',
          'A verified KYC name-matched NGN payout account is required for VERY -> NGN swaps.',
        );
      }

      const [acct] = await this.db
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

      if (!acct || !acct.isVerified || !acct.kycNameMatched) {
        throwFieldError(
          'payout_account_id',
          'Selected NGN payout account must be active, verified, and KYC name-matched.',
        );
      }
      validatedPayout = acct;
    }

    if (quote.status === 'active' && quote.expiresAt.getTime() <= Date.now()) {
      await this.releaseExpiredSingleQuote(quote.id);
      throwFieldError('quote', 'Swap quote has expired and its reserved liquidity has been released.');
    }

    let settlementRef = `STL-${quote.reference}-${randomHex(3).toUpperCase()}`;
    if (
      quote.toAsset === 'NGN' &&
      validatedPayout &&
      this.resolver.string('payment_gateway_driver', 'sandbox').toLowerCase() === 'paystack'
    ) {
      const transfer = await this.paymentGateway.sendNgnPayout(
        validatedPayout.bankCode,
        validatedPayout.accountNumber,
        validatedPayout.accountName,
        Number(normalizeInt(quote.reservedAmountBaseUnits)),
        `swp_${quote.reference.toLowerCase()}`,
        `Venance Instant Swap ${quote.reference}`,
      );
      settlementRef = transfer.transfer_code || transfer.reference;
    }

    const inputSource = await this.inventory.getActiveSourceForAsset(quote.fromAsset);

    const result = await this.db.transaction(async (txDb) => {
      const [existingLocked] = await txDb
        .select()
        .from(swapExecutions)
        .where(eq(swapExecutions.idempotencyKey, trimmedKey))
        .limit(1);
      if (existingLocked) {
        return { execution: existingLocked, quote };
      }

      const quoteRows = (await txDb.execute(sql`
        SELECT * FROM swap_quotes WHERE id = ${quote.id} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const lockedQ = quoteRows[0];
      if (!lockedQ || String(lockedQ.status) !== 'active') {
        throwFieldError('quote', `Swap quote is ${String(lockedQ?.status ?? 'missing')} and cannot be executed.`);
      }

      const expAt = parsePgTimestamp(lockedQ.expires_at);
      if (expAt.getTime() <= Date.now()) {
        throwFieldError('quote', 'Swap quote has expired.');
      }

      const sourceIds = Array.from(new Set([quote.liquiditySourceId, inputSource.id])).sort(
        (a, b) => a - b,
      );
      const lockedSources = (await txDb.execute(sql`
        SELECT * FROM liquidity_sources
        WHERE id IN (${sql.join(sourceIds.map((id) => sql`${id}`), sql`, `)})
        ORDER BY id ASC
        FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;

      const sourceMap = new Map(lockedSources.map((s) => [Number(s.id), s]));
      const outSrc = sourceMap.get(quote.liquiditySourceId);
      const inSrc = sourceMap.get(inputSource.id);
      if (!outSrc || !inSrc) {
        throwFieldError('liquidity', 'Liquidity sources unavailable.');
      }

      const reservedOut = normalizeInt(String(lockedQ.reserved_amount_base_units));
      const receivedInput = normalizeInt(String(lockedQ.input_amount_base_units));
      const grossOut = normalizeInt(String(lockedQ.gross_output_base_units));
      const feeAmt = normalizeInt(String(lockedQ.fee_base_units));

      const outReserved = BigInt(normalizeInt(String(outSrc.reserved_balance_base_units)));
      if (outReserved < BigInt(reservedOut)) {
        throwFieldError('quote', 'Reserved swap liquidity is no longer available for this quote.');
      }

      const now = new Date();
      if (outSrc.id === inSrc.id) {
        const curAvail = BigInt(normalizeInt(String(outSrc.available_balance_base_units)));
        await txDb
          .update(liquiditySources)
          .set({
            reservedBalanceBaseUnits: (outReserved - BigInt(reservedOut)).toString(),
            availableBalanceBaseUnits: (curAvail + BigInt(receivedInput)).toString(),
            updatedAt: now,
          })
          .where(eq(liquiditySources.id, Number(outSrc.id)));
      } else {
        const inAvail = BigInt(normalizeInt(String(inSrc.available_balance_base_units)));
        await txDb
          .update(liquiditySources)
          .set({
            reservedBalanceBaseUnits: (outReserved - BigInt(reservedOut)).toString(),
            updatedAt: now,
          })
          .where(eq(liquiditySources.id, Number(outSrc.id)));
        await txDb
          .update(liquiditySources)
          .set({
            availableBalanceBaseUnits: (inAvail + BigInt(receivedInput)).toString(),
            updatedAt: now,
          })
          .where(eq(liquiditySources.id, Number(inSrc.id)));
      }

      const lines = this.buildLedgerLines(quote.fromAsset, receivedInput, grossOut, feeAmt, reservedOut);
      const { journal } = await this.ledger.postJournal(
        {
          idempotencyKey: `swap_exec:${trimmedKey}`,
          description: `Instant swap ${quote.fromAsset}->${quote.toAsset} (${quote.reference})`,
          lines,
          referenceType: 'App\\Domains\\Swaps\\Models\\SwapQuote',
          referenceId: String(quote.id),
          postedByType: CUSTOMER_TOKENABLE_TYPE,
          postedById: user.id,
        },
        txDb,
      );

      const [updatedQuote] = await txDb
        .update(swapQuotes)
        .set({ status: 'executed', executedAt: now, updatedAt: now })
        .where(eq(swapQuotes.id, quote.id))
        .returning();

      const [execution] = await txDb
        .insert(swapExecutions)
        .values({
          reference: `SWE-${randomHex(5).toUpperCase()}`,
          quoteId: quote.id,
          userId: user.id,
          liquiditySourceId: quote.liquiditySourceId,
          idempotencyKey: trimmedKey,
          destinationAddress: normalizedDestAddress,
          payoutAccountId: validatedPayout?.id ?? null,
          status: 'completed',
          settlementReference: settlementRef,
          ledgerJournalId: journal.id,
          completedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return { execution: execution!, quote: updatedQuote ?? quote };
    });

    await this.marketData.invalidateAndRefresh();
    return result;
  }

  public async releaseExpiredQuotes(): Promise<number> {
    const expired = await this.db
      .select({ id: swapQuotes.id })
      .from(swapQuotes)
      .where(and(eq(swapQuotes.status, 'active'), lte(swapQuotes.expiresAt, new Date())));

    let count = 0;
    for (const q of expired) {
      if (await this.releaseExpiredSingleQuote(q.id)) {
        count++;
      }
    }
    return count;
  }

  private async releaseExpiredSingleQuote(quoteId: number): Promise<boolean> {
    return this.db.transaction(async (txDb) => {
      const qRows = (await txDb.execute(sql`
        SELECT * FROM swap_quotes WHERE id = ${quoteId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const locked = qRows[0];
      if (!locked || String(locked.status) !== 'active') return false;
      if (parsePgTimestamp(locked.expires_at).getTime() > Date.now()) return false;

      const srcId = Number(locked.liquidity_source_id);
      const sRows = (await txDb.execute(sql`
        SELECT id, available_balance_base_units, reserved_balance_base_units
        FROM liquidity_sources WHERE id = ${srcId} FOR UPDATE
      `)) as unknown as Array<Record<string, unknown>>;
      const src = sRows[0];
      if (src) {
        const resBal = BigInt(normalizeInt(String(src.reserved_balance_base_units)));
        const availBal = BigInt(normalizeInt(String(src.available_balance_base_units)));
        const relAmt = BigInt(normalizeInt(String(locked.reserved_amount_base_units)));
        const releaseActual = resBal >= relAmt ? relAmt : resBal;

        await txDb
          .update(liquiditySources)
          .set({
            reservedBalanceBaseUnits: (resBal - releaseActual).toString(),
            availableBalanceBaseUnits: (availBal + releaseActual).toString(),
            updatedAt: new Date(),
          })
          .where(eq(liquiditySources.id, srcId));
      }

      await txDb
        .update(swapQuotes)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(eq(swapQuotes.id, quoteId));

      return true;
    });
  }

  private assertSwapsOperational(user: CustomerUserRow) {
    if (this.resolver.bool('emergency_pause', false)) {
      throw new AppHttpError(503, 'Platform operations are currently paused for maintenance.');
    }

    const settings = this.config.current();
    if (!settings.enabled) {
      throw new AppHttpError(
        503,
        'Instant swaps are temporarily unavailable. Please use the P2P Marketplace to buy or sell VERY.',
      );
    }

    if (user.kycTier < settings.min_kyc_tier) {
      throw new AppHttpError(
        403,
        `Minimum KYC tier ${settings.min_kyc_tier} is required to access instant swaps.`,
      );
    }

    return settings;
  }

  private async resolveAndVerifyRate(
    outputSource: LiquiditySourceRow,
    maxDeviationBps: number,
  ): Promise<number> {
    const snapshot = await this.marketData.getCachedIndicators('24h');
    const marketMedian =
      snapshot.median_price_kobo !== null ? Number(snapshot.median_price_kobo) : null;
    const tradeCount = Number(snapshot.trade_count ?? 0);

    let offered =
      outputSource.indicativeRateKoboPerVery && outputSource.indicativeRateKoboPerVery > 0
        ? outputSource.indicativeRateKoboPerVery
        : null;

    if (offered === null) {
      if (marketMedian !== null && marketMedian > 0 && tradeCount >= 3) {
        offered = marketMedian;
      } else {
        throwFieldError(
          'rate',
          'No live swap rate or healthy market price reference is currently available.',
        );
      }
    }

    if (marketMedian !== null && marketMedian > 0 && tradeCount >= 3) {
      const deviationBps = Math.round((Math.abs(offered - marketMedian) / marketMedian) * 10_000);
      if (deviationBps > maxDeviationBps) {
        const now = new Date();
        await this.db.insert(riskAlerts).values({
          alertType: 'swap_rate_deviation_exceeded',
          severity: 'high',
          status: 'open',
          details: {
            source_code: outputSource.code,
            offered_rate_kobo_per_very: offered,
            market_median_kobo: marketMedian,
            deviation_bps: deviationBps,
            max_deviation_bps: maxDeviationBps,
          },
          createdAt: now,
          updatedAt: now,
        });

        throwFieldError(
          'rate',
          `Swap quote rejected by deviation circuit breaker (${deviationBps} bps > ${maxDeviationBps} bps).`,
        );
      }
    }

    return offered;
  }

  private buildLedgerLines(
    fromAsset: string,
    receivedInput: string,
    grossOutput: string,
    feeAmount: string,
    netOutput: string,
  ): LedgerPostingLine[] {
    if (fromAsset === 'VERY') {
      const lines: LedgerPostingLine[] = [
        {
          accountCode: 'swap_inventory_very',
          direction: 'debit',
          assetCode: 'VERY',
          amountBaseUnits: receivedInput,
        },
        {
          accountCode: 'swap_position_clearing_very',
          direction: 'credit',
          assetCode: 'VERY',
          amountBaseUnits: receivedInput,
        },
        {
          accountCode: 'swap_position_clearing_ngn',
          direction: 'debit',
          assetCode: 'NGN',
          amountBaseUnits: grossOutput,
        },
        {
          accountCode: 'swap_inventory_ngn',
          direction: 'credit',
          assetCode: 'NGN',
          amountBaseUnits: netOutput,
        },
      ];
      if (BigInt(feeAmount) > 0n) {
        lines.push({
          accountCode: 'swap_fee_revenue_ngn',
          direction: 'credit',
          assetCode: 'NGN',
          amountBaseUnits: feeAmount,
        });
      }
      return lines;
    }

    const lines: LedgerPostingLine[] = [
      {
        accountCode: 'swap_inventory_ngn',
        direction: 'debit',
        assetCode: 'NGN',
        amountBaseUnits: receivedInput,
      },
      {
        accountCode: 'swap_position_clearing_ngn',
        direction: 'credit',
        assetCode: 'NGN',
        amountBaseUnits: receivedInput,
      },
      {
        accountCode: 'swap_position_clearing_very',
        direction: 'debit',
        assetCode: 'VERY',
        amountBaseUnits: grossOutput,
      },
      {
        accountCode: 'swap_inventory_very',
        direction: 'credit',
        assetCode: 'VERY',
        amountBaseUnits: netOutput,
      },
    ];
    if (BigInt(feeAmount) > 0n) {
      lines.push({
        accountCode: 'swap_fee_revenue_very',
        direction: 'credit',
        assetCode: 'VERY',
        amountBaseUnits: feeAmount,
      });
    }
    return lines;
  }
}
