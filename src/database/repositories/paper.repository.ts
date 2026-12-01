import type { Database } from '../client.js';
import type { FreshMarketMark } from './snapshots.repository.js';

/**
 * Write model for paper-trading simulations (Phase 9).
 *
 * These rows are deliberately NOT in `trades`: the risk read model only queries
 * `trades`, so a simulated fill can never become real open exposure or realized
 * P&L. Every price is an observed mark with provenance; there is no estimate path.
 */

export interface PaperSignalRow {
  readonly id: number;
  readonly token_mint: string;
  readonly status: string;
  readonly suggested_investment_usd: number | null;
  readonly entry_price_usd: number | null;
  readonly stop_loss_usd: number | null;
  readonly target1_usd: number | null;
  readonly created_at_ms: number;
}

/** A simulation may only replay a proposal that was already risk-approved. */
export function findPaperSignal(
  database: Database,
  tokenMint: string,
  signalId: number | null,
): PaperSignalRow | undefined {
  if (signalId !== null) {
    return database.driver.get<PaperSignalRow>(
      `SELECT id, token_mint, status, suggested_investment_usd, entry_price_usd,
              stop_loss_usd, target1_usd, created_at_ms
         FROM signals
        WHERE id = ? AND token_mint = ? AND status = 'proposed'
          AND suggested_investment_usd IS NOT NULL`,
      [signalId, tokenMint],
    );
  }
  return database.driver.get<PaperSignalRow>(
    `SELECT id, token_mint, status, suggested_investment_usd, entry_price_usd,
            stop_loss_usd, target1_usd, created_at_ms
       FROM signals
      WHERE token_mint = ? AND status = 'proposed'
        AND suggested_investment_usd IS NOT NULL
      ORDER BY created_at_ms DESC, id DESC
      LIMIT 1`,
    [tokenMint],
  );
}

export interface OpenPaperInput {
  readonly tokenMint: string;
  readonly signalId: number | null;
  readonly investedUsd: number;
  readonly entryPriceUsd: number;
  readonly openedAtMs: number;
  readonly mark: FreshMarketMark;
}

export function insertPaperTrade(database: Database, input: OpenPaperInput): number {
  const result = database.driver.run(
    `INSERT INTO paper_trades (
       token_mint, signal_id, status, invested_usd, entry_price_usd, opened_at_ms,
       mark_at_ms, mark_source, mark_source_fetched_ms, mark_source_status,
       data_quality, simulation
     ) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, 'simulated')`,
    [
      input.tokenMint,
      input.signalId,
      input.investedUsd,
      input.entryPriceUsd,
      input.openedAtMs,
      input.mark.capturedAtMs,
      input.mark.source,
      input.mark.sourceFetchedAtMs,
      input.mark.sourceStatus,
      input.mark.dataQuality,
    ],
  );
  return Number(result.lastInsertRowid);
}

export interface PaperTradeRow {
  readonly id: number;
  readonly token_mint: string;
  readonly signal_id: number | null;
  readonly status: 'open' | 'closed';
  readonly invested_usd: number;
  readonly entry_price_usd: number;
  readonly exit_price_usd: number | null;
  readonly simulated_pnl_usd: number | null;
  readonly fees_usd: number;
  readonly opened_at_ms: number;
  readonly closed_at_ms: number | null;
  readonly mark_at_ms: number;
  readonly mark_source: string;
  readonly exit_mark_source: string | null;
  readonly simulation: 'simulated';
}

const PAPER_COLUMNS = `id, token_mint, signal_id, status, invested_usd, entry_price_usd,
  exit_price_usd, simulated_pnl_usd, fees_usd, opened_at_ms, closed_at_ms,
  mark_at_ms, mark_source, exit_mark_source, simulation`;

export function getPaperTrade(database: Database, id: number): PaperTradeRow | undefined {
  return database.driver.get<PaperTradeRow>(
    `SELECT ${PAPER_COLUMNS} FROM paper_trades WHERE id = ?`,
    [id],
  );
}

export function listPaperTrades(database: Database, limit = 20): PaperTradeRow[] {
  return database.driver.all<PaperTradeRow>(
    `SELECT ${PAPER_COLUMNS} FROM paper_trades
      ORDER BY opened_at_ms DESC, id DESC
      LIMIT ?`,
    [limit],
  );
}

export interface ClosePaperInput {
  readonly id: number;
  readonly exitPriceUsd: number;
  readonly simulatedPnlUsd: number;
  readonly feesUsd: number;
  readonly closedAtMs: number;
  readonly exitMark: FreshMarketMark;
}

export function closePaperTrade(database: Database, input: ClosePaperInput): boolean {
  const result = database.driver.run(
    `UPDATE paper_trades
        SET status = 'closed',
            exit_price_usd = ?,
            simulated_pnl_usd = ?,
            fees_usd = fees_usd + ?,
            closed_at_ms = ?,
            exit_mark_at_ms = ?,
            exit_mark_source = ?
      WHERE id = ? AND status = 'open'`,
    [
      input.exitPriceUsd,
      input.simulatedPnlUsd,
      input.feesUsd,
      input.closedAtMs,
      input.exitMark.capturedAtMs,
      input.exitMark.source,
      input.id,
    ],
  );
  return result.changes > 0;
}
