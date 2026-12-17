import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import type { KVNamespace } from '@cloudflare/workers-types';
import type { SettingsResolver } from '../../catalog/settingsCatalog';
import type { Database } from '../../db/client';
import {
  marketPriceSnapshots,
  marketTrades,
  p2pAdvertisements,
  p2pOrders,
  riskAlerts,
  swapExecutions,
  swapQuotes,
} from '../../db/schema';
import type { StaffUserRow } from '../../middleware/context';
import { recordAdminAudit } from '../admin/auditService';
import { STAFF_TOKENABLE_TYPE } from '../identity/constants';
import { PriceOracleService } from './priceOracleService';

export type MarketTradeRow = typeof marketTrades.$inferSelect;
export type MarketSnapshotRow = typeof marketPriceSnapshots.$inferSelect;

function normalizeInt(numeric: string | number | null | undefined): string {
  const s = String(numeric ?? '0').trim();
  if (s.includes('.')) {
    return s.split('.')[0] || '0';
  }
  return s === '' ? '0' : s;
}

function computeMedian(sortedPrices: number[]): number {
  const n = sortedPrices.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return sortedPrices[mid] ?? 0;
  }
  return Math.floor(((sortedPrices[mid - 1] ?? 0) + (sortedPrices[mid] ?? 0)) / 2);
}

export function serializeMarketTrade(row: MarketTradeRow) {
  return {
    id: row.id,
    order_id: row.orderId,
    asset_code: row.assetCode,
    fiat_currency: row.fiatCurrency,
    price_kobo_per_very: row.priceKoboPerVery,
    volume_wei: normalizeInt(row.volumeWei),
    fiat_amount_kobo: row.fiatAmountKobo,
    is_valid_for_index: row.isValidForIndex,
    executed_at: row.executedAt ? row.executedAt.toISOString() : null,
    created_at: row.createdAt ? row.createdAt.toISOString() : null,
    updated_at: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export function formatMarketSnapshot(snapshot: MarketSnapshotRow) {
  return {
    asset: snapshot.assetCode,
    fiat_currency: snapshot.fiatCurrency,
    window: snapshot.windowLabel,
    latest_price_kobo: snapshot.latestPriceKobo,
    median_price_kobo: snapshot.medianPriceKobo,
    vwap_price_kobo: snapshot.vwapPriceKobo,
    best_buy_kobo: snapshot.bestBuyKobo,
    best_sell_kobo: snapshot.bestSellKobo,
    spread_kobo: snapshot.spreadKobo,
    trade_count: snapshot.tradeCount,
    total_volume_wei: normalizeInt(snapshot.totalVolumeWei),
    confidence_level: snapshot.confidenceLevel,
    warning:
      snapshot.confidenceLevel !== 'normal'
        ? 'Market data is thin or insufficient; prices are indicative only and not guaranteed.'
        : null,
    calculated_at: snapshot.calculatedAt ? snapshot.calculatedAt.toISOString() : null,
  };
}

export class MarketDataService {
  public static readonly CACHE_TTL_SECONDS = 15;

  constructor(
    private readonly db: Database,
    private readonly resolver: SettingsResolver,
    private readonly kv?: KVNamespace,
    private readonly appEnv = 'local',
  ) {}

  public async getCachedIndicators(windowParam = '24h') {
    const windowLabel = windowParam === '7d' ? '7d' : '24h';
    const cacheKey = `market:indicators:${windowLabel}`;
    const oracle = new PriceOracleService(this.db, this.resolver, this.kv, undefined, this.appEnv);
    const globalRef = await oracle.getGlobalReference(true);

    if (this.kv) {
      const cached = await this.kv.get(cacheKey, 'json').catch(() => null);
      if (cached && typeof cached === 'object') {
        return {
          ...(cached as ReturnType<typeof formatMarketSnapshot>),
          global_reference: globalRef,
        };
      }
    }

    const [latest] = await this.db
      .select()
      .from(marketPriceSnapshots)
      .where(eq(marketPriceSnapshots.windowLabel, windowLabel))
      .orderBy(desc(marketPriceSnapshots.calculatedAt), desc(marketPriceSnapshots.id))
      .limit(1);

    const fiveMinAgo = Date.now() - 5 * 60_000;
    const formatted =
      latest && latest.calculatedAt && latest.calculatedAt.getTime() > fiveMinAgo
        ? formatMarketSnapshot(latest)
        : formatMarketSnapshot(await this.calculateSnapshot(windowLabel));

    if (this.kv) {
      await this.kv
        .put(cacheKey, JSON.stringify(formatted), { expirationTtl: 60 })
        .catch(() => undefined);
    }

    return {
      ...formatted,
      global_reference: globalRef,
    };
  }

  public async invalidateAndRefresh(): Promise<void> {
    const oracle = new PriceOracleService(this.db, this.resolver, this.kv, undefined, this.appEnv);
    await oracle.refreshOracleFeeds().catch(() => undefined);
    const [snap24, snap7d] = await Promise.all([
      this.calculateSnapshot('24h'),
      this.calculateSnapshot('7d'),
    ]);
    if (this.kv) {
      await Promise.all([
        this.kv
          .put('market:indicators:24h', JSON.stringify(formatMarketSnapshot(snap24)), {
            expirationTtl: 300,
          })
          .catch(() => undefined),
        this.kv
          .put('market:indicators:7d', JSON.stringify(formatMarketSnapshot(snap7d)), {
            expirationTtl: 300,
          })
          .catch(() => undefined),
      ]);
    }
  }

  public async calculateSnapshot(windowLabel = '24h'): Promise<MarketSnapshotRow> {
    const windowHours = windowLabel === '7d' ? 7 * 24 : 24;
    const since = new Date(Date.now() - windowHours * 3600_000);

    const rawTrades = await this.db
      .select()
      .from(marketTrades)
      .where(and(eq(marketTrades.isValidForIndex, true), gte(marketTrades.executedAt, since)))
      .orderBy(desc(marketTrades.executedAt));

    const cleanTrades = await this.excludeWashTrades(rawTrades);

    interface Obs {
      source: 'market_trade' | 'swap_execution';
      trade: MarketTradeRow | null;
      price: number;
      volumeWei: string;
      executedAtMs: number;
    }

    const observations: Obs[] = cleanTrades.map((t) => ({
      source: 'market_trade',
      trade: t,
      price: t.priceKoboPerVery,
      volumeWei: normalizeInt(t.volumeWei),
      executedAtMs: t.executedAt.getTime(),
    }));

    const completedSwaps = await this.db
      .select({
        exec: swapExecutions,
        quote: swapQuotes,
      })
      .from(swapExecutions)
      .innerJoin(swapQuotes, eq(swapQuotes.id, swapExecutions.quoteId))
      .where(
        and(eq(swapExecutions.status, 'completed'), gte(swapExecutions.completedAt, since)),
      )
      .orderBy(desc(swapExecutions.completedAt));

    for (const { exec, quote } of completedSwaps) {
      const veryWei =
        quote.fromAsset === 'VERY'
          ? normalizeInt(quote.inputAmountBaseUnits)
          : normalizeInt(quote.netOutputBaseUnits);
      if (BigInt(veryWei) <= 0n) continue;

      observations.push({
        source: 'swap_execution',
        trade: null,
        price: quote.rateKoboPerVery,
        volumeWei: veryWei,
        executedAtMs: (exec.completedAt ?? exec.createdAt ?? new Date()).getTime(),
      });
    }

    observations.sort((a, b) => b.executedAtMs - a.executedAtMs);
    const filtered = await this.excludeOutliers(observations);

    const activeBuyAds = await this.db
      .select({ price: p2pAdvertisements.priceKoboPerVery })
      .from(p2pAdvertisements)
      .where(and(eq(p2pAdvertisements.status, 'active'), eq(p2pAdvertisements.side, 'buy')));
    const activeSellAds = await this.db
      .select({ price: p2pAdvertisements.priceKoboPerVery })
      .from(p2pAdvertisements)
      .where(and(eq(p2pAdvertisements.status, 'active'), eq(p2pAdvertisements.side, 'sell')));

    const bestBuy =
      activeBuyAds.length > 0 ? Math.max(...activeBuyAds.map((a) => a.price)) : null;
    const bestSell =
      activeSellAds.length > 0 ? Math.min(...activeSellAds.map((a) => a.price)) : null;
    const spread = bestBuy !== null && bestSell !== null ? Math.max(0, bestSell - bestBuy) : null;

    const now = new Date();
    const count = filtered.length;
    if (count === 0) {
      const [created] = await this.db
        .insert(marketPriceSnapshots)
        .values({
          assetCode: 'VERY',
          fiatCurrency: 'NGN',
          windowLabel,
          latestPriceKobo: null,
          medianPriceKobo: null,
          vwapPriceKobo: null,
          bestBuyKobo: bestBuy,
          bestSellKobo: bestSell,
          spreadKobo: spread,
          tradeCount: 0,
          totalVolumeWei: '0',
          confidenceLevel: 'insufficient',
          calculatedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return created!;
    }

    const latest = filtered[0]!.price;
    const sortedPrices = filtered.map((o) => o.price).sort((a, b) => a - b);
    const median = computeMedian(sortedPrices);

    let weightedSum = 0n;
    let totalWei = 0n;
    for (const obs of filtered) {
      const vol = BigInt(obs.volumeWei);
      weightedSum += BigInt(obs.price) * vol;
      totalWei += vol;
    }
    const vwap = totalWei > 0n ? Number(weightedSum / totalWei) : latest;

    const confidence = count < 3 ? 'insufficient' : count < 10 ? 'low' : 'normal';

    const [created] = await this.db
      .insert(marketPriceSnapshots)
      .values({
        assetCode: 'VERY',
        fiatCurrency: 'NGN',
        windowLabel,
        latestPriceKobo: latest,
        medianPriceKobo: median,
        vwapPriceKobo: vwap,
        bestBuyKobo: bestBuy,
        bestSellKobo: bestSell,
        spreadKobo: spread,
        tradeCount: count,
        totalVolumeWei: totalWei.toString(),
        confidenceLevel: confidence,
        calculatedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return created!;
  }

  public async getHistoricalSnapshots(windowParam = '24h', limitParam = 48) {
    const windowLabel = windowParam === '7d' ? '7d' : '24h';
    const limit = Math.max(1, Math.min(168, limitParam));

    let rows = await this.db
      .select()
      .from(marketPriceSnapshots)
      .where(eq(marketPriceSnapshots.windowLabel, windowLabel))
      .orderBy(desc(marketPriceSnapshots.calculatedAt), desc(marketPriceSnapshots.id))
      .limit(limit);

    if (rows.length === 0) {
      rows = [await this.calculateSnapshot(windowLabel)];
    }

    return rows.reverse().map(formatMarketSnapshot);
  }

  public async invalidateTrade(
    trade: MarketTradeRow,
    staff: StaffUserRow,
    reason: string,
    auditContext?: { ipAddress: string; userAgent: string | null },
  ): Promise<MarketTradeRow> {
    const before = { is_valid_for_index: trade.isValidForIndex };
    const [updated] = await this.db
      .update(marketTrades)
      .set({ isValidForIndex: false, updatedAt: new Date() })
      .where(eq(marketTrades.id, trade.id))
      .returning();

    await recordAdminAudit(this.db, {
      actorType: STAFF_TOKENABLE_TYPE,
      actorId: staff.id,
      action: 'market_trade.invalidated',
      targetType: 'App\\Domains\\MarketData\\Models\\MarketTrade',
      targetId: trade.id,
      reason,
      beforeState: before,
      afterState: { is_valid_for_index: false },
      ipAddress: auditContext?.ipAddress,
      userAgent: auditContext?.userAgent,
    });

    await this.invalidateAndRefresh();
    return updated ?? trade;
  }

  private async excludeWashTrades(trades: MarketTradeRow[]): Promise<MarketTradeRow[]> {
    const orderIds = Array.from(new Set(trades.map((t) => t.orderId)));
    if (orderIds.length === 0) return trades;

    const orders = await this.db
      .select({
        id: p2pOrders.id,
        verySellerId: p2pOrders.verySellerId,
        veryBuyerId: p2pOrders.veryBuyerId,
      })
      .from(p2pOrders)
      .where(inArray(p2pOrders.id, orderIds));

    const orderMap = new Map(orders.map((o) => [o.id, o]));
    const buckets = new Map<
      string,
      Array<{ trade: MarketTradeRow; direction: string; tsSec: number }>
    >();

    for (const trade of trades) {
      const ord = orderMap.get(trade.orderId);
      if (!ord) continue;
      const pairKey = `${Math.min(ord.verySellerId, ord.veryBuyerId)}:${Math.max(
        ord.verySellerId,
        ord.veryBuyerId,
      )}`;
      const list = buckets.get(pairKey) ?? [];
      list.push({
        trade,
        direction: `${ord.verySellerId}->${ord.veryBuyerId}`,
        tsSec: Math.floor(trade.executedAt.getTime() / 1000),
      });
      buckets.set(pairKey, list);
    }

    const flagged = new Map<number, MarketTradeRow>();
    for (const items of buckets.values()) {
      if (items.length < 2) continue;
      items.sort((a, b) => a.tsSec - b.tsSec);

      for (let i = 0; i < items.length; i++) {
        const win = [items[i]!];
        const dirs = new Set([items[i]!.direction]);
        for (let j = i + 1; j < items.length; j++) {
          if (items[j]!.tsSec - items[i]!.tsSec <= 3600) {
            win.push(items[j]!);
            dirs.add(items[j]!.direction);
          }
        }
        if ((dirs.size > 1 && win.length >= 2) || win.length >= 6) {
          for (const entry of win) {
            flagged.set(entry.trade.id, entry.trade);
          }
        }
      }
    }

    if (flagged.size === 0) return trades;

    const now = new Date();
    for (const t of flagged.values()) {
      if (t.isValidForIndex) {
        await this.db
          .update(marketTrades)
          .set({ isValidForIndex: false, updatedAt: now })
          .where(eq(marketTrades.id, t.id));
      }

      const [existingAlert] = await this.db
        .select({ id: riskAlerts.id })
        .from(riskAlerts)
        .where(
          and(
            eq(riskAlerts.orderId, t.orderId),
            eq(riskAlerts.alertType, 'wash_trade_suspected'),
          ),
        )
        .limit(1);

      if (!existingAlert) {
        await this.db.insert(riskAlerts).values({
          orderId: t.orderId,
          userId: orderMap.get(t.orderId)?.verySellerId ?? null,
          alertType: 'wash_trade_suspected',
          severity: 'high',
          status: 'open',
          details: {
            market_trade_id: t.id,
            price_kobo_per_very: t.priceKoboPerVery,
            reason: 'Circular or high-frequency repeated counterparty trades within 1 hour.',
          },
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    return trades.filter((t) => !flagged.has(t.id));
  }

  private async excludeOutliers<
    T extends { trade: MarketTradeRow | null; price: number },
  >(observations: T[]): Promise<T[]> {
    if (observations.length === 0) {
      return observations;
    }

    const maxDevBps = Math.max(1, this.resolver.int('swaps_max_deviation_bps', 500));
    let baselineMedian = 0;
    let effectiveBandBps = maxDevBps;

    if (observations.length >= 5) {
      const sortedPrices = observations.map((o) => o.price).sort((a, b) => a - b);
      baselineMedian = computeMedian(sortedPrices);
    } else {
      const oracle = new PriceOracleService(this.db, this.resolver, this.kv, undefined, this.appEnv);
      const ref = await oracle.getGlobalReference(false);
      if (ref.band_mode === 'off') {
        return observations;
      }
      baselineMedian = ref.reference_kobo_per_very;
      effectiveBandBps = Math.max(maxDevBps, ref.collar_bps);
    }

    if (baselineMedian <= 0) {
      return observations;
    }

    const kept: T[] = [];

    for (const obs of observations) {
      const devBps = Math.round(
        (Math.abs(obs.price - baselineMedian) / baselineMedian) * 10_000,
      );
      if (devBps <= effectiveBandBps) {
        kept.push(obs);
        continue;
      }

      if (obs.trade) {
        const [existing] = await this.db
          .select({ id: riskAlerts.id })
          .from(riskAlerts)
          .where(
            and(
              eq(riskAlerts.orderId, obs.trade.orderId),
              eq(riskAlerts.alertType, 'anomalous_price_outlier'),
            ),
          )
          .limit(1);

        if (!existing) {
          const now = new Date();
          await this.db.insert(riskAlerts).values({
            orderId: obs.trade.orderId,
            alertType: 'anomalous_price_outlier',
            severity: 'medium',
            status: 'open',
            details: {
              market_trade_id: obs.trade.id,
              price_kobo_per_very: obs.price,
              rolling_median_kobo: baselineMedian,
              deviation_bps: devBps,
              max_deviation_bps: effectiveBandBps,
            },
            createdAt: now,
            updatedAt: now,
          });
        }
      }
    }

    return kept;
  }
}
