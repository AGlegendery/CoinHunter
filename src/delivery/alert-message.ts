import { formatPrice, formatUsd } from '../core/format.js';
import type { Recommendation, RecommendationResult } from '../recommendation/engine.js';

/**
 * Shared outbound message formatting (Phases 7 and 11).
 *
 * Both formatters are advisory only. Scores are experimental ranks in [0,100],
 * never probabilities of profit, and every message ends with the manual
 * execution notice. This module never sends anything and reads no chat input.
 */

/** Telegram message limit is 4096 characters; keep a safety margin. */
export const TELEGRAM_MESSAGE_LIMIT = 4_000;

const FOOTER = [
  'Analysis only. The operator executes every trade manually.',
  'Scores are experimental research ranks, not probabilities of profit.',
] as const;

function truncate(body: string, header: string, footer: string): string {
  const budget = TELEGRAM_MESSAGE_LIMIT - header.length - footer.length - 2;
  if (body.length <= budget) return body;
  return `${body.slice(0, Math.max(0, budget - 1))}…`;
}

/** The one-shot `telegram` report: all recommendations with their blockers. */
export function formatTelegramMessage(result: RecommendationResult, nowMs: number): string {
  const header = [
    'Pump AI Hunter - analysis only',
    new Date(nowMs).toISOString(),
    `Policy: ${result.policy.configured ? 'CONFIGURED' : 'NOT CONFIGURED'}`,
    `Candidates: ${result.recommendations.length}  proposed: ${result.proposedCount}  ` +
      `watchlist: ${result.watchlistCount}  rejected: ${result.rejectedCount}`,
  ].join('\n');
  const footer = FOOTER.join('\n');

  const lines: string[] = [];
  for (const [index, item] of result.recommendations.entries()) {
    const symbol = item.symbol === null ? item.mint : `$${item.symbol}`;
    const size = item.suggestedInvestmentUsd === null ? '-' : formatUsd(item.suggestedInvestmentUsd);
    lines.push(`${index + 1}. ${symbol}  ${item.status}  size=${size}`);
    lines.push(
      `   entry=${formatPrice(item.entryPriceUsd)}  stop=${formatPrice(item.stopLossUsd)}  ` +
        `T1=${formatPrice(item.target1Usd)}`,
    );
    const detail =
      item.blockers[0] ?? item.reasons[0] ?? item.risks[0] ?? 'no further detail';
    lines.push(`   ${detail}`);
    if (item.aiReview) {
      lines.push(
        `   AI (${item.aiReview.verdict ?? 'unavailable'}): ${item.aiReview.summary}`,
      );
    }
  }
  if (lines.length === 0) {
    lines.push('No target passed the hunt data-quality and score gates.');
  }

  return [header, truncate(lines.join('\n'), header, footer), footer].join('\n');
}

/** Only risk-approved proposals, best-first. A count, never a profit claim. */
export function selectTopProposals(
  result: RecommendationResult,
  topN: number,
): readonly Recommendation[] {
  return result.recommendations
    .filter(
      (item) => item.status === 'proposed' && item.suggestedInvestmentUsd !== null,
    )
    .slice()
    .sort(
      (a, b) =>
        b.opportunityScore - a.opportunityScore ||
        a.rugRiskScore - b.rugRiskScore ||
        a.mint.localeCompare(b.mint),
    )
    .slice(0, topN);
}

export interface AlertMessageOptions {
  readonly result: RecommendationResult;
  readonly nowMs: number;
  readonly topN?: number;
  /** Optional already-filtered subset (used by the dedupe pass). */
  readonly items?: readonly Recommendation[];
}

/** The periodic alert: top-N sized advisories with the evidence that produced them. */
export function formatAlertMessage(options: AlertMessageOptions): string {
  const { result, nowMs } = options;
  const topN = options.topN ?? 3;
  const selected = options.items ?? selectTopProposals(result, topN);
  const header = [
    'Pump AI Hunter - advisory alert',
    new Date(nowMs).toISOString(),
    `Policy: ${result.policy.configured ? 'CONFIGURED' : 'NOT CONFIGURED'}`,
    `Approved: ${result.proposedCount}  showing: ${selected.length}  ` +
      `watchlist: ${result.watchlistCount}  rejected: ${result.rejectedCount}`,
  ].join('\n');
  const footer = FOOTER.join('\n');

  const lines: string[] = [];
  for (const [index, item] of selected.entries()) {
    const symbol = item.symbol === null ? item.mint : `$${item.symbol}`;
    const rr = item.riskRewardRatio === null ? 'unknown' : item.riskRewardRatio.toFixed(2);
    lines.push(
      `${index + 1}. ${symbol}  opportunity=${item.opportunityScore}  ` +
        `rug=${item.rugRiskScore}  R:R=${rr}`,
    );
    lines.push(
      `   size=${formatUsd(item.suggestedInvestmentUsd ?? 0)}  ` +
        `entry=${formatPrice(item.entryPriceUsd)}  stop=${formatPrice(item.stopLossUsd)}  ` +
        `T1=${formatPrice(item.target1Usd)}`,
    );
    const detail = item.reasons[0] ?? item.risks[0] ?? 'no further detail';
    lines.push(`   ${detail}`);
    if (item.aiReview) {
      lines.push(
        `   AI (${item.aiReview.verdict ?? 'unavailable'}): ${item.aiReview.summary}`,
      );
    }
  }
  if (lines.length === 0) {
    lines.push('No risk-approved target passed the evidence gates. Nothing was announced.');
  }

  return [header, truncate(lines.join('\n'), header, footer), footer].join('\n');
}
