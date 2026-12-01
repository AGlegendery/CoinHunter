-- ---------------------------------------------------------------------------
-- 006_paper_trading: Phase 9 simulation records.
--
-- Paper trades live in their OWN table. `loadRiskPortfolio` reads only `trades`,
-- so a simulated fill can never become real open exposure or realized P&L.
--
-- Every fill price comes from a stored market observation with provenance and a
-- freshness check. A missing mark produces no fill, so there is no price column
-- to zero-fill. The P&L column is named `simulated_pnl_usd` on purpose: it is
-- arithmetic on a hypothetical position, never realized money.
-- ---------------------------------------------------------------------------

CREATE TABLE paper_trades (
  id                       INTEGER PRIMARY KEY,
  token_mint               TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  signal_id                INTEGER REFERENCES signals (id) ON DELETE SET NULL,
  status                   TEXT    NOT NULL CHECK (status IN ('open', 'closed')),
  invested_usd             REAL    NOT NULL CHECK (invested_usd > 0),
  entry_price_usd          REAL    NOT NULL CHECK (entry_price_usd > 0),
  exit_price_usd           REAL    CHECK (exit_price_usd IS NULL OR exit_price_usd > 0),
  simulated_pnl_usd        REAL,
  fees_usd                 REAL    NOT NULL DEFAULT 0 CHECK (fees_usd >= 0),
  opened_at_ms             INTEGER NOT NULL,
  closed_at_ms             INTEGER,
  -- Provenance of the observed mark used for the simulated entry.
  mark_at_ms               INTEGER NOT NULL,
  mark_source              TEXT    NOT NULL,
  mark_source_fetched_ms   INTEGER NOT NULL,
  mark_source_status       TEXT    NOT NULL CHECK (mark_source_status IN ('ok', 'degraded', 'failed', 'unknown')),
  data_quality             TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  -- Provenance of the observed mark used for the simulated exit, when present.
  exit_mark_at_ms          INTEGER,
  exit_mark_source         TEXT,
  simulation               TEXT    NOT NULL DEFAULT 'simulated' CHECK (simulation = 'simulated'),
  CHECK (closed_at_ms IS NULL OR closed_at_ms >= opened_at_ms),
  CHECK (status <> 'closed' OR (exit_price_usd IS NOT NULL AND simulated_pnl_usd IS NOT NULL))
) STRICT;

CREATE INDEX idx_paper_trades_token ON paper_trades (token_mint, opened_at_ms DESC);
CREATE INDEX idx_paper_trades_status ON paper_trades (status);
