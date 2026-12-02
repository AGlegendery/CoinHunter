import { describe, expect, it } from 'vitest';
import { parsePaperArgs, runPaperCommand, PAPER_USAGE } from '../src/cli/paper.js';
import { createFixedClock } from '../src/core/clock.js';
import { listUserTables, type Database } from '../src/database/client.js';
import {
  getPaperTrade,
  listPaperTrades,
} from '../src/database/repositories/paper.repository.js';
import { loadRiskPortfolio } from '../src/database/repositories/trades.repository.js';
import { computeSimulatedPnl } from '../src/simulation/engine.js';
import { createTestDatabase, seedToken, testConfig, TEST_NOW_MS } from './helpers.js';

const MINT = 'PaperMint111111111111111111111111111111111111';

function capture(): { lines: string[]; print: (line: string) => void } {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

async function run(
  database: Database,
  argv: string[],
  nowMs = TEST_NOW_MS,
): Promise<{ exitCode: number; output: string }> {
  const { lines, print } = capture();
  const exitCode = await runPaperCommand({
    config: testConfig(),
    argv,
    database,
    clock: createFixedClock(nowMs),
    print,
  });
  return { exitCode, output: lines.join('\n') };
}

function seedSignal(database: Database, size = 10): number {
  database.driver.run(
    `INSERT INTO ai_analyses (
       token_mint, created_at_ms, algorithm_version, status, opportunity_score,
       rug_risk_score, confidence, data_quality
     ) VALUES (?, ?, 'hunt-0.1.0', 'complete', 80, 20, 0.8, 'complete')`,
    [MINT, TEST_NOW_MS - 60_000],
  );
  const analysisId = Number(database.driver.get<{ id: number }>(
    'SELECT id FROM ai_analyses ORDER BY id DESC LIMIT 1',
  )?.id);
  const result = database.driver.run(
    `INSERT INTO signals (
       token_mint, analysis_id, created_at_ms, status, opportunity_score,
       rug_risk_score, suggested_investment_usd, entry_price_usd, data_quality
     ) VALUES (?, ?, ?, 'proposed', 80, 20, ?, 0.001, 'complete')`,
    [MINT, analysisId, TEST_NOW_MS - 60_000, size],
  );
  return Number(result.lastInsertRowid);
}

function seedMark(
  database: Database,
  priceUsd: number,
  capturedAtMs = TEST_NOW_MS,
): void {
  database.driver.run(
    `INSERT INTO market_snapshots (
       token_mint, captured_at_ms, price_usd, liquidity_usd, source,
       source_fetched_at_ms, source_status, data_quality
     ) VALUES (?, ?, ?, 12000, 'test-market', ?, 'ok', 'complete')`,
    [MINT, capturedAtMs, priceUsd, capturedAtMs],
  );
}

function seeded(): Database {
  const database = createTestDatabase();
  seedToken(database, MINT);
  return database;
}

describe('paper arguments', () => {
  it('parses open, close and list', () => {
    expect(parsePaperArgs(['open', `--mint=${MINT}`])).toMatchObject({
      ok: true,
      args: { kind: 'open', json: false, mint: MINT, signalId: null },
    });
    expect(parsePaperArgs(['open', `--mint=${MINT}`, '--signal-id=3', '--json'])).toMatchObject({
      ok: true,
      args: { kind: 'open', signalId: 3, json: true },
    });
    expect(parsePaperArgs(['close', '--id=2'])).toMatchObject({
      ok: true,
      args: { kind: 'close', id: 2 },
    });
    expect(parsePaperArgs(['list', '--limit=5'])).toMatchObject({
      ok: true,
      args: { kind: 'list', limit: 5 },
    });
  });

  it('rejects invalid and secret-shaped options', () => {
    for (const argv of [
      ['open'],
      ['open', '--mint=short'],
      ['open', `--mint=${MINT}`, '--signal-id=0'],
      ['open', `--mint=${MINT}`, '--wat=1'],
      ['close'],
      ['close', '--id=abc'],
      ['list', '--limit=0'],
      ['cancel', '--id=1'],
    ]) {
      expect(parsePaperArgs(argv).ok, argv.join(' ')).toBe(false);
    }
    const secret = parsePaperArgs(['open', `--mint=${MINT}`, '--private-key=x']);
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.error).toContain('wallet secrets are never accepted');
  });

  it('prints usage with no subcommand', () => {
    const parsed = parsePaperArgs([]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(PAPER_USAGE);
  });
});

describe('paper entry gating', () => {
  it('produces no fill and no P&L when no mark exists', async () => {
    const database = seeded();
    seedSignal(database);
    const { exitCode, output } = await run(database, ['open', `--mint=${MINT}`]);

    expect(exitCode).toBe(0);
    expect(output).toContain('No fill: unknown mark');
    expect(output).toContain('mark_missing');
    expect(output).toContain('Simulation only. No real order was placed');
    expect(listPaperTrades(database)).toHaveLength(0);
  });

  it('produces no fill when the mark is stale or not complete', async () => {
    const stale = seeded();
    seedSignal(stale);
    seedMark(stale, 0.001, TEST_NOW_MS - 11 * 3_600_000);
    const staleResult = await run(stale, ['open', `--mint=${MINT}`]);
    expect(staleResult.exitCode).toBe(0);
    expect(staleResult.output).toContain('data_stale');
    expect(listPaperTrades(stale)).toHaveLength(0);

    const partial = seeded();
    seedSignal(partial);
    partial.driver.run(
      `INSERT INTO market_snapshots (
         token_mint, captured_at_ms, price_usd, source, source_fetched_at_ms,
         source_status, data_quality
       ) VALUES (?, ?, 0.001, 'test-market', ?, 'ok', 'partial')`,
      [MINT, TEST_NOW_MS, TEST_NOW_MS],
    );
    const partialResult = await run(partial, ['open', `--mint=${MINT}`]);
    expect(partialResult.output).toContain('data_quality_partial');
    expect(listPaperTrades(partial)).toHaveLength(0);
  });

  it('produces no fill without a risk-approved proposal', async () => {
    const database = seeded();
    seedMark(database, 0.001);
    const { exitCode, output } = await run(database, ['open', `--mint=${MINT}`]);
    expect(exitCode).toBe(0);
    expect(output).toContain('no risk-approved proposal');
    expect(listPaperTrades(database)).toHaveLength(0);
  });

  it('records a simulated fill from a fresh mark and the approved size', async () => {
    const database = seeded();
    const signalId = seedSignal(database, 12);
    seedMark(database, 0.002);
    const { exitCode, output } = await run(database, ['open', `--mint=${MINT}`]);

    expect(exitCode).toBe(0);
    expect(output).toContain('Simulated fill recorded');
    expect(output).toContain('Simulation only. No real order was placed');
    const trade = getPaperTrade(database, 1);
    expect(trade).toMatchObject({
      token_mint: MINT,
      signal_id: signalId,
      status: 'open',
      invested_usd: 12,
      entry_price_usd: 0.002,
      mark_source: 'test-market',
      simulation: 'simulated',
    });
    expect(trade?.simulated_pnl_usd).toBeNull();
  });

  it('emits JSON that is labelled simulated', async () => {
    const database = seeded();
    seedSignal(database);
    seedMark(database, 0.002);
    const { lines, print } = capture();
    await runPaperCommand({
      config: testConfig(),
      argv: ['open', `--mint=${MINT}`, '--json'],
      database,
      clock: createFixedClock(TEST_NOW_MS),
      print,
    });

    const parsed = JSON.parse(lines[0] ?? '{}') as {
      simulated: boolean;
      status: string;
      fill: { entryPriceUsd: number };
      simulatedPnlUsd: null;
    };
    expect(parsed.simulated).toBe(true);
    expect(parsed.status).toBe('simulated');
    expect(parsed.fill.entryPriceUsd).toBe(0.002);
    expect(parsed.simulatedPnlUsd).toBeNull();
  });
});

describe('paper exit gating', () => {
  it('does not close or compute P&L without a fresh exit mark', async () => {
    const database = seeded();
    seedSignal(database);
    seedMark(database, 0.002);
    await run(database, ['open', `--mint=${MINT}`]);

    const { exitCode, output } = await run(database, ['close', '--id=1'], TEST_NOW_MS + 11 * 3_600_000);
    expect(exitCode).toBe(0);
    expect(output).toContain('No exit fill: unknown mark');
    expect(output).toContain('Simulation only. No real order was placed');
    const trade = getPaperTrade(database, 1);
    expect(trade?.status).toBe('open');
    expect(trade?.simulated_pnl_usd).toBeNull();
  });

  it('closes with arithmetic simulated P&L and leaves real exposure untouched', async () => {
    const database = seeded();
    seedSignal(database, 100);
    seedMark(database, 0.002);
    await run(database, ['open', `--mint=${MINT}`]);
    seedMark(database, 0.003, TEST_NOW_MS + 60_000);

    const { exitCode, output } = await run(database, ['close', '--id=1'], TEST_NOW_MS + 60_000);
    expect(exitCode).toBe(0);
    expect(output).toContain('Simulated exit recorded');
    expect(output).toContain('Simulated P&L:');
    expect(output).toContain('Real open exposure unchanged: $0.00');
    expect(output).toContain('Simulation only. No real order was placed');

    const expected = computeSimulatedPnl({
      investedUsd: 100,
      entryPriceUsd: 0.002,
      exitPriceUsd: 0.003,
      slippageBps: 300,
      feeBps: 100,
    });
    const trade = getPaperTrade(database, 1);
    expect(trade).toMatchObject({
      status: 'closed',
      exit_price_usd: 0.003,
      simulated_pnl_usd: expected.simulatedPnlUsd,
    });
    expect(trade?.exit_mark_source).toBe('test-market');
    expect(expected.simulatedPnlUsd).toBeCloseTo(42);
    expect(loadRiskPortfolio(database, TEST_NOW_MS + 60_000)).toMatchObject({
      openPositionCount: 0,
      openExposureUsd: 0,
      realizedPnlTodayUsd: 0,
    });
  });

  it('rejects closing an unknown or already closed simulated trade', async () => {
    const database = seeded();
    seedSignal(database);
    seedMark(database, 0.002);
    const missing = await run(database, ['close', '--id=99']);
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toContain('not found');

    await run(database, ['open', `--mint=${MINT}`]);
    await run(database, ['close', '--id=1'], TEST_NOW_MS + 60_000);
    seedMark(database, 0.003, TEST_NOW_MS + 120_000);
    const again = await run(database, ['close', '--id=1'], TEST_NOW_MS + 120_000);
    expect(again.exitCode).toBe(1);
    expect(again.output).toContain('is closed');
  });
});

describe('paper listing and isolation', () => {
  it('lists simulated rows with an explicit simulation notice', async () => {
    const database = seeded();
    seedSignal(database);
    seedMark(database, 0.002);
    await run(database, ['open', `--mint=${MINT}`]);
    const { exitCode, output } = await run(database, ['list']);

    expect(exitCode).toBe(0);
    expect(output).toContain('simulated paper trades (not real)');
    expect(output).toContain(MINT.slice(0, 8));
    expect(output).toContain('Simulation only. No real order was placed');
  });

  it('keeps simulated rows out of the real portfolio snapshot', async () => {
    const database = seeded();
    seedSignal(database, 25);
    seedMark(database, 0.002);
    await run(database, ['open', `--mint=${MINT}`]);

    const snapshot = loadRiskPortfolio(database, TEST_NOW_MS);
    expect(snapshot.openPositions).toEqual([]);
    expect(snapshot.openPositionCount).toBe(0);
    expect(snapshot.openExposureUsd).toBe(0);
    expect(snapshot.realizedPnlTodayUsd).toBe(0);
    expect(listPaperTrades(database)).toHaveLength(1);
  });

  it('stores only simulated values in a STRICT table with 23 application tables', () => {
    const database = createTestDatabase();
    expect(listUserTables(database)).toHaveLength(23);
    expect(listUserTables(database)).toContain('paper_trades');
    seedToken(database, MINT);
    const columns = database.driver.all<{ name: string }>('PRAGMA table_info(paper_trades)');
    expect(columns.map((column) => column.name)).toContain('simulated_pnl_usd');
    expect(() => database.driver.run(
      `INSERT INTO paper_trades (
         token_mint, status, invested_usd, entry_price_usd, opened_at_ms,
         mark_at_ms, mark_source, mark_source_fetched_ms, mark_source_status,
         data_quality, simulation
       ) VALUES (?, 'open', 1, 0.001, ?, ?, 'test', ?, 'ok', 'complete', 'real')`,
      [MINT, TEST_NOW_MS, TEST_NOW_MS, TEST_NOW_MS],
    )).toThrow();
  });
});

describe('simulation arithmetic', () => {
  it('subtracts round-trip cost and never reports a realized result', () => {
    const result = computeSimulatedPnl({
      investedUsd: 100,
      entryPriceUsd: 0.002,
      exitPriceUsd: 0.0022,
      slippageBps: 300,
      feeBps: 100,
    });
    expect(result.simulated).toBe('simulated');
    expect(result.roundTripCostPct).toBe(8);
    expect(result.roundTripCostUsd).toBe(8);
    expect(result.grossPnlUsd).toBeCloseTo(10);
    expect(result.simulatedPnlUsd).toBeCloseTo(2);
  });
});
