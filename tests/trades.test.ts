import { describe, expect, it } from 'vitest';
import { parseTradesArgs, runTradesCommand, TRADES_USAGE } from '../src/cli/trades.js';
import { createFixedClock } from '../src/core/clock.js';
import {
  getAppliedMigrationVersions,
  listUserTables,
  type Database,
} from '../src/database/client.js';
import {
  getManualTrade,
  listManualTrades,
} from '../src/database/repositories/manual-trades.repository.js';
import { loadRiskPortfolio } from '../src/database/repositories/trades.repository.js';
import { evaluateRisk, type RiskCandidate, type RiskPolicy } from '../src/risk/engine.js';
import { createTestDatabase, seedToken, testConfig, TEST_NOW_MS } from './helpers.js';

const MINT = 'TestMint111111111111111111111111111111111111';
const OPEN_ARGS = [
  'open',
  `--mint=${MINT}`,
  '--entry=0.001',
  '--quantity=1000',
  '--invested=10',
];

function capture(): { lines: string[]; print: (line: string) => void } {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

async function runAsync(
  database: Database,
  argv: string[],
  nowMs = TEST_NOW_MS,
): Promise<{ exitCode: number; output: string }> {
  const { lines, print } = capture();
  const exitCode = await runTradesCommand({
    config: testConfig(),
    argv,
    database,
    clock: createFixedClock(nowMs),
    print,
  });
  return { exitCode, output: lines.join('\n') };
}

function policy(overrides: Partial<RiskPolicy> = {}): RiskPolicy {
  return {
    isConfigured: true,
    budgetUsd: 100,
    maxInvestmentPerTradeUsd: 10,
    maxOpenPositions: 2,
    dailyLossLimitUsd: 20,
    maxTokenExposureUsd: 15,
    minLiquidityUsd: 5_000,
    minAiScore: 60,
    slippageBps: 300,
    feeBps: 100,
    minRiskRewardRatio: 1.5,
    maxDailyTrades: 5,
    ...overrides,
  };
}

const candidate: RiskCandidate = {
  tokenMint: MINT,
  opportunityScore: 70,
  liquidityUsd: 12_000,
  entryPriceUsd: 0.0015,
  stopLossUsd: 0.00123,
  target1Usd: 0.00195,
};

function seeded(): Database {
  const database = createTestDatabase();
  seedToken(database, MINT);
  return database;
}

describe('trades arguments', () => {
  it('parses open with safe defaults', () => {
    const parsed = parseTradesArgs(OPEN_ARGS);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toMatchObject({
      kind: 'open',
      mint: MINT,
      side: 'buy',
      entryPriceUsd: 0.001,
      quantity: 1000,
      investedUsd: 10,
      feesUsd: 0,
      slippageUsd: 0,
      dedupeKey: null,
      notes: null,
      json: false,
    });
  });

  it('parses close with a negative realized P&L', () => {
    const parsed = parseTradesArgs([
      'close', '--id=3', '--exit=0.002', '--realized-pnl=-4.25', '--fees=0.10', '--json',
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toMatchObject({
      kind: 'close',
      tradeId: 3,
      exitPriceUsd: 0.002,
      realizedPnlUsd: -4.25,
      feesUsd: 0.1,
      json: true,
    });
  });

  it('parses list with a bounded limit', () => {
    const parsed = parseTradesArgs(['list', '--limit=5']);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.args.kind !== 'list') return;
    expect(parsed.args.limit).toBe(5);
    expect(parseTradesArgs(['list'])).toMatchObject({ ok: true, args: { limit: 20 } });
  });

  it('rejects missing, invalid, unknown and duplicate options', () => {
    for (const argv of [
      ['open', `--mint=${MINT}`, '--entry=0.001', '--quantity=1'],
      ['open', ...OPEN_ARGS.slice(1), '--side=hold'],
      ['open', '--mint=short', '--entry=0.001', '--quantity=1', '--invested=1'],
      ['open', ...OPEN_ARGS.slice(1), '--entry=0'],
      ['close', '--exit=0.002'],
      ['close', '--id=1', '--exit=0'],
      ['close', '--id=abc', '--exit=0.002'],
      ['list', '--limit=0'],
      ['open', ...OPEN_ARGS.slice(1), '--wat=1'],
      ['open', ...OPEN_ARGS.slice(1), '--notes=a', '--notes=b'],
      ['cancel', '--id=1'],
    ]) {
      expect(parseTradesArgs(argv).ok, argv.join(' ')).toBe(false);
    }
  });

  it('refuses wallet secret options before parsing anything else', () => {
    for (const flag of ['--private-key=x', '--seed-phrase=x', '--keypair=x', '--mnemonic=x']) {
      const parsed = parseTradesArgs(['open', ...OPEN_ARGS.slice(1), flag]);
      expect(parsed.ok, flag).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain('wallet secrets are never accepted');
    }
  });

  it('prints usage when no subcommand is given', () => {
    const parsed = parseTradesArgs([]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(TRADES_USAGE);
  });
});

describe('manual open', () => {
  it('records a manual row and an opened provenance event', async () => {
    const database = seeded();
    const { exitCode, output } = await runAsync(database, OPEN_ARGS);

    expect(exitCode).toBe(0);
    expect(output).toContain('Recorded manual open.');
    expect(output).toContain('Analysis only. No order was placed.');
    expect(output).not.toContain('signed');

    const trade = getManualTrade(database, 1);
    expect(trade).toMatchObject({
      token_mint: MINT,
      side: 'buy',
      status: 'open',
      invested_usd: 10,
      source: 'manual',
    });
    expect(trade?.dedupe_key).toBeTruthy();
    expect(database.driver.get<{ recorded_via: string }>(
      'SELECT recorded_via FROM trades WHERE id = 1',
    )?.recorded_via).toBe('manual');
    expect(database.driver.all<{ kind: string; source: string }>(
      'SELECT kind, source FROM trade_events WHERE trade_id = 1',
    )).toEqual([{ kind: 'opened', source: 'manual' }]);
  });

  it('ignores an exact repeat instead of double-counting exposure', async () => {
    const database = seeded();
    const first = await runAsync(database, OPEN_ARGS);
    const second = await runAsync(database, OPEN_ARGS);

    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(second.output).toContain('Duplicate open ignored');
    expect(listManualTrades(database)).toHaveLength(1);
    expect(loadRiskPortfolio(database, TEST_NOW_MS).openExposureUsd).toBe(10);
    expect(loadRiskPortfolio(database, TEST_NOW_MS).openPositionCount).toBe(1);
  });

  it('dedupes a repeated command even when the clock has advanced', async () => {
    const database = seeded();
    const first = await runAsync(database, OPEN_ARGS, TEST_NOW_MS);
    const later = await runAsync(database, OPEN_ARGS, TEST_NOW_MS + 60_000);

    expect(first.exitCode).toBe(0);
    expect(later.output).toContain('Duplicate open ignored');
    expect(listManualTrades(database)).toHaveLength(1);
    expect(loadRiskPortfolio(database, TEST_NOW_MS + 60_000).openExposureUsd).toBe(10);
  });

  it('allows an explicit key for intentionally identical records', async () => {
    const database = seeded();
    await runAsync(database, OPEN_ARGS);
    const second = await runAsync(database, [...OPEN_ARGS, '--key=second-fill']);

    expect(second.output).toContain('Recorded manual open.');
    expect(listManualTrades(database)).toHaveLength(2);
  });

  it('emits one JSON object', async () => {
    const database = seeded();
    const { lines, print } = capture();
    const exitCode = await runTradesCommand({
      config: testConfig(),
      argv: [...OPEN_ARGS, '--json'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print,
    });

    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '{}') as {
      action: string;
      recordedVia: string;
      tradeId: number;
      duplicate: boolean;
    };
    expect(parsed).toMatchObject({
      action: 'open',
      recordedVia: 'manual',
      tradeId: 1,
      duplicate: false,
    });
  });

  it('refuses an unknown token before writing', async () => {
    const database = createTestDatabase();
    const { exitCode, output } = await runAsync(database, [
      'open', '--mint=UnknownMint111111111111111111111111111111', '--entry=0.001',
      '--quantity=1', '--invested=1',
    ]);
    expect(exitCode).toBe(1);
    expect(output).toContain('not in the database');
    expect(listManualTrades(database)).toHaveLength(0);
  });
});

describe('manual close', () => {
  it('closes with a known P&L and records a closed event', async () => {
    const database = seeded();
    await runAsync(database, OPEN_ARGS);
    const { exitCode, output } = await runAsync(database, [
      'close', '--id=1', '--exit=0.002', '--realized-pnl=5', '--fees=0.20',
    ]);

    expect(exitCode).toBe(0);
    expect(output).toContain('Closed manual trade #1');
    expect(output).toContain('Realized P&L: $5.00');
    expect(getManualTrade(database, 1)).toMatchObject({
      status: 'closed',
      exit_price_usd: 0.002,
      realized_pnl_usd: 5,
      fees_usd: 0.2,
    });
    expect(database.driver.all<{ kind: string }>(
      'SELECT kind FROM trade_events WHERE trade_id = 1 ORDER BY at_ms',
    ).map((row) => row.kind)).toEqual(['opened', 'closed']);
    expect(loadRiskPortfolio(database, TEST_NOW_MS).realizedPnlTodayUsd).toBe(5);
  });

  it('stores an omitted P&L as NULL and blocks the daily-loss path', async () => {
    const database = seeded();
    await runAsync(database, OPEN_ARGS);
    const { exitCode, output } = await runAsync(database, [
      'close', '--id=1', '--exit=0.0005',
    ]);

    expect(exitCode).toBe(0);
    expect(output).toContain('Realized P&L: unknown');
    expect(output).toContain('will block a daily-loss check');
    const trade = getManualTrade(database, 1);
    expect(trade?.status).toBe('closed');
    expect(trade?.realized_pnl_usd).toBeNull();

    const snapshot = loadRiskPortfolio(database, TEST_NOW_MS);
    expect(snapshot.realizedPnlTodayUsd).toBeNull();
    const decision = evaluateRisk({
      policy: policy(),
      portfolio: snapshot,
      candidate,
    });
    expect(decision.blockers).toContain('risk_daily_pnl_unknown');
    expect(decision.approved).toBe(false);
  });

  it('rejects a second close, an unknown id and a close before the open', async () => {
    const database = seeded();
    await runAsync(database, OPEN_ARGS);
    await runAsync(database, ['close', '--id=1', '--exit=0.002', '--realized-pnl=1']);

    const again = await runAsync(database, ['close', '--id=1', '--exit=0.002']);
    expect(again.exitCode).toBe(1);
    expect(again.output).toContain('is closed, not open');

    const missing = await runAsync(database, ['close', '--id=99', '--exit=0.002']);
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toContain('was not found');

    const fresh = seeded();
    await runAsync(fresh, OPEN_ARGS);
    const before = await runAsync(fresh, ['close', '--id=1', '--exit=0.002'], TEST_NOW_MS - 1);
    expect(before.exitCode).toBe(1);
    expect(before.output).toContain('Close time cannot be before');
  });

  it('emits JSON with the unknown-P&L risk impact', async () => {
    const database = seeded();
    await runAsync(database, OPEN_ARGS);
    const { lines, print } = capture();
    const exitCode = await runTradesCommand({
      config: testConfig(),
      argv: ['close', '--id=1', '--exit=0.0005', '--json'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print,
    });

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(lines[0] ?? '{}') as {
      pnlKnown: boolean;
      realizedPnlUsd: null;
      riskImpact: string;
    };
    expect(parsed.pnlKnown).toBe(false);
    expect(parsed.realizedPnlUsd).toBeNull();
    expect(parsed.riskImpact).toBe('unknown_pnl_blocks_daily_loss_check');
  });
});

describe('manual list and schema', () => {
  it('lists manual rows with an advisory notice', async () => {
    const database = seeded();
    await runAsync(database, OPEN_ARGS);
    const { exitCode, output } = await runAsync(database, ['list']);

    expect(exitCode).toBe(0);
    expect(output).toContain('manually recorded trades');
    expect(output).toContain(MINT.slice(0, 8));
    expect(output).toContain('Analysis only. No order was placed.');
  });

  it('applies migration 005 with a unique dedupe key and manual-only source', () => {
    const database = createTestDatabase();
    expect(getAppliedMigrationVersions(database)).toContain('005_manual_trades');
    expect(listUserTables(database)).toHaveLength(23);

    const columns = database.driver.all<{ name: string }>('PRAGMA table_info(trades)');
    expect(columns.map((column) => column.name)).toContain('dedupe_key');
    expect(columns.map((column) => column.name)).toContain('source');

    seedToken(database, MINT);
    const insert = (key: string): void => {
      database.driver.run(
        `INSERT INTO trades (token_mint, side, status, entry_price_usd, quantity,
                             invested_usd, opened_at_ms, dedupe_key)
         VALUES (?, 'buy', 'open', 0.001, 1, 1, ?, ?)`,
        [MINT, TEST_NOW_MS, key],
      );
    };
    insert('same-key');
    expect(() => insert('same-key')).toThrow();
    expect(() => database.driver.run(
      `INSERT INTO trades (token_mint, side, status, entry_price_usd, quantity,
                           invested_usd, opened_at_ms, source)
       VALUES (?, 'buy', 'open', 0.001, 1, 1, ?, 'exchange')`,
      [MINT, TEST_NOW_MS],
    )).toThrow();
  });
});
