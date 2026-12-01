import { setTimeout as sleep } from 'node:timers/promises';
import type { AppConfig } from '../config/index.js';
import { MINUTE_MS, systemClock, type Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import type { Database } from '../database/client.js';
import { PumpPortalStream, type WebSocketFactory } from '../sources/pumpportal.js';
import type { ScannerSources } from '../sources/types.js';
import { runScanCycle, type ScanCycleResult } from './cycle.js';
import { backfillLatest, createDiscoveryIngestor, type DiscoveryCounters } from './discovery.js';

/**
 * Scanner loop.
 *
 * Discovery (websocket) and polling (HTTP) are independent on purpose: if the
 * websocket is blocked, the per-cycle backfill still finds new tokens; if the
 * frontend API is blocked, discovery still records identities and the next
 * phase can analyse whatever data is available. Neither path is allowed to
 * fabricate a price.
 */

export interface ScannerOptions {
  readonly config: AppConfig;
  readonly database: Database;
  readonly sources: ScannerSources;
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  readonly once?: boolean;
  readonly intervalMs?: number;
  readonly limit?: number;
  readonly maxAgeMs?: number;
  readonly discoveryEnabled?: boolean;
  readonly discoverySeconds?: number;
  /** Per-cycle HTTP backfill. On by default; the websocket is not required. */
  readonly backfill?: boolean;
  readonly webSocketFactory?: WebSocketFactory;
  readonly onCycle?: (result: ScanCycleResult) => void;
}

export type StopReason = 'once' | 'signal';

export interface ScannerRunSummary {
  readonly cycles: number;
  readonly reason: StopReason;
  readonly discovery: DiscoveryCounters | null;
  readonly lastCycle: ScanCycleResult | null;
}

export async function runScanner(options: ScannerOptions): Promise<ScannerRunSummary> {
  const clock = options.clock ?? systemClock;
  const logger = options.logger;
  const discoveryEnabled = options.discoveryEnabled ?? options.config.env.SCAN_DISCOVERY_ENABLED;
  const intervalMs = options.intervalMs ?? options.config.env.SCAN_INTERVAL_MS;
  const limit = options.limit ?? options.config.env.SCAN_TOKEN_LIMIT;
  const maxAgeMs = options.maxAgeMs ?? options.config.env.SCAN_MAX_TOKEN_AGE_MINUTES * MINUTE_MS;
  const discoverySeconds = options.discoverySeconds ?? 10;

  const ingestor = discoveryEnabled
    ? createDiscoveryIngestor({ database: options.database, clock, logger })
    : null;

  let stream: PumpPortalStream | null = null;
  if (ingestor) {
    try {
      stream = new PumpPortalStream({
        logger,
        clock,
        webSocketFactory: options.webSocketFactory,
      });
      stream.start((event) => ingestor.handle(event));
    } catch (error) {
      logger?.warn({ err: error }, 'scan.discovery_unavailable');
      stream = null;
    }
  }

  let cycles = 0;
  let lastCycle: ScanCycleResult | null = null;

  const runCycle = async (): Promise<ScanCycleResult> => {
    const result = await runScanCycle({
      database: options.database,
      sources: {
        pumpfun: options.sources.pumpfun,
        dexscreener: options.sources.dexscreener,
        chain: options.sources.chain,
      },
      clock,
      logger,
      limit,
      maxAgeMs,
    });
    cycles += 1;
    options.onCycle?.(result);
    return result;
  };

  const runBackfill = async (): Promise<void> => {
    if (options.backfill === false) return;
    try {
      await backfillLatest({
        database: options.database,
        discovery: options.sources.discovery,
        limit,
        clock,
        logger,
      });
    } catch (error) {
      // Discovery degradation must not stop market polling.
      logger?.warn({ err: error }, 'scan.backfill_failed');
    }
  };

  let reason: StopReason = options.once ? 'once' : 'signal';
  try {
    if (options.once) {
      await runBackfill();
      if (ingestor) await wait(discoverySeconds * 1_000, options.signal);
      lastCycle = await runCycle();
    } else {
      logger?.info({ intervalMs, limit, discoveryEnabled }, 'scan.started');
      while (!options.signal?.aborted) {
        await runBackfill();
        lastCycle = await runCycle();
        if (options.signal?.aborted) break;
        await wait(intervalMs, options.signal);
      }
      reason = 'signal';
      logger?.info({ cycles }, 'scan.stopped');
    }
  } finally {
    stream?.stop();
  }

  return {
    cycles,
    reason,
    discovery: ingestor ? ingestor.counters : null,
    lastCycle,
  };
}

async function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  try {
    await sleep(ms, undefined, { signal });
  } catch {
    // Aborted: the caller checks the signal and stops.
  }
}
