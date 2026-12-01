import type { AppConfig } from '../config/index.js';
import { systemClock, type Clock } from '../core/clock.js';
import { formatTable } from '../core/table.js';
import type { Database } from '../database/client.js';
import {
  closePaperTrade,
  findPaperSignal,
  getPaperTrade,
  insertPaperTrade,
  listPaperTrades,
} from '../database/repositories/paper.repository.js';
import {
  findFreshMarketMark,
} from '../database/repositories/snapshots.repository.js';
import { getSettings } from '../database/repositories/settings.repository.js';
import { getToken } from '../database/repositories/tokens.repository.js';
import { loadRiskPortfolio } from '../database/repositories/trades.repository.js';
import { SIMULATION_NOTICE, computeSimulatedPnl } from '../simulation/engine.js';
import { openCliDatabase } from './database.js';
import { formatPrice, formatUsd, shortMint } from './format.js';

/**
 * `paper` command (Phase 9): replay an already risk-approved proposal against a
 * fresh observed mark. No order is placed and no real P&L exists. Paper rows live
 * in their own table so `loadRiskPortfolio` cannot see them.
 */

export const PAPER_USAGE = `Usage: npm run paper -- <open|close|list> [options]

  open  --mint=ADDRESS [--signal-id=N] [--json]
  close --id=N [--json]
  list  [--limit=N] [--json]

A fill needs a fresh, complete market observation AND an existing risk-approved
proposal. If either is missing the result is 'unknown': no fill, no P&L, no row.
`;

export interface OpenPaperArgs {
  readonly kind: 'open';
  readonly json: boolean;
  readonly mint: string;
  readonly signalId: number | null;
}

export interface ClosePaperArgs {
  readonly kind: 'close';
  readonly json: boolean;
  readonly id: number;
}

export interface ListPaperArgs {
  readonly kind: 'list';
  readonly json: boolean;
  readonly limit: number;
}

export type PaperArgs = OpenPaperArgs | ClosePaperArgs | ListPaperArgs;

export type ParsePaperArgsResult =
  | { readonly ok: true; readonly args: PaperArgs }
  | { readonly ok: false; readonly error: string };

const WALLET_SECRET_FLAG =
  /(PRIVATE[_-]?KEY|SECRET[_-]?KEY|SEED[_-]?PHRASE|MNEMONIC|KEYPAIR|WALLET[_-]?SECRET|SIGNER[_-]?KEY)/i;

function parseId(flags: Map<string, string>, name: string): number | null | { error: string } {
  const raw = flags.get(name);
  if (raw === undefined) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    return { error: `--${name} must be a positive integer` };
  }
  return value;
}

export function parsePaperArgs(argv: readonly string[]): ParsePaperArgsResult {
  const command = argv[0];
  if (command === undefined || command === 'help' || command === '--help') {
    return { ok: false, error: PAPER_USAGE };
  }
  if (command !== 'open' && command !== 'close' && command !== 'list') {
    return { ok: false, error: `unrecognized paper command "${command}"` };
  }

  const flags = new Map<string, string>();
  let json = false;
  for (const raw of argv.slice(1)) {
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
    if (flags.has(name)) return { ok: false, error: `duplicate option "--${name}"` };
    flags.set(name, value);
  }

  if (command === 'open') {
    for (const name of flags.keys()) {
      if (name !== 'mint' && name !== 'signal-id') {
        return { ok: false, error: `unrecognized option "--${name}"` };
      }
    }
    const mint = flags.get('mint');
    if (mint === undefined || !/^[A-Za-z0-9]{8,64}$/.test(mint)) {
      return { ok: false, error: '--mint must be an 8..64 character alphanumeric address' };
    }
    const signal = parseId(flags, 'signal-id');
    if (signal !== null && typeof signal === 'object') {
      return { ok: false, error: signal.error };
    }
    return {
      ok: true,
      args: { kind: 'open', json, mint, signalId: signal },
    };
  }

  if (command === 'close') {
    for (const name of flags.keys()) {
      if (name !== 'id') return { ok: false, error: `unrecognized option "--${name}"` };
    }
    const id = parseId(flags, 'id');
    if (id === null) return { ok: false, error: '--id is required' };
    if (typeof id === 'object') return { ok: false, error: id.error };
    return { ok: true, args: { kind: 'close', json, id } };
  }

  for (const name of flags.keys()) {
    if (name !== 'limit') return { ok: false, error: `unrecognized option "--${name}"` };
  }
  const limitRaw = flags.get('limit');
  let limit = 20;
  if (limitRaw !== undefined) {
    const value = Number(limitRaw);
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      return { ok: false, error: '--limit must be an integer between 1 and 100' };
    }
    limit = value;
  }
  return { ok: true, args: { kind: 'list', json, limit } };
}

export interface PaperCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly clock?: Clock;
  readonly print?: (line: string) => void;
}

export async function runPaperCommand(options: PaperCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parsePaperArgs(options.argv);
  if (!parsed.ok) {
    print(`paper: ${parsed.error}`);
    if (!parsed.error.includes('Usage:')) {
      print('');
      print(PAPER_USAGE);
    }
    return 1;
  }
  const args = parsed.args;
  const clock = options.clock ?? systemClock;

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
  const maxAgeMs = options.config.env.SCAN_MAX_TOKEN_AGE_MINUTES * 60_000;

  try {
    if (args.kind === 'list') {
      const trades = listPaperTrades(database, args.limit);
      if (args.json) {
        print(JSON.stringify({ simulated: true, trades }));
      } else {
        print('Pump AI Hunter - simulated paper trades (not real)');
        if (trades.length === 0) {
          print('No simulated trades recorded.');
        } else {
          print(
            formatTable(
              [
                { header: 'ID' },
                { header: 'TOKEN' },
                { header: 'STATUS' },
                { header: 'SIZE' },
                { header: 'SIMULATED P&L' },
              ],
              trades.map((trade) => [
                String(trade.id),
                shortMint(trade.token_mint),
                trade.status,
                formatUsd(trade.invested_usd),
                trade.simulated_pnl_usd === null
                  ? 'none'
                  : formatUsd(trade.simulated_pnl_usd),
              ]),
            ),
          );
        }
        print(SIMULATION_NOTICE);
      }
      return 0;
    }

    if (args.kind === 'open') {
      const token = getToken(database, args.mint);
      if (token === undefined) {
        print(`paper: token ${args.mint} is not in the database. Run a scan first.`);
        return 1;
      }
      const signal = findPaperSignal(database, args.mint, args.signalId);
      if (signal === undefined || signal.suggested_investment_usd === null) {
        const detail = 'no risk-approved proposal exists for this token; run recommend first';
        if (args.json) {
          print(JSON.stringify({
            simulated: true,
            status: 'unknown',
            fill: null,
            simulatedPnlUsd: null,
            reason: 'signal_missing',
            detail,
          }));
        } else {
          print('Simulation only. No fill: unknown proposal.');
          print(detail);
          print(SIMULATION_NOTICE);
        }
        return 0;
      }

      const nowMs = clock.nowMs();
      const markResult = findFreshMarketMark(database, args.mint, nowMs, maxAgeMs);
      if (markResult.mark === null) {
        const detail = `observed mark unavailable: ${markResult.reasons.join(', ')}`;
        if (args.json) {
          print(JSON.stringify({
            simulated: true,
            status: 'unknown',
            fill: null,
            simulatedPnlUsd: null,
            reason: 'mark_missing',
            reasons: markResult.reasons,
            detail,
          }));
        } else {
          print('Simulation only. No fill: unknown mark.');
          print(detail);
          print(SIMULATION_NOTICE);
        }
        return 0;
      }

      const id = insertPaperTrade(database, {
        tokenMint: args.mint,
        signalId: signal.id,
        investedUsd: signal.suggested_investment_usd,
        entryPriceUsd: markResult.mark.priceUsd,
        openedAtMs: nowMs,
        mark: markResult.mark,
      });
      const mark = markResult.mark;
      if (args.json) {
        print(JSON.stringify({
          simulated: true,
          status: 'simulated',
          tradeId: id,
          signalId: signal.id,
          fill: {
            investedUsd: signal.suggested_investment_usd,
            entryPriceUsd: mark.priceUsd,
            markAtMs: mark.capturedAtMs,
            source: mark.source,
          },
          simulatedPnlUsd: null,
        }));
      } else {
        print(`Simulated fill recorded (#${id}) from signal #${signal.id}.`);
        print(
          `Size: ${formatUsd(signal.suggested_investment_usd)}  ` +
            `Entry mark: ${formatPrice(mark.priceUsd)}  Source: ${mark.source}`,
        );
        print(SIMULATION_NOTICE);
      }
      return 0;
    }

    const trade = getPaperTrade(database, args.id);
    if (trade === undefined || trade.status !== 'open') {
      print(`paper: ${trade === undefined ? 'simulated trade not found' : `trade ${args.id} is ${trade.status}`}.`);
      return 1;
    }
    const nowMs = clock.nowMs();
    const markResult = findFreshMarketMark(database, trade.token_mint, nowMs, maxAgeMs);
    if (markResult.mark === null) {
      const detail = `observed mark unavailable: ${markResult.reasons.join(', ')}`;
      if (args.json) {
        print(JSON.stringify({
          simulated: true,
          status: 'unknown',
          tradeId: trade.id,
          fill: null,
          simulatedPnlUsd: null,
          reason: 'mark_missing',
          reasons: markResult.reasons,
          detail,
        }));
      } else {
        print('Simulation only. No exit fill: unknown mark.');
        print(detail);
        print(SIMULATION_NOTICE);
      }
      return 0;
    }

    const settings = getSettings(database);
    const exitMark = markResult.mark;
    const result = computeSimulatedPnl({
      investedUsd: trade.invested_usd,
      entryPriceUsd: trade.entry_price_usd,
      exitPriceUsd: exitMark.priceUsd,
      slippageBps: settings.slippageBps,
      feeBps: settings.feeBps,
    });
    closePaperTrade(database, {
      id: trade.id,
      exitPriceUsd: exitMark.priceUsd,
      simulatedPnlUsd: result.simulatedPnlUsd,
      feesUsd: result.roundTripCostUsd,
      closedAtMs: nowMs,
      exitMark,
    });

    // Explicit proof that the simulated row cannot affect real risk exposure.
    const realPortfolio = loadRiskPortfolio(database, nowMs);

    if (args.json) {
      print(JSON.stringify({
        status: 'simulated',
        tradeId: trade.id,
        fill: {
          exitPriceUsd: exitMark.priceUsd,
          markAtMs: exitMark.capturedAtMs,
          source: exitMark.source,
        },
        ...result,
        realOpenExposureUsd: realPortfolio.openExposureUsd,
      }));
    } else {
      print(`Simulated exit recorded for #${trade.id} at ${formatPrice(exitMark.priceUsd)}.`);
      print(`Simulated P&L: ${formatUsd(result.simulatedPnlUsd)} (costs ${formatUsd(result.roundTripCostUsd)}).`);
      print(`Real open exposure unchanged: ${formatUsd(realPortfolio.openExposureUsd)}.`);
      print(SIMULATION_NOTICE);
    }
    return 0;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}
