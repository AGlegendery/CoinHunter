import type { RiskPortfolioSnapshot } from '../database/repositories/trades.repository.js';

/**
 * Pre-trade risk engine (Phase 5).
 *
 * This module is pure: it receives the operator policy, the current portfolio
 * snapshot and one candidate. It never reads the clock, the network or the
 * database, so every limit is reproducible in a test.
 *
 * It is a set of guard rails, not a predictor. `approved` means "this trade
 * fits the operator's configured limits"; it is not a claim about profit.
 */

export const RISK_ENGINE_VERSION = 'risk-0.1.0';

/** A trade smaller than this is not worth the fixed costs of execution. */
export const MIN_INVESTMENT_USD = 1;

export interface RiskPolicy {
  readonly isConfigured: boolean;
  readonly budgetUsd: number;
  readonly maxInvestmentPerTradeUsd: number;
  readonly maxOpenPositions: number;
  readonly dailyLossLimitUsd: number;
  readonly maxTokenExposureUsd: number;
  readonly minLiquidityUsd: number;
  readonly minAiScore: number;
  readonly slippageBps: number;
  readonly feeBps: number;
  readonly minRiskRewardRatio: number;
  readonly maxDailyTrades: number;
}

export interface RiskCandidate {
  readonly tokenMint: string;
  readonly opportunityScore: number;
  readonly liquidityUsd: number | null;
  readonly entryPriceUsd: number;
  readonly stopLossUsd: number;
  readonly target1Usd: number;
}

export interface RiskDecision {
  readonly approved: boolean;
  /** Null unless the candidate is approved and the size is at least $1. */
  readonly suggestedInvestmentUsd: number | null;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly riskRewardRatio: number | null;
  readonly stopLossPct: number | null;
  readonly roundTripCostPct: number;
  readonly openPositionCount: number;
  readonly openExposureUsd: number;
  readonly remainingBudgetUsd: number;
  readonly tokenExposureUsd: number;
  readonly dailyLossRemainingUsd: number | null;
  readonly maxPositionByDailyLossUsd: number | null;
}

export interface RiskEvaluationInput {
  readonly policy: RiskPolicy;
  readonly portfolio: RiskPortfolioSnapshot;
  readonly candidate: RiskCandidate;
}

export function evaluateRisk(input: RiskEvaluationInput): RiskDecision {
  const { policy, portfolio, candidate } = input;
  const blockers: string[] = [];
  const warnings: string[] = [];

  // Slippage and fees are paid on both sides of a round trip.
  const roundTripCostPct = (2 * (policy.slippageBps + policy.feeBps)) / 100;
  const roundTripCostRate = roundTripCostPct / 100;

  const openExposureUsd = portfolio.openExposureUsd;
  const remainingBudgetUsd = Math.max(0, policy.budgetUsd - openExposureUsd);
  const tokenExposureUsd = portfolio.openPositions
    .filter((position) => position.token_mint === candidate.tokenMint)
    .reduce((sum, position) => sum + position.invested_usd, 0);

  const entry = candidate.entryPriceUsd;
  const stop = candidate.stopLossUsd;
  const target1 = candidate.target1Usd;

  let stopLossPct: number | null = null;
  let riskRewardRatio: number | null = null;

  if (!(entry > 0)) {
    blockers.push(`risk_invalid_entry (${formatUsd(entry)} is not a positive price)`);
  }

  if (!(stop > 0) || !(entry > 0) || stop >= entry) {
    blockers.push(
      `risk_invalid_stop (${formatUsd(stop)} is not below entry ${formatUsd(entry)})`,
    );
  } else {
    stopLossPct = (entry - stop) / entry;
  }

  if (!(target1 > entry)) {
    blockers.push(
      `risk_invalid_target (${formatUsd(target1)} is not above entry ${formatUsd(entry)})`,
    );
  } else if (stopLossPct !== null && stopLossPct > 0) {
    riskRewardRatio = (target1 - entry) / (entry - stop);
  }

  if (!policy.isConfigured) {
    blockers.push('risk_not_configured (run "npm run risk -- --budget=... --max-per-trade=...")');
  }
  if (policy.budgetUsd <= 0) {
    blockers.push('risk_budget_zero');
  }
  if (policy.maxInvestmentPerTradeUsd <= 0) {
    blockers.push('risk_per_trade_cap_zero');
  } else if (policy.budgetUsd > 0 && policy.maxInvestmentPerTradeUsd > policy.budgetUsd) {
    blockers.push(
      `risk_per_trade_cap_above_budget (${formatUsd(policy.maxInvestmentPerTradeUsd)} > ${formatUsd(policy.budgetUsd)})`,
    );
  }

  if (candidate.opportunityScore < policy.minAiScore) {
    blockers.push(
      `risk_score_below_minimum (${candidate.opportunityScore} < ${policy.minAiScore})`,
    );
  }

  if (candidate.liquidityUsd === null) {
    blockers.push('risk_liquidity_missing');
  } else if (candidate.liquidityUsd < policy.minLiquidityUsd) {
    blockers.push(
      `risk_liquidity_below_minimum (${formatUsd(candidate.liquidityUsd)} < ${formatUsd(policy.minLiquidityUsd)})`,
    );
  }

  if (portfolio.openPositionCount >= policy.maxOpenPositions) {
    blockers.push(
      `risk_max_open_positions (${portfolio.openPositionCount}/${policy.maxOpenPositions} open)`,
    );
  }

  if (policy.maxDailyTrades > 0 && portfolio.tradesOpenedToday >= policy.maxDailyTrades) {
    blockers.push(
      `risk_max_daily_trades (${portfolio.tradesOpenedToday}/${policy.maxDailyTrades} opened today)`,
    );
  }

  let dailyLossRemainingUsd: number | null = null;
  let maxPositionByDailyLossUsd: number | null = null;

  if (policy.dailyLossLimitUsd > 0) {
    if (portfolio.realizedPnlTodayUsd === null) {
      // A closed trade with no realized P&L means today's loss is unknown.
      blockers.push('risk_daily_pnl_unknown');
    } else {
      const lossTodayUsd = Math.max(0, -portfolio.realizedPnlTodayUsd);
      dailyLossRemainingUsd = Math.max(0, policy.dailyLossLimitUsd - lossTodayUsd);
      if (dailyLossRemainingUsd <= 0) {
        blockers.push(
          `risk_daily_loss_limit (${formatUsd(-lossTodayUsd)} lost today vs ${formatUsd(policy.dailyLossLimitUsd)} limit)`,
        );
      } else if (stopLossPct !== null) {
        maxPositionByDailyLossUsd =
          dailyLossRemainingUsd / (stopLossPct + roundTripCostRate);
      }
    }
  }

  if (
    riskRewardRatio !== null &&
    riskRewardRatio < policy.minRiskRewardRatio
  ) {
    blockers.push(
      `risk_reward_below_minimum (${riskRewardRatio.toFixed(2)} < ${policy.minRiskRewardRatio.toFixed(2)})`,
    );
  }

  if (policy.budgetUsd > 0 && remainingBudgetUsd <= 0) {
    blockers.push(
      `risk_budget_exhausted (${formatUsd(openExposureUsd)} of ${formatUsd(policy.budgetUsd)} already open)`,
    );
  }

  let tokenCap = policy.maxInvestmentPerTradeUsd;
  if (policy.maxTokenExposureUsd > 0) {
    tokenCap = Math.max(0, policy.maxTokenExposureUsd - tokenExposureUsd);
    if (tokenCap <= 0) {
      blockers.push(
        `risk_token_exposure_limit (${formatUsd(tokenExposureUsd)} already open on this token)`,
      );
    }
  }

  const caps: number[] = [];
  if (policy.maxInvestmentPerTradeUsd > 0) caps.push(policy.maxInvestmentPerTradeUsd);
  if (policy.budgetUsd > 0) caps.push(remainingBudgetUsd);
  if (policy.maxTokenExposureUsd > 0) caps.push(tokenCap);
  if (maxPositionByDailyLossUsd !== null) caps.push(maxPositionByDailyLossUsd);

  const rawSizeUsd = caps.length > 0 ? Math.min(...caps) : 0;
  const sizeUsd = roundMoney(rawSizeUsd);

  if (sizeUsd < MIN_INVESTMENT_USD) {
    blockers.push(
      `risk_size_below_minimum (${formatUsd(sizeUsd)} < ${formatUsd(MIN_INVESTMENT_USD)})`,
    );
  }

  if (roundTripCostPct >= 5) {
    warnings.push(
      `risk_high_round_trip_cost (${roundTripCostPct.toFixed(2)}% of position)`,
    );
  }

  if (
    riskRewardRatio !== null &&
    riskRewardRatio >= policy.minRiskRewardRatio &&
    riskRewardRatio < policy.minRiskRewardRatio * 1.33
  ) {
    warnings.push(
      `risk_thin_reward (${riskRewardRatio.toFixed(2)} R:R is close to the ${policy.minRiskRewardRatio.toFixed(2)} minimum)`,
    );
  }

  if (
    sizeUsd >= MIN_INVESTMENT_USD &&
    policy.maxInvestmentPerTradeUsd > 0 &&
    sizeUsd < policy.maxInvestmentPerTradeUsd - 0.005
  ) {
    const reasons: string[] = [];
    if (remainingBudgetUsd < policy.maxInvestmentPerTradeUsd) reasons.push('remaining budget');
    if (policy.maxTokenExposureUsd > 0 && tokenCap < policy.maxInvestmentPerTradeUsd) {
      reasons.push('token exposure');
    }
    if (
      maxPositionByDailyLossUsd !== null &&
      maxPositionByDailyLossUsd < policy.maxInvestmentPerTradeUsd
    ) {
      reasons.push('daily loss allowance');
    }
    warnings.push(
      `risk_size_capped (${formatUsd(sizeUsd)} < ${formatUsd(policy.maxInvestmentPerTradeUsd)}: ${reasons.join(', ') || 'risk limits'})`,
    );
  }

  const approved = blockers.length === 0 && sizeUsd >= MIN_INVESTMENT_USD;

  return {
    approved,
    suggestedInvestmentUsd: approved ? sizeUsd : null,
    blockers,
    warnings,
    riskRewardRatio,
    stopLossPct,
    roundTripCostPct,
    openPositionCount: portfolio.openPositionCount,
    openExposureUsd,
    remainingBudgetUsd,
    tokenExposureUsd,
    dailyLossRemainingUsd,
    maxPositionByDailyLossUsd:
      maxPositionByDailyLossUsd === null ? null : roundMoney(maxPositionByDailyLossUsd),
  };
}

function roundMoney(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value * 100 + 1e-9) / 100;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}
