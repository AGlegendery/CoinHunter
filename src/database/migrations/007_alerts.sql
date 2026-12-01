-- ---------------------------------------------------------------------------
-- 007_alerts: advisory alert delivery ledger (Phase 11).
--
-- This table only records OUTBOUND advisory messages. It is separate from
-- `trades` and `paper_trades`: an alert is never a fill, an order or a result.
-- Signal ids are re-created on every hunt run, so dedupe is keyed by token and
-- a clock-derived time bucket, not by signal id alone.
-- ---------------------------------------------------------------------------

CREATE TABLE alert_deliveries (
  id           INTEGER PRIMARY KEY,
  dedupe_key   TEXT    NOT NULL,
  token_mint   TEXT    NOT NULL,
  signal_id    INTEGER REFERENCES signals (id) ON DELETE SET NULL,
  chat_id      TEXT    NOT NULL,
  sent_at_ms   INTEGER NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN ('sent', 'failed')),
  UNIQUE (dedupe_key, chat_id, status)
) STRICT;

CREATE INDEX idx_alert_deliveries_recent ON alert_deliveries (sent_at_ms DESC);
CREATE INDEX idx_alert_deliveries_dedupe ON alert_deliveries (dedupe_key, chat_id);
