import { z } from 'zod';
import { DataSourceError } from '../core/errors.js';
import type { JsonResponse, RequestOptions } from '../core/http.js';
import type { DataQuality } from '../core/types.js';
import type { MarketObservation, MarketSource } from './types.js';

/**
 * pump.fun frontend API v3 — optional, undocumented, replaceable.
 *
 * Only the two routes verified on 2026-11-28/29 are used:
 *   GET /coins?limit=N&sort=created_timestamp&order=DESC
 *   GET /coins-v3/{mint}
 *
 * The same host answers /sol-price with HTTP 403 to this project's honest user
 * agent. We do not impersonate a browser and we do not bypass that control: the
 * adapter simply reports whatever the documented-by-observation routes return.
 */

export const PUMPFUN_FRONTEND_BASE_URL = 'https://frontend-api-v3.pump.fun';
export const PUMPFUN_SOURCE_ID = 'pumpfun-frontend-v3';

/** Below $1 a reported "liquidity" is a data error, not a tradeable market. */
export const MIN_PLAUSIBLE_LIQUIDITY_USD = 1;

/** The subset of HttpClient this adapter needs; keeps tests free of the class. */
export interface JsonGetClient {
  getJson<T>(path: string, request?: RequestOptions): Promise<JsonResponse<T>>;
}

const looseNumber = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((value) => {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  });

const coinSchema = z
  .object({
    mint: z.string().min(32).max(64),
    name: z.string().nullish(),
    symbol: z.string().nullish(),
    creator: z.string().nullish(),
    created_timestamp: looseNumber,
    complete: z.boolean().nullish(),
    market_cap_usd: looseNumber,
    usd_market_cap: looseNumber,
    price_usd: looseNumber,
    canonical_pool_liquidity_usd: looseNumber,
    volume_24h_usd: looseNumber,
    virtual_sol_reserves: looseNumber,
    virtual_token_reserves: looseNumber,
    total_supply: looseNumber,
    pool_address: z.string().nullish(),
  })
  .passthrough();

export interface PumpFunCoin {
  readonly mint: string;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly creatorWallet: string | null;
  readonly createdAtMs: number | null;
  readonly isGraduated: boolean;
  readonly marketCapUsd: number | null;
  readonly priceUsd: number | null;
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly virtualSolReserves: number | null;
  readonly virtualTokenReserves: number | null;
  readonly totalSupply: number | null;
  readonly poolAddress: string | null;
  readonly fetchedAtMs: number;
  readonly rawJson: string;
}

export interface PumpFunClientOptions {
  readonly http: JsonGetClient;
}

export class PumpFunClient {
  private readonly http: JsonGetClient;

  constructor(options: PumpFunClientOptions) {
    this.http = options.http;
  }

  /** Newest coins by creation time. Used as a websocket-independent backfill. */
  async fetchLatest(limit: number): Promise<PumpFunCoin[]> {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    const response = await this.http.getJson<unknown>('coins', {
      query: { limit, sort: 'created_timestamp', order: 'DESC' },
    });
    if (!Array.isArray(response.data)) {
      throw new DataSourceError('pump.fun /coins did not return an array', {
        source: PUMPFUN_SOURCE_ID,
        status: response.status,
      });
    }

    const coins: PumpFunCoin[] = [];
    for (const item of response.data) {
      const parsed = coinSchema.safeParse(item);
      if (!parsed.success) continue;
      coins.push(toCoin(parsed.data, response.fetchedAtMs, item));
    }
    if (coins.length === 0 && response.data.length > 0) {
      throw new DataSourceError('pump.fun /coins returned no parsable coins', {
        source: PUMPFUN_SOURCE_ID,
        status: response.status,
      });
    }
    return coins;
  }

  async fetchCoin(mint: string): Promise<PumpFunCoin> {
    const response = await this.http.getJson<unknown>(`coins-v3/${encodeURIComponent(mint)}`);
    const parsed = coinSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new DataSourceError(`pump.fun /coins-v3 returned an unusable payload for ${mint}`, {
        source: PUMPFUN_SOURCE_ID,
        status: response.status,
        details: { issues: parsed.error.issues.map((issue) => issue.path.join('.')) },
      });
    }
    if (parsed.data.mint !== mint) {
      throw new DataSourceError(`pump.fun /coins-v3 returned a different mint than requested`, {
        source: PUMPFUN_SOURCE_ID,
        status: response.status,
        details: { requested: mint, received: parsed.data.mint },
      });
    }
    return toCoin(parsed.data, response.fetchedAtMs, response.data);
  }
}

function toCoin(
  data: z.infer<typeof coinSchema>,
  fetchedAtMs: number,
  raw: unknown,
): PumpFunCoin {
  return {
    mint: data.mint,
    name: data.name ?? null,
    symbol: data.symbol ?? null,
    creatorWallet: data.creator ?? null,
    createdAtMs: data.created_timestamp,
    isGraduated: data.complete === true,
    marketCapUsd: data.market_cap_usd ?? data.usd_market_cap,
    priceUsd: data.price_usd,
    liquidityUsd: data.canonical_pool_liquidity_usd,
    volume24hUsd: data.volume_24h_usd,
    virtualSolReserves: data.virtual_sol_reserves,
    virtualTokenReserves: data.virtual_token_reserves,
    totalSupply: data.total_supply,
    poolAddress: data.pool_address ?? null,
    fetchedAtMs,
    rawJson: JSON.stringify(raw),
  };
}

/**
 * A price without a market cap (or the reverse) is a partial observation, not
 * a usable quote. With neither, the adapter reports "no data" rather than
 * fabricating a zero.
 */
export function marketQuality(coin: {
  priceUsd: number | null;
  marketCapUsd: number | null;
}): DataQuality {
  const hasPrice = coin.priceUsd !== null && coin.priceUsd > 0;
  const hasMarketCap = coin.marketCapUsd !== null && coin.marketCapUsd > 0;
  if (hasPrice && hasMarketCap) return 'complete';
  if (hasPrice || hasMarketCap) return 'partial';
  return 'missing';
}

export class PumpFunMarketSource implements MarketSource {
  readonly id = PUMPFUN_SOURCE_ID;
  private readonly client: PumpFunClient;

  constructor(client: PumpFunClient) {
    this.client = client;
  }

  async fetchMarket(mint: string): Promise<MarketObservation | null> {
    const coin = await this.client.fetchCoin(mint);
    let quality = marketQuality(coin);
    if (quality === 'missing') return null;

    // The undocumented API sometimes reports a canonical liquidity near zero
    // (observed: 7.09e-8 while price and market cap were present). That is not a
    // usable observation; it is reported as partial with a NULL liquidity rather
    // than treated as a $0 market. No replacement value is invented.
    const liquidityUsd =
      coin.liquidityUsd !== null && coin.liquidityUsd >= MIN_PLAUSIBLE_LIQUIDITY_USD
        ? coin.liquidityUsd
        : null;
    if (liquidityUsd === null && coin.liquidityUsd !== null) quality = 'partial';

    return {
      priceUsd: coin.priceUsd,
      marketCapUsd: coin.marketCapUsd,
      liquidityUsd,
      volume24hUsd: coin.volume24hUsd,
      isGraduated: coin.isGraduated,
      quality,
      fetchedAtMs: coin.fetchedAtMs,
      rawJson: coin.rawJson,
    };
  }
}
