import { z } from 'zod';
import { DataSourceError } from '../core/errors.js';
import type { DataQuality } from '../core/types.js';
import type { JsonGetClient } from './pumpfun.js';
import type { MarketObservation, MarketSource } from './types.js';

/**
 * DEX Screener — post-migration pools and liquidity.
 *
 * Free and keyless. It indexes pools, so a pre-migration bonding-curve token is
 * invisible here by design; the scanner therefore only asks DEX Screener about
 * tokens that have graduated.
 *
 * Limits: 300 req/min for token lookups. One request per token per cycle stays
 * far below that, and the shared HTTP client enforces the budget anyway.
 */

export const DEXSCREENER_BASE_URL = 'https://api.dexscreener.com';
export const DEXSCREENER_SOURCE_ID = 'dexscreener';

const looseNumber = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((value) => {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  });

const pairSchema = z
  .object({
    chainId: z.string().nullish(),
    dexId: z.string().nullish(),
    pairAddress: z.string().nullish(),
    priceUsd: looseNumber,
    marketCap: looseNumber,
    fdv: looseNumber,
    pairCreatedAt: looseNumber,
    liquidity: z.object({ usd: looseNumber }).nullish(),
    volume: z.object({ h24: looseNumber }).nullish(),
    baseToken: z.object({ address: z.string(), symbol: z.string().nullish() }).nullish(),
    quoteToken: z.object({ address: z.string(), symbol: z.string().nullish() }).nullish(),
  })
  .passthrough();

export interface DexScreenerPair {
  readonly chainId: string | null;
  readonly dexId: string | null;
  readonly pairAddress: string | null;
  readonly priceUsd: number | null;
  readonly marketCapUsd: number | null;
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly pairCreatedAtMs: number | null;
  readonly rawJson: string;
}

export class DexScreenerClient {
  private readonly http: JsonGetClient;

  constructor(options: { readonly http: JsonGetClient }) {
    this.http = options.http;
  }

  async fetchTokenPairs(mint: string): Promise<{ pairs: DexScreenerPair[]; fetchedAtMs: number }> {
    const response = await this.http.getJson<unknown>(`tokens/v1/solana/${encodeURIComponent(mint)}`);
    if (!Array.isArray(response.data)) {
      throw new DataSourceError('DEX Screener token lookup did not return an array', {
        source: DEXSCREENER_SOURCE_ID,
        status: response.status,
      });
    }

    const pairs: DexScreenerPair[] = [];
    for (const item of response.data) {
      const parsed = pairSchema.safeParse(item);
      if (!parsed.success) continue;
      const data = parsed.data;
      pairs.push({
        chainId: data.chainId ?? null,
        dexId: data.dexId ?? null,
        pairAddress: data.pairAddress ?? null,
        priceUsd: data.priceUsd,
        marketCapUsd: data.marketCap ?? data.fdv,
        liquidityUsd: data.liquidity?.usd ?? null,
        volume24hUsd: data.volume?.h24 ?? null,
        pairCreatedAtMs: data.pairCreatedAt,
        rawJson: JSON.stringify(item),
      });
    }
    return { pairs, fetchedAtMs: response.fetchedAtMs };
  }
}

/** Best pair = deepest liquidity, then highest 24h volume. */
export function selectBestPair(pairs: readonly DexScreenerPair[]): DexScreenerPair | null {
  let best: DexScreenerPair | null = null;
  for (const pair of pairs) {
    if (pair.chainId !== null && pair.chainId !== 'solana') continue;
    if (best === null) {
      best = pair;
      continue;
    }
    const liquidity = pair.liquidityUsd ?? -1;
    const bestLiquidity = best.liquidityUsd ?? -1;
    if (liquidity > bestLiquidity) {
      best = pair;
      continue;
    }
    if (liquidity === bestLiquidity && (pair.volume24hUsd ?? -1) > (best.volume24hUsd ?? -1)) {
      best = pair;
    }
  }
  return best;
}

export function dexMarketQuality(pair: {
  priceUsd: number | null;
  liquidityUsd: number | null;
}): DataQuality {
  const hasPrice = pair.priceUsd !== null && pair.priceUsd > 0;
  const hasLiquidity = pair.liquidityUsd !== null && pair.liquidityUsd >= 0;
  if (hasPrice && hasLiquidity) return 'complete';
  if (hasPrice || hasLiquidity) return 'partial';
  return 'missing';
}

export class DexScreenerMarketSource implements MarketSource {
  readonly id = DEXSCREENER_SOURCE_ID;
  private readonly client: DexScreenerClient;

  constructor(client: DexScreenerClient) {
    this.client = client;
  }

  async fetchMarket(mint: string): Promise<MarketObservation | null> {
    const { pairs, fetchedAtMs } = await this.client.fetchTokenPairs(mint);
    const best = selectBestPair(pairs);
    if (best === null) return null;
    const quality = dexMarketQuality(best);
    if (quality === 'missing') return null;
    return {
      priceUsd: best.priceUsd,
      marketCapUsd: best.marketCapUsd,
      liquidityUsd: best.liquidityUsd,
      volume24hUsd: best.volume24hUsd,
      quality,
      fetchedAtMs,
      rawJson: best.rawJson,
    };
  }
}
