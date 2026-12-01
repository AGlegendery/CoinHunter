import type { Database } from '../client.js';

export interface UserSettings {
  readonly id: number;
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
  readonly updatedAtMs: number;
}

interface UserSettingsRow {
  id: number;
  is_configured: number;
  budget_usd: number;
  max_investment_per_trade_usd: number;
  max_open_positions: number;
  daily_loss_limit_usd: number;
  max_token_exposure_usd: number;
  min_liquidity_usd: number;
  min_ai_score: number;
  slippage_bps: number;
  fee_bps: number;
  min_risk_reward_ratio: number;
  max_daily_trades: number;
  updated_at_ms: number;
}

/** Allowed patch keys. Column names are whitelisted; values are always bound. */
const PATCHABLE = {
  budgetUsd: 'budget_usd',
  maxInvestmentPerTradeUsd: 'max_investment_per_trade_usd',
  maxOpenPositions: 'max_open_positions',
  dailyLossLimitUsd: 'daily_loss_limit_usd',
  maxTokenExposureUsd: 'max_token_exposure_usd',
  minLiquidityUsd: 'min_liquidity_usd',
  minAiScore: 'min_ai_score',
  slippageBps: 'slippage_bps',
  feeBps: 'fee_bps',
  minRiskRewardRatio: 'min_risk_reward_ratio',
  maxDailyTrades: 'max_daily_trades',
  isConfigured: 'is_configured',
} as const;

export type SettingsPatch = Partial<Pick<UserSettings, keyof typeof PATCHABLE>>;

function toSettings(row: UserSettingsRow): UserSettings {
  return {
    id: row.id,
    isConfigured: row.is_configured === 1,
    budgetUsd: row.budget_usd,
    maxInvestmentPerTradeUsd: row.max_investment_per_trade_usd,
    maxOpenPositions: row.max_open_positions,
    dailyLossLimitUsd: row.daily_loss_limit_usd,
    maxTokenExposureUsd: row.max_token_exposure_usd,
    minLiquidityUsd: row.min_liquidity_usd,
    minAiScore: row.min_ai_score,
    slippageBps: row.slippage_bps,
    feeBps: row.fee_bps,
    minRiskRewardRatio: row.min_risk_reward_ratio,
    maxDailyTrades: row.max_daily_trades,
    updatedAtMs: row.updated_at_ms,
  };
}

export function getSettings(database: Database): UserSettings {
  const row = database.driver.get<UserSettingsRow>('SELECT * FROM user_settings WHERE id = 1');
  if (!row) throw new Error('user_settings row is missing; run migrations');
  return toSettings(row);
}

/**
 * USD-first updates. There is intentionally no SOL column: SOL values are
 * derived at read time from a price snapshot that must pass a freshness check.
 */
export function updateSettings(database: Database, patch: SettingsPatch, nowMs: number): UserSettings {
  const assignments: string[] = [];
  const values: (string | number)[] = [];

  for (const [key, column] of Object.entries(PATCHABLE) as [keyof typeof PATCHABLE, string][]) {
    const value = patch[key];
    if (value === undefined) continue;
    assignments.push(`${column} = ?`);
    values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
  }

  if (assignments.length === 0) return getSettings(database);

  assignments.push('updated_at_ms = ?');
  values.push(nowMs);

  database.driver.run(`UPDATE user_settings SET ${assignments.join(', ')} WHERE id = 1`, values);
  return getSettings(database);
}
