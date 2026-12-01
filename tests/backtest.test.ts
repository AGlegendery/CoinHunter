import { describe, expect, it } from 'vitest';
import {
  formatBacktestReport,
  parseBacktestArgs,
  renderBacktestHtml,
  runBacktestCommand,
  BACKTEST_USAGE,
} from '../src/cli/backtest.js';
import { buildBacktestReport, type BacktestReportInput } from '../src/backtest/engine.js';
import type { Database } from '../src/database/client.js';
import { createTestDatabase, seedToken, TEST_NOW_MS, testConfig } from './helpers.js';

const A = 'BacktestMintA1111111111111111111111111111111111';
const B = 'BacktestMintB1111111111111111111111111111111111';
const C = 'BacktestMintC1111111111111111111111111111111111';
const D = 'BacktestMintD1111111111111111111111111111111111';
const E = 'BacktestMintE1111111111111111111111111111111111';

function capture(): { lines: string[]; print: (line: string) => void } {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

function emptyInput(overrides: Partial<BacktestReportInput> = {}): BacktestReportInput {
  return {
    generatedAtMs: TEST_NOW_MS,
    researchThresholdsValidated: false,
    thresholdVersion: '0.1.0-research',
    trades: [],
    signals: [],
    snapshotQuality: [],
    staleSnapshots: 0,
    openTradeCount: 0,
    ...overrides,
  };
}

function seedSignal(
  database: Database,
  mint: string,
  score: number,
  quality: 'complete' | 'partial',
): void {
  database.driver.run(
    `INSERT INTO ai_analyses (
       token_mint, created_at_ms, algorithm_version, status, opportunity_score,
       rug_risk_score, confidence, data_quality
     ) VALUES (?, ?, 'hunt-0.1.0', 'complete', ?, 20, 0.8, ?)`,
    [mint, TEST_NOW_MS - 240_000, score, quality],
  );
  const analysisId = Number(database.driver.get<{ id: number }>(
    'SELECT id FROM ai_analyses WHERE token_mint = ?',
    [mint],
  )?.id);
  database.driver.run(
    `INSERT INTO signals (
       token_mint, analysis_id, created_at_ms, status, opportunity_score,
       rug_risk_score, data_quality
     ) VALUES (?, ?, ?, 'proposed', ?, 20, ?)`,
    [mint, analysisId, TEST_NOW_MS - 240_000, score, quality],
  );
}

function seedTrade(
  database: Database,
  mint: string,
  pnl: number | null,
  fees: number,
  slippage: number,
  closedAtMs: number,
): void {
  database.driver.run(
    `INSERT INTO trades (
       token_mint, side, status, entry_price_usd, quantity, invested_usd,
       exit_price_usd, fees_usd, slippage_usd, realized_pnl_usd,
       opened_at_ms, closed_at_ms, recorded_via
     ) VALUES (?, 'buy', 'closed', 0.001, 1000, 10, 0.002, ?, ?, ?, ?, ?, 'manual')`,
    [mint, fees, slippage, pnl, TEST_NOW_MS - 180_000, closedAtMs],
  );
}

function seedSnapshot(database: Database, capturedAtMs: number): void {
  database.driver.run(
    `INSERT INTO market_snapshots (
       token_mint, captured_at_ms, price_usd, source,
       source_fetched_at_ms, source_status, data_quality
     ) VALUES (?, ?, 0.001, 'test-market', ?, 'ok', 'complete')`,
    [A, capturedAtMs, capturedAtMs],
  );
}

function partialHistory(): Database {
  const database = createTestDatabase();
  for (const mint of [A, B, C, D, E]) seedToken(database, mint);
  seedSignal(database, A, 80, 'complete');
  seedSignal(database, B, 60, 'complete');
  seedSignal(database, C, 90, 'partial');
  seedTrade(database, A, 10, 0.5, 0.5, TEST_NOW_MS - 120_000);
  seedTrade(database, B, -4, 0.2, 0.1, TEST_NOW_MS - 90_000);
  seedTrade(database, C, 0, 0, 0, TEST_NOW_MS - 60_000);
  seedTrade(database, D, null, 0.1, 0, TEST_NOW_MS - 30_000);
  seedTrade(database, E, 2, 0, 0, TEST_NOW_MS - 10_000);
  seedSnapshot(database, TEST_NOW_MS);
  seedSnapshot(database, TEST_NOW_MS - 11 * 3_600_000);
  return database;
}

function runReport(database: Database, argv: string[]): Promise<{ exitCode: number; lines: string[] }> {
  const { lines, print } = capture();
  return runBacktestCommand({
    config: testConfig(),
    argv,
    database,
    print,
  }).then((exitCode) => ({ exitCode, lines }));
}

describe('backtest arguments', () => {
  it('parses defaults, json and html path', () => {
    expect(parseBacktestArgs([])).toEqual({ ok: true, args: { json: false, htmlPath: null } });
    expect(parseBacktestArgs(['--json'])).toEqual({ ok: true, args: { json: true, htmlPath: null } });
    expect(parseBacktestArgs(['--html=reports/dashboard.html'])).toEqual({
      ok: true,
      args: { json: false, htmlPath: 'reports/dashboard.html' },
    });
  });

  it('rejects unknown options, empty html path and wallet secrets', () => {
    for (const argv of [['--wat'], ['--html='], ['--realized-pnl=1']]) {
      expect(parseBacktestArgs(argv).ok, argv.join(' ')).toBe(false);
    }
    const secret = parseBacktestArgs(['--private-key=x']);
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.error).toContain('wallet secrets are never accepted');
  });

  it('returns a clear error for unknown options', () => {
    const parsed = parseBacktestArgs(['--limit=3']);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain('unrecognized option');
    expect(BACKTEST_USAGE).toContain('npm run backtest');
  });
});

describe('backtest engine', () => {
  it('reports empty history without inventing rates, P&L or drawdown', () => {
    const report = buildBacktestReport(emptyInput());
    expect(report.version).toBe('backtest-0.1.0');
    expect(report.simulated).toBe(false);
    expect(report.researchThresholdsValidated).toBe(false);
    expect(report.counts).toMatchObject({
      closedTrades: 0,
      openTrades: 0,
      signals: 0,
      marketSnapshots: 0,
      insufficientData: {
        realizedPnlUnknown: 0,
        signalsNotComplete: 0,
        excludedStaleObservations: 0,
        noMatchingSignal: 0,
      },
    });
    expect(report.outcomes).toMatchObject({
      wins: 0,
      losses: 0,
      flats: 0,
      realizedPnlUsd: null,
      maxDrawdownUsd: null,
      costDragUsd: 0,
    });
    for (const band of report.scoreBands) {
      expect(band.hitRate).toBeNull();
      expect(band.realizedPnlUsd).toBeNull();
    }
    expect(report.exclusions.map((item) => item.reason)).toContain('realized_pnl_unknown');
    expect(report.notes.join(' ')).toContain('experimental and unvalidated');
    expect(report.notes.join(' ')).toContain('not probabilities of profit');
  });

  it('computes band hit rates, drawdown, cost drag and exclusions from partial history', () => {
    const report = buildBacktestReport({
      ...emptyInput(),
      trades: [
        { id: 1, token_mint: A, invested_usd: 10, realized_pnl_usd: 10, fees_usd: 0.5, slippage_usd: 0.5, opened_at_ms: TEST_NOW_MS - 180_000, closed_at_ms: TEST_NOW_MS - 120_000 },
        { id: 2, token_mint: B, invested_usd: 10, realized_pnl_usd: -4, fees_usd: 0.2, slippage_usd: 0.1, opened_at_ms: TEST_NOW_MS - 180_000, closed_at_ms: TEST_NOW_MS - 90_000 },
        { id: 3, token_mint: C, invested_usd: 10, realized_pnl_usd: 0, fees_usd: 0, slippage_usd: 0, opened_at_ms: TEST_NOW_MS - 180_000, closed_at_ms: TEST_NOW_MS - 60_000 },
        { id: 4, token_mint: D, invested_usd: 10, realized_pnl_usd: null, fees_usd: 0.1, slippage_usd: 0, opened_at_ms: TEST_NOW_MS - 180_000, closed_at_ms: TEST_NOW_MS - 30_000 },
        { id: 5, token_mint: E, invested_usd: 10, realized_pnl_usd: 2, fees_usd: 0, slippage_usd: 0, opened_at_ms: TEST_NOW_MS - 180_000, closed_at_ms: TEST_NOW_MS - 10_000 },
      ],
      signals: [
        { id: 1, token_mint: A, created_at_ms: TEST_NOW_MS - 240_000, status: 'proposed', opportunity_score: 80, rug_risk_score: 20, data_quality: 'complete' },
        { id: 2, token_mint: B, created_at_ms: TEST_NOW_MS - 240_000, status: 'proposed', opportunity_score: 60, rug_risk_score: 20, data_quality: 'complete' },
        { id: 3, token_mint: C, created_at_ms: TEST_NOW_MS - 240_000, status: 'proposed', opportunity_score: 90, rug_risk_score: 20, data_quality: 'partial' },
      ],
      snapshotQuality: [{ data_quality: 'complete', count: 1 }, { data_quality: 'stale', count: 1 }],
      staleSnapshots: 1,
      openTradeCount: 2,
    });

    expect(report.counts.closedTrades).toBe(5);
    expect(report.counts.openTrades).toBe(2);
    expect(report.counts.marketSnapshots).toBe(2);
    expect(report.counts.insufficientData).toEqual({
      realizedPnlUnknown: 1,
      signalsNotComplete: 1,
      excludedStaleObservations: 1,
      noMatchingSignal: 1,
    });
    expect(report.exclusions).toContainEqual({ reason: 'realized_pnl_unknown', count: 1 });
    expect(report.exclusions).toContainEqual({ reason: 'signal_data_quality_not_complete', count: 1 });

    expect(report.outcomes).toMatchObject({
      wins: 2,
      losses: 1,
      flats: 1,
      realizedPnlUsd: 8,
      maxDrawdownUsd: 4,
    });
    expect(report.outcomes.costDragUsd).toBeCloseTo(1.4);

    const high = report.scoreBands.find((band) => band.band === '75-100');
    expect(high).toMatchObject({ signals: 1, matchedTrades: 1, wins: 1, hitRate: 1, realizedPnlUsd: 10 });
    const mid = report.scoreBands.find((band) => band.band === '50-74');
    expect(mid).toMatchObject({ matchedTrades: 1, wins: 0, losses: 1, hitRate: 0, realizedPnlUsd: -4 });
    const low = report.scoreBands.find((band) => band.band === '0-49');
    expect(low?.hitRate).toBeNull();
  });

  it('counts a missing signal as an exclusion instead of guessing a band', () => {
    const report = buildBacktestReport({
      ...emptyInput(),
      trades: [
        { id: 1, token_mint: E, invested_usd: 5, realized_pnl_usd: 2, fees_usd: 0, slippage_usd: 0, opened_at_ms: 10, closed_at_ms: 20 },
      ],
    });
    expect(report.counts.insufficientData.noMatchingSignal).toBe(1);
    expect(report.scoreBands.every((band) => band.matchedTrades === 0)).toBe(true);
  });

  it('does not attribute a signal created after the manual fill', () => {
    const report = buildBacktestReport({
      ...emptyInput(),
      trades: [
        { id: 1, token_mint: A, invested_usd: 5, realized_pnl_usd: 2, fees_usd: 0, slippage_usd: 0, opened_at_ms: 10, closed_at_ms: 20 },
      ],
      signals: [
        { id: 1, token_mint: A, created_at_ms: 30, status: 'proposed', opportunity_score: 80, rug_risk_score: 20, data_quality: 'complete' },
      ],
    });
    expect(report.counts.insufficientData.noMatchingSignal).toBe(1);
    expect(report.scoreBands.find((band) => band.band === '75-100')?.matchedTrades).toBe(0);
  });
});

describe('backtest command', () => {
  it('prints a human report with the read-only advisory notice', async () => {
    const result = await runReport(createTestDatabase(), []);
    expect(result.exitCode).toBe(0);
    const output = result.lines.join('\n');
    expect(output).toContain('Pump AI Hunter - backtest / dashboard');
    expect(output).toContain('Insufficient data (counted, never zero-filled)');
    expect(output).toContain('Read-only replay. No order was placed.');
  });

  it('emits one machine-readable JSON object from a migrated database', async () => {
    const result = await runReport(partialHistory(), ['--json']);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toHaveLength(1);
    const parsed = JSON.parse(result.lines[0] ?? '{}') as {
      counts: { closedTrades: number };
      outcomes: { realizedPnlUsd: number };
    };
    expect(parsed.counts.closedTrades).toBe(5);
    expect(parsed.outcomes.realizedPnlUsd).toBe(8);
  });

  it('writes a static HTML dashboard through the injected writer', async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const { lines, print } = capture();
    const exitCode = await runBacktestCommand({
      config: testConfig(),
      argv: ['--html=reports/dashboard.html'],
      database: partialHistory(),
      print,
      writeFile: (path, content) => writes.push({ path, content }),
    });

    expect(exitCode).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toContain('reports/dashboard.html');
    const html = writes[0]?.content ?? '';
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Read-only replay. No order was placed.');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('http://');
    expect(html).not.toContain('https://');
    expect(lines.join('\n')).toContain('Static dashboard written to');
  });

  it('escapes HTML and never leaks secrets into the report', () => {
    const report = {
      ...buildBacktestReport(emptyInput()),
      notes: ['<script>alert(1)</script> & "quotes"'],
    };
    const html = renderBacktestHtml(report);
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
    expect(formatBacktestReport(report)).toContain('<script>alert(1)</script>');
  });
});
