-- ---------------------------------------------------------------------------
-- 001_init: core tables (11)
--
-- Conventions used across the schema:
--   * every row that carries external data stores its provenance:
--     source, source_fetched_at_ms, source_status, data_quality
--   * scores are heuristic ranks in [0,100], never probabilities of profit
--   * money is USD; SOL amounts are only derived at read time from a fresh price
-- ---------------------------------------------------------------------------

CREATE TABLE tokens (
  mint                 TEXT PRIMARY KEY,
  name                 TEXT,
  symbol               TEXT,
  creator_wallet       TEXT,
  created_at_ms        INTEGER,
  first_seen_at_ms     INTEGER NOT NULL,
  is_graduated         INTEGER NOT NULL DEFAULT 0 CHECK (is_graduated IN (0, 1)),
  migrated_to_pumpswap INTEGER NOT NULL DEFAULT 0 CHECK (migrated_to_pumpswap IN (0, 1)),
  source               TEXT    NOT NULL,
  source_fetched_at_ms INTEGER NOT NULL,
  source_status        TEXT    NOT NULL CHECK (source_status IN ('ok', 'degraded', 'failed', 'unknown')),
  data_quality         TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  raw_json             TEXT
) STRICT;

CREATE INDEX idx_tokens_created_at ON tokens (created_at_ms DESC);
CREATE INDEX idx_tokens_creator ON tokens (creator_wallet);

CREATE TABLE market_snapshots (
  id                   INTEGER PRIMARY KEY,
  token_mint           TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  captured_at_ms       INTEGER NOT NULL,
  price_usd            REAL,
  market_cap_usd       REAL,
  liquidity_usd        REAL,
  volume_24h_usd       REAL,
  buys                 INTEGER CHECK (buys IS NULL OR buys >= 0),
  sells                INTEGER CHECK (sells IS NULL OR sells >= 0),
  unique_buyers        INTEGER CHECK (unique_buyers IS NULL OR unique_buyers >= 0),
  holder_count         INTEGER CHECK (holder_count IS NULL OR holder_count >= 0),
  top10_holder_pct     REAL CHECK (top10_holder_pct IS NULL OR top10_holder_pct BETWEEN 0 AND 100),
  source               TEXT    NOT NULL,
  source_fetched_at_ms INTEGER NOT NULL,
  source_status        TEXT    NOT NULL CHECK (source_status IN ('ok', 'degraded', 'failed', 'unknown')),
  data_quality         TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (token_mint, captured_at_ms, source)
) STRICT;

CREATE INDEX idx_market_snapshots_token_time ON market_snapshots (token_mint, captured_at_ms DESC);

CREATE TABLE social_mentions (
  id                   INTEGER PRIMARY KEY,
  token_mint           TEXT REFERENCES tokens (mint) ON DELETE SET NULL,
  source               TEXT    NOT NULL,
  external_id          TEXT    NOT NULL,
  author_id            TEXT,
  author_handle        TEXT,
  posted_at_ms         INTEGER NOT NULL,
  text_hash            TEXT,
  sentiment            REAL CHECK (sentiment IS NULL OR sentiment BETWEEN -1 AND 1),
  is_probable_bot      INTEGER CHECK (is_probable_bot IS NULL OR is_probable_bot IN (0, 1)),
  url                  TEXT,
  source_fetched_at_ms INTEGER NOT NULL,
  source_status        TEXT    NOT NULL CHECK (source_status IN ('ok', 'degraded', 'failed', 'unknown')),
  data_quality         TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (source, external_id)
) STRICT;

CREATE INDEX idx_social_mentions_token ON social_mentions (token_mint, posted_at_ms DESC);

CREATE TABLE social_trends (
  id                       INTEGER PRIMARY KEY,
  term                     TEXT    NOT NULL,
  source                   TEXT    NOT NULL,
  window_start_ms          INTEGER NOT NULL,
  window_end_ms            INTEGER NOT NULL,
  mention_count            INTEGER NOT NULL CHECK (mention_count >= 0),
  independent_author_count INTEGER CHECK (independent_author_count IS NULL OR independent_author_count >= 0),
  growth_rate              REAL,
  bot_ratio                REAL CHECK (bot_ratio IS NULL OR bot_ratio BETWEEN 0 AND 1),
  sentiment                REAL CHECK (sentiment IS NULL OR sentiment BETWEEN -1 AND 1),
  source_fetched_at_ms     INTEGER NOT NULL,
  source_status            TEXT    NOT NULL CHECK (source_status IN ('ok', 'degraded', 'failed', 'unknown')),
  data_quality             TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (term, source, window_start_ms, window_end_ms),
  CHECK (window_end_ms > window_start_ms)
) STRICT;

CREATE TABLE ai_analyses (
  id                      INTEGER PRIMARY KEY,
  token_mint              TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  created_at_ms           INTEGER NOT NULL,
  algorithm_version       TEXT    NOT NULL,
  status                  TEXT    NOT NULL CHECK (status IN ('complete', 'insufficient_data')),
  -- Heuristic rank in [0,100]. Not a probability, not a forecast of profit.
  opportunity_score       INTEGER CHECK (opportunity_score IS NULL OR opportunity_score BETWEEN 0 AND 100),
  -- Heuristic risk rank in [0,100]; higher means more rug-type risk.
  rug_risk_score          INTEGER CHECK (rug_risk_score IS NULL OR rug_risk_score BETWEEN 0 AND 100),
  confidence              REAL CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  data_quality            TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  reasons_positive_json   TEXT    NOT NULL DEFAULT '[]',
  reasons_negative_json   TEXT    NOT NULL DEFAULT '[]',
  hard_block_reasons_json TEXT    NOT NULL DEFAULT '[]',
  score_config_version    TEXT,
  CHECK (
    (status = 'complete'
      AND opportunity_score IS NOT NULL
      AND rug_risk_score IS NOT NULL
      AND confidence IS NOT NULL)
    OR
    (status = 'insufficient_data'
      AND opportunity_score IS NULL
      AND rug_risk_score IS NULL)
  )
) STRICT;

CREATE INDEX idx_ai_analyses_token_time ON ai_analyses (token_mint, created_at_ms DESC);

CREATE TABLE signals (
  id                        INTEGER PRIMARY KEY,
  token_mint                TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  analysis_id               INTEGER NOT NULL REFERENCES ai_analyses (id) ON DELETE CASCADE,
  created_at_ms             INTEGER NOT NULL,
  status                    TEXT    NOT NULL CHECK (status IN ('rejected', 'watchlist', 'proposed', 'accepted', 'expired')),
  opportunity_score         INTEGER NOT NULL CHECK (opportunity_score BETWEEN 0 AND 100),
  rug_risk_score            INTEGER NOT NULL CHECK (rug_risk_score BETWEEN 0 AND 100),
  entry_price_usd           REAL CHECK (entry_price_usd IS NULL OR entry_price_usd > 0),
  invalidated_below_usd     REAL CHECK (invalidated_below_usd IS NULL OR invalidated_below_usd > 0),
  stop_loss_usd             REAL CHECK (stop_loss_usd IS NULL OR stop_loss_usd > 0),
  target1_usd               REAL CHECK (target1_usd IS NULL OR target1_usd > 0),
  target2_usd               REAL CHECK (target2_usd IS NULL OR target2_usd > 0),
  target3_usd               REAL CHECK (target3_usd IS NULL OR target3_usd > 0),
  suggested_investment_usd  REAL CHECK (suggested_investment_usd IS NULL OR suggested_investment_usd >= 0),
  review_at_ms              INTEGER,
  data_quality              TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  reasons_json              TEXT    NOT NULL DEFAULT '[]',
  risks_json                TEXT    NOT NULL DEFAULT '[]',
  dedupe_key                TEXT    UNIQUE,
  UNIQUE (analysis_id)
) STRICT;

CREATE INDEX idx_signals_token_time ON signals (token_mint, created_at_ms DESC);
CREATE INDEX idx_signals_status ON signals (status, created_at_ms DESC);

CREATE TABLE user_settings (
  id                            INTEGER PRIMARY KEY CHECK (id = 1),
  is_configured                 INTEGER NOT NULL DEFAULT 0 CHECK (is_configured IN (0, 1)),
  budget_usd                    REAL    NOT NULL DEFAULT 0 CHECK (budget_usd >= 0),
  max_investment_per_trade_usd  REAL    NOT NULL DEFAULT 0 CHECK (max_investment_per_trade_usd >= 0),
  max_open_positions            INTEGER NOT NULL DEFAULT 2 CHECK (max_open_positions >= 0),
  daily_loss_limit_usd          REAL    NOT NULL DEFAULT 0 CHECK (daily_loss_limit_usd >= 0),
  max_token_exposure_usd        REAL    NOT NULL DEFAULT 0 CHECK (max_token_exposure_usd >= 0),
  min_liquidity_usd             REAL    NOT NULL DEFAULT 5000 CHECK (min_liquidity_usd >= 0),
  min_ai_score                  INTEGER NOT NULL DEFAULT 75 CHECK (min_ai_score BETWEEN 0 AND 100),
  slippage_bps                  INTEGER NOT NULL DEFAULT 300 CHECK (slippage_bps BETWEEN 0 AND 10000),
  fee_bps                       INTEGER NOT NULL DEFAULT 100 CHECK (fee_bps BETWEEN 0 AND 10000),
  updated_at_ms                 INTEGER NOT NULL,
  CHECK (max_investment_per_trade_usd <= budget_usd OR budget_usd = 0)
) STRICT;

INSERT INTO user_settings (id, updated_at_ms) VALUES (1, 0);

CREATE TABLE trades (
  id               INTEGER PRIMARY KEY,
  token_mint       TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  side             TEXT    NOT NULL CHECK (side IN ('buy', 'sell')),
  status           TEXT    NOT NULL CHECK (status IN ('open', 'closed', 'cancelled')),
  entry_price_usd  REAL    NOT NULL CHECK (entry_price_usd > 0),
  quantity         REAL    NOT NULL CHECK (quantity > 0),
  invested_usd     REAL    NOT NULL CHECK (invested_usd >= 0),
  exit_price_usd   REAL CHECK (exit_price_usd IS NULL OR exit_price_usd > 0),
  fees_usd         REAL    NOT NULL DEFAULT 0 CHECK (fees_usd >= 0),
  slippage_usd     REAL    NOT NULL DEFAULT 0 CHECK (slippage_usd >= 0),
  realized_pnl_usd REAL,
  tx_signature     TEXT    UNIQUE,
  opened_at_ms     INTEGER NOT NULL,
  closed_at_ms     INTEGER,
  notes            TEXT,
  recorded_via     TEXT    NOT NULL DEFAULT 'manual' CHECK (recorded_via = 'manual'),
  CHECK (closed_at_ms IS NULL OR closed_at_ms >= opened_at_ms),
  CHECK (status <> 'closed' OR exit_price_usd IS NOT NULL)
) STRICT;

CREATE INDEX idx_trades_token ON trades (token_mint, opened_at_ms DESC);
CREATE INDEX idx_trades_status ON trades (status);

CREATE TABLE trade_events (
  id         INTEGER PRIMARY KEY,
  trade_id   INTEGER NOT NULL REFERENCES trades (id) ON DELETE CASCADE,
  at_ms      INTEGER NOT NULL,
  kind       TEXT    NOT NULL CHECK (kind IN ('opened', 'stop_loss_near', 'target_hit', 'risk_alert', 'note', 'closed')),
  price_usd  REAL CHECK (price_usd IS NULL OR price_usd > 0),
  detail_json TEXT   NOT NULL DEFAULT '{}',
  source     TEXT    NOT NULL
) STRICT;

CREATE INDEX idx_trade_events_trade ON trade_events (trade_id, at_ms);

CREATE TABLE watchlist (
  token_mint    TEXT PRIMARY KEY REFERENCES tokens (mint) ON DELETE CASCADE,
  added_at_ms   INTEGER NOT NULL,
  reason        TEXT,
  analysis_id   INTEGER REFERENCES ai_analyses (id) ON DELETE SET NULL,
  expires_at_ms INTEGER
) STRICT;

CREATE TABLE system_logs (
  id           INTEGER PRIMARY KEY,
  at_ms        INTEGER NOT NULL,
  level        TEXT    NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error', 'fatal')),
  component    TEXT    NOT NULL,
  event        TEXT    NOT NULL,
  token_mint   TEXT,
  detail_json  TEXT    NOT NULL DEFAULT '{}'
) STRICT;

CREATE INDEX idx_system_logs_time ON system_logs (at_ms DESC);
