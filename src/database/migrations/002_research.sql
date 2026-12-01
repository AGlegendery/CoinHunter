-- ---------------------------------------------------------------------------
-- 002_research: creator history, early-wallet behaviour, curve and pool
-- snapshots, raw feature vectors, score configuration (8 tables + 1 view).
--
-- Research reference: docs/RESEARCH-EARLY-SIGNALS.md
--
-- Hard rule encoded here: curve_snapshots only accepts real observations that
-- fall inside their own observation window. Estimated or reconstructed values
-- are rejected by the database, not merely by convention.
-- ---------------------------------------------------------------------------

CREATE TABLE creators (
  wallet_address      TEXT PRIMARY KEY,
  first_seen_at_ms    INTEGER NOT NULL,
  last_seen_at_ms     INTEGER NOT NULL,
  launches_observed   INTEGER NOT NULL DEFAULT 0 CHECK (launches_observed >= 0),
  rug_count           INTEGER NOT NULL DEFAULT 0 CHECK (rug_count >= 0),
  graduated_count     INTEGER NOT NULL DEFAULT 0 CHECK (graduated_count >= 0),
  failed_count        INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  survived_count      INTEGER NOT NULL DEFAULT 0 CHECK (survived_count >= 0),
  is_known            INTEGER NOT NULL DEFAULT 0 CHECK (is_known IN (0, 1)),
  risk_notes          TEXT,
  source              TEXT    NOT NULL,
  source_fetched_at_ms INTEGER NOT NULL,
  source_status       TEXT    NOT NULL CHECK (source_status IN ('ok', 'degraded', 'failed', 'unknown')),
  data_quality        TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  CHECK (last_seen_at_ms >= first_seen_at_ms)
) STRICT;

CREATE TABLE creator_launches (
  id               INTEGER PRIMARY KEY,
  creator_wallet   TEXT    NOT NULL REFERENCES creators (wallet_address) ON DELETE CASCADE,
  token_mint       TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  launched_at_ms   INTEGER NOT NULL,
  observed_at_ms   INTEGER NOT NULL,
  outcome_label    TEXT    NOT NULL DEFAULT 'unknown'
                     CHECK (outcome_label IN ('unknown', 'rug', 'failed', 'survived', 'graduated')),
  labeled_at_ms    INTEGER,
  label_source     TEXT,
  label_confidence REAL CHECK (label_confidence IS NULL OR label_confidence BETWEEN 0 AND 1),
  notes            TEXT,
  UNIQUE (creator_wallet, token_mint),
  CHECK (
    (outcome_label = 'unknown' AND labeled_at_ms IS NULL)
    OR (outcome_label <> 'unknown' AND labeled_at_ms IS NOT NULL)
  ),
  CHECK (observed_at_ms >= launched_at_ms)
) STRICT;

CREATE INDEX idx_creator_launches_mint ON creator_launches (token_mint);
CREATE INDEX idx_creator_launches_creator_time ON creator_launches (creator_wallet, launched_at_ms DESC);

CREATE TABLE wallet_participants (
  id                     INTEGER PRIMARY KEY,
  token_mint             TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  wallet_address         TEXT    NOT NULL,
  role                   TEXT    NOT NULL CHECK (role IN ('creator', 'first_buyer', 'early_buyer', 'bundle', 'funder_linked')),
  first_seen_at_ms       INTEGER NOT NULL,
  funding_source_wallet  TEXT,
  buy_amount_usd         REAL    NOT NULL DEFAULT 0 CHECK (buy_amount_usd >= 0),
  sell_amount_usd        REAL    NOT NULL DEFAULT 0 CHECK (sell_amount_usd >= 0),
  holding_t10_pct        REAL CHECK (holding_t10_pct IS NULL OR holding_t10_pct BETWEEN 0 AND 100),
  holding_t30_pct        REAL CHECK (holding_t30_pct IS NULL OR holding_t30_pct BETWEEN 0 AND 100),
  is_independent         INTEGER CHECK (is_independent IS NULL OR is_independent IN (0, 1)),
  cluster_id             TEXT,
  provenance_source      TEXT    NOT NULL,
  provenance_fetched_at_ms INTEGER NOT NULL,
  data_quality           TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (token_mint, wallet_address, role),
  CHECK (role <> 'funder_linked' OR funding_source_wallet IS NOT NULL),
  CHECK (funding_source_wallet IS NULL OR funding_source_wallet <> wallet_address)
) STRICT;

CREATE INDEX idx_wallet_participants_token ON wallet_participants (token_mint, role);
CREATE INDEX idx_wallet_participants_wallet ON wallet_participants (wallet_address);
CREATE INDEX idx_wallet_participants_cluster ON wallet_participants (cluster_id);

-- Unique wallets vs unique independent participants are different questions.
CREATE VIEW v_participation_summary AS
SELECT
  token_mint,
  COUNT(DISTINCT wallet_address) AS unique_wallets,
  COUNT(DISTINCT CASE WHEN is_independent = 1 THEN wallet_address END) AS unique_independent_wallets,
  COUNT(DISTINCT cluster_id) AS cluster_count,
  MAX(holding_t10_pct) AS max_holding_t10_pct,
  MAX(holding_t30_pct) AS max_holding_t30_pct
FROM wallet_participants
GROUP BY token_mint;

CREATE TABLE wallet_links (
  id             INTEGER PRIMARY KEY,
  wallet_a       TEXT    NOT NULL,
  wallet_b       TEXT    NOT NULL,
  relation       TEXT    NOT NULL CHECK (relation IN ('shared_funder', 'bundle', 'same_origin', 'other')),
  confidence     REAL    CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  evidence_json  TEXT    NOT NULL DEFAULT '{}',
  observed_at_ms INTEGER NOT NULL,
  UNIQUE (wallet_a, wallet_b, relation),
  CHECK (wallet_a <> wallet_b)
) STRICT;

CREATE INDEX idx_wallet_links_a ON wallet_links (wallet_a);
CREATE INDEX idx_wallet_links_b ON wallet_links (wallet_b);

CREATE TABLE curve_snapshots (
  id                       INTEGER PRIMARY KEY,
  token_mint               TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  t_offset_min             INTEGER NOT NULL CHECK (t_offset_min IN (5, 10, 30)),
  -- Only real observations. Reconstructed/estimated rows are refused.
  observation_kind         TEXT    NOT NULL DEFAULT 'observed' CHECK (observation_kind = 'observed'),
  observed_at_ms           INTEGER NOT NULL,
  window_start_ms          INTEGER NOT NULL,
  window_end_ms            INTEGER NOT NULL,
  sol_reserves             REAL CHECK (sol_reserves IS NULL OR sol_reserves >= 0),
  token_reserves           REAL CHECK (token_reserves IS NULL OR token_reserves >= 0),
  curve_progress_pct       REAL CHECK (curve_progress_pct IS NULL OR curve_progress_pct BETWEEN 0 AND 100),
  trade_count              INTEGER CHECK (trade_count IS NULL OR trade_count >= 0),
  buy_count                INTEGER CHECK (buy_count IS NULL OR buy_count >= 0),
  sell_count               INTEGER CHECK (sell_count IS NULL OR sell_count >= 0),
  unique_buyers            INTEGER CHECK (unique_buyers IS NULL OR unique_buyers >= 0),
  provenance_source        TEXT    NOT NULL,
  provenance_fetched_at_ms INTEGER NOT NULL,
  data_quality             TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (token_mint, t_offset_min),
  CHECK (window_end_ms > window_start_ms),
  CHECK (observed_at_ms BETWEEN window_start_ms AND window_end_ms),
  CHECK (buy_count IS NULL OR sell_count IS NULL OR trade_count IS NULL OR trade_count = buy_count + sell_count)
) STRICT;

CREATE INDEX idx_curve_snapshots_token ON curve_snapshots (token_mint, t_offset_min);

CREATE TABLE pool_snapshots (
  id                       INTEGER PRIMARY KEY,
  token_mint               TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  pool_address             TEXT    NOT NULL,
  venue                    TEXT    NOT NULL CHECK (venue IN ('pumpswap', 'raydium', 'other')),
  bucket_min               INTEGER NOT NULL CHECK (bucket_min IN (5, 10, 30, 60)),
  captured_at_ms           INTEGER NOT NULL,
  new_unique_buyers        INTEGER CHECK (new_unique_buyers IS NULL OR new_unique_buyers >= 0),
  buy_count                INTEGER CHECK (buy_count IS NULL OR buy_count >= 0),
  sell_count               INTEGER CHECK (sell_count IS NULL OR sell_count >= 0),
  volume_usd               REAL CHECK (volume_usd IS NULL OR volume_usd >= 0),
  liquidity_usd            REAL CHECK (liquidity_usd IS NULL OR liquidity_usd >= 0),
  volume_to_liquidity      REAL CHECK (volume_to_liquidity IS NULL OR volume_to_liquidity >= 0),
  early_cluster_sold_pct   REAL CHECK (early_cluster_sold_pct IS NULL OR early_cluster_sold_pct BETWEEN 0 AND 100),
  provenance_source        TEXT    NOT NULL,
  provenance_fetched_at_ms INTEGER NOT NULL,
  data_quality             TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (token_mint, pool_address, bucket_min)
) STRICT;

CREATE INDEX idx_pool_snapshots_token ON pool_snapshots (token_mint, captured_at_ms DESC);

CREATE TABLE feature_vectors (
  id                       INTEGER PRIMARY KEY,
  analysis_id              INTEGER NOT NULL REFERENCES ai_analyses (id) ON DELETE CASCADE,
  token_mint               TEXT    NOT NULL REFERENCES tokens (mint) ON DELETE CASCADE,
  feature_name             TEXT    NOT NULL,
  raw_value                REAL,
  raw_value_text           TEXT,
  normalized_value         REAL,
  provenance_source        TEXT    NOT NULL,
  provenance_fetched_at_ms INTEGER NOT NULL,
  data_quality             TEXT    NOT NULL CHECK (data_quality IN ('complete', 'partial', 'stale', 'missing')),
  UNIQUE (analysis_id, feature_name),
  CHECK (raw_value IS NOT NULL OR raw_value_text IS NOT NULL)
) STRICT;

CREATE INDEX idx_feature_vectors_token ON feature_vectors (token_mint, feature_name);

CREATE TABLE score_configs (
  id                   INTEGER PRIMARY KEY,
  version              TEXT    NOT NULL UNIQUE,
  created_at_ms        INTEGER NOT NULL,
  weights_json         TEXT    NOT NULL,
  thresholds_json      TEXT    NOT NULL,
  hard_block_rules_json TEXT   NOT NULL,
  experimental         INTEGER NOT NULL DEFAULT 1 CHECK (experimental IN (0, 1)),
  validated            INTEGER NOT NULL DEFAULT 0 CHECK (validated IN (0, 1)),
  active               INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
  -- An unvalidated configuration can never be active.
  CHECK (active = 0 OR validated = 1)
) STRICT;

INSERT INTO score_configs (
  version,
  created_at_ms,
  weights_json,
  thresholds_json,
  hard_block_rules_json,
  experimental,
  validated,
  active
) VALUES (
  '0.1.0-research',
  0,
  '{"socialMomentum":20,"buyerGrowth":20,"tradingVolume":15,"holderDistribution":15,"liquidityExitQuality":15,"creatorWalletRisk":10,"marketMomentum":5}',
  '{"rejectBelow":60,"watchlistMin":60,"proposalMin":75,"rugRiskBands":{"lowMax":25,"mediumMax":50,"highMax":75}}',
  '[]',
  1,
  0,
  0
);
