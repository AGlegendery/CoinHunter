import { describe, expect, it } from 'vitest';
import { parseRiskArgs, runRiskCommand } from '../src/cli/risk.js';
import { createFixedClock, DAY_MS, startOfUtcDay } from '../src/core/clock.js';
import type { Database } from '../src/database/client.js';
import { getSettings } from '../src/database/repositories/settings.repository.js';
import {
  loadRiskPortfolio,
  type RiskPortfolioSnapshot,
} from '../src/database/repositories/trades.repository.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import {
  evaluateRisk,
  MIN_INVESTMENT_USD,
  type RiskCandidate,
  type RiskPolicy,
} from '../src/risk/engine.js';
import { createTestDatabase, provenance, TEST_NOW_MS, testConfig } from './helpers.js';

const MINT = 'RiskMint111111111111111111111111111111111111';
const OTHER_MINT = 'RiskOther11111111111111111111111111111111111';

function policy(overrides: Partial<RiskPolicy> = {}): RiskPolicy {
  return {
    isConfigured: true,
    budgetUsd: 100,
    maxInvestmentPerTradeUsd: 10,
    maxOpenPositions: 2,
    dailyLossLimitUsd: 20,
    maxTokenExposureUsd: 15,
    minLiquidityUsd: 5_000,
    minAiScore: 60,
    slippageBps: 300,
    feeBps: 100,
    minRiskRewardRatio: 1.5,
    maxDailyTrades: 5,
    ...overrides,
  };
}

function candidate(overrides: Partial<RiskCandidate> = {}): RiskCandidate {
  return {
    tokenMint: MINT,
    opportunityScore: 70,
    liquidityUsd: 12_000,
    entryPriceUsd: 0.0015,
    stopLossUsd: 0.00123,
    target1Usd: 0.00195,
    ...overrides,
  };
}

function portfolio(
  overrides: Partial<RiskPortfolioSnapshot> = {},
): RiskPortfolioSnapshot {
  return {
    openPositions: [],
    openPositionCount: 0,
    openExposureUsd: 0,
    realizedPnlTodayUsd: 0,
    tradesOpenedToday: 0,
    ...overrides,
  };
}

function decide(
  overrides: {
    policy?: Partial<RiskPolicy>;
    portfolio?: Partial<RiskPortfolioSnapshot>;
    candidate?: Partial<RiskCandidate>;
  } = {},
) {
  return evaluateRisk({
    policy: policy(overrides.policy),
    portfolio: portfolio(overrides.portfolio),
    candidate: candidate(overrides.candidate),
  });
}

function seedTokenRow(database: Database, mint: string): void {
  upsertToken(database, {
    mint,
    name: mint,
    symbol: mint.slice(0, 4),
    creatorWallet: null,
    createdAtMs: TEST_NOW_MS - 60_000,
    provenance: provenance(),
  });
}

describe('risk engine', () => {
  it('approves a candidate that fits every limit and sizes it to the per-trade cap', () => {
    const decision = decide();

    expect(decision.approved).toBe(true);
    expect(decision.suggestedInvestmentUsd).toBe(10);
    expect(decision.blockers).toEqual([]);
    expect(decision.roundTripCostPct).toBe(8);
    expect(decision.riskRewardRatio).toBeCloseTo(1.6667, 4);
    expect(decision.stopLossPct).toBeCloseTo(0.18, 6);
    expect(decision.warnings.some((warning) => warning.startsWith('risk_high_round_trip_cost'))).toBe(
      true,
    );
    expect(decision.warnings.some((warning) => warning.startsWith('risk_thin_reward'))).toBe(
      true,
    );
  });

  it('caps the size by the remaining budget', () => {
    const decision = decide({
      portfolio: {
        openPositions: [{ token_mint: OTHER_MINT, invested_usd: 95 }],
        openPositionCount: 1,
        openExposureUsd: 95,
      },
    });

    expect(decision.approved).toBe(true);
    expect(decision.remainingBudgetUsd).toBe(5);
    expect(decision.suggestedInvestmentUsd).toBe(5);
    expect(decision.warnings.some((warning) => warning.includes('remaining budget'))).toBe(true);
  });

  it('caps the size by the per-token exposure limit', () => {
    const decision = decide({
      portfolio: {
        openPositions: [{ token_mint: MINT, invested_usd: 12 }],
        openPositionCount: 1,
        openExposureUsd: 12,
      },
    });

    expect(decision.approved).toBe(true);
    expect(decision.tokenExposureUsd).toBe(12);
    expect(decision.suggestedInvestmentUsd).toBe(3);
    expect(decision.warnings.some((warning) => warning.includes('token exposure'))).toBe(true);
  });

  it('caps the size so a stop-out cannot exceed the remaining daily loss allowance', () => {
    const decision = decide({
      portfolio: {
        openPositions: [],
        openPositionCount: 0,
        openExposureUsd: 0,
        realizedPnlTodayUsd: -19,
      },
    });

    expect(decision.approved).toBe(true);
    expect(decision.dailyLossRemainingUsd).toBe(1);
    // $1 / (18% stop + 8% round-trip cost) = $3.846..., floored to cents.
    expect(decision.suggestedInvestmentUsd).toBe(3.84);
    expect(decision.warnings.some((warning) => warning.includes('daily loss allowance'))).toBe(
      true,
    );
  });

  it('blocks an unconfigured policy', () => {
    const decision = decide({ policy: { isConfigured: false } });

    expect(decision.approved).toBe(false);
    expect(decision.suggestedInvestmentUsd).toBeNull();
    expect(decision.blockers.some((reason) => reason.startsWith('risk_not_configured'))).toBe(
      true,
    );
  });

  it('blocks a score below the configured minimum', () => {
    const decision = decide({ candidate: { opportunityScore: 59 } });

    expect(decision.approved).toBe(false);
    expect(decision.blockers.some((reason) => reason.startsWith('risk_score_below_minimum'))).toBe(
      true,
    );
  });

  it('blocks missing or insufficient liquidity', () => {
    expect(
      decide({ candidate: { liquidityUsd: null } }).blockers.some((reason) =>
        reason.startsWith('risk_liquidity_missing'),
      ),
    ).toBe(true);
    expect(
      decide({ candidate: { liquidityUsd: 4_000 } }).blockers.some((reason) =>
        reason.startsWith('risk_liquidity_below_minimum'),
      ),
    ).toBe(true);
  });

  it('blocks when the open-position or daily-trade limit is reached', () => {
    const positions = decide({ portfolio: { openPositionCount: 2 } });
    expect(
      positions.blockers.some((reason) => reason.startsWith('risk_max_open_positions')),
    ).toBe(true);

    const daily = decide({ portfolio: { tradesOpenedToday: 5 } });
    expect(daily.blockers.some((reason) => reason.startsWith('risk_max_daily_trades'))).toBe(
      true,
    );
  });

  it('blocks when the daily loss limit is already used up', () => {
    const decision = decide({
      portfolio: { realizedPnlTodayUsd: -20 },
    });

    expect(decision.approved).toBe(false);
    expect(decision.dailyLossRemainingUsd).toBe(0);
    expect(decision.blockers.some((reason) => reason.startsWith('risk_daily_loss_limit'))).toBe(
      true,
    );
  });

  it('fails closed when a closed trade has no realized P&L', () => {
    const decision = decide({
      portfolio: { realizedPnlTodayUsd: null },
    });

    expect(decision.approved).toBe(false);
    expect(decision.blockers).toContain('risk_daily_pnl_unknown');
  });

  it('blocks a reward/risk ratio below the configured minimum', () => {
    const decision = decide({ candidate: { target1Usd: 0.0018 } });

    expect(decision.riskRewardRatio).toBeCloseTo(1.1111, 4);
    expect(decision.blockers.some((reason) => reason.startsWith('risk_reward_below_minimum'))).toBe(
      true,
    );
  });

  it('blocks when the budget is exhausted or the token exposure cap is reached', () => {
    const budget = decide({
      portfolio: {
        openPositions: [{ token_mint: OTHER_MINT, invested_usd: 100 }],
        openPositionCount: 1,
        openExposureUsd: 100,
      },
    });
    expect(budget.blockers.some((reason) => reason.startsWith('risk_budget_exhausted'))).toBe(
      true,
    );

    const token = decide({
      portfolio: {
        openPositions: [{ token_mint: MINT, invested_usd: 15 }],
        openPositionCount: 1,
        openExposureUsd: 15,
      },
    });
    expect(token.blockers.some((reason) => reason.startsWith('risk_token_exposure_limit'))).toBe(
      true,
    );
  });

  it('blocks invalid stop/target levels and sizes below the minimum', () => {
    expect(
      decide({ candidate: { stopLossUsd: 0.0016 } }).blockers.some((reason) =>
        reason.startsWith('risk_invalid_stop'),
      ),
    ).toBe(true);
    expect(
      decide({ candidate: { target1Usd: 0.0014 } }).blockers.some((reason) =>
        reason.startsWith('risk_invalid_target'),
      ),
    ).toBe(true);

    const tiny = decide({ policy: { budgetUsd: 0.5, maxInvestmentPerTradeUsd: 0.5 } });
    expect(tiny.suggestedInvestmentUsd).toBeNull();
    expect(tiny.blockers.some((reason) => reason.startsWith('risk_size_below_minimum'))).toBe(
      true,
    );
    expect(MIN_INVESTMENT_USD).toBe(1);
  });
});

describe('risk portfolio snapshot', () => {
  it('groups open exposure by token and reads today realized P&L', () => {
    const database = createTestDatabase();
    seedTokenRow(database, MINT);
    seedTokenRow(database, OTHER_MINT);

    const insert = (
      mint: string,
      status: 'open' | 'closed',
      invested: number,
      openedAtMs: number,
      closedAtMs: number | null,
      realized: number | null,
    ): void => {
      database.driver.run(
        `INSERT INTO trades (
           token_mint, side, status, entry_price_usd, quantity, invested_usd,
           exit_price_usd, realized_pnl_usd, opened_at_ms, closed_at_ms, recorded_via
         ) VALUES (?, 'buy', ?, 0.001, 1000, ?, ?, ?, ?, ?, 'manual')`,
        [
          mint,
          status,
          invested,
          status === 'closed' ? 0.002 : null,
          realized,
          openedAtMs,
          closedAtMs,
        ],
      );
    };

    insert(MINT, 'open', 10, TEST_NOW_MS - 2 * 60_000, null, null);
    insert(MINT, 'open', 5, TEST_NOW_MS - 60_000, null, null);
    insert(OTHER_MINT, 'open', 20, TEST_NOW_MS - 30_000, null, null);
    insert(OTHER_MINT, 'closed', 30, TEST_NOW_MS - 3 * 60_000, TEST_NOW_MS - 60_000, -3);

    const snapshot = loadRiskPortfolio(database, TEST_NOW_MS);

    expect(snapshot.openPositionCount).toBe(3);
    expect(snapshot.openExposureUsd).toBe(35);
    expect(snapshot.openPositions).toEqual([
      { token_mint: MINT, invested_usd: 15 },
      { token_mint: OTHER_MINT, invested_usd: 20 },
    ]);
    expect(snapshot.realizedPnlTodayUsd).toBe(-3);
    expect(snapshot.tradesOpenedToday).toBe(4);
  });

  it('returns null realized P&L when a closed trade today has no P&L', () => {
    const database = createTestDatabase();
    seedTokenRow(database, MINT);
    database.driver.run(
      `INSERT INTO trades (
         token_mint, side, status, entry_price_usd, quantity, invested_usd,
         exit_price_usd, realized_pnl_usd, opened_at_ms, closed_at_ms, recorded_via
       ) VALUES (?, 'buy', 'closed', 0.001, 1000, 10, 0.002, NULL, ?, ?, 'manual')`,
      [MINT, TEST_NOW_MS - 60_000, TEST_NOW_MS - 30_000],
    );

    expect(loadRiskPortfolio(database, TEST_NOW_MS).realizedPnlTodayUsd).toBeNull();
  });

  it('uses UTC midnight as the day boundary', () => {
    const ms = Date.UTC(2026, 0, 2, 23, 59, 59);
    expect(startOfUtcDay(ms)).toBe(Date.UTC(2026, 0, 2));
    expect(startOfUtcDay(ms + 1_000)).toBe(Date.UTC(2026, 0, 3));
    expect(DAY_MS).toBe(86_400_000);
  });
});

describe('risk argument parsing', () => {
  it('parses policy flags and JSON mode', () => {
    const parsed = parseRiskArgs([
      '--budget=100',
      '--max-per-trade=10.5',
      '--max-open-positions=2',
      '--daily-loss-limit=20',
      '--max-token-exposure=15',
      '--min-liquidity=5000',
      '--min-score=70',
      '--slippage-bps=250',
      '--fee-bps=100',
      '--min-risk-reward=1.5',
      '--max-daily-trades=4',
      '--json',
    ]);

    expect(parsed).toEqual({
      ok: true,
      args: {
        patch: {
          budgetUsd: 100,
          maxInvestmentPerTradeUsd: 10.5,
          maxOpenPositions: 2,
          dailyLossLimitUsd: 20,
          maxTokenExposureUsd: 15,
          minLiquidityUsd: 5000,
          minAiScore: 70,
          slippageBps: 250,
          feeBps: 100,
          minRiskRewardRatio: 1.5,
          maxDailyTrades: 4,
        },
        json: true,
      },
    });
  });

  it('rejects unknown, negative and out-of-range values', () => {
    expect(parseRiskArgs(['--bogus']).ok).toBe(false);
    expect(parseRiskArgs(['--budget=-1']).ok).toBe(false);
    expect(parseRiskArgs(['--max-open-positions=1.5']).ok).toBe(false);
    expect(parseRiskArgs(['--min-score=101']).ok).toBe(false);
    expect(parseRiskArgs(['--slippage-bps=10001']).ok).toBe(false);
    expect(parseRiskArgs(['--min-risk-reward=-1']).ok).toBe(false);
  });
});

describe('risk command', () => {
  it('shows an unconfigured policy and the setup hint', async () => {
    const lines: string[] = [];
    const exitCode = await runRiskCommand({
      config: testConfig(),
      argv: [],
      database: createTestDatabase(),
      clock: createFixedClock(TEST_NOW_MS),
      print: (line) => lines.push(line),
    });

    const output = lines.join('\n');
    expect(exitCode).toBe(0);
    expect(output).toContain('Policy: NOT CONFIGURED');
    expect(output).toContain('npm run risk -- --budget=100');
  });

  it('updates the policy and reports it as JSON', async () => {
    const database = createTestDatabase();
    const lines: string[] = [];

    const exitCode = await runRiskCommand({
      config: testConfig(),
      argv: ['--budget=100', '--max-per-trade=10', '--min-score=70', '--json'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print: (line) => lines.push(line),
    });

    expect(exitCode).toBe(0);
    const payload = JSON.parse(lines.join('\n')) as {
      updated: boolean;
      policy: { isConfigured: boolean; budgetUsd: number; maxInvestmentPerTradeUsd: number };
      derived: { configured: boolean; remainingBudgetUsd: number };
    };
    expect(payload.updated).toBe(true);
    expect(payload.policy.isConfigured).toBe(true);
    expect(payload.policy.budgetUsd).toBe(100);
    expect(payload.policy.maxInvestmentPerTradeUsd).toBe(10);
    expect(payload.derived.configured).toBe(true);
    expect(payload.derived.remainingBudgetUsd).toBe(100);

    const settings = getSettings(database);
    expect(settings.minAiScore).toBe(70);
    expect(settings.isConfigured).toBe(true);
  });

  it('rejects a per-trade cap larger than the budget', async () => {
    const lines: string[] = [];
    const exitCode = await runRiskCommand({
      config: testConfig(),
      argv: ['--budget=10', '--max-per-trade=50'],
      database: createTestDatabase(),
      print: (line) => lines.push(line),
    });

    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain('cannot exceed --budget');
  });

  it('prints usage and exits 1 for an invalid option', async () => {
    const lines: string[] = [];
    const exitCode = await runRiskCommand({
      config: testConfig(),
      argv: ['--bogus'],
      database: createTestDatabase(),
      print: (line) => lines.push(line),
    });

    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain('risk: unrecognized option');
    expect(lines.join('\n')).toContain('Usage: npm run risk');
  });
});
