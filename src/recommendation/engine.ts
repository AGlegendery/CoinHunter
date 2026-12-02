import type { AiReview } from '../ai/types.js';
import type { Clock } from '../core/clock.js';
import { systemClock } from '../core/clock.js';
import type { Database } from '../database/client.js';
import { updateSignalRecommendation } from '../database/repositories/analyses.repository.js';
import { getSettings } from '../database/repositories/settings.repository.js';
import {
  loadRiskPortfolio,
  type RiskPortfolioSnapshot,
} from '../database/repositories/trades.repository.js';
import { evaluateRisk, type RiskDecision } from '../risk/engine.js';
import type { HuntTarget } from '../scanner/hunt.js';

/**
 * Risk-managed recommendation layer (Phase 6).
 *
 * `hunt` decides whether a token is worth watching. This layer decides whether
 * a watched token fits the operator's risk policy, and if so, how much money
 * the policy allows. It never invents a size: an unconfigured or breached
 * policy produces a rejection with reasons.
 */

export const RECOMMENDATION_ENGINE_VERSION = 'recommend-0.2.0';

export type RecommendationStatus = 'proposed' | 'watchlist' | 'rejected';

export interface RecommendationPolicySummary {
  readonly configured: boolean;
  readonly budgetUsd: number;
  readonly maxInvestmentPerTradeUsd: number;
  readonly maxOpenPositions: number;
  readonly openPositionCount: number;
  readonly openExposureUsd: number;
  readonly remainingBudgetUsd: number;
  readonly realizedPnlTodayUsd: number | null;
  readonly dailyLossLimitUsd: number;
}

export interface Recommendation {
  readonly mint: string;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly status: RecommendationStatus;
  readonly opportunityScore: number;
  readonly rugRiskScore: number;
  readonly confidence: number;
  readonly suggestedInvestmentUsd: number | null;
  readonly entryPriceUsd: number;
  readonly maxEntryPriceUsd: number;
  readonly stopLossUsd: number;
  readonly invalidatedBelowUsd: number;
  readonly target1Usd: number;
  readonly target2Usd: number;
  readonly target3Usd: number;
  readonly riskRewardRatio: number | null;
  readonly roundTripCostPct: number;
  readonly estimatedRoundTripCostUsd: number | null;
  readonly estimatedProfitAtTarget1Usd: number | null;
  readonly estimatedLossAtStopUsd: number | null;
  readonly breakevenPriceUsd: number | null;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly aiReview?: AiReview | null;
  readonly signalId: number | null;
  readonly risk: RiskDecision;
}

export interface RecommendationResult {
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly policy: RecommendationPolicySummary;
  readonly recommendations: readonly Recommendation[];
  readonly proposedCount: number;
  readonly watchlistCount: number;
  readonly rejectedCount: number;
  readonly signalsUpdated: number;
}

export interface RecommendationOptions {
  readonly database: Database;
  readonly targets: readonly HuntTarget[];
  readonly clock?: Clock;
}

export function buildRecommendations(options: RecommendationOptions): RecommendationResult {
  const clock = options.clock ?? systemClock;
  const startedAtMs = clock.nowMs();
  const settings = getSettings(options.database);
  const portfolio = loadRiskPortfolio(options.database, startedAtMs);

  const recommendations: Recommendation[] = [];
  let signalsUpdated = 0;

  // Targets are evaluated in the order given (hunt supplies them best-first).
  // Each approved proposal consumes the same budget, open slot, token exposure
  // and daily-trade allowance that the next target sees, so one run cannot
  // suggest more concurrent risk than the policy allows.
  let workingPortfolio = portfolio;

  for (const target of options.targets) {
    const decision = evaluateRisk({
      policy: settings,
      portfolio: workingPortfolio,
      candidate: {
        tokenMint: target.mint,
        opportunityScore: target.opportunityScore,
        liquidityUsd: target.liquidityUsd,
        entryPriceUsd: target.entryPriceUsd,
        stopLossUsd: target.stopLossUsd,
        target1Usd: target.target1Usd,
      },
    });

    const status = recommendationStatus(target, decision);
    const suggestedInvestmentUsd =
      status === 'proposed' ? decision.suggestedInvestmentUsd : null;

    if (status === 'proposed' && suggestedInvestmentUsd !== null) {
      workingPortfolio = addProposedPosition(
        workingPortfolio,
        target.mint,
        suggestedInvestmentUsd,
      );
    }

    const warnings = [...decision.warnings];
    let signalUpdated = false;

    if (target.signalId !== null) {
      const updated = updateSignalRecommendation(options.database, target.signalId, {
        status,
        suggestedInvestmentUsd,
        reasons: recommendationReasons(target, status, suggestedInvestmentUsd, decision),
        risks: [...target.risks, ...decision.blockers, ...warnings],
      });
      if (updated) {
        signalsUpdated += 1;
        signalUpdated = true;
      } else {
        warnings.push(
          'signal_not_updated (signal is accepted/expired or no longer editable)',
        );
      }
    }

    recommendations.push(
      buildRecommendation({
        target,
        status,
        suggestedInvestmentUsd,
        decision,
        warnings,
        signalUpdated,
      }),
    );
  }

  const proposedCount = recommendations.filter((item) => item.status === 'proposed').length;
  const watchlistCount = recommendations.filter((item) => item.status === 'watchlist').length;
  const rejectedCount = recommendations.filter((item) => item.status === 'rejected').length;

  return {
    startedAtMs,
    finishedAtMs: clock.nowMs(),
    policy: summarizePolicy(settings, portfolio),
    recommendations,
    proposedCount,
    watchlistCount,
    rejectedCount,
    signalsUpdated,
  };
}

/**
 * Adds a proposed size to the in-memory snapshot used for the rest of the run.
 * Nothing is written to `trades`: this only prevents two recommendations in the
 * same run from spending the same budget or open slot.
 */
function addProposedPosition(
  portfolio: RiskPortfolioSnapshot,
  tokenMint: string,
  investedUsd: number,
): RiskPortfolioSnapshot {
  const openPositions = portfolio.openPositions.map((position) => ({ ...position }));
  const existing = openPositions.findIndex((position) => position.token_mint === tokenMint);

  if (existing >= 0) {
    const position = openPositions[existing];
    if (position !== undefined) {
      openPositions[existing] = {
        token_mint: position.token_mint,
        invested_usd: position.invested_usd + investedUsd,
      };
    }
  } else {
    openPositions.push({ token_mint: tokenMint, invested_usd: investedUsd });
  }

  return {
    openPositions,
    openPositionCount: portfolio.openPositionCount + 1,
    openExposureUsd: portfolio.openExposureUsd + investedUsd,
    realizedPnlTodayUsd: portfolio.realizedPnlTodayUsd,
    tradesOpenedToday: portfolio.tradesOpenedToday + 1,
  };
}

function recommendationStatus(
  target: HuntTarget,
  decision: RiskDecision,
): RecommendationStatus {
  if (target.status === 'watchlist') return 'watchlist';
  return decision.approved ? 'proposed' : 'rejected';
}

function buildRecommendation(input: {
  readonly target: HuntTarget;
  readonly status: RecommendationStatus;
  readonly suggestedInvestmentUsd: number | null;
  readonly decision: RiskDecision;
  readonly warnings: readonly string[];
  readonly signalUpdated: boolean;
}): Recommendation {
  const { target, status, suggestedInvestmentUsd, decision, warnings } = input;
  const size = suggestedInvestmentUsd;
  const costRate = decision.roundTripCostPct / 100;

  const estimatedRoundTripCostUsd = size === null ? null : size * costRate;
  const estimatedProfitAtTarget1Usd =
    size === null
      ? null
      : size * (target.target1Usd / target.entryPriceUsd - 1) -
        (estimatedRoundTripCostUsd ?? 0);
  const estimatedLossAtStopUsd =
    size === null
      ? null
      : size * (1 - target.stopLossUsd / target.entryPriceUsd) +
        (estimatedRoundTripCostUsd ?? 0);
  const breakevenPriceUsd =
    size === null ? null : target.entryPriceUsd * (1 + costRate);

  return {
    mint: target.mint,
    name: target.name,
    symbol: target.symbol,
    status,
    opportunityScore: target.opportunityScore,
    rugRiskScore: target.rugRiskScore,
    confidence: target.confidence,
    suggestedInvestmentUsd: size,
    entryPriceUsd: target.entryPriceUsd,
    maxEntryPriceUsd: target.maxEntryPriceUsd,
    stopLossUsd: target.stopLossUsd,
    invalidatedBelowUsd: target.invalidatedBelowUsd,
    target1Usd: target.target1Usd,
    target2Usd: target.target2Usd,
    target3Usd: target.target3Usd,
    riskRewardRatio: decision.riskRewardRatio,
    roundTripCostPct: decision.roundTripCostPct,
    estimatedRoundTripCostUsd,
    estimatedProfitAtTarget1Usd,
    estimatedLossAtStopUsd,
    breakevenPriceUsd,
    reasons: recommendationReasons(target, status, size, decision),
    risks: target.risks,
    blockers: decision.blockers,
    warnings,
    aiReview: target.aiReview ?? null,
    signalId: target.signalId,
    risk: decision,
  };
}

function recommendationReasons(
  target: HuntTarget,
  status: RecommendationStatus,
  suggestedInvestmentUsd: number | null,
  decision: RiskDecision,
): string[] {
  const reasons = [...target.reasons];

  if (status === 'proposed' && suggestedInvestmentUsd !== null) {
    const rr =
      decision.riskRewardRatio === null
        ? 'n/a'
        : `${decision.riskRewardRatio.toFixed(2)} R:R`;
    reasons.push(
      `risk approved: ${formatUsd(suggestedInvestmentUsd)} suggested (${rr})`,
    );
  } else if (status === 'watchlist') {
    reasons.push('watchlist: score band is below the proposal threshold');
  } else if (status === 'rejected') {
    reasons.push('rejected by the risk policy; see blockers');
  }

  return reasons;
}

function summarizePolicy(
  settings: ReturnType<typeof getSettings>,
  portfolio: RiskPortfolioSnapshot,
): RecommendationPolicySummary {
  return {
    configured: settings.isConfigured,
    budgetUsd: settings.budgetUsd,
    maxInvestmentPerTradeUsd: settings.maxInvestmentPerTradeUsd,
    maxOpenPositions: settings.maxOpenPositions,
    openPositionCount: portfolio.openPositionCount,
    openExposureUsd: portfolio.openExposureUsd,
    remainingBudgetUsd: Math.max(0, settings.budgetUsd - portfolio.openExposureUsd),
    realizedPnlTodayUsd: portfolio.realizedPnlTodayUsd,
    dailyLossLimitUsd: settings.dailyLossLimitUsd,
  };
}

/**
 * `signals` does not store liquidity; the hunt target carries the value from
 * the same market observation that produced the score. A missing value blocks
 * the risk decision instead of being re-estimated here.
 */
function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}
