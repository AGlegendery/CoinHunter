import { prepareAiReviews } from '../ai/review.js';
import type { AiClient } from '../ai/types.js';
import type { AppConfig } from '../config/index.js';
import { systemClock, type Clock } from '../core/clock.js';
import { describeError } from '../core/errors.js';
import { createLogger, type Logger } from '../core/logger.js';
import { formatTable } from '../core/table.js';
import type { Database } from '../database/client.js';
import { buildRecommendations, type Recommendation } from '../recommendation/engine.js';
import { runHunt, type HuntSkipped } from '../scanner/hunt.js';
import type { ScannerRunSummary } from '../scanner/scanner.js';
import type { WebSocketFactory } from '../sources/pumpportal.js';
import type { ScannerSources } from '../sources/types.js';
import { openCliDatabase } from './database.js';
import { formatPrice, formatUsd, shortMint } from './format.js';
import { parseHuntArgs } from './hunt.js';
import { refreshMarketAndChain, summarizeRefresh } from './refresh.js';

/**
 * `recommend` command.
 *
 * One bounded run: score candidates with `hunt`, then apply the Phase 5 risk
 * policy and persist the sized recommendation on each signal. It never trades
 * and never starts a scheduler.
 */

export const RECOMMEND_USAGE = `Usage: npm run recommend -- [options]

  --no-refresh           Analyze stored observations only (no network)
  --limit=N              Maximum candidates to score (default: signal.hunt.candidateLimit)
  --json                 Print one JSON object

The command runs the hunt scorer, applies the operator risk policy, and prints
a sized recommendation or the exact blockers that prevent one. Configure the
policy first with "npm run risk". It never signs or places an order.`;

export interface RecommendCommandOptions {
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

export async function runRecommendCommand(
  options: RecommendCommandOptions,
): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseHuntArgs(options.argv, options.config.thresholds);
  if (!parsed.ok) {
    print(`recommend: ${parsed.error}`);
    print('');
    print(RECOMMEND_USAGE);
    return 1;
  }

  const args = parsed.args;
  const refresh = options.refresh ?? args.refresh;
  const printHeader = (): void => {
    print('Pump AI Hunter - risk-managed recommendations (analysis only, no trading)');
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

    const huntResult = runHunt({
      database,
      config: options.config,
      clock,
      logger,
      limit: args.limit,
      aiReviews,
    });

    const result = buildRecommendations({
      database,
      targets: huntResult.targets,
      clock,
    });

    if (args.json) {
      print(
        JSON.stringify({
          refresh: refreshSummary === null ? null : summarizeRefresh(refreshSummary),
          refreshError,
          hunt: huntResult,
          recommendation: result,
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

    print(formatPolicy(result.policy));
    print(
      `Candidates: ${huntResult.candidatesConsidered}  ` +
        `scored: ${huntResult.targets.length}  ` +
        `proposed: ${result.proposedCount}  ` +
        `watchlist: ${result.watchlistCount}  ` +
        `rejected: ${result.rejectedCount}`,
    );
    print('');

    if (result.recommendations.length === 0) {
      print('No target passed the hunt data-quality and score gates.');
    } else {
      for (const [index, recommendation] of result.recommendations.entries()) {
        print(formatRecommendation(index + 1, recommendation));
        print('');
      }
    }

    if (huntResult.skipped.length > 0) {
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
          huntResult.skipped.slice(0, 10).map(formatSkippedRow),
        ),
      );
      if (huntResult.skipped.length > 10) {
        print(`... ${huntResult.skipped.length - 10} more skipped candidate(s)`);
      }
      print('');
    }

    if (!result.policy.configured) {
      print('Risk policy is not configured. No recommendation can be sized.');
      print('Configure it with:');
      print(
        '  npm run risk -- --budget=100 --max-per-trade=10 --max-open-positions=2',
      );
      print('');
    }

    print('Analysis only. The operator executes every trade manually.');
    return 0;
  } catch (error) {
    print(`recommend failed: ${describeError(error)}`);
    return 1;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}

function formatPolicy(policy: {
  configured: boolean;
  budgetUsd: number;
  maxInvestmentPerTradeUsd: number;
  maxOpenPositions: number;
  openPositionCount: number;
  remainingBudgetUsd: number;
}): string {
  if (!policy.configured) {
    return 'Risk policy: NOT CONFIGURED - recommendations will not be sized.';
  }

  return (
    `Risk policy: CONFIGURED  budget=${formatUsd(policy.budgetUsd)}  ` +
    `maxTrade=${formatUsd(policy.maxInvestmentPerTradeUsd)}  ` +
    `open=${policy.openPositionCount}/${policy.maxOpenPositions}  ` +
    `remaining=${formatUsd(policy.remainingBudgetUsd)}`
  );
}

function formatRecommendation(index: number, item: Recommendation): string {
  const lines = [
    `${index}. ${item.symbol === null ? '(no symbol)' : `$${item.symbol}`}  ${item.mint}`,
    `   status=${item.status}  opportunity=${item.opportunityScore}/100  ` +
      `rugRisk=${item.rugRiskScore}/100  confidence=${item.confidence.toFixed(2)}`,
    `   size=${item.suggestedInvestmentUsd === null ? '-' : formatUsd(item.suggestedInvestmentUsd)}  ` +
      `R:R=${item.riskRewardRatio === null ? '-' : item.riskRewardRatio.toFixed(2)}  ` +
      `roundTripCost=${item.roundTripCostPct.toFixed(2)}%  ` +
      `breakeven=${item.breakevenPriceUsd === null ? '-' : formatPrice(item.breakevenPriceUsd)}`,
    `   entry=${formatPrice(item.entryPriceUsd)}  ` +
      `maxEntry=${formatPrice(item.maxEntryPriceUsd)}  ` +
      `stop=${formatPrice(item.stopLossUsd)}  ` +
      `invalidate=${formatPrice(item.invalidatedBelowUsd)}`,
    `   targets=${formatPrice(item.target1Usd)} / ${formatPrice(item.target2Usd)} / ` +
      `${formatPrice(item.target3Usd)}`,
  ];

  if (item.suggestedInvestmentUsd !== null) {
    lines.push(
      `   estProfit@T1=${formatSignedUsd(item.estimatedProfitAtTarget1Usd)}  ` +
        `estLoss@stop=${formatSignedUsd(item.estimatedLossAtStopUsd)}`,
    );
  }

  if (item.aiReview) {
    lines.push(
      `   ai=${item.aiReview.provider}/${item.aiReview.model}  ` +
        `verdict=${item.aiReview.verdict ?? 'unavailable'}  ${item.aiReview.summary}`,
    );
  }
  for (const reason of item.reasons.slice(0, 6)) lines.push(`   + ${reason}`);
  for (const risk of item.risks.slice(0, 6)) lines.push(`   - ${risk}`);
  for (const blocker of item.blockers.slice(0, 8)) lines.push(`   ! ${blocker}`);
  for (const warning of item.warnings.slice(0, 8)) lines.push(`   ~ ${warning}`);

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

function formatSignedUsd(value: number | null): string {
  if (value === null) return '-';
  return `${value >= 0 ? '+' : '-'}${formatUsd(Math.abs(value))}`;
}
