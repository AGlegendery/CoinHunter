import { describe, expect, it } from 'vitest';
import { parseHuntArgs, runHuntCommand } from '../src/cli/hunt.js';
import type { Thresholds } from '../src/config/thresholds.js';
import { createFixedClock, MINUTE_MS } from '../src/core/clock.js';
import type { Database } from '../src/database/client.js';
import { labelLaunchOutcome, recordLaunch } from '../src/database/repositories/creators.repository.js';
import { insertMarketSnapshot } from '../src/database/repositories/snapshots.repository.js';
import { upsertSocialTrend } from '../src/database/repositories/social.repository.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import { runHunt } from '../src/scanner/hunt.js';
import { createTestDatabase, provenance, TEST_NOW_MS, testConfig } from './helpers.js';

const MINT = 'HuntMint111111111111111111111111111111111111';
const CREATOR = 'HuntCreator11111111111111111111111111111111';
const SYMBOL = 'HUNT';

interface SeedOptions {
  readonly mint?: string;
  readonly withChain?: boolean;
  readonly withCreator?: boolean;
  readonly latestFetchedAtMs?: number;
  readonly liquidityUsd?: number;
  readonly marketCapUsd?: number;
  readonly volume24hUsd?: number;
}

function seedCandidate(database: Database, options: SeedOptions = {}): void {
  const mint = options.mint ?? MINT;
  const createdMs = TEST_NOW_MS - 10 * MINUTE_MS;
  const withCreator = options.withCreator !== false;
  const marketProvenance = (fetchedAtMs: number) =>
    provenance({ source: 'pumpfun-frontend-v3', fetchedAtMs });

  upsertToken(database, {
    mint,
    name: 'Hunt Token',
    symbol: SYMBOL,
    creatorWallet: withCreator ? CREATOR : null,
    createdAtMs: createdMs,
    provenance: marketProvenance(createdMs),
  });

  if (withCreator) {
    recordLaunch(database, {
      creatorWallet: CREATOR,
      tokenMint: mint,
      launchedAtMs: createdMs,
      observedAtMs: createdMs,
      provenance: marketProvenance(createdMs),
    });
  }

  // Earlier observation establishes a price history so momentum is computable.
  insertMarketSnapshot(database, {
    tokenMint: mint,
    capturedAtMs: TEST_NOW_MS - 5 * MINUTE_MS,
    priceUsd: 0.001,
    marketCapUsd: 100_000,
    liquidityUsd: 10_000,
    volume24hUsd: 40_000,
    provenance: marketProvenance(TEST_NOW_MS - 5 * MINUTE_MS),
  });

  const capturedAtMs = TEST_NOW_MS - MINUTE_MS;
  const fetchedAtMs = options.latestFetchedAtMs ?? capturedAtMs;
  insertMarketSnapshot(database, {
    tokenMint: mint,
    capturedAtMs,
    priceUsd: 0.0015,
    marketCapUsd: options.marketCapUsd ?? 150_000,
    liquidityUsd: options.liquidityUsd ?? 12_000,
    volume24hUsd: options.volume24hUsd ?? 60_000,
    provenance: marketProvenance(fetchedAtMs),
  });

  if (options.withChain !== false) {
    insertMarketSnapshot(database, {
      tokenMint: mint,
      capturedAtMs,
      top10HolderPct: 30,
      holderCount: null,
      provenance: {
        source: 'solana-rpc-public',
        fetchedAtMs,
        status: 'ok',
        quality: 'complete',
      },
    });
  }
}

function hunt(database: Database, thresholds?: Thresholds) {
  return runHunt({
    database,
    config: testConfig(),
    clock: createFixedClock(TEST_NOW_MS),
    thresholds,
  });
}

describe('hunt target finder', () => {
  it('scores a complete candidate and persists the analysis, features and signal', () => {
    const database = createTestDatabase();
    seedCandidate(database);

    const result = hunt(database);

    expect(result.candidatesConsidered).toBe(1);
    expect(result.targets).toHaveLength(1);
    expect(result.analysesWritten).toBe(1);
    expect(result.signalsWritten).toBe(1);

    const target = result.targets[0];
    expect(target).toBeDefined();
    expect(target?.opportunityScore).toBe(66);
    expect(target?.rugRiskScore).toBe(44);
    expect(target?.confidence).toBeCloseTo(0.6, 5);
    expect(target?.status).toBe('watchlist');
    expect(target?.entryPriceUsd).toBeCloseTo(0.0015, 10);
    expect(target?.maxEntryPriceUsd).toBeCloseTo(0.0015225, 10);
    expect(target?.stopLossUsd).toBeCloseTo(0.00123, 10);
    expect(target?.invalidatedBelowUsd).toBeCloseTo(0.00117, 10);
    expect(target?.target1Usd).toBeCloseTo(0.00195, 10);
    expect(target?.target2Usd).toBeCloseTo(0.0024, 10);
    expect(target?.target3Usd).toBeCloseTo(0.0033, 10);
    expect(target?.analysisId).not.toBeNull();
    expect(target?.signalId).not.toBeNull();

    const signal = database.driver.get<{
      status: string;
      opportunity_score: number;
      rug_risk_score: number;
      data_quality: string;
    }>('SELECT status, opportunity_score, rug_risk_score, data_quality FROM signals WHERE id = ?', [
      target?.signalId ?? 0,
    ]);
    expect(signal).toEqual({
      status: 'watchlist',
      opportunity_score: 66,
      rug_risk_score: 44,
      data_quality: 'complete',
    });

    const features = database.driver.all<{
      feature_name: string;
      raw_value: number | null;
      normalized_value: number | null;
    }>(
      'SELECT feature_name, raw_value, normalized_value FROM feature_vectors WHERE analysis_id = ? ORDER BY feature_name',
      [target?.analysisId ?? 0],
    );
    const byName = new Map(features.map((row) => [row.feature_name, row]));
    expect(byName.get('market_momentum_pct')?.raw_value).toBeCloseTo(50, 6);
    expect(byName.get('trading_volume_to_liquidity')?.raw_value).toBeCloseTo(5, 6);
    expect(byName.get('liquidity_to_market_cap')?.raw_value).toBeCloseTo(0.08, 6);
    expect(byName.get('top10_holder_pct')?.raw_value).toBe(30);
    expect(byName.get('top10_holder_pct')?.normalized_value).toBe(70);
    expect(byName.get('risk_holder_concentration')?.normalized_value).toBe(30);
    expect(byName.get('creator_risk_score')?.raw_value).toBe(60);
    expect(byName.get('risk_negative_momentum')?.normalized_value).toBe(0);
  });

  it('returns insufficient_data and writes no signal when chain evidence is missing', () => {
    const database = createTestDatabase();
    seedCandidate(database, { withChain: false });

    const result = hunt(database);

    expect(result.targets).toHaveLength(0);
    expect(result.signalsWritten).toBe(0);
    expect(result.analysesWritten).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.status).toBe('insufficient_data');
    expect(result.skipped[0]?.reasons).toContain('data_quality_missing');
    expect(result.skipped[0]?.reasons).toContain('source_missing:chain');

    const analysis = database.driver.get<{
      status: string;
      opportunity_score: number | null;
      rug_risk_score: number | null;
    }>('SELECT status, opportunity_score, rug_risk_score FROM ai_analyses');
    expect(analysis).toEqual({
      status: 'insufficient_data',
      opportunity_score: null,
      rug_risk_score: null,
    });

    const signalCount = database.driver.get<{ c: number }>('SELECT COUNT(*) AS c FROM signals');
    expect(signalCount?.c).toBe(0);
  });

  it('blocks a candidate whose observations are older than the freshness budget', () => {
    const database = createTestDatabase();
    seedCandidate(database, { latestFetchedAtMs: TEST_NOW_MS - 10 * MINUTE_MS });

    const result = hunt(database);

    expect(result.targets).toHaveLength(0);
    expect(result.signalsWritten).toBe(0);
    expect(result.skipped[0]?.status).toBe('insufficient_data');
    expect(result.skipped[0]?.reasons).toContain('data_stale');
  });

  it('applies an enabled hard-block rule and still records the analysis', () => {
    const database = createTestDatabase();
    seedCandidate(database);
    const config = testConfig();
    const thresholds: Thresholds = {
      ...config.thresholds,
      hardBlockRules: config.thresholds.hardBlockRules.map((rule) =>
        rule.id === 'liquidity_below_minimum'
          ? { ...rule, enabled: true, params: { ...rule.params, minLiquidityUsd: 20_000 } }
          : rule,
      ),
    };

    const result = hunt(database, thresholds);

    expect(result.targets).toHaveLength(0);
    expect(result.signalsWritten).toBe(0);
    expect(result.analysesWritten).toBe(1);
    expect(result.skipped[0]?.status).toBe('filtered');
    expect(result.skipped[0]?.reasons.some((reason) => reason.startsWith('hard_block:liquidity_below_minimum'))).toBe(
      true,
    );

    const analysis = database.driver.get<{ hard_block_reasons_json: string }>(
      'SELECT hard_block_reasons_json FROM ai_analyses',
    );
    expect(analysis?.hard_block_reasons_json).toContain('hard_block:liquidity_below_minimum');
  });

  it('blocks a creator with a labelled prior rug when that rule is enabled', () => {
    const database = createTestDatabase();
    seedCandidate(database);
    labelLaunchOutcome(database, {
      creatorWallet: CREATOR,
      tokenMint: MINT,
      outcome: 'rug',
      labeledAtMs: TEST_NOW_MS - 5 * MINUTE_MS,
      labelSource: 'test',
    });
    const config = testConfig();
    const thresholds: Thresholds = {
      ...config.thresholds,
      hardBlockRules: config.thresholds.hardBlockRules.map((rule) =>
        rule.id === 'creator_prior_rug' ? { ...rule, enabled: true } : rule,
      ),
    };

    const result = hunt(database, thresholds);

    expect(result.targets).toHaveLength(0);
    expect(result.signalsWritten).toBe(0);
    expect(
      result.skipped[0]?.reasons.some((reason) => reason.startsWith('hard_block:creator_prior_rug')),
    ).toBe(true);
  });

  it('fails closed when an enabled hard block has no evidence to evaluate', () => {
    const cases: { rule: string; withCreator: boolean }[] = [
      { rule: 'creator_unknown', withCreator: false },
      { rule: 'creator_prior_rug', withCreator: false },
      { rule: 'early_cluster_holding_high', withCreator: true },
      { rule: 'curve_stalled', withCreator: true },
      { rule: 'few_independent_buyers', withCreator: true },
      { rule: 'post_migration_dump', withCreator: true },
    ];

    for (const testCase of cases) {
      const database = createTestDatabase();
      seedCandidate(database, { withCreator: testCase.withCreator });
      const config = testConfig();
      const thresholds: Thresholds = {
        ...config.thresholds,
        hardBlockRules: config.thresholds.hardBlockRules.map((rule) =>
          rule.id === testCase.rule ? { ...rule, enabled: true } : rule,
        ),
      };

      const result = hunt(database, thresholds);

      expect(result.targets, testCase.rule).toHaveLength(0);
      expect(result.signalsWritten, testCase.rule).toBe(0);
      expect(
        result.skipped[0]?.reasons.some((reason) =>
          reason.startsWith(`hard_block:${testCase.rule}`),
        ),
        testCase.rule,
      ).toBe(true);
    }
  });

  it('uses social mentions when present without requiring them', () => {
    const database = createTestDatabase();
    seedCandidate(database);
    upsertSocialTrend(database, {
      term: MINT,
      source: 'mastodon-tag-rss',
      windowStartMs: TEST_NOW_MS - 10 * MINUTE_MS,
      windowEndMs: TEST_NOW_MS - 5 * MINUTE_MS,
      mentionCount: 10,
      independentAuthorCount: 10,
      growthRate: null,
      sourceFetchedAtMs: TEST_NOW_MS - MINUTE_MS,
      sourceStatus: 'ok',
      dataQuality: 'complete',
    });

    const result = hunt(database);

    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]?.confidence).toBeCloseTo(0.8, 5);
    expect(result.targets[0]?.opportunityScore).toBe(74);

    const social = database.driver.get<{ raw_value: number | null; normalized_value: number | null }>(
      `SELECT raw_value, normalized_value
         FROM feature_vectors
        WHERE feature_name = 'social_mentions_latest_window'`,
    );
    expect(social).toEqual({ raw_value: 10, normalized_value: 100 });
  });

  it('ignores tokens outside the configured age and liquidity window', () => {
    const database = createTestDatabase();
    seedCandidate(database, { mint: 'LowLiquidityMint111111111111111111111111111111', liquidityUsd: 50 });
    seedCandidate(database, { mint: 'TooLargeMint11111111111111111111111111111111', marketCapUsd: 600_000 });

    const result = hunt(database);

    expect(result.candidatesConsidered).toBe(0);
    expect(result.targets).toHaveLength(0);
    expect(result.skipped).toHaveLength(0);
    expect(result.analysesWritten).toBe(0);
    expect(result.signalsWritten).toBe(0);
  });

  it('does nothing on an empty database', () => {
    const result = hunt(createTestDatabase());

    expect(result.candidatesConsidered).toBe(0);
    expect(result.targets).toHaveLength(0);
    expect(result.skipped).toHaveLength(0);
    expect(result.analysesWritten).toBe(0);
    expect(result.signalsWritten).toBe(0);
  });
});

describe('hunt argument parsing', () => {
  const thresholds = testConfig().thresholds;

  it('defaults to a refreshing run with the configured candidate limit', () => {
    const parsed = parseHuntArgs([], thresholds);
    expect(parsed).toEqual({
      ok: true,
      args: { refresh: true, limit: thresholds.signal.hunt.candidateLimit, json: false },
    });
  });

  it('parses --no-refresh, --limit and --json', () => {
    const parsed = parseHuntArgs(['--no-refresh', '--limit=5', '--json'], thresholds);
    expect(parsed).toEqual({ ok: true, args: { refresh: false, limit: 5, json: true } });
  });

  it('rejects an out-of-range limit and an unknown option', () => {
    expect(parseHuntArgs(['--limit=0'], thresholds)).toEqual({
      ok: false,
      error: '--limit must be 1..100',
    });
    expect(parseHuntArgs(['--limit=101'], thresholds)).toEqual({
      ok: false,
      error: '--limit must be 1..100',
    });
    expect(parseHuntArgs(['--bogus'], thresholds)).toEqual({
      ok: false,
      error: 'unrecognized option "--bogus"',
    });
  });
});

describe('hunt command', () => {
  it('prints a ranked target without touching the network in --no-refresh mode', async () => {
    const database = createTestDatabase();
    seedCandidate(database);
    const lines: string[] = [];

    const exitCode = await runHuntCommand({
      config: testConfig(),
      argv: ['--no-refresh'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print: (line) => lines.push(line),
    });

    const output = lines.join('\n');
    expect(exitCode).toBe(0);
    expect(output).toContain('Pump AI Hunter');
    expect(output).toContain('Candidates: 1');
    expect(output).toContain('$HUNT');
    expect(output).toContain('status=watchlist');
    expect(output).toContain('entry=');
    expect(output).toContain('Analysis only.');
  });

  it('emits one JSON object in --json mode', async () => {
    const database = createTestDatabase();
    seedCandidate(database);
    const lines: string[] = [];

    const exitCode = await runHuntCommand({
      config: testConfig(),
      argv: ['--no-refresh', '--json'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print: (line) => lines.push(line),
    });

    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? '{}') as {
      refresh: unknown;
      targets: { symbol: string; opportunityScore: number }[];
    };
    expect(payload.refresh).toBeNull();
    expect(payload.targets).toHaveLength(1);
    expect(payload.targets[0]?.symbol).toBe(SYMBOL);
    expect(payload.targets[0]?.opportunityScore).toBe(66);
  });

  it('prints usage and exits 1 for an invalid option', async () => {
    const lines: string[] = [];

    const exitCode = await runHuntCommand({
      config: testConfig(),
      argv: ['--limit=0'],
      database: createTestDatabase(),
      print: (line) => lines.push(line),
    });

    const output = lines.join('\n');
    expect(exitCode).toBe(1);
    expect(output).toContain('hunt: --limit must be 1..100');
    expect(output).toContain('Usage: npm run hunt');
  });
});
