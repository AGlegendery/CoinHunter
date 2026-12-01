import type { Database } from '../client.js';
import type { DataQuality } from '../../core/types.js';

/**
 * Read-only inputs for the backtest/dashboard replay (Phase 10).
 *
 * These queries never write and never synthesise rows. Rows with unknown P&L or
 * degraded quality are returned so the report can count them as exclusions rather
 * than silently dropping them.
 */

export interface BacktestTradeRow {
  readonly id: number;
  readonly token_mint: string;
  readonly invested_usd: number;
  readonly realized_pnl_usd: number | null;
  readonly fees_usd: number;
  readonly slippage_usd: number;
  readonly opened_at_ms: number;
  readonly closed_at_ms: number | null;
}

export interface BacktestSignalRow {
  readonly id: number;
  readonly token_mint: string;
  readonly created_at_ms: number;
  readonly status: string;
  readonly opportunity_score: number;
  readonly rug_risk_score: number;
  readonly data_quality: DataQuality;
}

export interface BacktestQualityCount {
  readonly data_quality: DataQuality;
  readonly count: number;
}

export function listBacktestTrades(database: Database): BacktestTradeRow[] {
  return database.driver.all<BacktestTradeRow>(
    `SELECT id, token_mint, invested_usd, realized_pnl_usd, fees_usd, slippage_usd,
            opened_at_ms, closed_at_ms
       FROM trades
      WHERE status = 'closed'
      ORDER BY closed_at_ms ASC, id ASC`,
  );
}

export function listBacktestSignals(database: Database): BacktestSignalRow[] {
  return database.driver.all<BacktestSignalRow>(
    `SELECT id, token_mint, created_at_ms, status, opportunity_score,
            rug_risk_score, data_quality
       FROM signals
      ORDER BY created_at_ms ASC, id ASC`,
  );
}

export function countSnapshotsByQuality(database: Database): BacktestQualityCount[] {
  return database.driver.all<BacktestQualityCount>(
    `SELECT data_quality, COUNT(*) AS count
       FROM market_snapshots
      GROUP BY data_quality
      ORDER BY data_quality ASC`,
  );
}

/** Snapshots whose provenance is older than the caller's freshness window. */
export function countStaleSnapshots(
  database: Database,
  nowMs: number,
  maxAgeMs: number,
): number {
  return database.driver.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM market_snapshots
      WHERE source_fetched_at_ms < ? OR captured_at_ms > ?`,
    [nowMs - maxAgeMs, nowMs],
  )?.c ?? 0;
}

export function countOpenTrades(database: Database): number {
  return database.driver.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM trades WHERE status = 'open'`,
  )?.c ?? 0;
}
