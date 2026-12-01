import type { DataQuality, SourceStatus } from '../../core/types.js';
import type { Database } from '../client.js';

/**
 * Read model for the on-demand target finder.
 *
 * A candidate is a token whose latest market observation has a usable price and
 * liquidity, optionally joined with the latest holder-concentration observation
 * and the creator's observed launch history. Nothing is estimated here: a
 * missing column stays null and the scorer decides whether it has enough
 * evidence to proceed.
 */

export interface HuntCandidateRow {
  readonly mint: string;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly creator_wallet: string | null;
  readonly created_at_ms: number | null;
  readonly first_seen_at_ms: number;
  readonly is_graduated: number;
  readonly migrated_to_pumpswap: number;

  readonly market_captured_at_ms: number;
  readonly price_usd: number | null;
  readonly market_cap_usd: number | null;
  readonly liquidity_usd: number | null;
  readonly volume_24h_usd: number | null;
  readonly unique_buyers: number | null;
  readonly buys: number | null;
  readonly sells: number | null;
  readonly holder_count: number | null;
  readonly market_source: string;
  readonly market_fetched_at_ms: number;
  readonly market_source_status: SourceStatus;
  readonly market_quality: DataQuality;

  readonly chain_captured_at_ms: number | null;
  readonly top10_holder_pct: number | null;
  readonly chain_source: string | null;
  readonly chain_fetched_at_ms: number | null;
  readonly chain_source_status: SourceStatus | null;
  readonly chain_quality: DataQuality | null;

  readonly creator_source: string | null;
  readonly creator_fetched_at_ms: number | null;
  readonly creator_source_status: SourceStatus | null;
  readonly creator_quality: DataQuality | null;
  readonly creator_launches_observed: number | null;
  readonly creator_rug_count: number | null;
  readonly creator_graduated_count: number | null;
  readonly creator_is_known: number | null;
}

export interface HuntCandidateOptions {
  readonly nowMs: number;
  readonly minAgeMs: number;
  readonly maxAgeMs: number;
  readonly minLiquidityUsd: number;
  readonly maxMarketCapUsd: number;
  readonly includeGraduated: boolean;
  readonly limit: number;
}

export function selectHuntCandidates(
  database: Database,
  options: HuntCandidateOptions,
): HuntCandidateRow[] {
  const oldestMs = options.nowMs - options.maxAgeMs;
  const newestMs = options.nowMs - options.minAgeMs;

  return database.driver.all<HuntCandidateRow>(
    `SELECT
       t.mint,
       t.name,
       t.symbol,
       t.creator_wallet,
       t.created_at_ms,
       t.first_seen_at_ms,
       t.is_graduated,
       t.migrated_to_pumpswap,
       m.captured_at_ms        AS market_captured_at_ms,
       m.price_usd,
       m.market_cap_usd,
       m.liquidity_usd,
       m.volume_24h_usd,
       m.unique_buyers,
       m.buys,
       m.sells,
       m.holder_count,
       m.source                AS market_source,
       m.source_fetched_at_ms  AS market_fetched_at_ms,
       m.source_status         AS market_source_status,
       m.data_quality          AS market_quality,
       h.captured_at_ms        AS chain_captured_at_ms,
       h.top10_holder_pct,
       h.source                AS chain_source,
       h.source_fetched_at_ms  AS chain_fetched_at_ms,
       h.source_status         AS chain_source_status,
       h.data_quality          AS chain_quality,
       cr.source               AS creator_source,
       cr.source_fetched_at_ms AS creator_fetched_at_ms,
       cr.source_status        AS creator_source_status,
       cr.data_quality         AS creator_quality,
       cr.launches_observed    AS creator_launches_observed,
       cr.rug_count            AS creator_rug_count,
       cr.graduated_count      AS creator_graduated_count,
       cr.is_known             AS creator_is_known
     FROM tokens t
     JOIN market_snapshots m ON m.id = (
       SELECT id
         FROM market_snapshots
        WHERE token_mint = t.mint
          AND price_usd IS NOT NULL
          AND price_usd > 0
          AND liquidity_usd IS NOT NULL
        ORDER BY captured_at_ms DESC, id DESC
        LIMIT 1
     )
     LEFT JOIN market_snapshots h ON h.id = (
       SELECT id
         FROM market_snapshots
        WHERE token_mint = t.mint
          AND top10_holder_pct IS NOT NULL
        ORDER BY captured_at_ms DESC, id DESC
        LIMIT 1
     )
     LEFT JOIN creators cr ON cr.wallet_address = t.creator_wallet
     WHERE COALESCE(t.created_at_ms, t.first_seen_at_ms) BETWEEN ? AND ?
       AND (? = 1 OR t.is_graduated = 0)
       AND m.liquidity_usd >= ?
       AND m.market_cap_usd IS NOT NULL
       AND m.market_cap_usd <= ?
     ORDER BY COALESCE(m.volume_24h_usd, 0) DESC, COALESCE(m.liquidity_usd, 0) DESC
     LIMIT ?`,
    [
      oldestMs,
      newestMs,
      options.includeGraduated ? 1 : 0,
      options.minLiquidityUsd,
      options.maxMarketCapUsd,
      options.limit,
    ],
  );
}

export interface HuntPricePoint {
  readonly captured_at_ms: number;
  readonly price_usd: number;
}

export function listHuntPriceHistory(
  database: Database,
  mint: string,
  sinceMs: number,
): HuntPricePoint[] {
  return database.driver.all<HuntPricePoint>(
    `SELECT captured_at_ms, price_usd
       FROM market_snapshots
      WHERE token_mint = ?
        AND price_usd IS NOT NULL
        AND price_usd > 0
        AND captured_at_ms >= ?
      ORDER BY captured_at_ms ASC, id ASC`,
    [mint, sinceMs],
  );
}

export interface HuntBuyerPoint {
  readonly captured_at_ms: number;
  readonly unique_buyers: number;
}

export function listHuntBuyerHistory(
  database: Database,
  mint: string,
  sinceMs: number,
): HuntBuyerPoint[] {
  return database.driver.all<HuntBuyerPoint>(
    `SELECT captured_at_ms, unique_buyers
       FROM market_snapshots
      WHERE token_mint = ?
        AND unique_buyers IS NOT NULL
        AND captured_at_ms >= ?
      ORDER BY captured_at_ms ASC, id ASC`,
    [mint, sinceMs],
  );
}

export interface HuntSocialTrendRow {
  readonly term: string;
  readonly source: string;
  readonly window_start_ms: number;
  readonly window_end_ms: number;
  readonly mention_count: number;
  readonly independent_author_count: number | null;
  readonly growth_rate: number | null;
  readonly source_fetched_at_ms: number;
  readonly source_status: SourceStatus;
  readonly data_quality: DataQuality;
}

/**
 * Latest completed trend window per source for one term. Taking the latest
 * window per source avoids summing overlapping windows and inflating counts.
 */
export function listLatestHuntSocialTrends(
  database: Database,
  term: string,
  sinceMs: number,
): HuntSocialTrendRow[] {
  return database.driver.all<HuntSocialTrendRow>(
    `SELECT st.*
       FROM social_trends st
      WHERE st.term = ?
        AND st.window_end_ms = (
          SELECT MAX(window_end_ms)
            FROM social_trends
           WHERE term = st.term AND source = st.source
        )
        AND st.window_end_ms >= ?
      ORDER BY st.source ASC`,
    [term, sinceMs],
  );
}

export interface HuntParticipationRow {
  readonly max_holding_t10_pct: number | null;
  readonly unique_independent_wallets: number;
}

export function getHuntParticipation(
  database: Database,
  mint: string,
): HuntParticipationRow | undefined {
  return database.driver.get<HuntParticipationRow>(
    `SELECT max_holding_t10_pct, unique_independent_wallets
       FROM v_participation_summary
      WHERE token_mint = ?`,
    [mint],
  );
}

export interface HuntPoolRow {
  readonly early_cluster_sold_pct: number | null;
}

export function getLatestHuntPool(
  database: Database,
  mint: string,
): HuntPoolRow | undefined {
  return database.driver.get<HuntPoolRow>(
    `SELECT early_cluster_sold_pct
       FROM pool_snapshots
      WHERE token_mint = ?
        AND early_cluster_sold_pct IS NOT NULL
      ORDER BY captured_at_ms DESC, id DESC
      LIMIT 1`,
    [mint],
  );
}
