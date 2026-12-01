import type { AppConfig } from '../config/index.js';
import { systemClock, type Clock } from '../core/clock.js';
import type { Database } from '../database/client.js';
import {
  getSettings,
  updateSettings,
  type SettingsPatch,
  type UserSettings,
} from '../database/repositories/settings.repository.js';
import {
  loadRiskPortfolio,
  type RiskPortfolioSnapshot,
} from '../database/repositories/trades.repository.js';
import { openCliDatabase } from './database.js';
import { formatUsd } from './format.js';

/**
 * `risk` command: inspect and update the operator's pre-trade risk policy.
 *
 * No network. No trade is recorded or executed here; this only sets the limits
 * that `recommend` will enforce.
 */

export const RISK_USAGE = `Usage: npm run risk -- [options]

  --json                     Print one JSON object

Policy updates (USD unless noted):
  --budget=USD               Total trading budget
  --max-per-trade=USD        Maximum investment for one trade
  --max-open-positions=N     Maximum simultaneous open trades
  --daily-loss-limit=USD     Stop opening trades after this UTC-day loss (0 = off)
  --max-token-exposure=USD   Maximum open exposure per token (0 = per-trade cap)
  --min-liquidity=USD        Minimum market liquidity for a recommendation
  --min-score=N              Minimum opportunity score, 0..100
  --slippage-bps=N           Assumed slippage per side, 0..10000
  --fee-bps=N                Assumed fee per side, 0..10000
  --min-risk-reward=R        Minimum reward/risk ratio, e.g. 1.5
  --max-daily-trades=N       Maximum trades opened per UTC day (0 = off)

Setting a positive budget and per-trade cap marks the policy configured.
`;

export type RiskSettingsPatch = Omit<SettingsPatch, 'isConfigured'>;

export interface RiskArgs {
  readonly patch: RiskSettingsPatch;
  readonly json: boolean;
}

export type ParseRiskArgsResult =
  | { readonly ok: true; readonly args: RiskArgs }
  | { readonly ok: false; readonly error: string };

const MONEY_FLAGS = {
  '--budget': 'budgetUsd',
  '--max-per-trade': 'maxInvestmentPerTradeUsd',
  '--daily-loss-limit': 'dailyLossLimitUsd',
  '--max-token-exposure': 'maxTokenExposureUsd',
  '--min-liquidity': 'minLiquidityUsd',
} as const;

const INTEGER_FLAGS = {
  '--max-open-positions': { key: 'maxOpenPositions', min: 0, max: 10_000 },
  '--min-score': { key: 'minAiScore', min: 0, max: 100 },
  '--slippage-bps': { key: 'slippageBps', min: 0, max: 10_000 },
  '--fee-bps': { key: 'feeBps', min: 0, max: 10_000 },
  '--max-daily-trades': { key: 'maxDailyTrades', min: 0, max: 10_000 },
} as const;

export function parseRiskArgs(argv: readonly string[]): ParseRiskArgsResult {
  const patch: Record<string, number> = {};
  let json = false;

  for (const raw of argv) {
    if (raw === '--json') {
      json = true;
      continue;
    }

    const match = /^(--[a-z-]+)=(.*)$/.exec(raw);
    if (!match) {
      return { ok: false, error: `unrecognized option "${raw}"` };
    }

    const flag = match[1];
    const value = match[2];
    if (flag === undefined || value === undefined) {
      return { ok: false, error: `invalid option "${raw}"` };
    }

    if (flag in MONEY_FLAGS) {
      const key = MONEY_FLAGS[flag as keyof typeof MONEY_FLAGS];
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000_000) {
        return { ok: false, error: `${flag} must be a non-negative USD amount` };
      }
      patch[key] = parsed;
      continue;
    }

    if (flag === '--min-risk-reward') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        return { ok: false, error: '--min-risk-reward must be between 0 and 100' };
      }
      patch['minRiskRewardRatio'] = parsed;
      continue;
    }

    if (flag in INTEGER_FLAGS) {
      const spec = INTEGER_FLAGS[flag as keyof typeof INTEGER_FLAGS];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < spec.min || parsed > spec.max) {
        return {
          ok: false,
          error: `${flag} must be an integer between ${spec.min} and ${spec.max}`,
        };
      }
      patch[spec.key] = parsed;
      continue;
    }

    return { ok: false, error: `unrecognized option "${flag}"` };
  }

  return { ok: true, args: { patch: patch as RiskSettingsPatch, json } };
}

export interface RiskCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly clock?: Clock;
  readonly print?: (line: string) => void;
}

export async function runRiskCommand(options: RiskCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));

  if (options.argv.includes('--help') || options.argv.includes('-h')) {
    print(RISK_USAGE);
    return 0;
  }

  const parsed = parseRiskArgs(options.argv);
  if (!parsed.ok) {
    print(`risk: ${parsed.error}`);
    print('');
    print(RISK_USAGE);
    return 1;
  }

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

  try {
    const nowMs = (options.clock ?? systemClock).nowMs();
    const args = parsed.args;
    const hasPatch = Object.keys(args.patch).length > 0;

    let settings = getSettings(database);
    if (hasPatch) {
      const merged = { ...settings, ...args.patch };
      if (
        merged.budgetUsd > 0 &&
        merged.maxInvestmentPerTradeUsd > merged.budgetUsd
      ) {
        print(
          `risk: --max-per-trade (${formatUsd(merged.maxInvestmentPerTradeUsd)}) ` +
            `cannot exceed --budget (${formatUsd(merged.budgetUsd)})`,
        );
        return 1;
      }
      if (
        merged.budgetUsd > 0 &&
        merged.maxInvestmentPerTradeUsd <= 0
      ) {
        print('risk: --max-per-trade must be positive when a budget is set');
        return 1;
      }

      const isConfigured =
        merged.budgetUsd > 0 &&
        merged.maxInvestmentPerTradeUsd > 0 &&
        merged.maxInvestmentPerTradeUsd <= merged.budgetUsd;

      settings = updateSettings(
        database,
        { ...args.patch, isConfigured },
        nowMs,
      );
    }

    const portfolio = loadRiskPortfolio(database, nowMs);

    if (args.json) {
      print(
        JSON.stringify(
          {
            updated: hasPatch,
            policy: settings,
            portfolio,
            derived: derive(settings, portfolio),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (hasPatch) print('Risk policy updated.');
    print(formatPolicy(settings, portfolio));
    return 0;
  } catch (error) {
    print(`risk failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}

function derive(
  settings: UserSettings,
  portfolio: RiskPortfolioSnapshot,
): Record<string, unknown> {
  const roundTripCostPct = (2 * (settings.slippageBps + settings.feeBps)) / 100;
  const remainingBudgetUsd = Math.max(0, settings.budgetUsd - portfolio.openExposureUsd);

  let dailyLossRemainingUsd: number | null = null;
  if (settings.dailyLossLimitUsd > 0) {
    dailyLossRemainingUsd =
      portfolio.realizedPnlTodayUsd === null
        ? null
        : Math.max(
            0,
            settings.dailyLossLimitUsd - Math.max(0, -portfolio.realizedPnlTodayUsd),
          );
  }

  return {
    configured: settings.isConfigured,
    remainingBudgetUsd,
    roundTripCostPct,
    dailyLossRemainingUsd,
  };
}

function formatPolicy(
  settings: UserSettings,
  portfolio: RiskPortfolioSnapshot,
): string {
  const derived = derive(settings, portfolio) as {
    remainingBudgetUsd: number;
    roundTripCostPct: number;
    dailyLossRemainingUsd: number | null;
  };

  const lines = [
    'Pump AI Hunter - risk policy (analysis only, no trading)',
    '',
    settings.isConfigured
      ? 'Policy: CONFIGURED'
      : 'Policy: NOT CONFIGURED - recommendations will not be sized.',
    `  budget=${formatUsd(settings.budgetUsd)}  ` +
      `maxTrade=${formatUsd(settings.maxInvestmentPerTradeUsd)}  ` +
      `maxOpen=${settings.maxOpenPositions}  ` +
      `maxDailyTrades=${settings.maxDailyTrades === 0 ? 'none' : settings.maxDailyTrades}`,
    `  dailyLossLimit=${formatUsd(settings.dailyLossLimitUsd)}  ` +
      `maxTokenExposure=${formatUsd(settings.maxTokenExposureUsd)}`,
    `  minLiquidity=${formatUsd(settings.minLiquidityUsd)}  ` +
      `minScore=${settings.minAiScore}  ` +
      `minR:R=${settings.minRiskRewardRatio.toFixed(2)}`,
    `  slippage=${settings.slippageBps}bps  fees=${settings.feeBps}bps  ` +
      `roundTripCost=${derived.roundTripCostPct.toFixed(2)}%`,
    '',
    'Portfolio (UTC day):',
    `  openPositions=${portfolio.openPositionCount}  ` +
      `openExposure=${formatUsd(portfolio.openExposureUsd)}  ` +
      `remainingBudget=${formatUsd(derived.remainingBudgetUsd)}`,
    `  realizedPnlToday=${
      portfolio.realizedPnlTodayUsd === null
        ? 'unknown (a closed trade is missing realized P&L)'
        : formatUsd(portfolio.realizedPnlTodayUsd)
    }  tradesOpenedToday=${portfolio.tradesOpenedToday}`,
    `  dailyLossRemaining=${
      settings.dailyLossLimitUsd === 0
        ? 'none (no daily loss limit)'
        : derived.dailyLossRemainingUsd === null
          ? 'unknown'
          : formatUsd(derived.dailyLossRemainingUsd)
    }`,
    '',
    'Set or change limits:',
    '  npm run risk -- --budget=100 --max-per-trade=10 --max-open-positions=2',
  ];

  if (!settings.isConfigured) {
    lines.push(
      '  A positive budget and per-trade cap are required before a size is suggested.',
    );
  }

  return lines.join('\n');
}
