import { systemClock, type Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import type { Provenance } from '../core/types.js';
import type { Database } from '../database/client.js';
import { recordLaunch } from '../database/repositories/creators.repository.js';
import { markTokenMigrated, upsertToken } from '../database/repositories/tokens.repository.js';
import type { PumpPortalEvent } from '../sources/pumpportal.js';
import type { DiscoveredCoin } from '../sources/types.js';

/**
 * Turns discovery events into durable token identity and creator history.
 *
 * Discovery tells us *that* a token exists and who launched it. It does not
 * tell us the price, so no market snapshot is invented here. The first real
 * market observation comes from the market adapters on the next cycle.
 */

export const PUMPPORTAL_SOURCE_ID = 'pumpportal-ws';

export interface DiscoveryCounters {
  newTokens: number;
  migrations: number;
  errors: number;
}

export interface DiscoveryIngestorOptions {
  readonly database: Database;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export interface DiscoveryIngestor {
  handle(event: PumpPortalEvent): void;
  readonly counters: DiscoveryCounters;
}

export function createDiscoveryIngestor(options: DiscoveryIngestorOptions): DiscoveryIngestor {
  const clock = options.clock ?? systemClock;
  const counters: DiscoveryCounters = { newTokens: 0, migrations: 0, errors: 0 };

  return {
    counters,
    handle(event: PumpPortalEvent): void {
      const nowMs = clock.nowMs();
      const base: Omit<Provenance, 'quality'> = {
        source: PUMPPORTAL_SOURCE_ID,
        fetchedAtMs: nowMs,
        status: 'ok',
      };

      try {
        if (event.kind === 'new_token') {
          const hasIdentity = Boolean(event.name && event.symbol && event.creatorWallet);
          const provenance: Provenance = { ...base, quality: hasIdentity ? 'complete' : 'partial' };
          upsertToken(options.database, {
            mint: event.mint,
            name: event.name ?? null,
            symbol: event.symbol ?? null,
            creatorWallet: event.creatorWallet ?? null,
            createdAtMs: null,
            rawJson: JSON.stringify(event.raw),
            provenance,
          });
          if (event.creatorWallet) {
            recordLaunch(options.database, {
              creatorWallet: event.creatorWallet,
              tokenMint: event.mint,
              launchedAtMs: nowMs,
              observedAtMs: nowMs,
              provenance,
            });
          }
          counters.newTokens += 1;
          return;
        }

        markTokenMigrated(options.database, event.mint, { ...base, quality: 'complete' });
        counters.migrations += 1;
      } catch (error) {
        counters.errors += 1;
        options.logger?.error(
          { err: error, kind: event.kind, mint: event.mint },
          'discovery.ingest_failed',
        );
      }
    },
  };
}

export function discoveryQuality(coin: {
  name: string | null;
  symbol: string | null;
  creatorWallet: string | null;
  createdAtMs: number | null;
}): Provenance['quality'] {
  return coin.name && coin.symbol && coin.creatorWallet && coin.createdAtMs !== null
    ? 'complete'
    : 'partial';
}

export interface BackfillOptions {
  readonly database: Database;
  readonly discovery: { fetchLatest(limit: number): Promise<readonly DiscoveredCoin[]> };
  readonly limit: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

/**
 * Websocket-independent discovery: the newest coins from the frontend list.
 * Runs once per cycle so a blocked or dead websocket does not stop discovery.
 * Returns the number of coins processed.
 */
export async function backfillLatest(options: BackfillOptions): Promise<number> {
  const clock = options.clock ?? systemClock;
  const coins = await options.discovery.fetchLatest(options.limit);
  let processed = 0;

  for (const coin of coins) {
    const provenance: Provenance = {
      source: 'pumpfun-frontend-v3',
      fetchedAtMs: coin.fetchedAtMs,
      status: 'ok',
      quality: discoveryQuality(coin),
    };
    try {
      upsertToken(options.database, {
        mint: coin.mint,
        name: coin.name,
        symbol: coin.symbol,
        creatorWallet: coin.creatorWallet,
        createdAtMs: coin.createdAtMs,
        isGraduated: coin.isGraduated,
        rawJson: coin.rawJson,
        provenance,
      });
      if (coin.creatorWallet && coin.createdAtMs !== null && coin.createdAtMs <= coin.fetchedAtMs) {
        recordLaunch(options.database, {
          creatorWallet: coin.creatorWallet,
          tokenMint: coin.mint,
          launchedAtMs: coin.createdAtMs,
          observedAtMs: coin.fetchedAtMs,
          provenance,
        });
      }
      processed += 1;
    } catch (error) {
      options.logger?.warn({ err: error, mint: coin.mint }, 'discovery.backfill_row_failed');
    }
  }

  options.logger?.debug(
    { coins: coins.length, processed, atMs: clock.nowMs() },
    'discovery.backfill_complete',
  );
  return processed;
}
