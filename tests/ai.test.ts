import { describe, expect, it } from 'vitest';
import { createAiClient } from '../src/ai/client.js';
import { prepareAiReviews } from '../src/ai/review.js';
import type { AiClient, AiReview, AiReviewInput } from '../src/ai/types.js';
import { runAlertTick } from '../src/alerts/engine.js';
import { runHuntCommand } from '../src/cli/hunt.js';
import { runRecommendCommand } from '../src/cli/recommend.js';
import { runStatus } from '../src/cli/status.js';
import { runTelegramCommand } from '../src/cli/telegram.js';
import type { AppConfig } from '../src/config/index.js';
import { createFixedClock, MINUTE_MS } from '../src/core/clock.js';
import type { Database } from '../src/database/client.js';
import { getAiReviewByAnalysis } from '../src/database/repositories/analyses.repository.js';
import { recordLaunch } from '../src/database/repositories/creators.repository.js';
import { updateSettings } from '../src/database/repositories/settings.repository.js';
import { insertMarketSnapshot } from '../src/database/repositories/snapshots.repository.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import type { TelegramClient } from '../src/delivery/telegram.js';
import { buildHuntAiReviewInputs, runHunt } from '../src/scanner/hunt.js';
import { createTestDatabase, provenance, TEST_NOW_MS, testConfig } from './helpers.js';

const MINT = 'AiReviewMint11111111111111111111111111111111';
const CREATOR = 'AiReviewCreator1111111111111111111111111111';

function aiConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  const config = testConfig({
    ENABLE_AI_ANALYSIS: 'true',
    AI_API_KEY: 'test-ai-provider-key',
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

function seedReadyCandidate(database: Database): void {
  const createdMs = TEST_NOW_MS - 10 * MINUTE_MS;
  const marketProv = (fetchedAtMs: number) =>
    provenance({ source: 'pumpfun-frontend-v3', fetchedAtMs });

  upsertToken(database, {
    mint: MINT,
    name: 'AI Target',
    symbol: 'AIT',
    creatorWallet: CREATOR,
    createdAtMs: createdMs,
    provenance: marketProv(createdMs),
  });
  recordLaunch(database, {
    creatorWallet: CREATOR,
    tokenMint: MINT,
    launchedAtMs: createdMs,
    observedAtMs: createdMs,
    provenance: marketProv(createdMs),
  });
  insertMarketSnapshot(database, {
    tokenMint: MINT,
    capturedAtMs: TEST_NOW_MS - 5 * MINUTE_MS,
    priceUsd: 0.001,
    marketCapUsd: 100_000,
    liquidityUsd: 12_000,
    volume24hUsd: 40_000,
    provenance: marketProv(TEST_NOW_MS - 5 * MINUTE_MS),
  });
  const capturedAtMs = TEST_NOW_MS - MINUTE_MS;
  insertMarketSnapshot(database, {
    tokenMint: MINT,
    capturedAtMs,
    priceUsd: 0.0015,
    marketCapUsd: 150_000,
    liquidityUsd: 12_000,
    volume24hUsd: 60_000,
    provenance: marketProv(capturedAtMs),
  });
  insertMarketSnapshot(database, {
    tokenMint: MINT,
    capturedAtMs,
    top10HolderPct: 30,
    holderCount: null,
    provenance: provenance({ source: 'solana-rpc-public', fetchedAtMs: capturedAtMs }),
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

function makeFakeReview(overrides: Partial<AiReview> = {}): AiReview {
  return {
    provider: 'openai',
    model: 'gpt-4o-mini',
    verdict: 'favorable',
    confidence: 0.72,
    summary: 'Consistent volume and liquidity with moderate holder concentration.',
    reasons: ['24h volume 5x liquidity'],
    risks: ['top-10 at 30%'],
    status: 'ok',
    dataQuality: 'complete',
    fetchedAtMs: TEST_NOW_MS,
    failureCode: null,
    ...overrides,
  };
}

describe('AI review client', () => {
  it('returns null when ENABLE_AI_ANALYSIS is false', () => {
    const config = testConfig({ ENABLE_AI_ANALYSIS: 'false', AI_API_KEY: 'test-ai-provider-key' });
    expect(createAiClient({ env: config.env })).toBeNull();
  });

  it('returns NOT_CONFIGURED without calling fetch when AI_API_KEY is missing', async () => {
    let called = 0;
    const config = aiConfig({ AI_API_KEY: undefined });
    const client = createAiClient({
      env: config.env,
      clock: createFixedClock(TEST_NOW_MS),
      fetch: (async () => {
        called += 1;
        throw new Error('should not fetch');
      }) as typeof fetch,
    });
    expect(client).not.toBeNull();
    const review = await client!.review({
      mint: MINT,
      symbol: 'AIT',
      opportunityScore: 66,
      rugRiskScore: 44,
      confidence: 0.6,
      liquidityUsd: 12_000,
      marketCapUsd: 150_000,
      reasons: [],
      risks: [],
      features: [],
    });
    expect(called).toBe(0);
    expect(review.status).toBe('unavailable');
    expect(review.failureCode).toBe('NOT_CONFIGURED');
  });

  it('parses fenced OpenAI-compatible JSON responses for openai and codex slots', async () => {
    const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
    const config = aiConfig({
      AI_PROVIDER: 'codex',
      AI_BASE_URL: 'http://localhost:11434/v1/',
      AI_MODEL: 'qwen2.5-coder:14b',
    });
    const client = createAiClient({
      env: config.env,
      clock: createFixedClock(TEST_NOW_MS),
      fetch: (async (url, init) => {
        requests.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ''),
        });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '```json\n{"verdict":"neutral","confidence":0.55,"summary":"Balanced metrics.","reasons":["momentum positive"],"risks":["early launch"]}\n```',
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const review = await client!.review({
      mint: MINT,
      symbol: 'AIT',
      opportunityScore: 66,
      rugRiskScore: 44,
      confidence: 0.6,
      liquidityUsd: 12_000,
      marketCapUsd: 150_000,
      reasons: ['price momentum: +50.0%'],
      risks: [],
      features: [],
    });

    expect(requests[0]?.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(requests[0]?.headers['authorization']).toBe('Bearer test-ai-provider-key');
    expect(review.provider).toBe('codex');
    expect(review.model).toBe('qwen2.5-coder:14b');
    expect(review.status).toBe('ok');
    expect(review.verdict).toBe('neutral');
    expect(review.summary).toBe('Balanced metrics.');
  });

  it('supports the anthropic provider header and default model mapping', async () => {
    const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const config = aiConfig({ AI_PROVIDER: 'anthropic' });
    const client = createAiClient({
      env: config.env,
      clock: createFixedClock(TEST_NOW_MS),
      fetch: (async (url, init) => {
        requests.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: '{"verdict":"favorable","confidence":0.8,"summary":"Healthy ratio.","reasons":["strong volume"],"risks":[]}',
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const review = await client!.review({
      mint: MINT,
      symbol: 'AIT',
      opportunityScore: 70,
      rugRiskScore: 30,
      confidence: 0.7,
      liquidityUsd: 12_000,
      marketCapUsd: 150_000,
      reasons: [],
      risks: [],
      features: [],
    });

    expect(requests[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(requests[0]?.headers['x-api-key']).toBe('test-ai-provider-key');
    expect(requests[0]?.body['model']).toBe('claude-3-5-haiku-latest');
    expect(review.status).toBe('ok');
    expect(review.verdict).toBe('favorable');
  });

  it('never leaks API keys on request failures and rejects invalid schema verdicts', async () => {
    const config = aiConfig({ AI_API_KEY: 'secret-ai-token-xyz' });
    const throwingClient = createAiClient({
      env: config.env,
      clock: createFixedClock(TEST_NOW_MS),
      fetch: (async () => {
        throw new Error('failed with secret-ai-token-xyz');
      }) as typeof fetch,
    });
    const failed = await throwingClient!.review({
      mint: MINT,
      symbol: 'AIT',
      opportunityScore: 66,
      rugRiskScore: 44,
      confidence: 0.6,
      liquidityUsd: 12_000,
      marketCapUsd: 150_000,
      reasons: [],
      risks: [],
      features: [],
    });
    expect(failed.status).toBe('unavailable');
    expect(failed.failureCode).toBe('REQUEST_FAILED');
    expect(failed.summary).not.toContain('secret-ai-token-xyz');

    const badSchemaClient = createAiClient({
      env: config.env,
      clock: createFixedClock(TEST_NOW_MS),
      fetch: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '{"verdict":"buy_now","confidence":1.5,"summary":"bad","reasons":[],"risks":[]}',
                },
              },
            ],
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    const invalid = await badSchemaClient!.review({
      mint: MINT,
      symbol: 'AIT',
      opportunityScore: 66,
      rugRiskScore: 44,
      confidence: 0.6,
      liquidityUsd: 12_000,
      marketCapUsd: 150_000,
      reasons: [],
      risks: [],
      features: [],
    });
    expect(invalid.status).toBe('unavailable');
    expect(invalid.failureCode).toBe('INVALID_RESPONSE');
  });
});

describe('AI review integration with hunt, recommend, telegram and alerts', () => {
  it('passes real deterministic scores and extracted features into prepareAiReviews', async () => {
    const database = createTestDatabase();
    seedReadyCandidate(database);
    const config = aiConfig();
    const seen: AiReviewInput[] = [];

    const client: AiClient = {
      provider: 'openai',
      model: 'gpt-4o-mini',
      async review(input) {
        seen.push(input);
        return makeFakeReview();
      },
    };

    const inputs = buildHuntAiReviewInputs({
      database,
      config,
      clock: createFixedClock(TEST_NOW_MS),
    });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.opportunityScore).toBeGreaterThan(0);
    expect(inputs[0]?.rugRiskScore).toBeGreaterThan(0);
    expect(inputs[0]?.features.length).toBeGreaterThanOrEqual(4);

    const reviews = await prepareAiReviews({
      database,
      config,
      clock: createFixedClock(TEST_NOW_MS),
      client,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.opportunityScore).toBe(inputs[0]?.opportunityScore);
    expect(reviews.get(MINT)?.verdict).toBe('favorable');
  });

  it('persists AI review provenance without changing deterministic scores', () => {
    const database = createTestDatabase();
    seedReadyCandidate(database);
    const config = aiConfig({ AI_REQUIRED: 'false' });
    const review = makeFakeReview();

    const result = runHunt({
      database,
      config,
      clock: createFixedClock(TEST_NOW_MS),
      aiReviews: new Map([[MINT, review]]),
    });

    expect(result.targets).toHaveLength(1);
    const target = result.targets[0]!;
    expect(target.opportunityScore).toBe(66);
    expect(target.rugRiskScore).toBe(44);
    expect(target.aiReview?.verdict).toBe('favorable');

    const stored = getAiReviewByAnalysis(database, target.analysisId!);
    expect(stored).toBeDefined();
    expect(stored?.source).toBe('ai:openai');
    expect(stored?.source_status).toBe('ok');
    expect(stored?.data_quality).toBe('complete');
    expect(stored?.verdict).toBe('favorable');
  });

  it('fails closed when AI_REQUIRED=true and the review is missing, unavailable or unfavorable', () => {
    const config = aiConfig({ AI_REQUIRED: 'true' });

    // 1. Missing review map
    const dbMissing = createTestDatabase();
    seedReadyCandidate(dbMissing);
    const missingResult = runHunt({
      database: dbMissing,
      config,
      clock: createFixedClock(TEST_NOW_MS),
    });
    expect(missingResult.targets).toHaveLength(0);
    expect(missingResult.signalsWritten).toBe(0);
    expect(missingResult.skipped[0]?.status).toBe('filtered');
    expect(missingResult.skipped[0]?.reasons[0]).toContain('ai_review_unavailable');

    // 2. Unavailable review
    const dbUnavailable = createTestDatabase();
    seedReadyCandidate(dbUnavailable);
    const unavailableResult = runHunt({
      database: dbUnavailable,
      config,
      clock: createFixedClock(TEST_NOW_MS),
      aiReviews: new Map([
        [
          MINT,
          makeFakeReview({
            verdict: null,
            confidence: null,
            status: 'unavailable',
            dataQuality: 'missing',
            summary: 'AI review unavailable (HTTP_503).',
            failureCode: 'HTTP_503',
          }),
        ],
      ]),
    });
    expect(unavailableResult.targets).toHaveLength(0);
    expect(unavailableResult.signalsWritten).toBe(0);
    expect(unavailableResult.skipped[0]?.reasons[0]).toContain('HTTP_503');

    // 3. Unfavorable verdict
    const dbUnfavorable = createTestDatabase();
    seedReadyCandidate(dbUnfavorable);
    const unfavorableResult = runHunt({
      database: dbUnfavorable,
      config,
      clock: createFixedClock(TEST_NOW_MS),
      aiReviews: new Map([
        [
          MINT,
          makeFakeReview({
            verdict: 'unfavorable',
            summary: 'Concentration risk outweighs short momentum.',
          }),
        ],
      ]),
    });
    expect(unfavorableResult.targets).toHaveLength(0);
    expect(unfavorableResult.signalsWritten).toBe(0);
    expect(unfavorableResult.skipped[0]?.reasons[0]).toContain('ai_review_unfavorable');

    // 4. Neutral/favorable verdict passes
    const dbPass = createTestDatabase();
    seedReadyCandidate(dbPass);
    const passResult = runHunt({
      database: dbPass,
      config,
      clock: createFixedClock(TEST_NOW_MS),
      aiReviews: new Map([[MINT, makeFakeReview({ verdict: 'neutral' })]]),
    });
    expect(passResult.targets).toHaveLength(1);
    expect(passResult.signalsWritten).toBe(1);
  });

  it('surfaces AI review lines in hunt, recommend, telegram, alerts and status without exposing keys', async () => {
    const database = createTestDatabase();
    seedReadyCandidate(database);
    const config = aiConfig({
      ENABLE_TELEGRAM: 'true',
      TELEGRAM_BOT_TOKEN: '123:telegram-token',
      TELEGRAM_ALLOWED_CHAT_IDS: '999',
      ENABLE_AUTO_ALERTS: 'true',
      AI_REQUIRED: 'true',
    });
    const fakeAi: AiClient = {
      provider: 'openai',
      model: 'gpt-4o-mini',
      async review() {
        return makeFakeReview();
      },
    };

    const huntLines: string[] = [];
    const huntExit = await runHuntCommand({
      config,
      database,
      argv: ['--no-refresh'],
      clock: createFixedClock(TEST_NOW_MS),
      refresh: false,
      aiClient: fakeAi,
      print: (line) => huntLines.push(line),
    });
    expect(huntExit).toBe(0);
    expect(huntLines.join('\n')).toContain('ai=openai/gpt-4o-mini  verdict=favorable');

    const recLines: string[] = [];
    const recExit = await runRecommendCommand({
      config,
      database,
      argv: ['--no-refresh'],
      clock: createFixedClock(TEST_NOW_MS),
      refresh: false,
      aiClient: fakeAi,
      print: (line) => recLines.push(line),
    });
    expect(recExit).toBe(0);
    expect(recLines.join('\n')).toContain('ai=openai/gpt-4o-mini  verdict=favorable');

    const sentTelegram: string[] = [];
    const tgClient: TelegramClient = {
      async sendMessage(_chatId, text) {
        sentTelegram.push(text);
        return { messageId: 1 };
      },
    };
    const tgExit = await runTelegramCommand({
      config,
      database,
      argv: [],
      clock: createFixedClock(TEST_NOW_MS),
      client: tgClient,
      aiClient: fakeAi,
      print: () => {},
    });
    expect(tgExit).toBe(0);
    expect(sentTelegram[0]).toContain('AI (favorable):');
    expect(sentTelegram[0]).toContain('Analysis only. The operator executes every trade manually.');

    const sentAlerts: string[] = [];
    const alertResult = await runAlertTick({
      database,
      config,
      clock: createFixedClock(TEST_NOW_MS),
      client: {
        async sendMessage(_chatId, text) {
          sentAlerts.push(text);
          return { messageId: 2 };
        },
      },
      aiClient: fakeAi,
    });
    expect(alertResult.delivered).toBe(1);
    expect(sentAlerts[0]).toContain('AI (favorable):');

    const status = runStatus({ config, database, dbFileExists: true });
    expect(status.output).not.toContain('test-ai-provider-key');
    const parsed = JSON.parse(status.output) as {
      providers: { aiConfigured: boolean };
      ai: { enabled: boolean; required: boolean; provider: string; advisoryOnly: boolean };
    };
    expect(parsed.providers.aiConfigured).toBe(true);
    expect(parsed.ai.enabled).toBe(true);
    expect(parsed.ai.required).toBe(true);
    expect(parsed.ai.provider).toBe('openai');
    expect(parsed.ai.advisoryOnly).toBe(true);
  });
});
