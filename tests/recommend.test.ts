import { describe, expect, it } from 'vitest';
import { runRecommendCommand } from '../src/cli/recommend.js';
import type { AppConfig } from '../src/config/index.js';
import { createFixedClock, MINUTE_MS } from '../src/core/clock.js';
import type { Database } from '../src/database/client.js';
import { recordLaunch } from '../src/database/repositories/creators.repository.js';
import { updateSettings } from '../src/database/repositories/settings.repository.js';
import { insertMarketSnapshot } from '../src/database/repositories/snapshots.repository.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import {
  buildRecommendations,
  RECOMMENDATION_ENGINE_VERSION,
} from '../src/recommendation/engine.js';
import { runHunt, type HuntTarget } from '../src/scanner/hunt.js';
import { createTestDatabase, provenance, TEST_NOW_MS, testConfig } from './helpers.js';

const MINT = 'RecommendMint11111111111111111111111111111111';
const CREATOR = 'RecommendCreator1111111111111111111111111111';
const SYMBOL = 'REC';
const BATCH_MINT_A = 'BatchMintA1111111111111111111111111111111111';
const BATCH_MINT_B = 'BatchMintB1111111111111111111111111111111111';
const BATCH_MINT_C = 'BatchMintC1111111111111111111111111111111111';

function seedCandidate(database: Database): void {
  const createdMs = TEST_NOW_MS - 10 * MINUTE_MS;
  const marketProvenance = (fetchedAtMs: number) =>
    provenance({ source: 'pumpfun-frontend-v3', fetchedAtMs });

  upsertToken(database, {
    mint: MINT,
    name: 'Recommend Token',
    symbol: SYMBOL,
    creatorWallet: CREATOR,
    createdAtMs: createdMs,
    provenance: marketProvenance(createdMs),
  });

  recordLaunch(database, {
    creatorWallet: CREATOR,
    tokenMint: MINT,
    launchedAtMs: createdMs,
    observedAtMs: createdMs,
    provenance: marketProvenance(createdMs),
  });

  insertMarketSnapshot(database, {
    tokenMint: MINT,
    capturedAtMs: TEST_NOW_MS - 5 * MINUTE_MS,
    priceUsd: 0.001,
    marketCapUsd: 100_000,
    liquidityUsd: 10_000,
    volume24hUsd: 40_000,
    provenance: marketProvenance(TEST_NOW_MS - 5 * MINUTE_MS),
  });

  const capturedAtMs = TEST_NOW_MS - MINUTE_MS;
  insertMarketSnapshot(database, {
    tokenMint: MINT,
    capturedAtMs,
    priceUsd: 0.0015,
    marketCapUsd: 150_000,
    liquidityUsd: 12_000,
    volume24hUsd: 60_000,
    provenance: marketProvenance(capturedAtMs),
  });

  insertMarketSnapshot(database, {
    tokenMint: MINT,
    capturedAtMs,
    top10HolderPct: 30,
    holderCount: null,
    provenance: {
      source: 'solana-rpc-public',
      fetchedAtMs: capturedAtMs,
      status: 'ok',
      quality: 'complete',
    },
  });
}

function configureRisk(database: Database): void {
  updateSettings(
    database,
    {
      isConfigured: true,
      budgetUsd: 100,
      maxInvestmentPerTradeUsd: 10,
      maxOpenPositions: 2,
      dailyLossLimitUsd: 0,
      maxTokenExposureUsd: 0,
      minLiquidityUsd: 5_000,
      minAiScore: 60,
      slippageBps: 300,
      feeBps: 100,
      minRiskRewardRatio: 1.5,
      maxDailyTrades: 0,
    },
    TEST_NOW_MS,
  );
}

function configWithProposalBand(proposalMin = 60): AppConfig {
  const config = testConfig();
  return {
    ...config,
    thresholds: {
      ...config.thresholds,
      scoreBands: { ...config.thresholds.scoreBands, proposalMin },
    },
  };
}

function hunt(database: Database, config: AppConfig = configWithProposalBand()) {
  return runHunt({
    database,
    config,
    clock: createFixedClock(TEST_NOW_MS),
  });
}

function fakeTarget(overrides: Partial<HuntTarget> = {}): HuntTarget {
  return {
    mint: MINT,
    name: 'Recommend Token',
    symbol: SYMBOL,
    status: 'proposed',
    opportunityScore: 80,
    rugRiskScore: 30,
    confidence: 0.8,
    dataQuality: 'complete',
    liquidityUsd: 12_000,
    entryPriceUsd: 0.0015,
    maxEntryPriceUsd: 0.0015225,
    stopLossUsd: 0.00123,
    invalidatedBelowUsd: 0.00117,
    target1Usd: 0.00195,
    target2Usd: 0.0024,
    target3Usd: 0.0033,
    reviewAtMs: TEST_NOW_MS + 30 * MINUTE_MS,
    reasons: ['momentum positive'],
    risks: ['holder concentration'],
    analysisId: null,
    signalId: null,
    ...overrides,
  };
}

describe('recommendation engine', () => {
  it('sizes a proposed target and persists the recommendation on the hunt signal', () => {
    const database = createTestDatabase();
    seedCandidate(database);
    configureRisk(database);

    const huntResult = hunt(database);
    expect(huntResult.targets[0]?.status).toBe('proposed');

    const result = buildRecommendations({
      database,
      targets: huntResult.targets,
      clock: createFixedClock(TEST_NOW_MS),
    });

    expect(RECOMMENDATION_ENGINE_VERSION).toBe('recommend-0.2.0');
    expect(result.proposedCount).toBe(1);
    expect(result.watchlistCount).toBe(0);
    expect(result.rejectedCount).toBe(0);
    expect(result.signalsUpdated).toBe(1);
    expect(result.policy.configured).toBe(true);

    const recommendation = result.recommendations[0];
    expect(recommendation).toBeDefined();
    expect(recommendation?.status).toBe('proposed');
    expect(recommendation?.suggestedInvestmentUsd).toBe(10);
    expect(recommendation?.riskRewardRatio).toBeCloseTo(1.6667, 4);
    expect(recommendation?.roundTripCostPct).toBe(8);
    expect(recommendation?.estimatedRoundTripCostUsd).toBeCloseTo(0.8, 6);
    expect(recommendation?.estimatedProfitAtTarget1Usd).toBeCloseTo(2.2, 6);
    expect(recommendation?.estimatedLossAtStopUsd).toBeCloseTo(2.6, 6);
    expect(recommendation?.breakevenPriceUsd).toBeCloseTo(0.00162, 8);
    expect(recommendation?.blockers).toEqual([]);
    expect(recommendation?.reasons.some((reason) => reason.includes('risk approved'))).toBe(true);

    const signal = database.driver.get<{
      status: string;
      suggested_investment_usd: number | null;
      reasons_json: string;
    }>('SELECT status, suggested_investment_usd, reasons_json FROM signals WHERE id = ?', [
      recommendation?.signalId ?? 0,
    ]);
    expect(signal?.status).toBe('proposed');
    expect(signal?.suggested_investment_usd).toBe(10);
    expect(signal?.reasons_json).toContain('risk approved');
  });

  it('rejects a proposed target when the risk policy is not configured', () => {
    const database = createTestDatabase();
    seedCandidate(database);

    const huntResult = hunt(database);
    const result = buildRecommendations({ database, targets: huntResult.targets });

    expect(result.rejectedCount).toBe(1);
    expect(result.proposedCount).toBe(0);
    expect(result.recommendations[0]?.suggestedInvestmentUsd).toBeNull();
    expect(
      result.recommendations[0]?.blockers.some((reason) =>
        reason.startsWith('risk_not_configured'),
      ),
    ).toBe(true);

    const signal = database.driver.get<{
      status: string;
      suggested_investment_usd: number | null;
    }>('SELECT status, suggested_investment_usd FROM signals WHERE id = ?', [
      result.recommendations[0]?.signalId ?? 0,
    ]);
    expect(signal).toEqual({ status: 'rejected', suggested_investment_usd: null });
  });

  it('keeps a hunt watchlist target unsized even when the risk policy would approve it', () => {
    const database = createTestDatabase();
    seedCandidate(database);
    configureRisk(database);

    const huntResult = hunt(database, testConfig());
    expect(huntResult.targets[0]?.status).toBe('watchlist');

    const result = buildRecommendations({ database, targets: huntResult.targets });

    expect(result.watchlistCount).toBe(1);
    expect(result.recommendations[0]?.status).toBe('watchlist');
    expect(result.recommendations[0]?.suggestedInvestmentUsd).toBeNull();
    expect(result.recommendations[0]?.reasons.some((reason) => reason.startsWith('watchlist'))).toBe(
      true,
    );

    const signal = database.driver.get<{ status: string; suggested_investment_usd: number | null }>(
      'SELECT status, suggested_investment_usd FROM signals',
    );
    expect(signal).toEqual({ status: 'watchlist', suggested_investment_usd: null });
  });

  it('never overwrites a signal the operator already accepted', () => {
    const database = createTestDatabase();
    seedCandidate(database);
    configureRisk(database);

    const huntResult = hunt(database);
    const signalId = huntResult.targets[0]?.signalId ?? 0;
    database.driver.run("UPDATE signals SET status = 'accepted' WHERE id = ?", [signalId]);

    const result = buildRecommendations({ database, targets: huntResult.targets });

    expect(result.signalsUpdated).toBe(0);
    expect(
      result.recommendations[0]?.warnings.some((warning) =>
        warning.startsWith('signal_not_updated'),
      ),
    ).toBe(true);

    const signal = database.driver.get<{ status: string; suggested_investment_usd: number | null }>(
      'SELECT status, suggested_investment_usd FROM signals WHERE id = ?',
      [signalId],
    );
    expect(signal).toEqual({ status: 'accepted', suggested_investment_usd: null });
  });

  it('fails closed when market liquidity is missing', () => {
    const database = createTestDatabase();
    configureRisk(database);

    const result = buildRecommendations({
      database,
      targets: [fakeTarget({ liquidityUsd: null })],
    });

    expect(result.rejectedCount).toBe(1);
    expect(result.recommendations[0]?.suggestedInvestmentUsd).toBeNull();
    expect(result.recommendations[0]?.blockers).toContain('risk_liquidity_missing');
  });

  it('blocks a target whose reward/risk is below the policy minimum', () => {
    const database = createTestDatabase();
    seedCandidate(database);
    configureRisk(database);
    updateSettings(database, { minRiskRewardRatio: 2 }, TEST_NOW_MS);

    const huntResult = hunt(database);
    const result = buildRecommendations({ database, targets: huntResult.targets });

    expect(result.rejectedCount).toBe(1);
    expect(
      result.recommendations[0]?.blockers.some((reason) =>
        reason.startsWith('risk_reward_below_minimum'),
      ),
    ).toBe(true);
  });

  it('allocates proposals in one run against the open-position limit', () => {
    const database = createTestDatabase();
    configureRisk(database);

    const result = buildRecommendations({
      database,
      targets: [
        fakeTarget({ mint: BATCH_MINT_A }),
        fakeTarget({ mint: BATCH_MINT_B }),
        fakeTarget({ mint: BATCH_MINT_C }),
      ],
      clock: createFixedClock(TEST_NOW_MS),
    });

    expect(result.proposedCount).toBe(2);
    expect(result.rejectedCount).toBe(1);
    expect(result.recommendations.map((item) => item.status)).toEqual([
      'proposed',
      'proposed',
      'rejected',
    ]);
    expect(
      result.recommendations[2]?.blockers.some((reason) =>
        reason.startsWith('risk_max_open_positions'),
      ),
    ).toBe(true);
    expect(result.recommendations[2]?.suggestedInvestmentUsd).toBeNull();
  });

  it('splits the remaining budget across proposals in one run', () => {
    const database = createTestDatabase();
    configureRisk(database);
    updateSettings(database, { budgetUsd: 15, maxOpenPositions: 5 }, TEST_NOW_MS);

    const result = buildRecommendations({
      database,
      targets: [fakeTarget({ mint: BATCH_MINT_A }), fakeTarget({ mint: BATCH_MINT_B })],
      clock: createFixedClock(TEST_NOW_MS),
    });

    expect(result.recommendations.map((item) => item.suggestedInvestmentUsd)).toEqual([10, 5]);
    expect(result.proposedCount).toBe(2);
  });

  it('accumulates same-token exposure across proposals in one run', () => {
    const database = createTestDatabase();
    configureRisk(database);
    updateSettings(database, { maxTokenExposureUsd: 15, maxOpenPositions: 5 }, TEST_NOW_MS);

    const result = buildRecommendations({
      database,
      targets: [
        fakeTarget({ mint: BATCH_MINT_A }),
        fakeTarget({ mint: BATCH_MINT_A }),
        fakeTarget({ mint: BATCH_MINT_A }),
      ],
      clock: createFixedClock(TEST_NOW_MS),
    });

    expect(result.recommendations.map((item) => item.suggestedInvestmentUsd)).toEqual([
      10,
      5,
      null,
    ]);
    expect(
      result.recommendations[2]?.blockers.some((reason) =>
        reason.startsWith('risk_token_exposure_limit'),
      ),
    ).toBe(true);
  });
});

describe('recommend command', () => {
  it('prints a sized recommendation in --no-refresh mode', async () => {
    const database = createTestDatabase();
    seedCandidate(database);
    configureRisk(database);
    const lines: string[] = [];

    const exitCode = await runRecommendCommand({
      config: configWithProposalBand(),
      argv: ['--no-refresh'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print: (line) => lines.push(line),
    });

    const output = lines.join('\n');
    expect(exitCode).toBe(0);
    expect(output).toContain('risk-managed recommendations');
    expect(output).toContain('Risk policy: CONFIGURED');
    expect(output).toContain('Candidates: 1');
    expect(output).toContain('$REC');
    expect(output).toContain('status=proposed');
    expect(output).toContain('size=$10.00');
    expect(output).toContain('Analysis only.');
  });

  it('emits one JSON object in --json mode', async () => {
    const database = createTestDatabase();
    seedCandidate(database);
    configureRisk(database);
    const lines: string[] = [];

    const exitCode = await runRecommendCommand({
      config: configWithProposalBand(),
      argv: ['--no-refresh', '--json'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print: (line) => lines.push(line),
    });

    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? '{}') as {
      refresh: unknown;
      hunt: { targets: { symbol: string; opportunityScore: number }[] };
      recommendation: {
        proposedCount: number;
        recommendations: { status: string; suggestedInvestmentUsd: number | null }[];
      };
    };
    expect(payload.refresh).toBeNull();
    expect(payload.hunt.targets[0]?.symbol).toBe(SYMBOL);
    expect(payload.hunt.targets[0]?.opportunityScore).toBe(66);
    expect(payload.recommendation.proposedCount).toBe(1);
    expect(payload.recommendation.recommendations[0]?.status).toBe('proposed');
    expect(payload.recommendation.recommendations[0]?.suggestedInvestmentUsd).toBe(10);
  });

  it('prints the setup hint when the policy is not configured', async () => {
    const database = createTestDatabase();
    seedCandidate(database);
    const lines: string[] = [];

    const exitCode = await runRecommendCommand({
      config: configWithProposalBand(),
      argv: ['--no-refresh'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print: (line) => lines.push(line),
    });

    const output = lines.join('\n');
    expect(exitCode).toBe(0);
    expect(output).toContain('Risk policy: NOT CONFIGURED');
    expect(output).toContain('npm run risk -- --budget=100');
    expect(output).toContain('status=rejected');
  });

  it('prints usage and exits 1 for an invalid option', async () => {
    const lines: string[] = [];

    const exitCode = await runRecommendCommand({
      config: testConfig(),
      argv: ['--limit=0'],
      database: createTestDatabase(),
      print: (line) => lines.push(line),
    });

    const output = lines.join('\n');
    expect(exitCode).toBe(1);
    expect(output).toContain('recommend: --limit must be 1..100');
    expect(output).toContain('Usage: npm run recommend');
  });
});
