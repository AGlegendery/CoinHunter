import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { systemClock, type Clock } from '../core/clock.js';
import { formatTable } from '../core/table.js';
import type { Database } from '../database/client.js';
import {
  countOpenTrades,
  countSnapshotsByQuality,
  countStaleSnapshots,
  listBacktestSignals,
  listBacktestTrades,
} from '../database/repositories/backtest.repository.js';
import { buildBacktestReport, type BacktestReport } from '../backtest/engine.js';
import { openCliDatabase } from './database.js';
import { formatUsd } from './format.js';

/**
 * `backtest` command (Phase 10): read-only replay of stored observations and
 * manually recorded trades. No synthetic history, no external analytics endpoint
 * and no secrets in output. The dashboard is a self-contained static HTML file.
 */

export const BACKTEST_USAGE = `Usage: npm run backtest -- [options]

  --json           Print one machine-readable JSON report
  --html=PATH      Also write a self-contained static HTML dashboard to PATH

Offline replay only. No order is placed and no result is a probability.`;

export interface BacktestArgs {
  readonly json: boolean;
  readonly htmlPath: string | null;
}

export type ParseBacktestArgsResult =
  | { readonly ok: true; readonly args: BacktestArgs }
  | { readonly ok: false; readonly error: string };

const WALLET_SECRET_FLAG =
  /(PRIVATE[_-]?KEY|SECRET[_-]?KEY|SEED[_-]?PHRASE|MNEMONIC|KEYPAIR|WALLET[_-]?SECRET|SIGNER[_-]?KEY)/i;

export function parseBacktestArgs(argv: readonly string[]): ParseBacktestArgsResult {
  let json = false;
  let htmlPath: string | null = null;
  for (const raw of argv) {
    if (raw === '--json') {
      json = true;
      continue;
    }
    const match = /^--([a-z][a-z-]*)=(.*)$/.exec(raw);
    if (match === null) return { ok: false, error: `unrecognized option "${raw}"` };
    const name = match[1] ?? '';
    const value = match[2] ?? '';
    if (WALLET_SECRET_FLAG.test(name)) {
      return { ok: false, error: 'wallet secrets are never accepted by this project' };
    }
    if (name !== 'html') return { ok: false, error: `unrecognized option "--${name}"` };
    if (value.length === 0) return { ok: false, error: '--html needs a file path' };
    htmlPath = value;
  }
  return { ok: true, args: { json, htmlPath } };
}

export interface BacktestCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly clock?: Clock;
  readonly print?: (line: string) => void;
  /** Injected in tests so no real file is written. */
  readonly writeFile?: (path: string, content: string) => void;
}

const REPLAY_NOTICE =
  'Read-only replay. No order was placed. Research ranks are not probabilities of profit.';

function nullableUsd(value: number | null): string {
  return value === null ? 'unknown' : formatUsd(value);
}

function nullableRate(value: number | null): string {
  if (value === null) return 'unknown';
  return `${(value * 100).toFixed(1)}%`;
}

export function formatBacktestReport(report: BacktestReport): string {
  const lines: string[] = [
    'Pump AI Hunter - backtest / dashboard (read-only, analysis only)',
    `Generated: ${new Date(report.generatedAtMs).toISOString()}`,
    `Engine: ${report.version}  Research thresholds: ${report.thresholdVersion} ${
      report.researchThresholdsValidated ? '(validated)' : '(experimental, unvalidated)'
    }`,
    `History: ${report.counts.closedTrades} closed trades, ${report.counts.openTrades} open, ` +
      `${report.counts.signals} signals, ${report.counts.marketSnapshots} market snapshots`,
    '',
    'Insufficient data (counted, never zero-filled):',
    `  realized_pnl_unknown=${report.counts.insufficientData.realizedPnlUnknown}`,
    `  signals_not_complete=${report.counts.insufficientData.signalsNotComplete}`,
    `  stale_observations=${report.counts.insufficientData.excludedStaleObservations}`,
    `  no_matching_signal=${report.counts.insufficientData.noMatchingSignal}`,
    '',
    `Outcomes: wins=${report.outcomes.wins} losses=${report.outcomes.losses} ` +
      `flats=${report.outcomes.flats}`,
    `  Realized P&L (manual only): ${nullableUsd(report.outcomes.realizedPnlUsd)}`,
    `  Max drawdown: ${nullableUsd(report.outcomes.maxDrawdownUsd)}`,
    `  Cost drag (fees + slippage): ${formatUsd(report.outcomes.costDragUsd)}`,
    '',
    'Hit rate by opportunity-score band (descriptive, not a probability):',
    formatTable(
      [
        { header: 'BAND' },
        { header: 'SIGNALS' },
        { header: 'FILLS' },
        { header: 'HIT RATE' },
        { header: 'P&L' },
      ],
      report.scoreBands.map((band) => [
        band.band,
        String(band.signals),
        String(band.matchedTrades),
        nullableRate(band.hitRate),
        nullableUsd(band.realizedPnlUsd),
      ]),
    ),
    '',
    ...report.notes.map((note) => `  - ${note}`),
    '',
    REPLAY_NOTICE,
  ];
  return lines.join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Self-contained HTML: no scripts, no external URLs, no analytics endpoints. */
export function renderBacktestHtml(report: BacktestReport): string {
  const row = (cells: readonly string[]): string =>
    `<tr>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`;
  const exclusionRows = report.exclusions.map((item) => row([item.reason, String(item.count)])).join('');
  const bandRows = report.scoreBands
    .map((band) =>
      row([
        band.band,
        String(band.signals),
        String(band.matchedTrades),
        nullableRate(band.hitRate),
        nullableUsd(band.realizedPnlUsd),
      ]),
    )
    .join('');
  const notes = report.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('');

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Pump AI Hunter - backtest</title>
<style>body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem}
table{border-collapse:collapse;margin:1rem 0}td,th{border:1px solid #ccc;padding:.4rem .7rem;text-align:left}
h1,h2{font-weight:600}.notice{font-weight:700}</style></head>
<body>
<h1>Pump AI Hunter - backtest / dashboard</h1>
<p>Generated ${escapeHtml(new Date(report.generatedAtMs).toISOString())}. Engine ${escapeHtml(report.version)}.</p>
<p>${report.counts.closedTrades} closed trades, ${report.counts.signals} signals,
${report.counts.marketSnapshots} market snapshots. Research thresholds:
${escapeHtml(report.thresholdVersion)} (${report.researchThresholdsValidated ? 'validated' : 'experimental, unvalidated'}).</p>
<h2>Insufficient data</h2>
<table><tr><th>Reason</th><th>Count</th></tr>${exclusionRows}</table>
<h2>Outcomes</h2>
<p>Wins ${report.outcomes.wins}, losses ${report.outcomes.losses}, flats ${report.outcomes.flats}.
Realized P&amp;L (manual only): ${escapeHtml(nullableUsd(report.outcomes.realizedPnlUsd))}.
Max drawdown: ${escapeHtml(nullableUsd(report.outcomes.maxDrawdownUsd))}.
Cost drag: ${escapeHtml(formatUsd(report.outcomes.costDragUsd))}.</p>
<h2>Hit rate by opportunity-score band</h2>
<table><tr><th>Band</th><th>Signals</th><th>Fills</th><th>Hit rate</th><th>P&amp;L</th></tr>${bandRows}</table>
<h2>Notes</h2><ul>${notes}</ul>
<p class="notice">${escapeHtml(REPLAY_NOTICE)}</p>
</body>
</html>
`;
}

export async function runBacktestCommand(options: BacktestCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseBacktestArgs(options.argv);
  if (!parsed.ok) {
    print(`backtest: ${parsed.error}`);
    print('');
    print(BACKTEST_USAGE);
    return 1;
  }
  const { json, htmlPath } = parsed.args;

  const handle = openCliDatabase({
    config: options.config,
    cwd: options.cwd,
    database: options.database,
  });
  if (handle.error !== null || handle.database === null) {
    print(handle.error ?? 'Database could not be opened.');
    return 1;
  }
  const database = handle.database;

  try {
    const nowMs = (options.clock ?? systemClock).nowMs();
    const maxSnapshotAgeMs = options.config.env.SCAN_MAX_TOKEN_AGE_MINUTES * 60_000;
    const report = buildBacktestReport({
      generatedAtMs: nowMs,
      researchThresholdsValidated: options.config.thresholds.validated,
      thresholdVersion: options.config.thresholds.version,
      trades: listBacktestTrades(database),
      signals: listBacktestSignals(database),
      snapshotQuality: countSnapshotsByQuality(database),
      staleSnapshots: countStaleSnapshots(database, nowMs, maxSnapshotAgeMs),
      openTradeCount: countOpenTrades(database),
    });

    if (json) {
      print(JSON.stringify(report));
    } else {
      print(formatBacktestReport(report));
    }

    if (htmlPath !== null) {
      const cwd = options.cwd ?? process.cwd();
      const target = resolve(cwd, htmlPath);
      const write = options.writeFile ?? ((path: string, content: string) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, 'utf8');
      });
      write(target, renderBacktestHtml(report));
      print(`Static dashboard written to ${target}`);
    }
    return 0;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}
