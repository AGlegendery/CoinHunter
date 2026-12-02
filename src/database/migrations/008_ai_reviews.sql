-- ---------------------------------------------------------------------------
-- 008_ai_reviews: optional AI review records with provenance (Phase 13).
--
-- Stores bounded advisory verdicts produced for an existing `ai_analyses` row.
-- Deterministic scores in `ai_analyses` and `signals` remain unchanged; this
-- table only records what the external AI provider returned (or why it was
-- unavailable) together with full provenance.
-- ---------------------------------------------------------------------------

CREATE TABLE ai_reviews (
  id                    INTEGER PRIMARY KEY,
  analysis_id           INTEGER NOT NULL REFERENCES ai_analyses (id) ON DELETE CASCADE,
  token_mint            TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  provider              TEXT    NOT NULL CHECK (provider IN ('openai', 'anthropic', 'codex')),
  model                 TEXT    NOT NULL,
  verdict               TEXT    CHECK (verdict IS NULL OR verdict IN ('favorable', 'neutral', 'unfavorable')),
  confidence            REAL    CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  summary               TEXT    NOT NULL,
  reasons_json          TEXT    NOT NULL DEFAULT '[]',
  risks_json            TEXT    NOT NULL DEFAULT '[]',
  failure_code          TEXT,
  source                TEXT    NOT NULL,
  source_fetched_at_ms  INTEGER NOT NULL,
  source_status         TEXT    NOT NULL CHECK (source_status IN ('ok', 'degraded', 'failed', 'unknown')),
  data_quality          TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (analysis_id)
) STRICT;

CREATE INDEX idx_ai_reviews_token_time ON ai_reviews (token_mint, source_fetched_at_ms DESC);
