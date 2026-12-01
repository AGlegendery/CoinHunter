import type { DataQuality, SourceStatus } from '../../core/types.js';
import type { Database } from '../client.js';

/**
 * Social mention and trend persistence.
 *
 * Two rules are enforced here rather than left to convention:
 *
 *  1. A mention is deduplicated by `(source, external_id)`. Re-polling a feed
 *     never creates a second row, so counts are not inflated by the scanner's
 *     own cadence.
 *  2. A trend is only written for a window the caller has proven was observed
 *     continuously. The repository cannot verify coverage itself, so the
 *     scanner checks `social_source_state` first; this layer refuses malformed
 *     windows and negative counts.
 *
 * `sentiment` and `is_probable_bot` are intentionally never written. None of
 * the keyless feeds provides evidence for either, and a fabricated score is
 * worse than a null.
 */

export interface SocialTokenRefRow {
  readonly mint: string;
  readonly symbol: string | null;
}

export function listSocialTokens(database: Database): SocialTokenRefRow[] {
  return database.driver.all<SocialTokenRefRow>('SELECT mint, symbol FROM tokens ORDER BY mint ASC');
}

export interface SocialMentionInput {
  readonly tokenMint: string | null;
  readonly source: string;
  readonly externalId: string;
  readonly authorId: string | null;
  readonly authorHandle: string | null;
  readonly postedAtMs: number;
  readonly textHash: string | null;
  readonly url: string | null;
  readonly sourceFetchedAtMs: number;
  readonly sourceStatus: SourceStatus;
  readonly dataQuality: DataQuality;
  readonly matchedTerm: string | null;
}

/**
 * Returns the new row id, or null when the item was already stored. Existing
 * rows are not rewritten: the first observation wins, which keeps trend counts
 * stable across feed re-fetches.
 */
export function insertSocialMention(database: Database, input: SocialMentionInput): number | null {
  const result = database.driver.run(
    `INSERT INTO social_mentions (
       token_mint, source, external_id, author_id, author_handle, posted_at_ms,
       text_hash, sentiment, is_probable_bot, url, source_fetched_at_ms,
       source_status, data_quality, matched_term
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT (source, external_id) DO NOTHING`,
    [
      input.tokenMint,
      input.source,
      input.externalId,
      input.authorId,
      input.authorHandle,
      input.postedAtMs,
      input.textHash,
      input.url,
      input.sourceFetchedAtMs,
      input.sourceStatus,
      input.dataQuality,
      input.matchedTerm,
    ],
  );
  return result.changes > 0 ? Number(result.lastInsertRowid) : null;
}

export interface SocialMentionRow {
  readonly id: number;
  readonly token_mint: string | null;
  readonly source: string;
  readonly external_id: string;
  readonly author_id: string | null;
  readonly author_handle: string | null;
  readonly posted_at_ms: number;
  readonly text_hash: string | null;
  readonly sentiment: number | null;
  readonly is_probable_bot: number | null;
  readonly url: string | null;
  readonly source_fetched_at_ms: number;
  readonly source_status: string;
  readonly data_quality: string;
  readonly matched_term: string | null;
}

export function listSocialMentions(
  database: Database,
  options: { readonly source?: string; readonly limit?: number } = {},
): SocialMentionRow[] {
  const limit = options.limit ?? 100;
  if (options.source !== undefined) {
    return database.driver.all<SocialMentionRow>(
      `SELECT * FROM social_mentions
        WHERE source = ?
        ORDER BY source_fetched_at_ms DESC, id DESC
        LIMIT ?`,
      [options.source, limit],
    );
  }
  return database.driver.all<SocialMentionRow>(
    `SELECT * FROM social_mentions
      ORDER BY source_fetched_at_ms DESC, id DESC
      LIMIT ?`,
    [limit],
  );
}

export function countSocialMentions(database: Database, sinceMs = 0): number {
  const row = database.driver.get<{ c: number }>(
    'SELECT COUNT(*) AS c FROM social_mentions WHERE source_fetched_at_ms >= ?',
    [sinceMs],
  );
  return row?.c ?? 0;
}

export interface SocialSourceStateRow {
  readonly source: string;
  readonly coverage_start_ms: number;
  readonly last_poll_at_ms: number;
  readonly last_success_at_ms: number | null;
  readonly consecutive_failures: number;
  readonly updated_at_ms: number;
}

export function getSocialSourceState(database: Database, source: string): SocialSourceStateRow | undefined {
  return database.driver.get<SocialSourceStateRow>('SELECT * FROM social_source_state WHERE source = ?', [
    source,
  ]);
}

/** Coverage ledger for every source, oldest name first. */
export function listSocialSourceStates(database: Database): SocialSourceStateRow[] {
  return database.driver.all<SocialSourceStateRow>('SELECT * FROM social_source_state ORDER BY source ASC');
}

export interface SocialSourceStateInput {
  readonly source: string;
  readonly coverageStartMs: number;
  readonly lastPollAtMs: number;
  readonly lastSuccessAtMs: number | null;
  readonly consecutiveFailures: number;
  readonly updatedAtMs: number;
}

export function upsertSocialSourceState(database: Database, input: SocialSourceStateInput): void {
  database.driver.run(
    `INSERT INTO social_source_state (
       source, coverage_start_ms, last_poll_at_ms, last_success_at_ms,
       consecutive_failures, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (source) DO UPDATE SET
       coverage_start_ms = excluded.coverage_start_ms,
       last_poll_at_ms = excluded.last_poll_at_ms,
       last_success_at_ms = excluded.last_success_at_ms,
       consecutive_failures = excluded.consecutive_failures,
       updated_at_ms = excluded.updated_at_ms`,
    [
      input.source,
      input.coverageStartMs,
      input.lastPollAtMs,
      input.lastSuccessAtMs,
      input.consecutiveFailures,
      input.updatedAtMs,
    ],
  );
}

export interface SocialTermCountRow {
  readonly term: string;
  readonly mention_count: number;
  readonly independent_author_count: number;
  readonly missing_author_count: number;
  readonly partial_count: number;
}

/**
 * Aggregate by the time a mention was *first observed*, not by its claimed
 * publication time. Feeds are polled and can surface a post late; counting by
 * observation keeps the trend window aligned with the coverage ledger.
 */
export function aggregateSocialTerms(
  database: Database,
  source: string,
  windowStartMs: number,
  windowEndMs: number,
): SocialTermCountRow[] {
  return database.driver.all<SocialTermCountRow>(
    `SELECT matched_term AS term,
            COUNT(*) AS mention_count,
            COUNT(DISTINCT author_id) AS independent_author_count,
            SUM(CASE WHEN author_id IS NULL THEN 1 ELSE 0 END) AS missing_author_count,
            SUM(CASE WHEN data_quality <> 'complete' THEN 1 ELSE 0 END) AS partial_count
       FROM social_mentions
      WHERE source = ?
        AND matched_term IS NOT NULL
        AND source_fetched_at_ms >= ?
        AND source_fetched_at_ms < ?
      GROUP BY matched_term
      ORDER BY matched_term ASC`,
    [source, windowStartMs, windowEndMs],
  );
}

export interface SocialTrendRow {
  readonly id: number;
  readonly term: string;
  readonly source: string;
  readonly window_start_ms: number;
  readonly window_end_ms: number;
  readonly mention_count: number;
  readonly independent_author_count: number | null;
  readonly growth_rate: number | null;
  readonly bot_ratio: number | null;
  readonly sentiment: number | null;
  readonly source_fetched_at_ms: number;
  readonly source_status: string;
  readonly data_quality: string;
}

export function listSocialTrendsForWindow(
  database: Database,
  source: string,
  windowStartMs: number,
  windowEndMs: number,
): SocialTrendRow[] {
  return database.driver.all<SocialTrendRow>(
    `SELECT * FROM social_trends
      WHERE source = ? AND window_start_ms = ? AND window_end_ms = ?
      ORDER BY term ASC`,
    [source, windowStartMs, windowEndMs],
  );
}

export interface SocialTrendInput {
  readonly term: string;
  readonly source: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly mentionCount: number;
  readonly independentAuthorCount: number | null;
  readonly growthRate: number | null;
  readonly sourceFetchedAtMs: number;
  readonly sourceStatus: SourceStatus;
  readonly dataQuality: DataQuality;
}

export function upsertSocialTrend(database: Database, input: SocialTrendInput): void {
  if (input.windowEndMs <= input.windowStartMs) {
    throw new Error('social trend window must have a positive length');
  }
  if (input.mentionCount < 0) {
    throw new Error('social trend mention count cannot be negative');
  }

  database.driver.run(
    `INSERT INTO social_trends (
       term, source, window_start_ms, window_end_ms, mention_count,
       independent_author_count, growth_rate, bot_ratio, sentiment,
       source_fetched_at_ms, source_status, data_quality
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
     ON CONFLICT (term, source, window_start_ms, window_end_ms) DO UPDATE SET
       mention_count = excluded.mention_count,
       independent_author_count = excluded.independent_author_count,
       growth_rate = excluded.growth_rate,
       source_fetched_at_ms = excluded.source_fetched_at_ms,
       source_status = excluded.source_status,
       data_quality = excluded.data_quality`,
    [
      input.term,
      input.source,
      input.windowStartMs,
      input.windowEndMs,
      input.mentionCount,
      input.independentAuthorCount,
      input.growthRate,
      input.sourceFetchedAtMs,
      input.sourceStatus,
      input.dataQuality,
    ],
  );
}

export function countSocialTrends(database: Database): number {
  const row = database.driver.get<{ c: number }>('SELECT COUNT(*) AS c FROM social_trends');
  return row?.c ?? 0;
}
