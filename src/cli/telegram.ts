import { prepareAiReviews } from '../ai/review.js';
import type { AiClient } from '../ai/types.js';
import type { AppConfig } from '../config/index.js';
import { parseTelegramChatIds } from '../config/env.js';
import { systemClock, type Clock } from '../core/clock.js';
import type { Database } from '../database/client.js';
import {
  createTelegramClient,
  TelegramDeliveryError,
  type TelegramClient,
} from '../delivery/telegram.js';
import { formatTelegramMessage } from '../delivery/alert-message.js';
import { buildRecommendations } from '../recommendation/engine.js';
import { runHunt } from '../scanner/hunt.js';
import { openCliDatabase } from './database.js';

export { formatTelegramMessage } from '../delivery/alert-message.js';

/**
 * `telegram` command (Phase 7).
 *
 * One bounded, operator-invoked run: read stored observations, build the same
 * risk-managed recommendations as `recommend --no-refresh`, and send a short
 * advisory report to the operator's own chat. There is no inbound command
 * handling, no polling loop and no trading path.
 */

export const TELEGRAM_USAGE = `Usage: npm run telegram -- [options]

  --once              Send one report from stored observations (default)
  --dry-run           Format and print the report without sending
  --limit=N           Maximum recommendations in the report, 1..20 (default: 5)
  --json              Print one JSON object

Requires ENABLE_TELEGRAM=true, TELEGRAM_BOT_TOKEN and at least one numeric
TELEGRAM_ALLOWED_CHAT_IDS entry. Delivery is outbound-only: chat messages are
never read as commands, and nothing in this command can place a trade.`;

export interface TelegramArgs {
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly limit: number;
}

export type ParseTelegramArgsResult =
  | { readonly ok: true; readonly args: TelegramArgs }
  | { readonly ok: false; readonly error: string };

export function parseTelegramArgs(argv: readonly string[]): ParseTelegramArgsResult {
  let dryRun = false;
  let json = false;
  let limit = 5;

  for (const raw of argv) {
    if (raw === '--once') continue;
    if (raw === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    const match = /^--limit=(\d+)$/.exec(raw);
    if (match) {
      limit = Number(match[1]);
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
        return { ok: false, error: '--limit must be 1..20' };
      }
      continue;
    }
    return { ok: false, error: `unrecognized option "${raw}"` };
  }

  return { ok: true, args: { dryRun, json, limit } };
}

export interface TelegramCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly clock?: Clock;
  readonly print?: (line: string) => void;
  readonly signal?: AbortSignal;
  /** Injected client; tests never create a real HTTP client. */
  readonly client?: TelegramClient;
  /** Injected into the default client when no client is supplied. */
  readonly fetch?: typeof fetch;
  readonly aiClient?: AiClient;
  readonly aiFetch?: typeof fetch;
}

export async function runTelegramCommand(options: TelegramCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseTelegramArgs(options.argv);
  if (!parsed.ok) {
    print(`telegram: ${parsed.error}`);
    print('');
    print(TELEGRAM_USAGE);
    return 1;
  }
  const args = parsed.args;
  const clock = options.clock ?? systemClock;

  // Opt-in master switch: without it there is no database read and no network.
  if (!options.config.env.ENABLE_TELEGRAM) {
    const detail = 'Telegram delivery is disabled. Set ENABLE_TELEGRAM=true to send a report.';
    if (args.json) {
      print(JSON.stringify({ enabled: false, dryRun: args.dryRun, delivered: 0, detail }));
    } else {
      print('Pump AI Hunter - Telegram delivery (analysis only, no trading)');
      print(detail);
    }
    return 0;
  }

  const recipients = parseTelegramChatIds(options.config.env.TELEGRAM_ALLOWED_CHAT_IDS);
  const token = options.config.env.TELEGRAM_BOT_TOKEN ?? '';

  if (!args.dryRun && (token.length === 0 || recipients.ids.length === 0)) {
    const detail =
      token.length === 0
        ? 'TELEGRAM_BOT_TOKEN is required to send. Use --dry-run to preview without it.'
        : 'TELEGRAM_ALLOWED_CHAT_IDS has no numeric chat id. Add your own chat id to .env.';
    if (args.json) {
      print(JSON.stringify({ enabled: true, dryRun: false, delivered: 0, detail }));
    } else {
      print(`telegram: ${detail}`);
      print('');
      print(TELEGRAM_USAGE);
    }
    return 1;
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
    const nowMs = clock.nowMs();
    const aiReviews = await prepareAiReviews({
      database,
      config: options.config,
      clock,
      client: options.aiClient,
      fetch: options.aiFetch,
      signal: options.signal,
      limit: args.limit,
    });
    const huntResult = runHunt({
      database,
      config: options.config,
      clock,
      limit: args.limit,
      aiReviews,
    });
    const result = buildRecommendations({ database, targets: huntResult.targets, clock });
    const message = formatTelegramMessage(result, nowMs);

    if (args.dryRun) {
      const detail = 'Dry run: nothing was sent.';
      if (args.json) {
        print(JSON.stringify({
          enabled: true,
          dryRun: true,
          delivered: 0,
          detail,
          recipients: recipients.ids.length,
          message,
        }));
      } else {
        print('Pump AI Hunter - Telegram delivery (dry run, analysis only, no trading)');
        print('');
        print(message);
        print('');
        print(detail);
      }
      return 0;
    }

    const client =
      options.client ??
      createTelegramClient({
        token,
        fetch: options.fetch,
        timeoutMs: options.config.env.HTTP_TIMEOUT_MS,
      });

    let delivered = 0;
    for (const chatId of recipients.ids) {
      if (options.signal?.aborted) {
        print('telegram: aborted before all recipients were reached.');
        return 1;
      }
      try {
        await client.sendMessage(chatId, message);
        delivered += 1;
      } catch (error) {
        // Only our own, deliberately generic errors are printed. A foreign error
        // (for example from an injected fetch or client) could contain the bot
        // token in its message, so its details are never surfaced.
        const detail =
          error instanceof TelegramDeliveryError
            ? error.message
            : 'Unexpected delivery error (details withheld to protect the delivery credential).';
        if (args.json) {
          print(JSON.stringify({ enabled: true, dryRun: false, delivered, detail }));
        } else {
          print(`telegram delivery failed: ${detail}`);
          print('Analysis only. The operator executes every trade manually.');
        }
        return 1;
      }
    }

    if (args.json) {
      print(JSON.stringify({
        enabled: true,
        dryRun: false,
        delivered,
        recipients: recipients.ids.length,
        invalidRecipients: recipients.invalid.length,
        proposed: result.proposedCount,
        watchlist: result.watchlistCount,
        rejected: result.rejectedCount,
        message,
      }));
    } else {
      print(`Telegram report sent to ${delivered} chat(s).`);
      print(`Recipients: ${recipients.ids.length}  invalid ignored: ${recipients.invalid.length}`);
      print(`Proposed: ${result.proposedCount}  watchlist: ${result.watchlistCount}  rejected: ${result.rejectedCount}`);
      print('Analysis only. The operator executes every trade manually.');
    }
    return 0;
  } finally {
    if (handle.openedHere) database.driver.close();
  }
}

