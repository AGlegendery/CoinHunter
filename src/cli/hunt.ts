import { prepareAiReviews } from '../ai/review.js';
import type { AiClient } from '../ai/types.js';
import type { AppConfig } from '../config/index.js';
import type { Thresholds } from '../config/thresholds.js';
import { systemClock, type Clock } from '../core/clock.js';
import { describeError } from '../core/errors.js';
import { createLogger, type Logger } from '../core/logger.js';
import { formatTable } from '../core/table.js';
import type { Database } from '../database/client.js';
import { runHunt, type HuntSkipped, type HuntTarget } from '../scanner/hunt.js';
import type { ScannerRunSummary } from '../scanner/scanner.js';
import type { WebSocketFactory } from '../sources/pumpportal.js';
import type { ScannerSources } from '../sources/types.js';
import { openCliDatabase } from './database.js';
import { formatPrice, shortMint } from './format.js';
import { refreshMarketAndChain, summarizeRefresh } from './refresh.js';

/**
 * `hunt` command.
 *
 * One bounded, operator-invoked evaluation. By default it refreshes the
 * newest tracked tokens (market + chain) and then scores whatever is stored.
 * `--no-refresh` skips the network entirely and analyses existing observations.
 *
 * It never trades and never starts a scheduler: the operator runs it when they
 * want a decision, and it exits.
 */

export const HUNT_USAGE = `Usage: npm run hunt -- [options]

  --no-refresh           Analyze stored observations only (no network)
  --limit=N              Maximum candidates to evaluate (default: signal.hunt.candidateLimit)
  --json                 Print one JSON object

The command refreshes market and chain observations, applies the data-quality
gate, scores opportunity and rug risk separately, and prints entry/stop/target
levels for manual review. Social data is optional and only read from existing
trends. It never signs or places an order.`;

export interface HuntArgs {
  readonly refresh: boolean;
  readonly limit: number;
  readonly json: boolean;
}

export type ParseHuntArgsResult =
  | { readonly ok: true; readonly args: HuntArgs }
  | { readonly ok: false; readonly error: string };

export function parseHuntArgs(
  argv: readonly string[],
  thresholds: Thresholds,
): ParseHuntArgsResult {
  let refresh = true;
  let limit = thresholds.signal.hunt.candidateLimit;
  let json = false;

  for (const raw of argv) {
    if (raw === '--no-refresh') {
      refresh = false;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }

    const match = /^--limit=(\d+)$/.exec(raw);
    if (match) {
      const value = Number(match[1]);
      if (value < 1 || value > 100) {
        return { ok: false, error: '--limit must be 1..100' };
      }
      limit = value;
      continue;
    }

    return { ok: false, error: `unrecognized option "${raw}"` };
  }

  return { ok: true, args: { refresh, limit, json } };
}

export interface HuntCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly sources?: ScannerSources;
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly print?: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly webSocketFactory?: WebSocketFactory;
  readonly aiClient?: AiClient;
  readonly aiFetch?: typeof fetch;
  /** Test override: force refresh off without changing argv. */
  readonly refresh?: boolean;
}

export async function runHuntCommand(options: HuntCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseHuntArgs(options.argv, options.config.thresholds);
  if (!parsed.ok) {
    print(`hunt: ${parsed.error}`);
    print('');
    print(HUNT_USAGE);
    return 1;
  }

  const args = parsed.args;
  const refresh = options.refresh ?? args.refresh;
  const printHeader = (): void => {
    print('Pump AI Hunter - on-demand target finder (analysis only, no trading)');
    if (!options.config.thresholds.validated) {
      print('Scores are experimental research ranks, not probabilities of profit.');
    }
  };

  const handle = openCliDatabase({
    config: options.config,
    cwd: options.cwd,
    database: options.database,
  });
  if (handle.error !== null || handle.database === null) {
    print(handle.error ?? 'Database could not be opened.');
    return 1;
  }
  const database = handle.database;

  const logger =
    options.logger ??
    createLogger({ level: options.config.env.LOG_LEVEL, service: 'pump-ai-hunter' });

  try {
    let refreshSummary: ScannerRunSummary | null = null;
    let refreshError: string | null = null;

    if (refresh) {
      if (!args.json) {
        printHeader();
        print('Refreshing market and chain observations...');
      }
      const outcome = await refreshMarketAndChain({
        config: options.config,
        database,
        logger,
        limit: args.limit,
        signal: options.signal,
        sources: options.sources,
        webSocketFactory: options.webSocketFactory,
      });
      refreshSummary = outcome.summary;
      refreshError = outcome.error;
    }

    const clock = options.clock ?? systemClock;
    const aiReviews = await prepareAiReviews({
      database,
      config: options.config,
      clock,
      client: options.aiClient,
      fetch: options.aiFetch,
      signal: options.signal,
      limit: args.limit,
    });

    const result = runHunt({
      database,
      config: options.config,
      clock,
      logger,
      limit: args.limit,
      aiReviews,
    });

    if (args.json) {
      print(
        JSON.stringify({
          refresh: refreshSummary === null ? null : summarizeRefresh(refreshSummary),
          refreshError,
          ...result,
        }),
      );
      return 0;
    }

    if (refreshSummary === null && !refresh) {
      printHeader();
    }
    if (refreshError !== null) {
      print(`! refresh failed: ${refreshError}`);
      print('  continuing with stored observations');
    } else if (refreshSummary !== null) {
      print(
        `Refreshed: ${refreshSummary.cycles} cycle(s), ` +
          `${refreshSummary.lastCycle?.tokensConsidered ?? 0} token(s) considered, ` +
          `${refreshSummary.lastCycle?.marketSnapshots ?? 0} market snapshot(s), ` +
          `${refreshSummary.lastCycle?.chainSnapshots ?? 0} chain snapshot(s), ` +
          `${refreshSummary.lastCycle?.failures.length ?? 0} failure(s).`,
      );
    }

    print(
      `Candidates: ${result.candidatesConsidered}  ` +
        `targets: ${result.targets.length}  ` +
        `analyses: ${result.analysesWritten}  ` +
        `signals: ${result.signalsWritten}`,
    );
    print('');

    if (result.targets.length === 0) {
      print('No target passed the data-quality, risk and score gates.');
    } else {
      for (const [index, target] of result.targets.entries()) {
        print(formatTarget(index + 1, target));
        print('');
      }
    }

    if (result.skipped.length > 0) {
      print(
        formatTable(
          [
            { header: 'SYMBOL' },
            { header: 'MINT' },
            { header: 'STATUS' },
            { header: 'SCORE' },
            { header: 'RISK' },
            { header: 'REASON' },
          ],
          result.skipped
            .slice(0, 10)
            .map((item) => formatSkippedRow(item)),
        ),
      );
      if (result.skipped.length > 10) {
        print(`... ${result.skipped.length - 10} more skipped candidate(s)`);
      }
      print('');
    }

    print('Analysis only. The operator executes every trade manually.');
    return 0;
  } catch (error) {
    print(`hunt failed: ${describeError(error)}`);
    return 1;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}

function formatTarget(index: number, target: HuntTarget): string {
  const lines = [
    `${index}. ${target.symbol === null ? '(no symbol)' : `$${target.symbol}`}  ${target.mint}`,
    `   status=${target.status}  quality=${target.dataQuality}  ` +
      `opportunity=${target.opportunityScore}/100  ` +
      `rugRisk=${target.rugRiskScore}/100  confidence=${target.confidence.toFixed(2)}`,
    `   entry=${formatPrice(target.entryPriceUsd)}  maxEntry=${formatPrice(target.maxEntryPriceUsd)}  ` +
      `stop=${formatPrice(target.stopLossUsd)}  invalidate=${formatPrice(target.invalidatedBelowUsd)}`,
    `   targets=${formatPrice(target.target1Usd)} / ${formatPrice(target.target2Usd)} / ` +
      `${formatPrice(target.target3Usd)}  review=${new Date(target.reviewAtMs).toISOString()}`,
  ];

  if (target.aiReview) {
    lines.push(
      `   ai=${target.aiReview.provider}/${target.aiReview.model}  ` +
        `verdict=${target.aiReview.verdict ?? 'unavailable'}  ${target.aiReview.summary}`,
    );
  }
  for (const reason of target.reasons.slice(0, 6)) lines.push(`   + ${reason}`);
  for (const risk of target.risks.slice(0, 6)) lines.push(`   - ${risk}`);

  return lines.join('\n');
}

function formatSkippedRow(item: HuntSkipped): string[] {
  return [
    item.symbol === null ? '-' : item.symbol,
    shortMint(item.mint),
    item.status,
    item.opportunityScore === null ? '-' : String(item.opportunityScore),
    item.rugRiskScore === null ? '-' : String(item.rugRiskScore),
    item.reasons.slice(0, 2).join('; '),
  ];
}
