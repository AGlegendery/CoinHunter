import { describe, expect, it } from 'vitest';
import { DataSourceError } from '../src/core/errors.js';
import type { JsonResponse } from '../src/core/http.js';
import {
  PumpFunClient,
  PumpFunMarketSource,
  marketQuality,
  type JsonGetClient,
} from '../src/sources/pumpfun.js';
import { TEST_NOW_MS } from './helpers.js';

const MINT = '8K2atwQZ9tq7frXVTcG2vnLyJUkuBmh64XshV7KDx8Se';
const SECOND_MINT = `SecondMint${'2'.repeat(34)}`;

const coinFixture = {
  mint: MINT,
  initialized: true,
  name: 'Lmfao',
  symbol: 'LMFAO',
  description: 'Lmfao ($LMFAO): lmfao.',
  creator: '3KBUuqsAirs4KpvFj91hTrGm5KGPsh5eLud45MWDqz7E',
  created_timestamp: 1_795_910_594_000,
  complete: false,
  total_supply: 1_000_000_000_000_000,
  market_cap: 28.143388646491378,
  market_cap_usd: 1982.8820363314433,
  market_cap_quote: 28.143388646491378,
  usd_market_cap: 1982.8820363314433,
  price_usd: 0.000001982882036331,
  canonical_pool_liquidity_usd: 6.95865744467591,
  volume_1h_usd: 6.958696863579576,
  volume_24h_usd: 6.958696863579576,
  fdv_usd: 1982.8820363314433,
  virtual_token_reserves: 1_069_479_081_217_620,
  virtual_sol_reserves: 30_098_765_432,
  pool_address: 'E8iFdXU4eJtNZPzZYTr3iSthfoMjeer4row9iPJ6TUUj',
  security_verdict: { verdict: 'allow', reasons: ['benign'] },
};

function clientReturning(payload: unknown, fetchedAtMs = TEST_NOW_MS): JsonGetClient {
  return {
    async getJson<T>(): Promise<JsonResponse<T>> {
      return { data: payload as T, status: 200, fetchedAtMs, url: 'https://fake.local' };
    },
  };
}

describe('pump.fun frontend adapter', () => {
  it('maps the verified /coins-v3 shape', async () => {
    const paths: string[] = [];
    const client: JsonGetClient = {
      async getJson<T>(path: string): Promise<JsonResponse<T>> {
        paths.push(path);
        return { data: coinFixture as T, status: 200, fetchedAtMs: TEST_NOW_MS, url: 'fake' };
      },
    };
    const pumpfun = new PumpFunClient({ http: client });
    const coin = await pumpfun.fetchCoin(MINT);

    expect(paths).toEqual([`coins-v3/${MINT}`]);
    expect(coin.name).toBe('Lmfao');
    expect(coin.symbol).toBe('LMFAO');
    expect(coin.creatorWallet).toBe(coinFixture.creator);
    expect(coin.createdAtMs).toBe(coinFixture.created_timestamp);
    expect(coin.isGraduated).toBe(false);
    expect(coin.priceUsd).toBeCloseTo(0.000001982882036331);
    expect(coin.marketCapUsd).toBeCloseTo(1982.8820363314433);
    expect(coin.liquidityUsd).toBeCloseTo(6.95865744467591);
    expect(coin.volume24hUsd).toBeCloseTo(6.958696863579576);
    expect(coin.fetchedAtMs).toBe(TEST_NOW_MS);
    expect(coin.rawJson).toContain('"mint"');
  });

  it('rejects a payload for a different mint', async () => {
    const pumpfun = new PumpFunClient({ http: clientReturning({ ...coinFixture, mint: 'OtherMint' }) });
    await expect(pumpfun.fetchCoin(MINT)).rejects.toBeInstanceOf(DataSourceError);
  });

  it('rejects a non-array /coins response', async () => {
    const pumpfun = new PumpFunClient({ http: clientReturning({ not: 'an array' }) });
    await expect(pumpfun.fetchLatest(5)).rejects.toBeInstanceOf(DataSourceError);
  });

  it('skips unparsable coins in the newest list', async () => {
    const pumpfun = new PumpFunClient({
      http: clientReturning([coinFixture, { mint: 'short' }, { ...coinFixture, mint: SECOND_MINT }]),
    });
    const coins = await pumpfun.fetchLatest(3);
    expect(coins.map((coin) => coin.mint)).toEqual([MINT, SECOND_MINT]);
  });

  it('marks a quote without a market cap as partial', async () => {
    const pumpfun = new PumpFunClient({
      http: clientReturning({ ...coinFixture, market_cap_usd: null, usd_market_cap: null }),
    });
    const source = new PumpFunMarketSource(pumpfun);
    const observation = await source.fetchMarket(MINT);
    expect(observation?.quality).toBe('partial');
    expect(observation?.priceUsd).toBeCloseTo(0.000001982882036331);
  });

  it('treats a near-zero reported liquidity as unusable evidence', async () => {
    const pumpfun = new PumpFunClient({
      http: clientReturning({ ...coinFixture, canonical_pool_liquidity_usd: 7.09e-8 }),
    });
    const source = new PumpFunMarketSource(pumpfun);
    const observation = await source.fetchMarket(MINT);
    expect(observation?.quality).toBe('partial');
    expect(observation?.liquidityUsd).toBeNull();
    expect(observation?.priceUsd).toBeCloseTo(0.000001982882036331);
  });

  it('returns no observation when both price and market cap are missing', async () => {
    const pumpfun = new PumpFunClient({
      http: clientReturning({
        ...coinFixture,
        price_usd: null,
        market_cap_usd: null,
        usd_market_cap: null,
      }),
    });
    const source = new PumpFunMarketSource(pumpfun);
    await expect(source.fetchMarket(MINT)).resolves.toBeNull();
  });

  it('classifies quality consistently', () => {
    expect(marketQuality({ priceUsd: 1, marketCapUsd: 1 })).toBe('complete');
    expect(marketQuality({ priceUsd: 1, marketCapUsd: null })).toBe('partial');
    expect(marketQuality({ priceUsd: null, marketCapUsd: 1 })).toBe('partial');
    expect(marketQuality({ priceUsd: null, marketCapUsd: null })).toBe('missing');
    expect(marketQuality({ priceUsd: 0, marketCapUsd: 0 })).toBe('missing');
  });
});
