import { createHash } from 'node:crypto';
import type { Database } from '../client.js';

/**
 * Write model for operator-entered trades (Phase 8).
 *
 * `trades.repository.ts` stays a pure read model for the risk engine. This module
 * is the only place that writes trade rows. It records what the operator says,
 * never verifies a signature and never places an order. An unknown realized P&L
 * is stored as NULL so the risk engine keeps blocking instead of assuming zero.
 */

export type ManualSide = 'buy' | 'sell';

export interface OpenManualTradeInput {
  readonly tokenMint: string;
  readonly side: ManualSide;
  readonly entryPriceUsd: number;
  readonly quantity: number;
  readonly investedUsd: number;
  readonly feesUsd: number;
  readonly slippageUsd: number;
  readonly openedAtMs: number;
  readonly notes: string | null;
  readonly dedupeKey: string;
}

export interface OpenTradeResult {
  readonly tradeId: number | null;
  readonly duplicate: boolean;
}

export interface CloseManualTradeInput {
  readonly tradeId: number;
  readonly exitPriceUsd: number;
  /** Null means unknown; the risk engine must block when a loss limit is enabled. */
  readonly realizedPnlUsd: number | null;
  /** Exit-side costs; added to the entry-side values already stored. */
  readonly feesUsd: number;
  readonly slippageUsd: number;
  readonly closedAtMs: number;
  readonly notes: string | null;
}

export type CloseTradeResult =
  | { readonly ok: true; readonly tradeId: number; readonly pnlKnown: boolean }
  | { readonly ok: false; readonly error: string };

export interface ManualTradeRow {
  readonly id: number;
  readonly token_mint: string;
  readonly side: ManualSide;
  readonly status: 'open' | 'closed' | 'cancelled';
  readonly entry_price_usd: number;
  readonly quantity: number;
  readonly invested_usd: number;
  readonly exit_price_usd: number | null;
  readonly fees_usd: number;
  readonly slippage_usd: number;
  readonly realized_pnl_usd: number | null;
  readonly opened_at_ms: number;
  readonly closed_at_ms: number | null;
  readonly dedupe_key: string | null;
  readonly source: string;
  readonly notes: string | null;
}

/**
 * Deterministic idempotency key for a manual open. It uses only operator-supplied
 * fields, never the clock: a repeated command must be a no-op even when it runs at a
 * different millisecond. The operator can override it with `--key` if they
 * intentionally want two otherwise identical records.
 */
export function computeManualDedupeKey(
  input: Omit<OpenManualTradeInput, 'dedupeKey' | 'openedAtMs'>,
): string {
  const canonical = JSON.stringify([
    input.tokenMint,
    input.side,
    input.entryPriceUsd,
    input.quantity,
    input.investedUsd,
    input.feesUsd,
    input.slippageUsd,
    input.notes ?? '',
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/** Records one manual open. Repeating the same dedupe key is a no-op. */
export function openManualTrade(
  database: Database,
  input: OpenManualTradeInput,
): OpenTradeResult {
  const result = database.driver.run(
    `INSERT INTO trades (
       token_mint, side, status, entry_price_usd, quantity, invested_usd,
       fees_usd, slippage_usd, opened_at_ms, notes, recorded_via, source, dedupe_key
     ) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, 'manual', 'manual', ?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
    [
      input.tokenMint,
      input.side,
      input.entryPriceUsd,
      input.quantity,
      input.investedUsd,
      input.feesUsd,
      input.slippageUsd,
      input.openedAtMs,
      input.notes,
      input.dedupeKey,
    ],
  );

  if (result.changes === 0) {
    const existing = database.driver.get<{ id: number }>(
      `SELECT id FROM trades WHERE dedupe_key = ?`,
      [input.dedupeKey],
    );
    return { tradeId: existing?.id ?? null, duplicate: true };
  }

  const tradeId = Number(result.lastInsertRowid);
  database.driver.run(
    `INSERT INTO trade_events (trade_id, at_ms, kind, price_usd, detail_json, source)
     VALUES (?, ?, 'opened', ?, ?, 'manual')`,
    [
      tradeId,
      input.openedAtMs,
      input.entryPriceUsd,
      JSON.stringify({ side: input.side, invested_usd: input.investedUsd }),
    ],
  );
  return { tradeId, duplicate: false };
}

/** Closes one open manual trade. An omitted P&L is stored as NULL, never zero. */
export function closeManualTrade(
  database: Database,
  input: CloseManualTradeInput,
): CloseTradeResult {
  const trade = getManualTrade(database, input.tradeId);
  if (trade === undefined) {
    return { ok: false, error: `Trade ${input.tradeId} was not found.` };
  }
  if (trade.status !== 'open') {
    return { ok: false, error: `Trade ${input.tradeId} is ${trade.status}, not open.` };
  }
  if (input.closedAtMs < trade.opened_at_ms) {
    return { ok: false, error: 'Close time cannot be before the trade was opened.' };
  }

  database.driver.transaction(() => {
    database.driver.run(
      `UPDATE trades
          SET status = 'closed',
              exit_price_usd = ?,
              realized_pnl_usd = ?,
              fees_usd = fees_usd + ?,
              slippage_usd = slippage_usd + ?,
              closed_at_ms = ?,
              notes = COALESCE(?, notes)
        WHERE id = ? AND status = 'open'`,
      [
        input.exitPriceUsd,
        input.realizedPnlUsd,
        input.feesUsd,
        input.slippageUsd,
        input.closedAtMs,
        input.notes,
        input.tradeId,
      ],
    );
    database.driver.run(
      `INSERT INTO trade_events (trade_id, at_ms, kind, price_usd, detail_json, source)
       VALUES (?, ?, 'closed', ?, ?, 'manual')`,
      [
        input.tradeId,
        input.closedAtMs,
        input.exitPriceUsd,
        JSON.stringify({ realized_pnl_usd: input.realizedPnlUsd }),
      ],
    );
  });

  return { ok: true, tradeId: input.tradeId, pnlKnown: input.realizedPnlUsd !== null };
}

export function getManualTrade(database: Database, id: number): ManualTradeRow | undefined {
  return database.driver.get<ManualTradeRow>(
    `SELECT id, token_mint, side, status, entry_price_usd, quantity, invested_usd,
            exit_price_usd, fees_usd, slippage_usd, realized_pnl_usd,
            opened_at_ms, closed_at_ms, dedupe_key, source, notes
       FROM trades WHERE id = ?`,
    [id],
  );
}

export function listManualTrades(database: Database, limit = 20): ManualTradeRow[] {
  return database.driver.all<ManualTradeRow>(
    `SELECT id, token_mint, side, status, entry_price_usd, quantity, invested_usd,
            exit_price_usd, fees_usd, slippage_usd, realized_pnl_usd,
            opened_at_ms, closed_at_ms, dedupe_key, source, notes
       FROM trades
      ORDER BY opened_at_ms DESC, id DESC
      LIMIT ?`,
    [limit],
  );
}
