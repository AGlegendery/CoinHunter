import type { DataQuality } from '../core/types.js';

/**
 * Contracts shared by the source adapters and the scanner.
 *
 * Adapters live in `src/sources` and may not import from `src/scanner`: the
 * scanner depends on adapters, never the other way around. Tests implement
 * these interfaces directly, so no test ever needs a network connection.
 */

/** One point-in-time market observation, with its own provenance. */
export interface MarketObservation {
  readonly priceUsd: number | null;
  readonly marketCapUsd: number | null;
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  /** Set only when the source explicitly reports that the curve completed. */
  readonly isGraduated?: boolean;
  readonly quality: DataQuality;
  readonly fetchedAtMs: number;
  readonly rawJson?: string | null;
}

export interface MarketSource {
  readonly id: string;
  /** Returns null when the source has no usable market data for this mint. */
  fetchMarket(mint: string): Promise<MarketObservation | null>;
}

/** On-chain holder concentration. `holderCount` stays null: the RPC only
 * returns the largest accounts, not the total number of holders. */
export interface ChainObservation {
  readonly top10HolderPct: number | null;
  readonly holderCount: number | null;
  readonly quality: DataQuality;
  readonly fetchedAtMs: number;
}

export interface ChainSource {
  readonly id: string;
  fetchHolders(mint: string): Promise<ChainObservation | null>;
}

/** Token identity as reported by a discovery source. */
export interface DiscoveredCoin {
  readonly mint: string;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly creatorWallet: string | null;
  readonly createdAtMs: number | null;
  readonly isGraduated: boolean;
  readonly fetchedAtMs: number;
  readonly rawJson: string;
}

/** Everything the scanner needs, assembled once per process. */
export interface ScannerSources {
  readonly discovery: { fetchLatest(limit: number): Promise<readonly DiscoveredCoin[]> };
  readonly pumpfun: MarketSource;
  readonly dexscreener: MarketSource;
  /** Null when on-chain enrichment is disabled or the RPC is unavailable. */
  readonly chain: ChainSource | null;
}

/**
 * One social or news item. The text is used for matching and hashing only; the
 * database stores a hash, never the body. `externalId` is the normalized URL,
 * which makes re-fetching the same feed idempotent.
 */
export interface SocialMention {
  readonly externalId: string;
  readonly authorId: string | null;
  readonly authorHandle: string | null;
  readonly postedAtMs: number;
  readonly text: string;
  readonly url: string;
  readonly quality: DataQuality;
  readonly fetchedAtMs: number;
}

export interface SocialSourceFailure {
  readonly feed: string;
  readonly reason: string;
}

export interface SocialFetchResult {
  readonly mentions: readonly SocialMention[];
  readonly failures: readonly SocialSourceFailure[];
  /** Number of feeds the adapter tried this poll. */
  readonly feedsAttempted: number;
  /** Feeds that answered with a parseable feed. */
  readonly feedsSucceeded: number;
}

/** An optional, independently replaceable social/news adapter. */
export interface SocialSource {
  readonly id: string;
  readonly label: string;
  fetchMentions(): Promise<SocialFetchResult>;
}
