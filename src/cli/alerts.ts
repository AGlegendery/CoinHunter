import type { AiClient } from '../ai/types.js';
import type { Env } from '../config/env.js';
import type { AppConfig } from '../config/index.js';
import { runAlertTick, type AlertTickResult } from '../alerts/engine.js';
import { parseTelegramChatIds } from '../config/env.js';
import { systemClock, type Clock } from '../core/clock.js';
import { describeError } from '../core/errors.js';
import { formatTable } from '../core/table.js';
import type { Database } from '../database/client.js';
import type { TelegramClient } from '../delivery/telegram.js';
import { openCliDatabase } from './database.js';

/**
 * `alerts` command (Phase 11): an OPT-IN, operator-invoked foreground loop that
 * periodically runs the existing hunt + recommendation analysis and sends an
 * outbound advisory Telegram message. It never trades, signs or reads chat
 * input, and all work is injectable so tests stay offline.
 */

export const ALERTS_USAGE = `Usage: npm run alerts -- [options]

  --once            Run one analysis + delivery pass, then exit
  --dry-run         Analyse and format, but send nothing (no token needed)
  --json            Print one JSON object per pass
  --top=N           Number of approved opportunities to include, 1..20
                    (default: ALERT_TOP_N)

Requires ENABLE_AUTO_ALERTS=true. Sending also requires ENABLE_TELEGRAM=true,
TELEGRAM_BOT_TOKEN and at least one numeric TELEGRAM_ALLOWED_CHAT_IDS entry.
The loop sends outbound advisories only: no chat command can trigger a trade.`;

export interface AlertsArgs {
  readonly once: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly topN: number;
}

export type ParseAlertsArgsResult =
  | { readonly ok: true; readonly args: AlertsArgs }
  | { readonly ok: false; readonly error: string };

export function parseAlertsArgs(argv: readonly string[], env: Env): ParseAlertsArgsResult {
  let once = false;
  let dryRun = false;
  let json = false;
  let topN = env.ALERT_TOP_N;

  for (const raw of argv) {
    if (raw === '--once') {
      once = true;
      continue;
    }
    if (raw === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    const match = /^--top=(\d+)$/.exec(raw);
    if (match) {
      topN = Number(match[1]);
      if (!Number.isInteger(topN) || topN < 1 || topN > 20) {
        return { ok: false, error: '--top must be 1..20' };
      }
      continue;
    }
    return { ok: false, error: `unrecognized option "${raw}"` };
  }

  return { ok: true, args: { once, dryRun, json, topN } };
}

export interface AlertsCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly clock?: Clock;
  readonly print?: (line: string) => void;
  readonly signal?: AbortSignal;
  /** Injected client for offline tests; production uses the Bot API client. */
  readonly client?: TelegramClient;
  readonly fetch?: typeof fetch;
  readonly aiClient?: AiClient;
  readonly aiFetch?: typeof fetch;
  /** Injected tick for deterministic loop tests. */
  readonly tick?: (options: {
    readonly database: Database;
    readonly clock: Clock;
    readonly signal?: AbortSignal;
    readonly topN: number;
    readonly dryRun: boolean;
  }) => Promise<AlertTickResult>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function printTick(print: (line: string) => void, result: AlertTickResult): void {
  print(
    formatTable(
      [
        { header: 'TIME' },
        { header: 'CAND' },
        { header: 'APPROVED' },
        { header: 'SHOWN' },
        { header: 'DEDUPED' },
        { header: 'SENT' },
        { header: 'FAILED' },
        { header: 'DETAIL' },
      ],
      [
        [
          new Date(result.ranAtMs).toISOString(),
          String(result.candidates),
          String(result.proposed),
          String(result.selected),
          String(result.deduped),
          String(result.delivered),
          String(result.failed),
          result.detail,
        ],
      ],
    ),
  );
  if (result.message !== null && result.delivered > 0) {
    print(result.message);
  }
}

export async function runAlertsCommand(options: AlertsCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseAlertsArgs(options.argv, options.config.env);
  if (!parsed.ok) {
    print(`alerts: ${parsed.error}`);
    print('');
    print(ALERTS_USAGE);
    return 1;
  }
  const args = parsed.args;
  const clock = options.clock ?? systemClock;

  // Master switch: without it there is no database read and no network request.
  if (!options.config.env.ENABLE_AUTO_ALERTS) {
    const detail = 'Advisory alerts are disabled. Set ENABLE_AUTO_ALERTS=true to enable the opt-in loop.';
    if (args.json) {
      print(JSON.stringify({ enabled: false, sent: 0, detail }));
    } else {
      print('Pump AI Hunter - advisory alerts (analysis only, no trading)');
      print(detail);
    }
    return 0;
  }

  const recipients = parseTelegramChatIds(options.config.env.TELEGRAM_ALLOWED_CHAT_IDS).ids;
  if (!args.dryRun) {
    if (!options.config.env.ENABLE_TELEGRAM) {
      print('alerts: ENABLE_TELEGRAM=true is required to send. Use --dry-run to preview.');
      return 1;
    }
    if ((options.config.env.TELEGRAM_BOT_TOKEN ?? '').length === 0 || recipients.length === 0) {
      print('alerts: TELEGRAM_BOT_TOKEN and at least one numeric chat id are required to send.');
      return 1;
    }
  }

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
    if (!args.json) {
      print('Pump AI Hunter - advisory alerts (opt-in, analysis only, no trading)');
      print(
        `mode=${args.once ? 'once' : 'continuous'} interval=${options.config.env.ALERT_INTERVAL_MS / 1_000}s ` +
          `top=${args.topN} dry-run=${args.dryRun ? 'on' : 'off'} recipients=${recipients.length}`,
      );
    }

    let tickNumber = 0;
    while (true) {
      if (options.signal?.aborted) break;
      tickNumber += 1;
      let result: AlertTickResult;
      try {
        if (options.tick) {
          result = await options.tick({
            database,
            clock,
            signal: options.signal,
            topN: args.topN,
            dryRun: args.dryRun,
          });
        } else {
          result = await runAlertTick({
            database,
            config: options.config,
            clock,
            signal: options.signal,
            client: options.client,
            fetch: options.fetch,
            aiClient: options.aiClient,
            aiFetch: options.aiFetch,
            topN: args.topN,
            dryRun: args.dryRun,
          });
        }
      } catch (error) {
        print(`alerts tick failed: ${describeError(error)}`);
        return 1;
      }

      if (args.json) {
        print(JSON.stringify({ tick: tickNumber, ...result }));
      } else {
        printTick(print, result);
      }

      if (args.once || options.signal?.aborted) break;
      await sleep(options.config.env.ALERT_INTERVAL_MS, options.signal);
    }

    if (!args.json) {
      print('Analysis only. The operator executes every trade manually.');
      print('Scores are experimental research ranks, not probabilities of profit.');
    }
    return 0;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}
