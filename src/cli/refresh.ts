import type { AppConfig } from '../config/index.js';
import { describeError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { Database } from '../database/client.js';
import { runScanner, type ScannerRunSummary } from '../scanner/scanner.js';
import { createScannerSources } from '../sources/index.js';
import type { WebSocketFactory } from '../sources/pumpportal.js';
import type { ScannerSources } from '../sources/types.js';

export interface RefreshOptions {
  readonly config: AppConfig;
  readonly database: Database;
  readonly logger: Logger;
  readonly limit: number;
  readonly signal?: AbortSignal;
  readonly sources?: ScannerSources;
  readonly webSocketFactory?: WebSocketFactory;
}

export interface RefreshOutcome {
  readonly summary: ScannerRunSummary | null;
  readonly error: string | null;
}

/**
 * One bounded market/chain refresh shared by `hunt` and `recommend`.
 * Discovery is disabled: the operator is refreshing already tracked tokens,
 * not starting a long-running scan.
 */
export async function refreshMarketAndChain(options: RefreshOptions): Promise<RefreshOutcome> {
  try {
    const sources =
      options.sources ??
      createScannerSources({
        config: options.config,
        logger: options.logger,
      });

    const summary = await runScanner({
      config: options.config,
      database: options.database,
      sources,
      logger: options.logger,
      signal: options.signal,
      once: true,
      limit: options.limit,
      maxAgeMs: options.config.thresholds.signal.hunt.maxAgeMinutes * 60_000,
      discoveryEnabled: false,
      discoverySeconds: 0,
      backfill: true,
      webSocketFactory: options.webSocketFactory,
    });

    return { summary, error: null };
  } catch (error) {
    return { summary: null, error: describeError(error) };
  }
}

export function summarizeRefresh(summary: ScannerRunSummary): Record<string, unknown> {
  return {
    cycles: summary.cycles,
    reason: summary.reason,
    discovery: summary.discovery,
    lastCycle: summary.lastCycle,
  };
}
