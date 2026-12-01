-- ---------------------------------------------------------------------------
-- 004_risk: Phase 5 operator risk policy.
--
-- The original user_settings columns already cover budget, per-trade cap,
-- open-position cap, daily loss limit, token exposure, liquidity and score
-- floors, slippage and fees. This migration adds the two remaining policy
-- values used by the risk engine:
--
--   * min_risk_reward_ratio - reward-at-target1 / risk-at-stop floor
--   * max_daily_trades      - 0 means no daily trade-count limit
--
-- These are operator policy, not research thresholds. They live in the
-- database so the engine can fail closed when they are not configured.
-- ---------------------------------------------------------------------------

ALTER TABLE user_settings ADD COLUMN min_risk_reward_ratio REAL NOT NULL DEFAULT 1.5
  CHECK (min_risk_reward_ratio >= 0);

ALTER TABLE user_settings ADD COLUMN max_daily_trades INTEGER NOT NULL DEFAULT 0
  CHECK (max_daily_trades >= 0);

-- Risk snapshots read open exposure and today's realized P&L frequently.
CREATE INDEX idx_trades_open_token ON trades (token_mint) WHERE status = 'open';
CREATE INDEX idx_trades_opened_at ON trades (opened_at_ms DESC);
CREATE INDEX idx_trades_closed_at ON trades (closed_at_ms DESC);
