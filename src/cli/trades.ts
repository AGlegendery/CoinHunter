import type { AppConfig } from '../config/index.js';
import { systemClock, type Clock } from '../core/clock.js';
import { formatTable } from '../core/table.js';
import type { Database } from '../database/client.js';
import { getToken } from '../database/repositories/tokens.repository.js';
import {
  closeManualTrade,
  computeManualDedupeKey,
  getManualTrade,
  listManualTrades,
  openManualTrade,
  type ManualSide,
} from '../database/repositories/manual-trades.repository.js';
import { openCliDatabase } from './database.js';
import { formatPrice, formatUsd, shortMint } from './format.js';

/**
 * `trades` command (Phase 8): the operator records their own fills and closes.
 *
 * There is no broker API, no wallet scan and no signature import as proof. Every
 * write is marked `recorded_via = 'manual'` and `source = 'manual'`, and every row
 * gets an `opened`/`closed` provenance event. Nothing here places an order.
 */

export const TRADES_USAGE = `Usage: npm run trades -- <open|close|list> [options]

  open  --mint=ADDRESS --entry=USD --quantity=N --invested=USD
        [--side=buy|sell] [--fees=USD] [--slippage=USD]
        [--key=TEXT] [--notes=TEXT] [--json]
  close --id=N --exit=USD [--realized-pnl=USD] [--fees=USD]
        [--slippage=USD] [--notes=TEXT] [--json]
  list  [--limit=N] [--json]

Omitting --realized-pnl stores NULL (unknown), never zero. The risk engine will
block a daily-loss check until the operator supplies the real result.
Manual records only: no order is placed and no transaction is signed.`;

export interface OpenTradesArgs {
  readonly kind: 'open';
  readonly json: boolean;
  readonly mint: string;
  readonly side: ManualSide;
  readonly entryPriceUsd: number;
  readonly quantity: number;
  readonly investedUsd: number;
  readonly feesUsd: number;
  readonly slippageUsd: number;
  readonly dedupeKey: string | null;
  readonly notes: string | null;
}

export interface CloseTradesArgs {
  readonly kind: 'close';
  readonly json: boolean;
  readonly tradeId: number;
  readonly exitPriceUsd: number;
  readonly realizedPnlUsd: number | null;
  readonly feesUsd: number;
  readonly slippageUsd: number;
  readonly notes: string | null;
}

export interface ListTradesArgs {
  readonly kind: 'list';
  readonly json: boolean;
  readonly limit: number;
}

export type TradesArgs = OpenTradesArgs | CloseTradesArgs | ListTradesArgs;

export type ParseTradesArgsResult =
  | { readonly ok: true; readonly args: TradesArgs }
  | { readonly ok: false; readonly error: string };

type Flags = Map<string, string>;

const WALLET_SECRET_FLAG =
  /(PRIVATE[_-]?KEY|SECRET[_-]?KEY|SEED[_-]?PHRASE|MNEMONIC|KEYPAIR|WALLET[_-]?SECRET|SIGNER[_-]?KEY)/i;

function readFlags(argv: readonly string[]): { flags: Flags; json: boolean } | { error: string } {
  const flags: Flags = new Map();
  let json = false;
  for (const raw of argv) {
    if (raw === '--json') {
      json = true;
      continue;
    }
    const match = /^--([a-z][a-z-]*)=(.*)$/.exec(raw);
    if (match === null) {
      return { error: `unrecognized option "${raw}"` };
    }
    const name = match[1] ?? '';
    const value = match[2] ?? '';
    if (WALLET_SECRET_FLAG.test(name)) {
      return { error: 'wallet secrets are never accepted by this project' };
    }
    if (flags.has(name)) {
      return { error: `duplicate option "--${name}"` };
    }
    flags.set(name, value);
  }
  return { flags, json };
}

function number(
  flags: Flags,
  name: string,
  options: { min: number; max?: number; integer?: boolean; required?: boolean },
): number | null | { error: string } {
  const raw = flags.get(name);
  if (raw === undefined) {
    if (options.required) return { error: `--${name} is required` };
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) return { error: `--${name} must be a number` };
  if (options.integer === true && !Number.isInteger(value)) {
    return { error: `--${name} must be an integer` };
  }
  if (value < options.min || (options.max !== undefined && value > options.max)) {
    const upper = options.max === undefined ? '' : ` and ${options.max}`;
    return { error: `--${name} must be between ${options.min}${upper}` };
  }
  return value;
}

function rejectUnknown(flags: Flags, allowed: readonly string[]): string | null {
  for (const name of flags.keys()) {
    if (!allowed.includes(name)) return `unrecognized option "--${name}"`;
  }
  return null;
}

export function parseTradesArgs(argv: readonly string[]): ParseTradesArgsResult {
  const command = argv[0];
  if (command === undefined || command === 'help' || command === '--help') {
    return { ok: false, error: TRADES_USAGE };
  }
  if (command !== 'open' && command !== 'close' && command !== 'list') {
    return { ok: false, error: `unrecognized trades command "${command}"` };
  }

  const parsed = readFlags(argv.slice(1));
  if ('error' in parsed) return { ok: false, error: parsed.error };
  const { flags, json } = parsed;

  if (command === 'open') {
    const unknown = rejectUnknown(flags, [
      'mint', 'side', 'entry', 'quantity', 'invested', 'fees', 'slippage', 'key', 'notes',
    ]);
    if (unknown !== null) return { ok: false, error: unknown };

    const mint = flags.get('mint');
    if (mint === undefined || !/^[A-Za-z0-9]{8,64}$/.test(mint)) {
      return { ok: false, error: '--mint must be an 8..64 character alphanumeric address' };
    }
    const sideRaw = flags.get('side') ?? 'buy';
    if (sideRaw !== 'buy' && sideRaw !== 'sell') {
      return { ok: false, error: '--side must be buy or sell' };
    }

    const entry = number(flags, 'entry', { min: 0, required: true });
    if (entry !== null && typeof entry === 'object') return { ok: false, error: entry.error };
    if (entry === null || entry <= 0) return { ok: false, error: '--entry must be greater than 0' };
    const quantity = number(flags, 'quantity', { min: 0, required: true });
    if (quantity !== null && typeof quantity === 'object') return { ok: false, error: quantity.error };
    if (quantity === null || quantity <= 0) return { ok: false, error: '--quantity must be greater than 0' };
    const invested = number(flags, 'invested', { min: 0, required: true });
    if (invested !== null && typeof invested === 'object') return { ok: false, error: invested.error };
    const fees = number(flags, 'fees', { min: 0 });
    if (fees !== null && typeof fees === 'object') return { ok: false, error: fees.error };
    const slippage = number(flags, 'slippage', { min: 0 });
    if (slippage !== null && typeof slippage === 'object') return { ok: false, error: slippage.error };

    return {
      ok: true,
      args: {
        kind: 'open',
        json,
        mint,
        side: sideRaw,
        entryPriceUsd: entry as number,
        quantity: quantity as number,
        investedUsd: invested as number,
        feesUsd: fees ?? 0,
        slippageUsd: slippage ?? 0,
        dedupeKey: flags.get('key') ?? null,
        notes: flags.get('notes') ?? null,
      },
    };
  }

  if (command === 'close') {
    const unknown = rejectUnknown(flags, [
      'id', 'exit', 'realized-pnl', 'fees', 'slippage', 'notes',
    ]);
    if (unknown !== null) return { ok: false, error: unknown };

    const id = number(flags, 'id', { min: 1, integer: true, required: true });
    if (id !== null && typeof id === 'object') return { ok: false, error: id.error };
    const exit = number(flags, 'exit', { min: 0, required: true });
    if (exit !== null && typeof exit === 'object') return { ok: false, error: exit.error };
    if (exit === null || exit <= 0) return { ok: false, error: '--exit must be greater than 0' };
    const pnlRaw = flags.get('realized-pnl');
    let pnl: number | null = null;
    if (pnlRaw !== undefined) {
      const value = Number(pnlRaw);
      if (!Number.isFinite(value)) {
        return { ok: false, error: '--realized-pnl must be a number' };
      }
      pnl = value;
    }
    const fees = number(flags, 'fees', { min: 0 });
    if (fees !== null && typeof fees === 'object') return { ok: false, error: fees.error };
    const slippage = number(flags, 'slippage', { min: 0 });
    if (slippage !== null && typeof slippage === 'object') return { ok: false, error: slippage.error };

    return {
      ok: true,
      args: {
        kind: 'close',
        json,
        tradeId: id as number,
        exitPriceUsd: exit as number,
        realizedPnlUsd: pnl,
        feesUsd: fees ?? 0,
        slippageUsd: slippage ?? 0,
        notes: flags.get('notes') ?? null,
      },
    };
  }

  const unknown = rejectUnknown(flags, ['limit']);
  if (unknown !== null) return { ok: false, error: unknown };
  const limit = number(flags, 'limit', { min: 1, max: 100, integer: true });
  if (limit !== null && typeof limit === 'object') return { ok: false, error: limit.error };
  return { ok: true, args: { kind: 'list', json, limit: limit ?? 20 } };
}

export interface TradesCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly clock?: Clock;
  readonly print?: (line: string) => void;
}

const ADVISORY = 'Analysis only. No order was placed. The operator executes every trade manually.';

export async function runTradesCommand(options: TradesCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseTradesArgs(options.argv);
  if (!parsed.ok) {
    print(`trades: ${parsed.error}`);
    if (!parsed.error.includes('Usage:')) {
      print('');
      print(TRADES_USAGE);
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

  try {
    if (args.kind === 'list') {
      const rows = listManualTrades(database, args.limit);
      if (args.json) {
        print(JSON.stringify({ recordedVia: 'manual', trades: rows }));
      } else {
        print('Pump AI Hunter - manually recorded trades (analysis only, no trading)');
        if (rows.length === 0) {
          print('No manually recorded trades yet.');
        } else {
          print(
            formatTable(
              [
                { header: 'ID' },
                { header: 'TOKEN' },
                { header: 'SIDE' },
                { header: 'STATUS' },
                { header: 'INVESTED' },
                { header: 'P&L' },
              ],
              rows.map((row) => [
                String(row.id),
                shortMint(row.token_mint),
                row.side,
                row.status,
                formatUsd(row.invested_usd),
                row.realized_pnl_usd === null ? 'unknown' : formatUsd(row.realized_pnl_usd),
              ]),
            ),
          );
        }
        print(ADVISORY);
      }
      return 0;
    }

    if (args.kind === 'open') {
      const token = getToken(database, args.mint);
      if (token === undefined) {
        print(`trades: token ${args.mint} is not in the database. Run a scan first.`);
        return 1;
      }
      const openedAtMs = clock.nowMs();
      const dedupeKey =
        args.dedupeKey ??
        computeManualDedupeKey({
          tokenMint: args.mint,
          side: args.side,
          entryPriceUsd: args.entryPriceUsd,
          quantity: args.quantity,
          investedUsd: args.investedUsd,
          feesUsd: args.feesUsd,
          slippageUsd: args.slippageUsd,
          notes: args.notes,
        });
      const result = openManualTrade(database, {
        tokenMint: args.mint,
        side: args.side,
        entryPriceUsd: args.entryPriceUsd,
        quantity: args.quantity,
        investedUsd: args.investedUsd,
        feesUsd: args.feesUsd,
        slippageUsd: args.slippageUsd,
        openedAtMs,
        notes: args.notes,
        dedupeKey,
      });

      if (args.json) {
        print(JSON.stringify({
          action: 'open',
          recordedVia: 'manual',
          tradeId: result.tradeId,
          duplicate: result.duplicate,
          dedupeKey,
          investedUsd: args.investedUsd,
        }));
      } else {
        print(result.duplicate ? 'Duplicate open ignored (dedupe key already recorded).' : 'Recorded manual open.');
        print(
          `Trade: ${result.tradeId ?? 'unknown'}  Token: ${args.mint}  Side: ${args.side}  ` +
            `Invested: ${formatUsd(args.investedUsd)}  Entry: ${formatPrice(args.entryPriceUsd)}`,
        );
        print(ADVISORY);
      }
      return 0;
    }

    const result = closeManualTrade(database, {
      tradeId: args.tradeId,
      exitPriceUsd: args.exitPriceUsd,
      realizedPnlUsd: args.realizedPnlUsd,
      feesUsd: args.feesUsd,
      slippageUsd: args.slippageUsd,
      closedAtMs: clock.nowMs(),
      notes: args.notes,
    });

    if (!result.ok) {
      print(`trades: ${result.error}`);
      return 1;
    }

    const trade = getManualTrade(database, result.tradeId);
    if (args.json) {
      print(JSON.stringify({
        action: 'close',
        recordedVia: 'manual',
        tradeId: result.tradeId,
        exitPriceUsd: args.exitPriceUsd,
        realizedPnlUsd: args.realizedPnlUsd,
        pnlKnown: result.pnlKnown,
        riskImpact: result.pnlKnown ? null : 'unknown_pnl_blocks_daily_loss_check',
      }));
    } else {
      print(`Closed manual trade #${result.tradeId} at ${formatPrice(args.exitPriceUsd)}.`);
      if (result.pnlKnown) {
        print(`Realized P&L: ${formatUsd(args.realizedPnlUsd ?? 0)}`);
      } else {
        print('Realized P&L: unknown (stored as NULL, not zero).');
        print('The risk engine will block a daily-loss check until the real result is supplied.');
      }
      if (trade?.status === 'closed') {
        print('Status: closed');
      }
      print(ADVISORY);
    }
    return 0;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}
