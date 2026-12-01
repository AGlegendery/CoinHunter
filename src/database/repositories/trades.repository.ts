import { DAY_MS, startOfUtcDay } from '../../core/clock.js';
import type { Database } from '../client.js';

/**
 * Read model for pre-trade risk checks.
 *
 * Trades are recorded manually (Phase 8); this module only reads them. A
 * closed trade whose realized P&L is missing makes today's loss unknown, so
 * the snapshot returns `null` instead of pretending the loss was zero.
 */

export interface OpenPositionRow {
  readonly token_mint: string;
  readonly invested_usd: number;
}

export interface RiskPortfolioSnapshot {
  readonly openPositions: readonly OpenPositionRow[];
  readonly openPositionCount: number;
  readonly openExposureUsd: number;
  /** Null when a closed trade today has no realized P&L recorded. */
  readonly realizedPnlTodayUsd: number | null;
  readonly tradesOpenedToday: number;
}

export function listOpenPositions(database: Database): OpenPositionRow[] {
  return database.driver.all<OpenPositionRow>(
    `SELECT token_mint, SUM(invested_usd) AS invested_usd
       FROM trades
      WHERE status = 'open'
      GROUP BY token_mint
      ORDER BY token_mint ASC`,
  );
}

export function loadRiskPortfolio(database: Database, nowMs: number): RiskPortfolioSnapshot {
  const dayStart = startOfUtcDay(nowMs);
  const dayEnd = dayStart + DAY_MS;

  const openPositions = listOpenPositions(database);
  const openExposureUsd = openPositions.reduce((sum, position) => sum + position.invested_usd, 0);

  const openCount =
    database.driver.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM trades WHERE status = 'open'`,
    )?.count ?? 0;

  const pnl = database.driver.get<{ pnl: number | null; unknown: number }>(
    `SELECT
       COALESCE(SUM(realized_pnl_usd), 0) AS pnl,
       COALESCE(SUM(CASE WHEN realized_pnl_usd IS NULL THEN 1 ELSE 0 END), 0) AS unknown
     FROM trades
     WHERE status = 'closed'
       AND closed_at_ms >= ?
       AND closed_at_ms < ?`,
    [dayStart, dayEnd],
  );

  const tradesOpenedToday =
    database.driver.get<{ count: number }>(
      `SELECT COUNT(*) AS count
         FROM trades
        WHERE opened_at_ms >= ?
          AND opened_at_ms < ?`,
      [dayStart, dayEnd],
    )?.count ?? 0;

  return {
    openPositions,
    openPositionCount: openCount,
    openExposureUsd,
    realizedPnlTodayUsd: (pnl?.unknown ?? 0) > 0 ? null : (pnl?.pnl ?? 0),
    tradesOpenedToday,
  };
}
