import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { MINUTE_MS, systemClock, type Clock } from '../core/clock.js';
import { describeError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { DataQuality, SourceStatus } from '../core/types.js';
import type { Database } from '../database/client.js';
import {
  aggregateSocialTerms,
  getSocialSourceState,
  insertSocialMention,
  listSocialTokens,
  listSocialTrendsForWindow,
  upsertSocialSourceState,
  upsertSocialTrend,
  type SocialSourceStateRow,
} from '../database/repositories/social.repository.js';
import type {
  SocialFetchResult,
  SocialSource,
  SocialSourceFailure,
} from '../sources/types.js';
import { matchSocialText } from './social-matcher.js';

/**
 * Social intelligence cycle.
 *
 * The cycle is intentionally separate from the market scanner: social data is
 * optional and must never delay or block price collection. It also never
 * produces a trading signal. It records public mentions, attributes the ones it
 * can prove, and writes a trend only for a window the coverage ledger says was
 * observed continuously.
 *
 * What is deliberately absent:
 *  - sentiment: no keyless feed provides a labelled sentiment value
 *  - bot probability: no feed provides an account-age or bot label
 *  - follower counts, impressions or engagement: not present in RSS
 *
 * Those columns stay NULL. A missing number is information; an invented one is
 * a lie that later scoring would treat as evidence.
 */

export const DEFAULT_SOCIAL_WINDOW_MS = 15 * MINUTE_MS;
export const DEFAULT_SOCIAL_INTERVAL_MS = 5 * MINUTE_MS;
export const DEFAULT_SOCIAL_LIMIT = 100;
export const DEFAULT_SOCIAL_MAX_ITEM_AGE_MS = 180 * MINUTE_MS;
export const DEFAULT_SOCIAL_TREND_TERMS = ['solana', 'memecoin', 'pump.fun', 'pumpfun'] as const;

const FUTURE_TOLERANCE_MS = 10 * MINUTE_MS;
const MIN_GAP_TOLERANCE_MS = MINUTE_MS;

export interface SocialCycleOptions {
  readonly database: Database;
  readonly sources: readonly SocialSource[];
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Length of a trend window. Windows are aligned to the Unix epoch. */
  readonly windowMs?: number;
  /** Expected poll cadence; used to detect coverage gaps. */
  readonly intervalMs?: number;
  /** Maximum mentions processed per source per cycle. */
  readonly limit?: number;
  /** Feed items older than this are ignored. */
  readonly maxItemAgeMs?: number;
  readonly trendTerms?: readonly string[];
}

export interface SocialSourceCycleResult {
  readonly source: string;
  readonly fetched: number;
  readonly stored: number;
  readonly tokenMatched: number;
  readonly broadMatched: number;
  readonly ambiguousTerms: number;
  readonly skippedOld: number;
  readonly skippedFuture: number;
  readonly skippedOverLimit: number;
  readonly skippedUnmatched: number;
  readonly skippedDuplicate: number;
  readonly skippedInvalid: number;
  readonly trendsWritten: number;
  readonly failures: readonly SocialSourceFailure[];
  readonly coverageStartMs: number;
}

export interface SocialCycleResult {
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly sources: readonly SocialSourceCycleResult[];
  readonly fetched: number;
  readonly stored: number;
  readonly tokenMatched: number;
  readonly broadMatched: number;
  readonly trendsWritten: number;
  readonly failures: number;
}

export async function runSocialCycle(options: SocialCycleOptions): Promise<SocialCycleResult> {
  const clock = options.clock ?? systemClock;
  const startedAtMs = clock.nowMs();
  const windowMs = options.windowMs ?? DEFAULT_SOCIAL_WINDOW_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_SOCIAL_INTERVAL_MS;
  const limit = options.limit ?? DEFAULT_SOCIAL_LIMIT;
  const maxItemAgeMs = options.maxItemAgeMs ?? DEFAULT_SOCIAL_MAX_ITEM_AGE_MS;
  const trendTerms = options.trendTerms ?? DEFAULT_SOCIAL_TREND_TERMS;
  const tokens = listSocialTokens(options.database);

  const results: SocialSourceCycleResult[] = [];
  for (const source of options.sources) {
    results.push(
      await runSource({
        database: options.database,
        source,
        tokens,
        trendTerms,
        nowMs: startedAtMs,
        windowMs,
        intervalMs,
        limit,
        maxItemAgeMs,
        logger: options.logger,
      }),
    );
  }

  const finishedAtMs = clock.nowMs();
  const totals = results.reduce(
    (acc, result) => ({
      fetched: acc.fetched + result.fetched,
      stored: acc.stored + result.stored,
      tokenMatched: acc.tokenMatched + result.tokenMatched,
      broadMatched: acc.broadMatched + result.broadMatched,
      trendsWritten: acc.trendsWritten + result.trendsWritten,
      failures: acc.failures + result.failures.length,
    }),
    { fetched: 0, stored: 0, tokenMatched: 0, broadMatched: 0, trendsWritten: 0, failures: 0 },
  );

  const result: SocialCycleResult = {
    startedAtMs,
    finishedAtMs,
    sources: results,
    ...totals,
  };
  options.logger?.debug(
    {
      sources: results.length,
      fetched: result.fetched,
      stored: result.stored,
      trends: result.trendsWritten,
      failures: result.failures,
    },
    'social.cycle_complete',
  );
  return result;
}

interface SourceContext {
  readonly database: Database;
  readonly source: SocialSource;
  readonly tokens: readonly { readonly mint: string; readonly symbol: string | null }[];
  readonly trendTerms: readonly string[];
  readonly nowMs: number;
  readonly windowMs: number;
  readonly intervalMs: number;
  readonly limit: number;
  readonly maxItemAgeMs: number;
  readonly logger?: Logger;
}

async function runSource(context: SourceContext): Promise<SocialSourceCycleResult> {
  const { database, source, nowMs } = context;
  const previous = getSocialSourceState(database, source.id);

  let fetch: SocialFetchResult = {
    mentions: [],
    failures: [],
    feedsAttempted: 0,
    feedsSucceeded: 0,
  };
  let fetchError: string | null = null;
  try {
    fetch = await source.fetchMentions();
  } catch (error) {
    fetchError = describeError(error);
  }

  const failures: SocialSourceFailure[] = [...fetch.failures];
  if (fetchError !== null) failures.push({ feed: source.id, reason: fetchError });

  const completePoll =
    fetchError === null &&
    fetch.feedsAttempted > 0 &&
    fetch.feedsSucceeded === fetch.feedsAttempted &&
    fetch.failures.length === 0;
  const anySuccess = fetchError === null && fetch.feedsSucceeded > 0;

  // A gap larger than two poll intervals means the feed may have moved on
  // without us. Cap the tolerance at one window so a long interval cannot
  // silently claim coverage it never had.
  const gapToleranceMs = Math.max(
    MIN_GAP_TOLERANCE_MS,
    Math.min(context.windowMs, context.intervalMs * 2),
  );
  const gap = previous !== undefined && nowMs - previous.last_poll_at_ms > gapToleranceMs;
  const resetCoverage =
    previous === undefined || previous.consecutive_failures > 0 || gap || !completePoll;
  const coverageStartMs = resetCoverage ? nowMs : (previous?.coverage_start_ms ?? nowMs);
  const lastSuccessAtMs = anySuccess ? nowMs : (previous?.last_success_at_ms ?? null);
  const consecutiveFailures = anySuccess ? 0 : (previous?.consecutive_failures ?? 0) + 1;

  upsertSocialSourceState(database, {
    source: source.id,
    coverageStartMs,
    lastPollAtMs: nowMs,
    lastSuccessAtMs,
    consecutiveFailures,
    updatedAtMs: nowMs,
  });

  const state: SocialSourceStateRow = {
    source: source.id,
    coverage_start_ms: coverageStartMs,
    last_poll_at_ms: nowMs,
    last_success_at_ms: lastSuccessAtMs,
    consecutive_failures: consecutiveFailures,
    updated_at_ms: nowMs,
  };

  const tooOld = (mention: { readonly postedAtMs: number }): boolean =>
    mention.postedAtMs < nowMs - context.maxItemAgeMs;
  const inFuture = (mention: { readonly postedAtMs: number }): boolean =>
    mention.postedAtMs > nowMs + FUTURE_TOLERANCE_MS;

  const eligible = fetch.mentions
    .filter((mention) => !tooOld(mention) && !inFuture(mention))
    .sort((a, b) => b.postedAtMs - a.postedAtMs);
  const selected = eligible.slice(0, context.limit);

  let stored = 0;
  let tokenMatched = 0;
  let broadMatched = 0;
  let ambiguousTerms = 0;
  let skippedUnmatched = 0;
  let skippedDuplicate = 0;
  let skippedInvalid = 0;

  for (const mention of selected) {
    const match = matchSocialText({
      text: mention.text,
      tokens: context.tokens,
      trendTerms: context.trendTerms,
    });
    ambiguousTerms += match.ambiguousTerms.length;
    if (match.match === null) {
      skippedUnmatched += 1;
      continue;
    }

    const sourceStatus: SourceStatus = mention.quality === 'complete' ? 'ok' : 'degraded';
    try {
      const id = insertSocialMention(database, {
        tokenMint: match.match.tokenMint,
        source: source.id,
        externalId: mention.externalId,
        authorId: mention.authorId,
        authorHandle: mention.authorHandle,
        postedAtMs: mention.postedAtMs,
        textHash: hashText(mention.text),
        url: mention.url,
        sourceFetchedAtMs: mention.fetchedAtMs,
        sourceStatus,
        dataQuality: mention.quality,
        matchedTerm: match.match.term,
      });
      if (id === null) {
        skippedDuplicate += 1;
        continue;
      }
      stored += 1;
      if (match.match.tokenMint !== null) tokenMatched += 1;
      else broadMatched += 1;
    } catch (error) {
      skippedInvalid += 1;
      context.logger?.warn(
        { source: source.id, url: mention.url, reason: describeError(error) },
        'social.mention_rejected',
      );
    }
  }

  const trendsWritten = writeCompletedTrends({
    database,
    source: source.id,
    state,
    nowMs,
    windowMs: context.windowMs,
    logger: context.logger,
  });

  const result: SocialSourceCycleResult = {
    source: source.id,
    fetched: fetch.mentions.length,
    stored,
    tokenMatched,
    broadMatched,
    ambiguousTerms,
    skippedOld: fetch.mentions.filter(tooOld).length,
    skippedFuture: fetch.mentions.filter(inFuture).length,
    skippedOverLimit: eligible.length - selected.length,
    skippedUnmatched,
    skippedDuplicate,
    skippedInvalid,
    trendsWritten,
    failures,
    coverageStartMs,
  };

  if (failures.length > 0) {
    context.logger?.warn({ source: source.id, failures }, 'social.source_degraded');
  }
  context.logger?.debug(
    {
      source: source.id,
      fetched: result.fetched,
      stored: result.stored,
      tokenMatched: result.tokenMatched,
      broadMatched: result.broadMatched,
      trends: result.trendsWritten,
    },
    'social.source_polled',
  );
  return result;
}

interface TrendContext {
  readonly database: Database;
  readonly source: string;
  readonly state: SocialSourceStateRow;
  readonly nowMs: number;
  readonly windowMs: number;
  readonly logger?: Logger;
}

/**
 * Write the most recently completed aligned window.
 *
 * A trend is emitted only when the whole window sits inside the coverage
 * period and the last successful poll is at or after the window end. If the
 * source missed a poll, restarted, or one of its feeds failed, coverage starts
 * again at the recovery time and the next full window waits.
 *
 * Terms that were present in the previous window but absent now get one zero
 * row. That makes "the conversation stopped" observable instead of silently
 * dropping the series. A zero row is not carried forward again.
 */
function writeCompletedTrends(context: TrendContext): number {
  const { database, source, state, nowMs, windowMs } = context;
  const lastSuccessAtMs = state.last_success_at_ms;
  if (lastSuccessAtMs === null) return 0;

  const windowEndMs = Math.floor(nowMs / windowMs) * windowMs;
  const windowStartMs = windowEndMs - windowMs;
  if (windowStartMs < state.coverage_start_ms) return 0;
  if (lastSuccessAtMs < windowEndMs) return 0;

  const current = aggregateSocialTerms(database, source, windowStartMs, windowEndMs);
  const previous = listSocialTrendsForWindow(database, source, windowStartMs - windowMs, windowStartMs);
  const previousByTerm = new Map(previous.map((row) => [row.term, row]));
  const seen = new Set<string>();
  let written = 0;

  for (const row of current) {
    seen.add(row.term);
    const previousRow = previousByTerm.get(row.term);
    const growthRate =
      previousRow !== undefined && previousRow.mention_count > 0
        ? (row.mention_count - previousRow.mention_count) / previousRow.mention_count
        : null;
    const dataQuality: DataQuality =
      row.missing_author_count > 0 || row.partial_count > 0 ? 'partial' : 'complete';

    upsertSocialTrend(database, {
      term: row.term,
      source,
      windowStartMs,
      windowEndMs,
      mentionCount: row.mention_count,
      independentAuthorCount: row.independent_author_count,
      growthRate,
      sourceFetchedAtMs: lastSuccessAtMs,
      sourceStatus: dataQuality === 'complete' ? 'ok' : 'degraded',
      dataQuality,
    });
    written += 1;
  }

  for (const row of previous) {
    if (seen.has(row.term) || row.mention_count <= 0) continue;
    upsertSocialTrend(database, {
      term: row.term,
      source,
      windowStartMs,
      windowEndMs,
      mentionCount: 0,
      independentAuthorCount: 0,
      growthRate: -1,
      sourceFetchedAtMs: lastSuccessAtMs,
      sourceStatus: 'ok',
      dataQuality: 'complete',
    });
    written += 1;
  }

  if (written > 0) {
    context.logger?.debug(
      { source, windowStartMs, windowEndMs, terms: written },
      'social.trends_written',
    );
  }
  return written;
}

function hashText(text: string): string {
  const normalized = text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  return createHash('sha256').update(normalized).digest('hex');
}

export type SocialStopReason = 'once' | 'signal';

export interface SocialScannerOptions extends SocialCycleOptions {
  readonly signal?: AbortSignal;
  readonly once?: boolean;
  readonly onCycle?: (result: SocialCycleResult) => void;
}

export interface SocialRunSummary {
  readonly cycles: number;
  readonly reason: SocialStopReason;
  readonly lastCycle: SocialCycleResult | null;
}

/**
 * Loop around `runSocialCycle`. `--once` performs exactly one poll; continuous
 * mode waits between cycles and stops on the abort signal.
 */
export async function runSocialScanner(options: SocialScannerOptions): Promise<SocialRunSummary> {
  const clock = options.clock ?? systemClock;
  const logger = options.logger;
  const intervalMs = options.intervalMs ?? DEFAULT_SOCIAL_INTERVAL_MS;
  let cycles = 0;
  let lastCycle: SocialCycleResult | null = null;

  const runCycle = async (): Promise<SocialCycleResult> => {
    const result = await runSocialCycle({
      database: options.database,
      sources: options.sources,
      clock,
      logger,
      windowMs: options.windowMs,
      intervalMs,
      limit: options.limit,
      maxItemAgeMs: options.maxItemAgeMs,
      trendTerms: options.trendTerms,
    });
    cycles += 1;
    options.onCycle?.(result);
    return result;
  };

  if (options.once) {
    lastCycle = await runCycle();
    return { cycles, reason: 'once', lastCycle };
  }

  logger?.info({ intervalMs, sources: options.sources.length }, 'social.started');
  while (!options.signal?.aborted) {
    lastCycle = await runCycle();
    if (options.signal?.aborted) break;
    await wait(intervalMs, options.signal);
  }
  logger?.info({ cycles }, 'social.stopped');
  return { cycles, reason: 'signal', lastCycle };
}

async function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  try {
    await sleep(ms, undefined, { signal });
  } catch {
    // Aborted: the caller checks the signal and stops.
  }
}
