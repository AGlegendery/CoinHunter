-- ---------------------------------------------------------------------------
-- 003_social: social intelligence attribution and coverage (1 table)
--
-- social_mentions and social_trends already exist from 001_init. Phase 3 adds
-- the term a mention was attributed to, plus a coverage ledger.
--
-- Why the ledger: a trend is a statement about a window of time. The scanner
-- may only write one for a window it actually observed without a gap. A
-- restart, a failed poll or a missed interval resets coverage, and the next
-- trend waits for a full window again. This is the social counterpart of the
-- curve_snapshots rule: no reconstructed observations.
-- ---------------------------------------------------------------------------

ALTER TABLE social_mentions ADD COLUMN matched_term TEXT;

CREATE INDEX idx_social_mentions_term_time ON social_mentions (matched_term, posted_at_ms DESC);
CREATE INDEX idx_social_mentions_source_time ON social_mentions (source, posted_at_ms DESC);

-- Scanner state, not an external observation: no provenance columns.
CREATE TABLE social_source_state (
  source               TEXT PRIMARY KEY,
  coverage_start_ms    INTEGER NOT NULL,
  last_poll_at_ms      INTEGER NOT NULL,
  last_success_at_ms   INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  updated_at_ms        INTEGER NOT NULL,
  CHECK (last_poll_at_ms >= coverage_start_ms)
) STRICT;
