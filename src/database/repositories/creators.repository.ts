import type { Provenance } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import type { Database } from '../client.js';

export type OutcomeLabel = 'unknown' | 'rug' | 'failed' | 'survived' | 'graduated';

export interface CreatorRow {
  readonly wallet_address: string;
  readonly first_seen_at_ms: number;
  readonly last_seen_at_ms: number;
  readonly launches_observed: number;
  readonly rug_count: number;
  readonly graduated_count: number;
  readonly failed_count: number;
  readonly survived_count: number;
  readonly is_known: number;
}

export function ensureCreator(database: Database, walletAddress: string, provenance: Provenance): void {
  database.driver.run(
    `INSERT INTO creators (
       wallet_address, first_seen_at_ms, last_seen_at_ms, source,
       source_fetched_at_ms, source_status, data_quality
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (wallet_address) DO UPDATE SET
       last_seen_at_ms = MAX(creators.last_seen_at_ms, excluded.last_seen_at_ms),
       source = excluded.source,
       source_fetched_at_ms = excluded.source_fetched_at_ms,
       source_status = excluded.source_status,
       data_quality = excluded.data_quality`,
    [
      walletAddress,
      provenance.fetchedAtMs,
      provenance.fetchedAtMs,
      provenance.source,
      provenance.fetchedAtMs,
      provenance.status,
      provenance.quality,
    ],
  );
}

export interface RecordLaunchInput {
  readonly creatorWallet: string;
  readonly tokenMint: string;
  readonly launchedAtMs: number;
  readonly observedAtMs: number;
  readonly provenance: Provenance;
}

/**
 * Persistent creator history. An unknown creator is never assumed safe: the row
 * simply has launches_observed = 0 and is_known = 0 until labelled evidence
 * exists.
 */
export function recordLaunch(database: Database, input: RecordLaunchInput): void {
  if (input.observedAtMs < input.launchedAtMs) {
    throw new AppError('DATA_QUALITY_BLOCKED', 'Launch observed before it was created', {
      details: { launchedAtMs: input.launchedAtMs, observedAtMs: input.observedAtMs },
    });
  }
  database.driver.transaction(() => {
    ensureCreator(database, input.creatorWallet, input.provenance);
    const result = database.driver.run(
      `INSERT INTO creator_launches (creator_wallet, token_mint, launched_at_ms, observed_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (creator_wallet, token_mint) DO NOTHING`,
      [input.creatorWallet, input.tokenMint, input.launchedAtMs, input.observedAtMs],
    );
    if (result.changes > 0) {
      database.driver.run('UPDATE creators SET launches_observed = launches_observed + 1 WHERE wallet_address = ?', [
        input.creatorWallet,
      ]);
    }
  });
}

export interface LabelOutcomeInput {
  readonly creatorWallet: string;
  readonly tokenMint: string;
  readonly outcome: Exclude<OutcomeLabel, 'unknown'>;
  readonly labeledAtMs: number;
  readonly labelSource: string;
  readonly confidence?: number;
  readonly notes?: string;
}

/**
 * Labels a past launch and recomputes the creator counters from the labelled
 * rows (never increments blind, so re-labelling stays idempotent).
 */
export function labelLaunchOutcome(database: Database, input: LabelOutcomeInput): void {
  database.driver.transaction(() => {
    const existing = database.driver.get<{ id: number }>(
      'SELECT id FROM creator_launches WHERE creator_wallet = ? AND token_mint = ?',
      [input.creatorWallet, input.tokenMint],
    );
    if (!existing) {
      throw new AppError('DATA_QUALITY_BLOCKED', 'Cannot label a launch that was never recorded', {
        details: { creatorWallet: input.creatorWallet, tokenMint: input.tokenMint },
      });
    }

    database.driver.run(
      `UPDATE creator_launches
          SET outcome_label = ?, labeled_at_ms = ?, label_source = ?, label_confidence = ?, notes = ?
        WHERE creator_wallet = ? AND token_mint = ?`,
      [
        input.outcome,
        input.labeledAtMs,
        input.labelSource,
        input.confidence ?? null,
        input.notes ?? null,
        input.creatorWallet,
        input.tokenMint,
      ],
    );

    database.driver.run(
      `UPDATE creators SET
         rug_count       = (SELECT COUNT(*) FROM creator_launches WHERE creator_wallet = ? AND outcome_label = 'rug'),
         failed_count    = (SELECT COUNT(*) FROM creator_launches WHERE creator_wallet = ? AND outcome_label = 'failed'),
         survived_count  = (SELECT COUNT(*) FROM creator_launches WHERE creator_wallet = ? AND outcome_label = 'survived'),
         graduated_count = (SELECT COUNT(*) FROM creator_launches WHERE creator_wallet = ? AND outcome_label = 'graduated'),
         is_known        = 1
       WHERE wallet_address = ?`,
      [
        input.creatorWallet,
        input.creatorWallet,
        input.creatorWallet,
        input.creatorWallet,
        input.creatorWallet,
      ],
    );
  });
}

export function getCreator(database: Database, walletAddress: string): CreatorRow | undefined {
  return database.driver.get<CreatorRow>('SELECT * FROM creators WHERE wallet_address = ?', [walletAddress]);
}

export function listCreatorLaunches(database: Database, walletAddress: string): { token_mint: string; outcome_label: OutcomeLabel }[] {
  return database.driver.all<{ token_mint: string; outcome_label: OutcomeLabel }>(
    'SELECT token_mint, outcome_label FROM creator_launches WHERE creator_wallet = ? ORDER BY launched_at_ms DESC',
    [walletAddress],
  );
}
