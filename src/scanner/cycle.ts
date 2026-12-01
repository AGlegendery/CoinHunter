import { systemClock, MINUTE_MS, type Clock } from '../core/clock.js';
import { CircuitOpenError, RateLimitError, describeError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { Provenance } from '../core/types.js';
import type { Database } from '../database/client.js';
import { insertMarketSnapshot } from '../database/repositories/snapshots.repository.js';
import {
  selectTokensForScanning,
  markTokenGraduated,
  type ScanTokenRow,
} from '../database/repositories/tokens.repository.js';
import type { ChainSource, MarketObservation, MarketSource } from '../sources/types.js';

/**
 * One scan cycle: pick the newest tracked tokens, take one market observation
 * per token and (optionally) one holder-concentration observation from the
 * chain. Every row keeps the provenance of the source that produced it.
 *
 * A single failing token never aborts the cycle. A source whose circuit opens
 * is skipped for the rest of the cycle instead of being hammered once per token.
 */

export interface ScanCycleSources {
  readonly pumpfun: MarketSource;
  readonly dexscreener: MarketSource;
  readonly chain: ChainSource | null;
}

export interface ScanCycleOptions {
  readonly database: Database;
  readonly sources: ScanCycleSources;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Maximum tokens per cycle. */
  readonly limit?: number;
  /** Only tokens first seen within this window are polled. */
  readonly maxAgeMs?: number;
  /** Tokens first seen within this window are polled every cycle. */
  readonly hotWindowMs?: number;
  /** Warm tokens are re-polled after this long without a market observation. */
  readonly refreshMs?: number;
}

export interface ScanFailure {
  readonly mint: string;
  readonly source: string;
  readonly reason: string;
}

export interface ScanCycleResult {
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly tokensConsidered: number;
  readonly marketSnapshots: number;
  readonly chainSnapshots: number;
  readonly skipped: number;
  readonly failures: readonly ScanFailure[];
}

const DEFAULT_LIMIT = 20;
const DEFAULT_MAX_AGE_MS = 180 * MINUTE_MS;
const HOT_WINDOW_MS = 10 * MINUTE_MS;
const REFRESH_MS = 5 * MINUTE_MS;
const HOT_QUOTA_RATIO = 0.75;

export async function runScanCycle(options: ScanCycleOptions): Promise<ScanCycleResult> {
  const clock = options.clock ?? systemClock;
  const startedAtMs = clock.nowMs();
  const limit = options.limit ?? DEFAULT_LIMIT;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const hotWindowMs = options.hotWindowMs ?? HOT_WINDOW_MS;
  const refreshMs = options.refreshMs ?? REFRESH_MS;

  const rows = selectTokensForScanning(options.database, {
    sinceMs: startedAtMs - maxAgeMs,
    hotSinceMs: startedAtMs - hotWindowMs,
    refreshBeforeMs: startedAtMs - refreshMs,
    limit,
    hotQuota: Math.max(1, Math.ceil(limit * HOT_QUOTA_RATIO)),
  });

  const failures: ScanFailure[] = [];
  const blockedSources = new Set<string>();
  let marketSnapshots = 0;
  let chainSnapshots = 0;
  let skipped = 0;

  for (const row of rows) {
    const primary = selectMarketSource(row, options.sources);
    const alternate =
      primary.id === options.sources.pumpfun.id ? options.sources.dexscreener : options.sources.pumpfun;
    const market = await observeMarket({
      row,
      primary,
      alternate,
      database: options.database,
      capturedAtMs: startedAtMs,
      logger: options.logger,
      failures,
      blockedSources,
    });
    if (market === 'stored') marketSnapshots += 1;
    else skipped += 1;

    const chainSource = options.sources.chain;
    if (chainSource === null || blockedSources.has(chainSource.id)) continue;

    const chain = await observeChain({
      row,
      source: chainSource,
      database: options.database,
      capturedAtMs: startedAtMs,
      logger: options.logger,
      failures,
      blockedSources,
    });
    if (chain === 'stored') chainSnapshots += 1;
  }

  const result: ScanCycleResult = {
    startedAtMs,
    finishedAtMs: clock.nowMs(),
    tokensConsidered: rows.length,
    marketSnapshots,
    chainSnapshots,
    skipped,
    failures,
  };
  options.logger?.debug(
    {
      tokens: result.tokensConsidered,
      marketSnapshots,
      chainSnapshots,
      skipped,
      failures: failures.length,
    },
    'scan.cycle_complete',
  );
  return result;
}

function selectMarketSource(row: ScanTokenRow, sources: ScanCycleSources): MarketSource {
  return row.migrated_to_pumpswap === 1 || row.is_graduated === 1
    ? sources.dexscreener
    : sources.pumpfun;
}

interface ObservationContext {
  readonly row: ScanTokenRow;
  readonly database: Database;
  readonly capturedAtMs: number;
  readonly logger?: Logger;
  readonly failures: ScanFailure[];
  readonly blockedSources: Set<string>;
}

interface MarketFetch {
  readonly source: MarketSource;
  readonly observation: MarketObservation;
}

/**
 * Primary source first (DEX Screener after graduation, pump.fun before it).
 * A missing quote from the primary — not an error — falls through to the
 * alternate, which covers the minutes where a freshly graduated token is not
 * indexed yet. Provenance always names the source that actually answered.
 */
async function observeMarket(
  context: ObservationContext & {
    readonly primary: MarketSource;
    readonly alternate: MarketSource;
  },
): Promise<'stored' | 'skipped'> {
  let fetched = context.blockedSources.has(context.primary.id)
    ? null
    : await tryFetchMarket(context, context.primary);
  if (fetched === null && !context.blockedSources.has(context.alternate.id)) {
    fetched = await tryFetchMarket(context, context.alternate);
  }
  if (fetched === null) return 'skipped';

  const { source, observation } = fetched;
  const provenance: Provenance = {
    source: source.id,
    fetchedAtMs: observation.fetchedAtMs,
    status: observation.quality === 'complete' ? 'ok' : 'degraded',
    quality: observation.quality,
  };

  try {
    const id = insertMarketSnapshot(context.database, {
      tokenMint: context.row.mint,
      capturedAtMs: context.capturedAtMs,
      priceUsd: observation.priceUsd,
      marketCapUsd: observation.marketCapUsd,
      liquidityUsd: observation.liquidityUsd,
      volume24hUsd: observation.volume24hUsd,
      provenance,
    });
    if (observation.isGraduated && context.row.is_graduated === 0) {
      markTokenGraduated(context.database, context.row.mint, provenance);
    }
    return id === null ? 'skipped' : 'stored';
  } catch (error) {
    recordFailure(context, source.id, error);
    return 'skipped';
  }
}

async function tryFetchMarket(
  context: ObservationContext,
  source: MarketSource,
): Promise<MarketFetch | null> {
  try {
    const observation = await source.fetchMarket(context.row.mint);
    if (observation === null || observation.quality === 'missing') return null;
    return { source, observation };
  } catch (error) {
    recordFailure(context, source.id, error);
    return null;
  }
}

async function observeChain(
  context: ObservationContext & { readonly source: ChainSource },
): Promise<'stored' | 'skipped'> {
  const { row, source } = context;
  let observation;
  try {
    observation = await source.fetchHolders(row.mint);
  } catch (error) {
    recordFailure(context, source.id, error);
    return 'skipped';
  }
  if (observation === null || observation.top10HolderPct === null) return 'skipped';

  const provenance: Provenance = {
    source: source.id,
    fetchedAtMs: observation.fetchedAtMs,
    status: observation.quality === 'complete' ? 'ok' : 'degraded',
    quality: observation.quality,
  };

  try {
    const id = insertMarketSnapshot(context.database, {
      tokenMint: row.mint,
      capturedAtMs: context.capturedAtMs,
      top10HolderPct: observation.top10HolderPct,
      holderCount: observation.holderCount,
      provenance,
    });
    return id === null ? 'skipped' : 'stored';
  } catch (error) {
    recordFailure(context, source.id, error);
    return 'skipped';
  }
}

function recordFailure(context: ObservationContext, source: string, error: unknown): void {
  const reason = describeError(error);
  context.failures.push({ mint: context.row.mint, source, reason });
  if (error instanceof CircuitOpenError || error instanceof RateLimitError) {
    // Retrying per token would only deepen a rate limit or hammer an open
    // circuit, so the source is done for this cycle.
    context.blockedSources.add(source);
    context.logger?.warn({ source, reason }, 'scan.source_blocked_for_cycle');
    return;
  }
  context.logger?.warn(
    { source, mint: context.row.mint, reason },
    'scan.source_failed',
  );
}
