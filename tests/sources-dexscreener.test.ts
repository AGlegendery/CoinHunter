import { describe, expect, it } from 'vitest';
import { DataSourceError } from '../src/core/errors.js';
import type { JsonResponse } from '../src/core/http.js';
import {
  DexScreenerClient,
  DexScreenerMarketSource,
  dexMarketQuality,
  selectBestPair,
} from '../src/sources/dexscreener.js';
import type { JsonGetClient } from '../src/sources/pumpfun.js';
import { TEST_NOW_MS } from './helpers.js';

const MINT = '8K2atwQZ9tq7frXVTcG2vnLyJUkuBmh64XshV7KDx8Se';

const deepPair = {
  chainId: 'solana',
  dexId: 'pumpswap',
  url: 'https://dexscreener.com/solana/pool-high',
  pairAddress: 'PoolHigh',
  baseToken: { address: MINT, name: 'Lmfao', symbol: 'LMFAO' },
  quoteToken: { address: 'So11111111111111111111111111111111111111112', symbol: 'SOL' },
  priceNative: '0.000028',
  priceUsd: '0.002',
  txns: { m5: { buys: 10, sells: 4 }, h24: { buys: 1000, sells: 900 } },
  volume: { h24: 120_000, h6: 30_000, h1: 5_000, m5: 500 },
  liquidity: { usd: 50_000, base: 100, quote: 700 },
  marketCap: 200_000,
  fdv: 210_000,
  pairCreatedAt: 1_795_900_000_000,
};

const thinPair = {
  ...deepPair,
  pairAddress: 'PoolLow',
  dexId: 'raydium',
  priceUsd: '0.0019',
  liquidity: { usd: 1_000 },
  volume: { h24: 900_000 },
  marketCap: null,
  fdv: 190_000,
};

function clientReturning(payload: unknown, fetchedAtMs = TEST_NOW_MS): JsonGetClient {
  return {
    async getJson<T>(): Promise<JsonResponse<T>> {
      return { data: payload as T, status: 200, fetchedAtMs, url: 'https://fake.local' };
    },
  };
}

describe('DEX Screener adapter', () => {
  it('maps pairs and selects the deepest pool', async () => {
    const dex = new DexScreenerClient({ http: clientReturning([thinPair, deepPair]) });
    const { pairs, fetchedAtMs } = await dex.fetchTokenPairs(MINT);
    expect(fetchedAtMs).toBe(TEST_NOW_MS);
    expect(pairs).toHaveLength(2);

    const best = selectBestPair(pairs);
    expect(best?.pairAddress).toBe('PoolHigh');
    expect(best?.priceUsd).toBeCloseTo(0.002);
    expect(best?.marketCapUsd).toBe(200_000);
    expect(best?.liquidityUsd).toBe(50_000);
    expect(best?.volume24hUsd).toBe(120_000);
  });

  it('breaks a liquidity tie with 24h volume', () => {
    const a = { ...deepPair, pairAddress: 'A', liquidity: { usd: 100 }, volume: { h24: 10 } };
    const b = { ...deepPair, pairAddress: 'B', liquidity: { usd: 100 }, volume: { h24: 20 } };
    const pairs = [a, b].map((pair) => ({
      chainId: 'solana',
      dexId: 'pumpswap',
      pairAddress: pair.pairAddress,
      priceUsd: 1,
      marketCapUsd: 1,
      liquidityUsd: pair.liquidity.usd,
      volume24hUsd: pair.volume.h24,
      pairCreatedAtMs: null,
      rawJson: '{}',
    }));
    expect(selectBestPair(pairs)?.pairAddress).toBe('B');
  });

  it('returns a complete market observation', async () => {
    const source = new DexScreenerMarketSource(
      new DexScreenerClient({ http: clientReturning([thinPair, deepPair]) }),
    );
    const observation = await source.fetchMarket(MINT);
    expect(observation).not.toBeNull();
    expect(observation?.quality).toBe('complete');
    expect(observation?.priceUsd).toBeCloseTo(0.002);
    expect(observation?.liquidityUsd).toBe(50_000);
    expect(observation?.marketCapUsd).toBe(200_000);
    expect(observation?.fetchedAtMs).toBe(TEST_NOW_MS);
  });

  it('returns null when no pair exists', async () => {
    const source = new DexScreenerMarketSource(new DexScreenerClient({ http: clientReturning([]) }));
    await expect(source.fetchMarket(MINT)).resolves.toBeNull();
  });

  it('rejects a non-array response', async () => {
    const dex = new DexScreenerClient({ http: clientReturning({ pairs: [] }) });
    await expect(dex.fetchTokenPairs(MINT)).rejects.toBeInstanceOf(DataSourceError);
  });

  it('classifies partial and missing quotes', () => {
    expect(dexMarketQuality({ priceUsd: 1, liquidityUsd: 10 })).toBe('complete');
    expect(dexMarketQuality({ priceUsd: 1, liquidityUsd: null })).toBe('partial');
    expect(dexMarketQuality({ priceUsd: null, liquidityUsd: 10 })).toBe('partial');
    expect(dexMarketQuality({ priceUsd: null, liquidityUsd: null })).toBe('missing');
  });
});
