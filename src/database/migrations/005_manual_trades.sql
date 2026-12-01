-- ---------------------------------------------------------------------------
-- 005_manual_trades: Phase 8 operator-entered trade records.
--
-- `trades` already exists with `recorded_via = 'manual'` and a nullable
-- `realized_pnl_usd`. Two things are missing for safe manual recording:
--
--   * dedupe_key - a deterministic operator/idempotency key. Re-running the same
--     open command must not double-count exposure. `tx_signature` is NOT reused
--     for this: a signature is never treated as proof of a trade.
--   * source      - explicit provenance for operator-entered rows ('manual').
--
-- `realized_pnl_usd` stays nullable on purpose: an unknown close result must
-- block the daily-loss path, never become zero.
--
-- SQLite cannot add a UNIQUE column with ALTER TABLE, so uniqueness is enforced
-- by a dedicated index (NULL dedupe keys remain allowed for legacy rows).
-- ---------------------------------------------------------------------------

ALTER TABLE trades ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX idx_trades_dedupe_key ON trades (dedupe_key);

ALTER TABLE trades ADD COLUMN source TEXT NOT NULL DEFAULT 'manual' CHECK (source = 'manual');
