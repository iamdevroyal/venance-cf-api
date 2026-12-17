import { eq } from 'drizzle-orm';
import type { KVNamespace } from '@cloudflare/workers-types';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { FetchLike } from '../../clients/verychainRpc';
import { VeryScanClient } from '../../clients/veryscan';
import type { Database } from '../../db/client';
import { riskAlerts, systemSettings } from '../../db/schema';

export type P2PPriceBandMode = 'collar' | 'fixed_peg' | 'off';

export interface GlobalPriceReference {
  very_usd_micros: number;
  usd_ngn_kobo: number;
  reference_kobo_per_very: number;
  band_mode: P2PPriceBandMode;
  collar_bps: number;
  min_allowed_kobo: number | null;
  max_allowed_kobo: number | null;
  very_source: 'veryscan_live' | 'admin_usd_peg';
  fx_source: 'admin_manual_fx' | 'open_er_api' | 'cached_fx';
  fx_updated_at: string | null;
}

function parseScaledDecimal(raw: unknown, scaleDigits: number): number | null {
  const s = String(raw ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) {
    return null;
  }
  const [whole = '0', frac = ''] = s.split('.');
  const padded = frac.slice(0, scaleDigits).padEnd(scaleDigits, '0');
  const val = BigInt(whole) * 10n ** BigInt(scaleDigits) + BigInt(padded);
  if (val <= 0n || val > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(val);
}

export class PriceOracleService {
  private static readonly FX_KV_KEY = 'oracle:fx:usd_ngn:v1';
  private static readonly VERYSCAN_KV_KEY = 'oracle:veryscan:stats:v1';
  private static readonly FX_URL = 'https://open.er-api.com/v6/latest/USD';

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly kv?: KVNamespace,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
    private readonly appEnv = 'local',
  ) {}

  public async refreshOracleFeeds(): Promise<{
    usd_ngn_kobo: number;
    fx_source: 'admin_manual_fx' | 'open_er_api' | 'cached_fx';
    veryscan_coin_price_micros: number | null;
  }> {
    const manualFx = this.resolver.int('oracle_manual_usd_ngn_kobo', 0);
    let usdNgnKobo = Math.max(10_000, this.resolver.int('oracle_last_usd_ngn_kobo', 136_925));
    let fxSource: 'admin_manual_fx' | 'open_er_api' | 'cached_fx' = 'cached_fx';

    if (manualFx > 0) {
      usdNgnKobo = manualFx;
      fxSource = 'admin_manual_fx';
    } else if (this.appEnv.toLowerCase() !== 'test') {
      const liveFx = await this.fetchOpenErApiUsdNgn();
      if (liveFx !== null) {
        usdNgnKobo = liveFx.kobo;
        fxSource = 'open_er_api';
        await this.persistFxCache(liveFx.kobo, liveFx.updatedAt);
      }
    }

    let veryscanMicros: number | null = null;
    if (this.resolver.bool('veryscan_price_sync_enabled', true) && this.appEnv.toLowerCase() !== 'test') {
      veryscanMicros = await this.fetchVeryScanPriceMicros();
      if (veryscanMicros !== null && this.kv) {
        await this.kv
          .put(
            PriceOracleService.VERYSCAN_KV_KEY,
            JSON.stringify({ micros: veryscanMicros, synced_at: new Date().toISOString() }),
            { expirationTtl: 1800 },
          )
          .catch(() => undefined);
      }
    }

    return {
      usd_ngn_kobo: usdNgnKobo,
      fx_source: fxSource,
      veryscan_coin_price_micros: veryscanMicros,
    };
  }

  public async getGlobalReference(allowLiveFetch = false): Promise<GlobalPriceReference> {
    const rawMode = this.resolver.string('p2p_price_band_mode', 'collar').trim().toLowerCase();
    const bandMode: P2PPriceBandMode =
      rawMode === 'fixed_peg' || rawMode === 'off' ? rawMode : 'collar';
    const collarBps = Math.max(0, Math.min(9500, this.resolver.int('p2p_price_collar_bps', 3500)));
    const adminUsdMicros = Math.max(1, this.resolver.int('very_reference_usd_micros', 3500));

    // 1. Resolve USD/NGN FX rate (manual override -> KV cached open.er-api -> optional live -> DB fallback)
    let usdNgnKobo = Math.max(10_000, this.resolver.int('oracle_last_usd_ngn_kobo', 136_925));
    let fxSource: 'admin_manual_fx' | 'open_er_api' | 'cached_fx' = 'cached_fx';
    let fxUpdatedAt: string | null = null;

    const manualFx = this.resolver.int('oracle_manual_usd_ngn_kobo', 0);
    if (manualFx > 0) {
      usdNgnKobo = manualFx;
      fxSource = 'admin_manual_fx';
    } else {
      const cachedFx = this.kv
        ? ((await this.kv.get(PriceOracleService.FX_KV_KEY, 'json').catch(() => null)) as {
            kobo?: number;
            updated_at?: string;
          } | null)
        : null;

      if (cachedFx && typeof cachedFx.kobo === 'number' && cachedFx.kobo >= 10_000) {
        usdNgnKobo = cachedFx.kobo;
        fxSource = 'open_er_api';
        fxUpdatedAt = typeof cachedFx.updated_at === 'string' ? cachedFx.updated_at : null;
      } else if (allowLiveFetch && this.appEnv.toLowerCase() !== 'test') {
        const liveFx = await this.fetchOpenErApiUsdNgn();
        if (liveFx !== null) {
          usdNgnKobo = liveFx.kobo;
          fxSource = 'open_er_api';
          fxUpdatedAt = liveFx.updatedAt;
          await this.persistFxCache(liveFx.kobo, liveFx.updatedAt);
        }
      }
    }

    // 2. Resolve VERY/USD rate (VeryScan live when synced & sane, else Admin USD peg)
    let veryUsdMicros = adminUsdMicros;
    let verySource: 'veryscan_live' | 'admin_usd_peg' = 'admin_usd_peg';

    if (this.resolver.bool('veryscan_price_sync_enabled', true)) {
      const cachedVs = this.kv
        ? ((await this.kv.get(PriceOracleService.VERYSCAN_KV_KEY, 'json').catch(() => null)) as {
            micros?: number;
          } | null)
        : null;
      const candidateMicros =
        cachedVs && typeof cachedVs.micros === 'number' && cachedVs.micros > 0
          ? cachedVs.micros
          : null;

      if (candidateMicros !== null && this.isWithinSanityGuard(candidateMicros, adminUsdMicros)) {
        veryUsdMicros = candidateMicros;
        verySource = 'veryscan_live';
      }
    }

    const referenceKobo = Math.max(
      1,
      Number((BigInt(veryUsdMicros) * BigInt(usdNgnKobo)) / 1_000_000n),
    );

    let minAllowedKobo: number | null = null;
    let maxAllowedKobo: number | null = null;
    if (bandMode === 'fixed_peg') {
      minAllowedKobo = referenceKobo;
      maxAllowedKobo = referenceKobo;
    } else if (bandMode === 'collar') {
      minAllowedKobo = Math.max(
        1,
        Number((BigInt(referenceKobo) * BigInt(10_000 - collarBps)) / 10_000n),
      );
      maxAllowedKobo = Math.max(
        minAllowedKobo,
        Number((BigInt(referenceKobo) * BigInt(10_000 + collarBps)) / 10_000n),
      );
    }

    return {
      very_usd_micros: veryUsdMicros,
      usd_ngn_kobo: usdNgnKobo,
      reference_kobo_per_very: referenceKobo,
      band_mode: bandMode,
      collar_bps: collarBps,
      min_allowed_kobo: minAllowedKobo,
      max_allowed_kobo: maxAllowedKobo,
      very_source: verySource,
      fx_source: fxSource,
      fx_updated_at: fxUpdatedAt,
    };
  }

  private isWithinSanityGuard(candidateMicros: number, anchorMicros: number): boolean {
    if (anchorMicros <= 0 || candidateMicros <= 0) return false;
    return candidateMicros <= anchorMicros * 3 && candidateMicros * 3 >= anchorMicros;
  }

  private async fetchOpenErApiUsdNgn(): Promise<{ kobo: number; updatedAt: string } | null> {
    try {
      const response = await this.fetchFn(PriceOracleService.FX_URL, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4_500),
      });
      if (!response.ok) return null;

      const data = (await response.json().catch(() => null)) as {
        result?: string;
        rates?: Record<string, unknown>;
        time_last_update_utc?: string;
      } | null;

      if (!data || data.result !== 'success' || !data.rates) return null;
      const ngnKobo = parseScaledDecimal(data.rates.NGN, 2);
      if (ngnKobo === null || ngnKobo < 10_000 || ngnKobo > 100_000_000) {
        return null;
      }

      return {
        kobo: ngnKobo,
        updatedAt: data.time_last_update_utc || new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  private async fetchVeryScanPriceMicros(): Promise<number | null> {
    try {
      const client = new VeryScanClient(this.resolver, this.fetchFn);
      const stats = await client.getNetworkStats();
      if (!stats) return null;
      const micros = parseScaledDecimal(stats.coin_price, 6);
      if (micros === null) return null;

      const anchorMicros = Math.max(1, this.resolver.int('very_reference_usd_micros', 3500));
      if (!this.isWithinSanityGuard(micros, anchorMicros)) {
        const now = new Date();
        await this.db
          .insert(riskAlerts)
          .values({
            alertType: 'oracle_price_jump_detected',
            severity: 'high',
            status: 'open',
            details: {
              veryscan_coin_price_micros: micros,
              admin_anchor_micros: anchorMicros,
              reason: 'VeryScan coin_price jumped >3x outside safety band; holding prior reference.',
            },
            createdAt: now,
            updatedAt: now,
          })
          .catch(() => undefined);
        return null;
      }

      return micros;
    } catch {
      return null;
    }
  }

  private async persistFxCache(kobo: number, updatedAt: string): Promise<void> {
    if (this.kv) {
      await this.kv
        .put(
          PriceOracleService.FX_KV_KEY,
          JSON.stringify({ kobo, updated_at: updatedAt }),
          { expirationTtl: 1800 },
        )
        .catch(() => undefined);
    }

    const now = new Date();
    const [existing] = await this.db
      .select({ id: systemSettings.id })
      .from(systemSettings)
      .where(eq(systemSettings.key, 'oracle_last_usd_ngn_kobo'))
      .limit(1);

    if (existing) {
      await this.db
        .update(systemSettings)
        .set({ value: String(kobo), updatedAt: now })
        .where(eq(systemSettings.id, existing.id))
        .catch(() => undefined);
    } else {
      await this.db
        .insert(systemSettings)
        .values({
          key: 'oracle_last_usd_ngn_kobo',
          value: String(kobo),
          valueType: 'integer',
          description: 'Last synced USD/NGN rate in kobo from open.er-api.com.',
          createdAt: now,
          updatedAt: now,
        })
        .catch(() => undefined);
    }
  }
}
