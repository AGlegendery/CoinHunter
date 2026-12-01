import { describe, expect, it } from 'vitest';
import { createFixedClock, MINUTE_MS } from '../src/core/clock.js';
import { CircuitOpenError, DataQualityError, RateLimitError } from '../src/core/errors.js';
import { createTestDatabase, provenance, testConfig, TEST_NOW_MS } from './helpers.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import {
  insertMarketSnapshot,
  listMarketSnapshots,
} from '../src/database/repositories/snapshots.repository.js';
import { runScanCycle } from '../src/scanner/cycle.js';
import { backfillLatest, createDiscoveryIngestor } from '../src/scanner/discovery.js';
import { runScanner } from '../src/scanner/scanner.js';
import type {
  ChainObservation,
  ChainSource,
  DiscoveredCoin,
  MarketObservation,
  MarketSource,
  ScannerSources,
} from '../src/sources/types.js';

function mintOf(label: string): string {
  return `${label}${'1'.repeat(44 - label.length)}`;
}

function seed(database: ReturnType<typeof createTestDatabase>, mint: string, firstSeenAtMs: number, graduated = false): void {
  upsertToken(database, {
    mint,
    name: `Token ${mint.slice(0, 4)}`,
    symbol: 'TST',
    creatorWallet: `Creator${mint.slice(0, 8)}`,
    createdAtMs: firstSeenAtMs,
    isGraduated: graduated,
    provenance: provenance({ fetchedAtMs: firstSeenAtMs }),
  });
}

function marketObservation(overrides: Partial<MarketObservation> = {}): MarketObservation {
  return {
    priceUsd: 0.001,
    marketCapUsd: 1_000,
    liquidityUsd: 50,
    volume24hUsd: 10,
    quality: 'complete',
    fetchedAtMs: TEST_NOW_MS,
    ...overrides,
  };
}

class FakeMarket implements MarketSource {
  readonly id: string;
  readonly calls: string[] = [];
  private readonly handler: (mint: string) => MarketObservation | null | Promise<MarketObservation | null>;

  constructor(id: string, handler: (mint: string) => MarketObservation | null | Promise<MarketObservation | null>) {
    this.id = id;
    this.handler = handler;
  }

  async fetchMarket(mint: string): Promise<MarketObservation | null> {
    this.calls.push(mint);
    return this.handler(mint);
  }
}

class FakeChain implements ChainSource {
  readonly id: string;
  readonly calls: string[] = [];
  private readonly handler: (mint: string) => ChainObservation | null;

  constructor(id: string, handler: (mint: string) => ChainObservation | null) {
    this.id = id;
    this.handler = handler;
  }

  async fetchHolders(mint: string): Promise<ChainObservation | null> {
    this.calls.push(mint);
    return this.handler(mint);
  }
}

function chainObservation(overrides: Partial<ChainObservation> = {}): ChainObservation {
  return {
    top10HolderPct: 42.5,
    holderCount: null,
    quality: 'complete',
    fetchedAtMs: TEST_NOW_MS,
    ...overrides,
  };
}

describe('scan cycle', () => {
  it('stores one market row and one chain row per token, with separate provenance', async () => {
    const database = createTestDatabase();
    const pre = mintOf('A');
    const graduated = mintOf('B');
    seed(database, pre, TEST_NOW_MS - 10 * MINUTE_MS);
    seed(database, graduated, TEST_NOW_MS - 20 * MINUTE_MS, true);

    const pumpfun = new FakeMarket('pumpfun-frontend-v3', () => marketObservation());
    const dexscreener = new FakeMarket('dexscreener', () =>
      marketObservation({ priceUsd: 0.002, marketCapUsd: 2_000 }),
    );
    const chain = new FakeChain('solana-rpc-public', () => chainObservation());

    const result = await runScanCycle({
      database,
      sources: { pumpfun, dexscreener, chain },
      clock: createFixedClock(TEST_NOW_MS),
      limit: 10,
      maxAgeMs: 60 * MINUTE_MS,
    });

    expect(result.tokensConsidered).toBe(2);
    expect(result.marketSnapshots).toBe(2);
    expect(result.chainSnapshots).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.failures).toEqual([]);
    expect(pumpfun.calls).toEqual([pre]);
    expect(dexscreener.calls).toEqual([graduated]);

    const preRows = listMarketSnapshots(database, pre);
    expect(preRows).toHaveLength(2);
    expect(preRows.map((row) => row.source).sort()).toEqual([
      'pumpfun-frontend-v3',
      'solana-rpc-public',
    ]);

    const marketRow = database.driver.get<{
      source: string;
      source_status: string;
      data_quality: string;
      price_usd: number;
      source_fetched_at_ms: number;
    }>(
      `SELECT source, source_status, data_quality, price_usd, source_fetched_at_ms
         FROM market_snapshots WHERE token_mint = ? AND source = 'pumpfun-frontend-v3'`,
      [pre],
    );
    expect(marketRow).toEqual({
      source: 'pumpfun-frontend-v3',
      source_status: 'ok',
      data_quality: 'complete',
      price_usd: 0.001,
      source_fetched_at_ms: TEST_NOW_MS,
    });

    const chainRow = database.driver.get<{ top10_holder_pct: number; holder_count: number | null }>(
      `SELECT top10_holder_pct, holder_count FROM market_snapshots
        WHERE token_mint = ? AND source = 'solana-rpc-public'`,
      [pre],
    );
    expect(chainRow?.top10_holder_pct).toBeCloseTo(42.5);
    expect(chainRow?.holder_count).toBeNull();
  });

  it('bounds the cycle by token age and by limit, newest first', async () => {
    const database = createTestDatabase();
    const old = mintOf('O');
    const newest = mintOf('N');
    const middle = mintOf('M');
    const oldestFresh = mintOf('F');
    seed(database, old, TEST_NOW_MS - 120 * MINUTE_MS);
    seed(database, newest, TEST_NOW_MS - 10 * MINUTE_MS);
    seed(database, middle, TEST_NOW_MS - 20 * MINUTE_MS);
    seed(database, oldestFresh, TEST_NOW_MS - 30 * MINUTE_MS);

    const pumpfun = new FakeMarket('pumpfun-frontend-v3', () => marketObservation());
    const result = await runScanCycle({
      database,
      sources: {
        pumpfun,
        dexscreener: new FakeMarket('dexscreener', () => null),
        chain: null,
      },
      clock: createFixedClock(TEST_NOW_MS),
      limit: 2,
      maxAgeMs: 60 * MINUTE_MS,
    });

    expect(result.tokensConsidered).toBe(2);
    expect(pumpfun.calls).toEqual([newest, middle]);
    expect(pumpfun.calls).not.toContain(old);
  });

  it('isolates a failing token and keeps the rest of the cycle', async () => {
    const database = createTestDatabase();
    const bad = mintOf('X');
    const good = mintOf('G');
    seed(database, bad, TEST_NOW_MS - 5 * MINUTE_MS);
    seed(database, good, TEST_NOW_MS - 10 * MINUTE_MS);

    const pumpfun = new FakeMarket('pumpfun-frontend-v3', (mint) => {
      if (mint === bad) throw new Error('upstream exploded');
      return marketObservation();
    });
    const chain = new FakeChain('solana-rpc-public', () => chainObservation());

    const result = await runScanCycle({
      database,
      sources: { pumpfun, dexscreener: new FakeMarket('dexscreener', () => null), chain },
      clock: createFixedClock(TEST_NOW_MS),
      limit: 10,
      maxAgeMs: 60 * MINUTE_MS,
    });

    expect(result.marketSnapshots).toBe(1);
    expect(result.chainSnapshots).toBe(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.mint).toBe(bad);
    expect(result.failures[0]?.reason).toContain('upstream exploded');
  });

  it('stops calling a source once its circuit opens', async () => {
    const database = createTestDatabase();
    const first = mintOf('A');
    const second = mintOf('B');
    seed(database, first, TEST_NOW_MS - 5 * MINUTE_MS);
    seed(database, second, TEST_NOW_MS - 10 * MINUTE_MS);

    const pumpfun = new FakeMarket('pumpfun-frontend-v3', () => {
      throw new CircuitOpenError('pumpfun-frontend-v3', TEST_NOW_MS + 60_000);
    });
    const chain = new FakeChain('solana-rpc-public', () => chainObservation());

    const result = await runScanCycle({
      database,
      sources: { pumpfun, dexscreener: new FakeMarket('dexscreener', () => null), chain },
      clock: createFixedClock(TEST_NOW_MS),
      limit: 10,
      maxAgeMs: 60 * MINUTE_MS,
    });

    expect(pumpfun.calls).toEqual([first]);
    expect(result.marketSnapshots).toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.chainSnapshots).toBe(2);
  });

  it('stops calling a source for the cycle once it is rate limited', async () => {
    const database = createTestDatabase();
    const first = mintOf('A');
    const second = mintOf('B');
    seed(database, first, TEST_NOW_MS - 5 * MINUTE_MS);
    seed(database, second, TEST_NOW_MS - 10 * MINUTE_MS);

    const pumpfun = new FakeMarket('pumpfun-frontend-v3', () => marketObservation());
    const chain = new FakeChain('solana-rpc-public', () => {
      throw new RateLimitError('solana-rpc-public rate limited the request');
    });

    const result = await runScanCycle({
      database,
      sources: { pumpfun, dexscreener: new FakeMarket('dexscreener', () => null), chain },
      clock: createFixedClock(TEST_NOW_MS),
      limit: 10,
      maxAgeMs: 60 * MINUTE_MS,
    });

    expect(chain.calls).toEqual([first]);
    expect(result.marketSnapshots).toBe(2);
    expect(result.chainSnapshots).toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.reason).toContain('rate limited');
  });

  it('falls back to the alternate market source when the primary has no quote', async () => {
    const database = createTestDatabase();
    const graduated = mintOf('G');
    seed(database, graduated, TEST_NOW_MS - 5 * MINUTE_MS, true);

    const dexscreener = new FakeMarket('dexscreener', () => null);
    const pumpfun = new FakeMarket('pumpfun-frontend-v3', () =>
      marketObservation({ priceUsd: 0.003, marketCapUsd: 3_000 }),
    );

    const result = await runScanCycle({
      database,
      sources: { pumpfun, dexscreener, chain: null },
      clock: createFixedClock(TEST_NOW_MS),
      limit: 10,
      maxAgeMs: 60 * MINUTE_MS,
    });

    expect(dexscreener.calls).toEqual([graduated]);
    expect(pumpfun.calls).toEqual([graduated]);
    expect(result.marketSnapshots).toBe(1);
    expect(result.failures).toEqual([]);

    const rows = listMarketSnapshots(database, graduated);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe('pumpfun-frontend-v3');
    expect(rows[0]?.price_usd).toBeCloseTo(0.003);
  });

  it('skips a token when the source has no usable quote', async () => {
    const database = createTestDatabase();
    seed(database, mintOf('A'), TEST_NOW_MS - 5 * MINUTE_MS);

    const result = await runScanCycle({
      database,
      sources: {
        pumpfun: new FakeMarket('pumpfun-frontend-v3', () => null),
        dexscreener: new FakeMarket('dexscreener', () => null),
        chain: null,
      },
      clock: createFixedClock(TEST_NOW_MS),
      limit: 10,
      maxAgeMs: 60 * MINUTE_MS,
    });

    expect(result.tokensConsidered).toBe(1);
    expect(result.marketSnapshots).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.failures).toEqual([]);
  });
});

describe('discovery ingest', () => {
  it('records token identity, creator history and migration flags', () => {
    const database = createTestDatabase();
    const clock = createFixedClock(TEST_NOW_MS);
    const ingestor = createDiscoveryIngestor({ database, clock });
    const mint = mintOf('D');
    const creator = 'CreatorWallet1111111111111111111111111111111';

    ingestor.handle({
      kind: 'new_token',
      mint,
      name: 'Discovered',
      symbol: 'DSC',
      creatorWallet: creator,
      marketCapSol: 28,
      raw: { mint, txType: 'create' },
    });

    const token = database.driver.get<{ name: string; source: string; data_quality: string }>(
      'SELECT name, source, data_quality FROM tokens WHERE mint = ?',
      [mint],
    );
    expect(token).toEqual({ name: 'Discovered', source: 'pumpportal-ws', data_quality: 'complete' });

    const creatorRow = database.driver.get<{ launches_observed: number; is_known: number }>(
      'SELECT launches_observed, is_known FROM creators WHERE wallet_address = ?',
      [creator],
    );
    expect(creatorRow).toEqual({ launches_observed: 1, is_known: 0 });

    ingestor.handle({
      kind: 'migration',
      mint,
      pool: 'pump-amm',
      raw: { mint, txType: 'migrate' },
    });

    const migrated = database.driver.get<{ is_graduated: number; migrated_to_pumpswap: number }>(
      'SELECT is_graduated, migrated_to_pumpswap FROM tokens WHERE mint = ?',
      [mint],
    );
    expect(migrated).toEqual({ is_graduated: 1, migrated_to_pumpswap: 1 });
    expect(ingestor.counters).toEqual({ newTokens: 1, migrations: 1, errors: 0 });
  });

  it('keeps a partial identity when the event lacks name or creator', () => {
    const database = createTestDatabase();
    const ingestor = createDiscoveryIngestor({ database, clock: createFixedClock(TEST_NOW_MS) });
    const mint = mintOf('P');

    ingestor.handle({ kind: 'new_token', mint, raw: { mint, txType: 'create' } });

    const token = database.driver.get<{ data_quality: string; name: string | null }>(
      'SELECT data_quality, name FROM tokens WHERE mint = ?',
      [mint],
    );
    expect(token).toEqual({ data_quality: 'partial', name: null });
  });

  it('backfills the newest list and records creator launches only from real timestamps', async () => {
    const database = createTestDatabase();
    const first = mintOf('A');
    const future = mintOf('F');
    const coins: DiscoveredCoin[] = [
      {
        mint: first,
        name: 'First',
        symbol: 'FST',
        creatorWallet: 'CreatorFirst111111111111111111111111111111',
        createdAtMs: TEST_NOW_MS - 1_000,
        isGraduated: false,
        fetchedAtMs: TEST_NOW_MS,
        rawJson: '{}',
      },
      {
        mint: future,
        name: 'Future',
        symbol: 'FUT',
        creatorWallet: 'CreatorFuture11111111111111111111111111111',
        createdAtMs: TEST_NOW_MS + 1_000,
        isGraduated: false,
        fetchedAtMs: TEST_NOW_MS,
        rawJson: '{}',
      },
    ];

    const processed = await backfillLatest({
      database,
      discovery: { fetchLatest: async () => coins },
      limit: 2,
      clock: createFixedClock(TEST_NOW_MS),
    });

    expect(processed).toBe(2);
    const launches = database.driver.all<{ token_mint: string }>(
      'SELECT token_mint FROM creator_launches ORDER BY token_mint',
    );
    expect(launches.map((row) => row.token_mint)).toEqual([first]);
  });
});

describe('scanner loop', () => {
  it('runs one cycle in --once mode without a websocket', async () => {
    const database = createTestDatabase();
    seed(database, mintOf('A'), TEST_NOW_MS - 5 * MINUTE_MS);
    const pumpfun = new FakeMarket('pumpfun-frontend-v3', () => marketObservation());
    const sources: ScannerSources = {
      discovery: { fetchLatest: async () => [] },
      pumpfun,
      dexscreener: new FakeMarket('dexscreener', () => null),
      chain: null,
    };
    const cycles: number[] = [];

    const summary = await runScanner({
      config: testConfig(),
      database,
      sources,
      clock: createFixedClock(TEST_NOW_MS),
      once: true,
      discoveryEnabled: false,
      discoverySeconds: 0,
      limit: 10,
      maxAgeMs: 60 * MINUTE_MS,
      onCycle: (result) => cycles.push(result.marketSnapshots),
    });

    expect(summary.cycles).toBe(1);
    expect(summary.reason).toBe('once');
    expect(summary.discovery).toBeNull();
    expect(summary.lastCycle?.marketSnapshots).toBe(1);
    expect(cycles).toEqual([1]);
  });
});

describe('market snapshot repository guardrails', () => {
  it('is idempotent per mint, capture time and source, and refuses empty rows', () => {
    const database = createTestDatabase();
    const mint = mintOf('S');
    seed(database, mint, TEST_NOW_MS - MINUTE_MS);

    const input = {
      tokenMint: mint,
      capturedAtMs: TEST_NOW_MS,
      priceUsd: 1,
      provenance: provenance(),
    };
    expect(insertMarketSnapshot(database, input)).not.toBeNull();
    expect(insertMarketSnapshot(database, input)).toBeNull();
    expect(
      insertMarketSnapshot(database, {
        ...input,
        provenance: provenance({ source: 'another-source' }),
      }),
    ).not.toBeNull();

    expect(() =>
      insertMarketSnapshot(database, {
        tokenMint: mint,
        capturedAtMs: TEST_NOW_MS + 1,
        provenance: provenance(),
      }),
    ).toThrow(DataQualityError);

    expect(() =>
      insertMarketSnapshot(database, {
        tokenMint: mint,
        capturedAtMs: TEST_NOW_MS + 1,
        priceUsd: 1,
        provenance: provenance({ quality: 'missing' }),
      }),
    ).toThrow(DataQualityError);
  });
});
