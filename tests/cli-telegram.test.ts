import { describe, expect, it } from 'vitest';
import {
  formatTelegramMessage,
  parseTelegramArgs,
  runTelegramCommand,
  TELEGRAM_USAGE,
} from '../src/cli/telegram.js';
import { findWalletSecretVariables, parseTelegramChatIds } from '../src/config/env.js';
import type { Database } from '../src/database/client.js';
import type { TelegramClient, TelegramSendResult } from '../src/delivery/telegram.js';
import type { RecommendationResult } from '../src/recommendation/engine.js';
import { createTestDatabase, testConfig } from './helpers.js';

class FakeTelegramClient implements TelegramClient {
  readonly sent: Array<{ chatId: string; text: string }> = [];

  constructor(private readonly error: Error | null = null) {}

  async sendMessage(chatId: string, text: string): Promise<TelegramSendResult> {
    this.sent.push({ chatId, text });
    if (this.error !== null) throw this.error;
    return { messageId: this.sent.length };
  }
}

function capture(): { lines: string[]; print: (line: string) => void } {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

function makeResult(
  overrides: Partial<RecommendationResult> = {},
): RecommendationResult {
  return {
    startedAtMs: 0,
    finishedAtMs: 0,
    policy: {
      configured: true,
      budgetUsd: 100,
      maxInvestmentPerTradeUsd: 20,
      maxOpenPositions: 3,
      openPositionCount: 0,
      openExposureUsd: 0,
      remainingBudgetUsd: 100,
      realizedPnlTodayUsd: 0,
      dailyLossLimitUsd: 25,
    },
    recommendations: [],
    proposedCount: 0,
    watchlistCount: 0,
    rejectedCount: 0,
    signalsUpdated: 0,
    ...overrides,
  } as RecommendationResult;
}

const ENABLED = {
  ENABLE_TELEGRAM: 'true',
  TELEGRAM_BOT_TOKEN: '123456:test-token',
  TELEGRAM_ALLOWED_CHAT_IDS: '111,222',
};

describe('telegram arguments', () => {
  it('uses defaults', () => {
    const parsed = parseTelegramArgs([]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toEqual({ dryRun: false, json: false, limit: 5 });
  });

  it('parses explicit flags', () => {
    const parsed = parseTelegramArgs(['--once', '--dry-run', '--limit=7', '--json']);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toEqual({ dryRun: true, json: true, limit: 7 });
  });

  it('rejects unknown and out-of-range options', () => {
    for (const argv of [['--wat'], ['--limit=0'], ['--limit=21'], ['--limit=abc'], ['--send-trade']]) {
      const parsed = parseTelegramArgs(argv);
      expect(parsed.ok, argv.join(' ')).toBe(false);
    }
  });
});

describe('telegram command', () => {
  it('does nothing without the opt-in flag', async () => {
    const { lines, print } = capture();
    const client = new FakeTelegramClient();

    const exitCode = await runTelegramCommand({
      config: testConfig({ ENABLE_TELEGRAM: 'false' }),
      argv: ['--once'],
      client,
      print,
    });

    expect(exitCode).toBe(0);
    expect(client.sent).toHaveLength(0);
    expect(lines.join('\n')).toContain('ENABLE_TELEGRAM=true');
    expect(lines.join('\n')).not.toContain('123456:test-token');
  });

  it('prints usage on invalid arguments', async () => {
    const { lines, print } = capture();
    const exitCode = await runTelegramCommand({
      config: testConfig(ENABLED),
      argv: ['--limit=99'],
      print,
    });
    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain('telegram: --limit must be 1..20');
    expect(lines.join('\n')).toContain(TELEGRAM_USAGE);
  });

  it('refuses to send without a token or chat id', async () => {
    const { lines, print } = capture();
    const client = new FakeTelegramClient();

    const exitCode = await runTelegramCommand({
      config: testConfig({ ENABLE_TELEGRAM: 'true' }),
      argv: ['--once'],
      client,
      print,
    });

    expect(exitCode).toBe(1);
    expect(client.sent).toHaveLength(0);
    expect(lines.join('\n')).toContain('TELEGRAM_BOT_TOKEN is required');
  });

  it('dry-run formats a report and sends nothing', async () => {
    const database: Database = createTestDatabase();
    const { lines, print } = capture();
    const client = new FakeTelegramClient();

    const exitCode = await runTelegramCommand({
      config: testConfig(ENABLED),
      argv: ['--once', '--dry-run'],
      database,
      client,
      print,
    });

    expect(exitCode).toBe(0);
    expect(client.sent).toHaveLength(0);
    const output = lines.join('\n');
    expect(output).toContain('Pump AI Hunter - analysis only');
    expect(output).toContain('Analysis only. The operator executes every trade manually.');
    expect(output).toContain('Dry run: nothing was sent.');
    expect(output).not.toContain('123456:test-token');
  });

  it('sends one advisory report to each configured chat, ignoring invalid ids', async () => {
    const database = createTestDatabase();
    const { lines, print } = capture();
    const client = new FakeTelegramClient();

    const exitCode = await runTelegramCommand({
      config: testConfig({
        ...ENABLED,
        TELEGRAM_ALLOWED_CHAT_IDS: '111, not-a-chat, 222, 111',
      }),
      argv: ['--once'],
      database,
      client,
      print,
    });

    expect(exitCode).toBe(0);
    expect(client.sent.map((item) => item.chatId)).toEqual(['111', '222']);
    for (const item of client.sent) {
      expect(item.text).toContain('Analysis only. The operator executes every trade manually.');
    }
    const output = lines.join('\n');
    expect(output).toContain('Telegram report sent to 2 chat(s).');
    expect(output).toContain('invalid ignored: 1');
    expect(output).not.toContain('123456:test-token');
  });

  it('emits a single JSON object on success', async () => {
    const database = createTestDatabase();
    const { lines, print } = capture();
    const client = new FakeTelegramClient();

    const exitCode = await runTelegramCommand({
      config: testConfig(ENABLED),
      argv: ['--once', '--json'],
      database,
      client,
      print,
    });

    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '{}') as {
      enabled: boolean;
      delivered: number;
      recipients: number;
      message: string;
    };
    expect(parsed.enabled).toBe(true);
    expect(parsed.delivered).toBe(2);
    expect(parsed.recipients).toBe(2);
    expect(parsed.message).toContain('Analysis only');
    expect(lines[0]).not.toContain('123456:test-token');
  });

  it('reports a generic delivery failure without leaking the token', async () => {
    const database = createTestDatabase();
    const { lines, print } = capture();
    const client = new FakeTelegramClient(new Error('token 123456:test-token rejected'));

    const exitCode = await runTelegramCommand({
      config: testConfig(ENABLED),
      argv: ['--once'],
      database,
      client,
      print,
    });

    expect(exitCode).toBe(1);
    expect(client.sent).toHaveLength(1);
    const output = lines.join('\n');
    expect(output).toContain('telegram delivery failed');
    expect(output).toContain('Analysis only. The operator executes every trade manually.');
    expect(output).not.toContain('123456:test-token');
  });

  it('stops before all recipients when aborted', async () => {
    const database = createTestDatabase();
    const { lines, print } = capture();
    const client = new FakeTelegramClient();
    const controller = new AbortController();
    controller.abort();

    const exitCode = await runTelegramCommand({
      config: testConfig(ENABLED),
      argv: ['--once'],
      database,
      client,
      print,
      signal: controller.signal,
    });

    expect(exitCode).toBe(1);
    expect(client.sent).toHaveLength(0);
    expect(lines.join('\n')).toContain('aborted');
  });
});

describe('telegram message formatting', () => {
  it('always includes the advisory footer and stays within the size limit', () => {
    const message = formatTelegramMessage(makeResult(), 1_800_000_000_000);
    expect(message).toContain('Analysis only. The operator executes every trade manually.');
    expect(message).toContain('Scores are experimental research ranks, not probabilities of profit.');
    expect(message).toContain('No target passed the hunt data-quality and score gates.');
    expect(message.length).toBeLessThanOrEqual(4_000);
  });

  it('truncates a large report without dropping the footer', () => {
    const longReason = 'x'.repeat(20_000);
    const message = formatTelegramMessage(
      makeResult({
        recommendations: [
          {
            mint: 'Mint111111111111111111111111111111111111111',
            name: 'Long',
            symbol: 'LONG',
            status: 'watchlist',
            opportunityScore: 50,
            rugRiskScore: 20,
            confidence: 0.5,
            suggestedInvestmentUsd: null,
            entryPriceUsd: 0.001,
            maxEntryPriceUsd: 0.001,
            stopLossUsd: 0.0009,
            invalidatedBelowUsd: 0.0008,
            target1Usd: 0.002,
            target2Usd: 0.003,
            target3Usd: 0.004,
            riskRewardRatio: null,
            roundTripCostPct: 1,
            estimatedRoundTripCostUsd: null,
            estimatedProfitAtTarget1Usd: null,
            estimatedLossAtStopUsd: null,
            breakevenPriceUsd: null,
            reasons: [longReason],
            risks: [],
            blockers: [],
            warnings: [],
            signalId: null,
            risk: {} as never,
          },
        ],
        watchlistCount: 1,
      }),
      1_800_000_000_000,
    );
    expect(message.length).toBeLessThanOrEqual(4_000);
    expect(message).toContain('Analysis only. The operator executes every trade manually.');
    expect(message).toContain('…');
  });
});

describe('telegram safety', () => {
  it('treats the bot token as a delivery credential, not a wallet secret', () => {
    expect(findWalletSecretVariables({ TELEGRAM_BOT_TOKEN: '123456:token' })).toEqual([]);
    expect(findWalletSecretVariables({ PRIVATE_KEY: 'not-a-real-key' })).toEqual(['PRIVATE_KEY']);
  });

  it('accepts only numeric chat ids and de-duplicates them', () => {
    expect(parseTelegramChatIds('111, -100222, abc, 111, ')).toEqual({
      ids: ['111', '-100222'],
      invalid: ['abc'],
    });
  });
});
