import type { Provenance } from '../../core/types.js';
import type { Database } from '../client.js';

export interface TokenInput {
  readonly mint: string;
  readonly name?: string | null;
  readonly symbol?: string | null;
  readonly creatorWallet?: string | null;
  readonly createdAtMs?: number | null;
  readonly isGraduated?: boolean;
  readonly migratedToPumpswap?: boolean;
  readonly rawJson?: string | null;
  readonly provenance: Provenance;
}

export interface TokenRow {
  readonly mint: string;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly creator_wallet: string | null;
  readonly created_at_ms: number | null;
  readonly first_seen_at_ms: number;
  readonly is_graduated: number;
  readonly migrated_to_pumpswap: number;
  readonly source: string;
  readonly source_fetched_at_ms: number;
  readonly source_status: string;
  readonly data_quality: string;
}

/**
 * Upsert by mint. `first_seen_at_ms` is preserved on conflict: it records when
 * *we* first observed the token, which must not move on later refreshes.
 */
export function upsertToken(database: Database, input: TokenInput): void {
  const { provenance } = input;
  database.driver.run(
    `INSERT INTO tokens (
       mint, name, symbol, creator_wallet, created_at_ms, first_seen_at_ms,
       is_graduated, migrated_to_pumpswap, source, source_fetched_at_ms,
       source_status, data_quality, raw_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (mint) DO UPDATE SET
       name = COALESCE(excluded.name, tokens.name),
       symbol = COALESCE(excluded.symbol, tokens.symbol),
       creator_wallet = COALESCE(excluded.creator_wallet, tokens.creator_wallet),
       created_at_ms = COALESCE(excluded.created_at_ms, tokens.created_at_ms),
       is_graduated = MAX(tokens.is_graduated, excluded.is_graduated),
       migrated_to_pumpswap = MAX(tokens.migrated_to_pumpswap, excluded.migrated_to_pumpswap),
       source = excluded.source,
       source_fetched_at_ms = excluded.source_fetched_at_ms,
       source_status = excluded.source_status,
       data_quality = CASE
         WHEN tokens.data_quality = 'complete' OR excluded.data_quality = 'complete' THEN 'complete'
         WHEN tokens.data_quality = 'partial' OR excluded.data_quality = 'partial' THEN 'partial'
         ELSE excluded.data_quality
       END,
       raw_json = COALESCE(excluded.raw_json, tokens.raw_json)`,
    [
      input.mint,
      input.name ?? null,
      input.symbol ?? null,
      input.creatorWallet ?? null,
      input.createdAtMs ?? null,
      provenance.fetchedAtMs,
      input.isGraduated ? 1 : 0,
      input.migratedToPumpswap ? 1 : 0,
      provenance.source,
      provenance.fetchedAtMs,
      provenance.status,
      provenance.quality,
      input.rawJson ?? null,
    ],
  );
}

export function getToken(database: Database, mint: string): TokenRow | undefined {
  return database.driver.get<TokenRow>('SELECT * FROM tokens WHERE mint = ?', [mint]);
}

export function countTokens(database: Database): number {
  const row = database.driver.get<{ c: number }>('SELECT COUNT(*) AS c FROM tokens');
  return row?.c ?? 0;
}

export interface ScanTokenRow {
  readonly mint: string;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly first_seen_at_ms: number;
  readonly is_graduated: number;
  readonly migrated_to_pumpswap: number;
}

export interface TokenSelectionOptions {
  /** Hard age bound: older tokens are never polled. */
  readonly sinceMs: number;
  /** Tokens first seen at or after this instant are in the "hot" tier. */
  readonly hotSinceMs: number;
  /** Warm tokens observed after this instant are not due yet. */
  readonly refreshBeforeMs: number;
  readonly limit: number;
  /** Slots reserved for the hot tier before warm tokens fill the rest. */
  readonly hotQuota: number;
}

/**
 * Fair selection for one cycle.
 *
 * A plain "newest N" query starves older tokens as soon as discovery produces
 * more than N tokens per cycle. Two tiers avoid that:
 *
 *  - hot: tokens first seen inside the hot window, newest first, every cycle
 *  - warm: older tokens whose last *market* observation is older than the
 *    refresh interval, most overdue first
 *
 * Hot and warm are disjoint by first-seen time, so the result has no duplicates.
 */
export function selectTokensForScanning(
  database: Database,
  options: TokenSelectionOptions,
): ScanTokenRow[] {
  const hot = database.driver.all<ScanTokenRow>(
    `SELECT mint, name, symbol, first_seen_at_ms, is_graduated, migrated_to_pumpswap
       FROM tokens
      WHERE first_seen_at_ms >= ?
      ORDER BY first_seen_at_ms DESC
      LIMIT ?`,
    [options.hotSinceMs, options.hotQuota],
  );

  const remaining = Math.max(0, options.limit - hot.length);
  if (remaining === 0) return hot;

  const warm = database.driver.all<ScanTokenRow>(
    `SELECT t.mint, t.name, t.symbol, t.first_seen_at_ms, t.is_graduated, t.migrated_to_pumpswap
       FROM tokens t
       LEFT JOIN (
         SELECT token_mint, MAX(captured_at_ms) AS last_at
           FROM market_snapshots
          WHERE price_usd IS NOT NULL
             OR market_cap_usd IS NOT NULL
             OR liquidity_usd IS NOT NULL
             OR volume_24h_usd IS NOT NULL
          GROUP BY token_mint
       ) observed ON observed.token_mint = t.mint
      WHERE t.first_seen_at_ms >= ?
        AND t.first_seen_at_ms < ?
        AND (observed.last_at IS NULL OR observed.last_at <= ?)
      ORDER BY COALESCE(observed.last_at, 0) ASC, t.first_seen_at_ms DESC
      LIMIT ?`,
    [options.sinceMs, options.hotSinceMs, options.refreshBeforeMs, remaining],
  );

  return [...hot, ...warm];
}

interface TokenFlagInput {
  readonly mint: string;
  readonly isGraduated: boolean;
  readonly migratedToPumpswap: boolean;
  readonly provenance: Provenance;
}

/**
 * Flags are monotonic: a later observation can set them, never clear them. If
 * the token was never seen by discovery, a minimal row is created so the fact
 * is not lost.
 */
function upsertTokenFlags(database: Database, input: TokenFlagInput): void {
  const { provenance } = input;
  database.driver.run(
    `INSERT INTO tokens (
       mint, first_seen_at_ms, is_graduated, migrated_to_pumpswap,
       source, source_fetched_at_ms, source_status, data_quality
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (mint) DO UPDATE SET
       is_graduated = MAX(tokens.is_graduated, excluded.is_graduated),
       migrated_to_pumpswap = MAX(tokens.migrated_to_pumpswap, excluded.migrated_to_pumpswap),
       source = excluded.source,
       source_fetched_at_ms = excluded.source_fetched_at_ms,
       source_status = excluded.source_status,
       data_quality = CASE
         WHEN tokens.data_quality = 'complete' OR excluded.data_quality = 'complete' THEN 'complete'
         WHEN tokens.data_quality = 'partial' OR excluded.data_quality = 'partial' THEN 'partial'
         ELSE excluded.data_quality
       END`,
    [
      input.mint,
      provenance.fetchedAtMs,
      input.isGraduated ? 1 : 0,
      input.migratedToPumpswap ? 1 : 0,
      provenance.source,
      provenance.fetchedAtMs,
      provenance.status,
      provenance.quality,
    ],
  );
}

/** Bonding curve completed. Does not imply the migration target by itself. */
export function markTokenGraduated(database: Database, mint: string, provenance: Provenance): void {
  upsertTokenFlags(database, {
    mint,
    isGraduated: true,
    migratedToPumpswap: false,
    provenance: { ...provenance, quality: 'partial' },
  });
}

/** PumpPortal migration event: graduated and moved to a post-migration pool. */
export function markTokenMigrated(database: Database, mint: string, provenance: Provenance): void {
  upsertTokenFlags(database, {
    mint,
    isGraduated: true,
    migratedToPumpswap: true,
    provenance: { ...provenance, quality: 'partial' },
  });
}
