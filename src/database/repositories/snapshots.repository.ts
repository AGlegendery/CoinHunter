import { DataQualityError } from '../../core/errors.js';
import type { DataQuality, Provenance } from '../../core/types.js';
import { evaluateSignalGate } from '../../monitoring/data-quality.js';
import type { Database } from '../client.js';

export type CurveOffsetMinutes = 5 | 10 | 30;

export interface CurveSnapshotInput {
  readonly tokenMint: string;
  readonly tOffsetMin: CurveOffsetMinutes;
  readonly observedAtMs: number;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly solReserves?: number;
  readonly tokenReserves?: number;
  readonly curveProgressPct?: number;
  readonly tradeCount?: number;
  readonly buyCount?: number;
  readonly sellCount?: number;
  readonly uniqueBuyers?: number;
  readonly provenance: Provenance;
}

/**
 * Records a *real* observation. The window is supplied by the caller and the
 * database enforces `observed_at BETWEEN window_start AND window_end`; this
 * function fails earlier with a clearer reason.
 *
 * Reconstructed or estimated data has no path into this table: there is no
 * `is_estimate` column to set, and `observation_kind` only accepts 'observed'.
 */
export function insertCurveSnapshot(database: Database, input: CurveSnapshotInput): number {
  const reasons: string[] = [];
  if (input.windowEndMs <= input.windowStartMs) reasons.push('window_invalid');
  if (input.observedAtMs < input.windowStartMs || input.observedAtMs > input.windowEndMs) {
    reasons.push('observation_outside_window');
  }
  if (input.provenance.quality !== 'complete' && input.provenance.quality !== 'partial') {
    reasons.push(`provenance_quality_${input.provenance.quality}`);
  }
  if (reasons.length > 0) {
    throw new DataQualityError('Refusing to store an invalid curve observation', reasons);
  }

  const result = database.driver.run(
    `INSERT INTO curve_snapshots (
       token_mint, t_offset_min, observation_kind, observed_at_ms, window_start_ms, window_end_ms,
       sol_reserves, token_reserves, curve_progress_pct, trade_count, buy_count, sell_count,
       unique_buyers, provenance_source, provenance_fetched_at_ms, data_quality
     ) VALUES (?, ?, 'observed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.tokenMint,
      input.tOffsetMin,
      input.observedAtMs,
      input.windowStartMs,
      input.windowEndMs,
      input.solReserves ?? null,
      input.tokenReserves ?? null,
      input.curveProgressPct ?? null,
      input.tradeCount ?? null,
      input.buyCount ?? null,
      input.sellCount ?? null,
      input.uniqueBuyers ?? null,
      input.provenance.source,
      input.provenance.fetchedAtMs,
      input.provenance.quality,
    ],
  );
  return Number(result.lastInsertRowid);
}

export interface CurveSnapshotRow {
  readonly id: number;
  readonly token_mint: string;
  readonly t_offset_min: number;
  readonly observed_at_ms: number;
  readonly sol_reserves: number | null;
  readonly curve_progress_pct: number | null;
  readonly trade_count: number | null;
  readonly unique_buyers: number | null;
  readonly data_quality: DataQuality;
}

export function listCurveSnapshots(database: Database, tokenMint: string): CurveSnapshotRow[] {
  return database.driver.all<CurveSnapshotRow>(
    'SELECT * FROM curve_snapshots WHERE token_mint = ? ORDER BY t_offset_min ASC',
    [tokenMint],
  );
}

export type PoolVenue = 'pumpswap' | 'raydium' | 'other';
export type PoolBucketMinutes = 5 | 10 | 30 | 60;

export interface PoolSnapshotInput {
  readonly tokenMint: string;
  readonly poolAddress: string;
  readonly venue: PoolVenue;
  readonly bucketMin: PoolBucketMinutes;
  readonly capturedAtMs: number;
  readonly newUniqueBuyers?: number;
  readonly buyCount?: number;
  readonly sellCount?: number;
  readonly volumeUsd?: number;
  readonly liquidityUsd?: number;
  readonly volumeToLiquidity?: number;
  readonly earlyClusterSoldPct?: number;
  readonly provenance: Provenance;
}

export function insertPoolSnapshot(database: Database, input: PoolSnapshotInput): number {
  const result = database.driver.run(
    `INSERT INTO pool_snapshots (
       token_mint, pool_address, venue, bucket_min, captured_at_ms,
       new_unique_buyers, buy_count, sell_count, volume_usd, liquidity_usd,
       volume_to_liquidity, early_cluster_sold_pct,
       provenance_source, provenance_fetched_at_ms, data_quality
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.tokenMint,
      input.poolAddress,
      input.venue,
      input.bucketMin,
      input.capturedAtMs,
      input.newUniqueBuyers ?? null,
      input.buyCount ?? null,
      input.sellCount ?? null,
      input.volumeUsd ?? null,
      input.liquidityUsd ?? null,
      input.volumeToLiquidity ?? null,
      input.earlyClusterSoldPct ?? null,
      input.provenance.source,
      input.provenance.fetchedAtMs,
      input.provenance.quality,
    ],
  );
  return Number(result.lastInsertRowid);
}

export interface MarketSnapshotInput {
  readonly tokenMint: string;
  readonly capturedAtMs: number;
  readonly priceUsd?: number | null;
  readonly marketCapUsd?: number | null;
  readonly liquidityUsd?: number | null;
  readonly volume24hUsd?: number | null;
  readonly buys?: number | null;
  readonly sells?: number | null;
  readonly uniqueBuyers?: number | null;
  readonly holderCount?: number | null;
  readonly top10HolderPct?: number | null;
  readonly provenance: Provenance;
}

/**
 * A point-in-time market or chain observation. Rows from different sources may
 * share `captured_at_ms`: that is how a market quote and a holder-concentration
 * fact stay independently attributable instead of being merged into one
 * multi-source row.
 *
 * Returns null when the exact observation already exists (same mint, time and
 * source), which keeps retries idempotent.
 */
export function insertMarketSnapshot(database: Database, input: MarketSnapshotInput): number | null {
  const metrics = [
    input.priceUsd,
    input.marketCapUsd,
    input.liquidityUsd,
    input.volume24hUsd,
    input.buys,
    input.sells,
    input.uniqueBuyers,
    input.holderCount,
    input.top10HolderPct,
  ];
  if (metrics.every((value) => value === undefined || value === null)) {
    throw new DataQualityError('Refusing to store a market snapshot with no metrics', ['no_metrics']);
  }
  if (input.provenance.quality === 'missing') {
    throw new DataQualityError('Refusing to store a market snapshot with missing provenance', [
      'provenance_quality_missing',
    ]);
  }

  const result = database.driver.run(
    `INSERT INTO market_snapshots (
       token_mint, captured_at_ms, price_usd, market_cap_usd, liquidity_usd, volume_24h_usd,
       buys, sells, unique_buyers, holder_count, top10_holder_pct,
       source, source_fetched_at_ms, source_status, data_quality
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (token_mint, captured_at_ms, source) DO NOTHING`,
    [
      input.tokenMint,
      input.capturedAtMs,
      input.priceUsd ?? null,
      input.marketCapUsd ?? null,
      input.liquidityUsd ?? null,
      input.volume24hUsd ?? null,
      input.buys ?? null,
      input.sells ?? null,
      input.uniqueBuyers ?? null,
      input.holderCount ?? null,
      input.top10HolderPct ?? null,
      input.provenance.source,
      input.provenance.fetchedAtMs,
      input.provenance.status,
      input.provenance.quality,
    ],
  );
  return result.changes > 0 ? Number(result.lastInsertRowid) : null;
}

export interface FreshMarketMark {
  readonly capturedAtMs: number;
  readonly priceUsd: number;
  readonly liquidityUsd: number | null;
  readonly source: string;
  readonly sourceFetchedAtMs: number;
  readonly sourceStatus: string;
  readonly dataQuality: DataQuality;
}

export interface FreshMarketMarkResult {
  readonly mark: FreshMarketMark | null;
  /** Why no usable mark exists. Empty when `mark` is present. */
  readonly reasons: readonly string[];
}

/**
 * The newest observed price for a token that passes the always-on data-quality
 * gate and the caller's freshness window. No price is ever estimated: if there is
 * no fresh, complete observation, `mark` is null and the caller must not fill.
 */
export function findFreshMarketMark(
  database: Database,
  tokenMint: string,
  nowMs: number,
  maxAgeMs: number,
): FreshMarketMarkResult {
  const row = database.driver.get<{
    captured_at_ms: number;
    price_usd: number;
    liquidity_usd: number | null;
    source: string;
    source_fetched_at_ms: number;
    source_status: string;
    data_quality: DataQuality;
  }>(
    `SELECT captured_at_ms, price_usd, liquidity_usd, source, source_fetched_at_ms,
            source_status, data_quality
       FROM market_snapshots
      WHERE token_mint = ? AND price_usd IS NOT NULL
      ORDER BY captured_at_ms DESC, id DESC
      LIMIT 1`,
    [tokenMint],
  );

  if (row === undefined) {
    return { mark: null, reasons: ['mark_missing'] };
  }

  const reasons: string[] = [
    ...evaluateSignalGate({
      quality: row.data_quality,
      fetchedAtMs: row.source_fetched_at_ms,
      nowMs,
      maxAgeMs,
    }).reasons,
  ];
  if (row.captured_at_ms > nowMs) reasons.push('mark_timestamp_in_future');
  if (row.source_status !== 'ok') reasons.push(`mark_source_${row.source_status}`);

  if (reasons.length > 0) {
    return { mark: null, reasons };
  }

  return {
    mark: {
      capturedAtMs: row.captured_at_ms,
      priceUsd: row.price_usd,
      liquidityUsd: row.liquidity_usd,
      source: row.source,
      sourceFetchedAtMs: row.source_fetched_at_ms,
      sourceStatus: row.source_status,
      dataQuality: row.data_quality,
    },
    reasons: [],
  };
}

export function countMarketSnapshots(database: Database, sinceMs = 0): number {
  const row = database.driver.get<{ c: number }>(
    'SELECT COUNT(*) AS c FROM market_snapshots WHERE captured_at_ms >= ?',
    [sinceMs],
  );
  return row?.c ?? 0;
}

export interface MarketSnapshotRow {
  readonly id: number;
  readonly captured_at_ms: number;
  readonly source: string;
  readonly price_usd: number | null;
  readonly top10_holder_pct: number | null;
}

export function listMarketSnapshots(database: Database, tokenMint: string): MarketSnapshotRow[] {
  return database.driver.all<MarketSnapshotRow>(
    `SELECT id, captured_at_ms, source, price_usd, top10_holder_pct
       FROM market_snapshots
      WHERE token_mint = ?
      ORDER BY captured_at_ms ASC, id ASC`,
    [tokenMint],
  );
}
