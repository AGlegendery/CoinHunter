import { describe, expect, it } from 'vitest';
import { runAlertTick, alertDedupeKey } from '../src/alerts/engine.js';
import { parseAlertsArgs, runAlertsCommand } from '../src/cli/alerts.js';
import type { AppConfig } from '../src/config/index.js';
import { createFixedClock, MINUTE_MS } from '../src/core/clock.js';
import type { Database } from '../src/database/client.js';
import { countDeliveredAlerts } from '../src/database/repositories/alert-deliveries.repository.js';
import { recordLaunch } from '../src/database/repositories/creators.repository.js';
import { updateSettings } from '../src/database/repositories/settings.repository.js';
import { insertMarketSnapshot } from '../src/database/repositories/snapshots.repository.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import {
  formatAlertMessage,
  selectTopProposals,
} from '../src/delivery/alert-message.js';
import type {
  Recommendation,
  RecommendationResult,
} from '../src/recommendation/engine.js';
import type { TelegramClient } from '../src/delivery/telegram.js';
import {
  createTestDatabase,
  provenance,
  TEST_NOW_MS,
  testConfig,
} from './helpers.js';

const MINT = 'AlertMint1111111111111111111111111111111111111';
const CREATOR = 'AlertCreator11111111111111111111111111111111';

function alertConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  const config = testConfig({
    ENABLE_AUTO_ALERTS: 'true',
    ENABLE_TELEGRAM: 'true',
    TELEGRAM_BOT_TOKEN: '123:fake-token',
    TELEGRAM_ALLOWED_CHAT_IDS: '123456',
    ...overrides,
  });
  return {
    ...config,
    thresholds: {
      ...config.thresholds,
      scoreBands: { ...config.thresholds.scoreBands, proposalMin: 60 },
    },
  };
}

function seedApprovedCandidate(database: Database): void {
  const createdMs = TEST_NOW_MS - 10 * MINUTE_MS;
  const marketProvenance = (fetchedAtMs: number) =>
    provenance({ source: 'pumpfun-frontend-v3', fetchedAtMs });
  upsertToken(database, {
    mint: MINT,
    name: 'Alert Token',
    symbol: 'ALERT',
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
    liquidityUsd: 12_000,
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
    provenance: provenance({
      source: 'solana-rpc-public',
      fetchedAtMs: capturedAtMs,
    }),
  });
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

interface SentMessage {
  readonly chatId: string;
  readonly text: string;
}

function fakeClient(sent: SentMessage[], fail = false): TelegramClient {
  return {
    async sendMessage(chatId, text) {
      if (fail) throw new Error('token-bearing failure details must stay hidden');
      sent.push({ chatId, text });
      return { messageId: 1 };
    },
  };
}

function fakeResult(items: readonly Recommendation[]): RecommendationResult {
  return {
    startedAtMs: TEST_NOW_MS,
    finishedAtMs: TEST_NOW_MS,
    policy: {
      configured: true,
      budgetUsd: 100,
      maxInvestmentPerTradeUsd: 10,
      maxOpenPositions: 2,
      openPositionCount: 0,
      openExposureUsd: 0,
      remainingBudgetUsd: 100,
      realizedPnlTodayUsd: 0,
      dailyLossLimitUsd: 0,
    },
    recommendations: [...items],
    proposedCount: items.length,
    watchlistCount: 0,
    rejectedCount: 0,
    signalsUpdated: items.length,
  };
}

function fakeRecommendation(overrides: Partial<Recommendation> = {}): Recommendation {
  return {
    mint: MINT,
    name: 'Alert Token',
    symbol: 'ALERT',
    status: 'proposed',
    opportunityScore: 80,
    rugRiskScore: 20,
    confidence: 0.8,
    suggestedInvestmentUsd: 10,
    entryPriceUsd: 0.0015,
    maxEntryPriceUsd: 0.00153,
    stopLossUsd: 0.0012,
    invalidatedBelowUsd: 0.0011,
    target1Usd: 0.002,
    target2Usd: 0.003,
    target3Usd: 0.004,
    riskRewardRatio: 1.7,
    roundTripCostPct: 8,
    estimatedRoundTripCostUsd: 0.8,
    estimatedProfitAtTarget1Usd: 3.2,
    estimatedLossAtStopUsd: -2,
    breakevenPriceUsd: 0.00162,
    reasons: ['momentum positive'],
    risks: ['thin book'],
    blockers: [],
    warnings: [],
    signalId: 1,
    risk: {} as Recommendation['risk'],
    ...overrides,
  };
}

describe('alert message', () => {
  it('selects the best proposals, sorted and capped', () => {
    const result = fakeResult([
      fakeRecommendation({ mint: 'Low', opportunityScore: 40 }),
      fakeRecommendation({ mint: 'Mid', opportunityScore: 70 }),
      fakeRecommendation({ mint: 'Top', opportunityScore: 90 }),
      fakeRecommendation({ mint: 'Rejected', opportunityScore: 99, status: 'rejected' }),
    ]);
    expect(selectTopProposals(result, 2).map((item) => item.mint)).toEqual(['Top', 'Mid']);
  });

  it('includes ranks, size, levels and the advisory footer', () => {
    const message = formatAlertMessage({ result: fakeResult([fakeRecommendation()]), nowMs: TEST_NOW_MS });
    expect(message).toContain('advisory alert');
    expect(message).toContain('opportunity=80');
    expect(message).toContain('rug=20');
    expect(message).toContain('R:R=1.70');
    expect(message).toContain('size=$10.00');
    expect(message).toContain('Analysis only. The operator executes every trade manually.');
    expect(message).toContain('not probabilities of profit');
  });
});

describe('alert engine', () => {
  it('formats a dry run without sending or recording a delivery', async () => {
    const database = createTestDatabase();
    seedApprovedCandidate(database);
    const sent: SentMessage[] = [];
    const result = await runAlertTick({
      database,
      config: alertConfig(),
      clock: createFixedClock(TEST_NOW_MS),
      client: fakeClient(sent),
      dryRun: true,
    });
    expect(result.selected).toBeGreaterThan(0);
    expect(result.message).toContain('Analysis only');
    expect(sent).toHaveLength(0);
    expect(countDeliveredAlerts(database)).toBe(0);
  });

  it('sends one message per recipient and records the delivery', async () => {
    const database = createTestDatabase();
    seedApprovedCandidate(database);
    const sent: SentMessage[] = [];
    const result = await runAlertTick({
      database,
      config: alertConfig(),
      clock: createFixedClock(TEST_NOW_MS),
      client: fakeClient(sent),
    });
    expect(result.delivered).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatId).toBe('123456');
    expect(sent[0]?.text).toContain('opportunity=');
    expect(countDeliveredAlerts(database)).toBe(1);
  });

  it('does not re-announce a token in the same dedupe window', async () => {
    const database = createTestDatabase();
    seedApprovedCandidate(database);
    const sent: SentMessage[] = [];
    const options = {
      database,
      config: alertConfig(),
      clock: createFixedClock(TEST_NOW_MS),
      client: fakeClient(sent),
    };
    const first = await runAlertTick(options);
    const second = await runAlertTick(options);
    expect(first.delivered).toBe(1);
    expect(second.delivered).toBe(0);
    expect(second.deduped).toBeGreaterThan(0);
    expect(sent).toHaveLength(1);
  });

  it('announces again in the next window', () => {
    expect(alertDedupeKey(MINT, TEST_NOW_MS, 3_600_000)).not.toBe(
      alertDedupeKey(MINT, TEST_NOW_MS + 3_600_000, 3_600_000),
    );
  });

  it('reports a failure without leaking the token in its detail', async () => {
    const database = createTestDatabase();
    seedApprovedCandidate(database);
    const result = await runAlertTick({
      database,
      config: alertConfig(),
      clock: createFixedClock(TEST_NOW_MS),
      client: fakeClient([], true),
    });
    expect(result.failed).toBe(1);
    expect(result.detail).not.toContain('fake-token');
    expect(countDeliveredAlerts(database)).toBe(0);
  });

  it('aborts before any analysis', async () => {
    const database = createTestDatabase();
    const controller = new AbortController();
    controller.abort();
    const result = await runAlertTick({
      database,
      config: alertConfig(),
      clock: createFixedClock(TEST_NOW_MS),
      signal: controller.signal,
      client: fakeClient([]),
    });
    expect(result.aborted).toBe(true);
    expect(result.candidates).toBe(0);
  });
});

describe('alerts command', () => {
  it('parses its bounded options', () => {
    const parsed = parseAlertsArgs(
      ['--once', '--dry-run', '--json', '--top=2'],
      testConfig().env,
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.args).toEqual({ once: true, dryRun: true, json: true, topN: 2 });
    }
    expect(parseAlertsArgs(['--limit=2'], testConfig().env).ok).toBe(false);
  });

  it('is a no-op without the master switch, before any delivery', async () => {
    const lines: string[] = [];
    const sent: SentMessage[] = [];
    const exit = await runAlertsCommand({
      config: alertConfig({ ENABLE_AUTO_ALERTS: 'false' }),
      argv: ['--once'],
      database: createTestDatabase(),
      print: (line) => lines.push(line),
      client: fakeClient(sent),
    });
    expect(exit).toBe(0);
    expect(lines.join('\n')).toMatch(/disabled/);
    expect(sent).toHaveLength(0);
  });

  it('prints the advisory notice for a one-shot dry run', async () => {
    const database = createTestDatabase();
    seedApprovedCandidate(database);
    const lines: string[] = [];
    const exit = await runAlertsCommand({
      config: alertConfig(),
      argv: ['--once', '--dry-run'],
      database,
      print: (line) => lines.push(line),
      client: fakeClient([]),
    });
    expect(exit).toBe(0);
    expect(lines.join('\n')).toContain('Analysis only. The operator executes every trade manually.');
  });
});
