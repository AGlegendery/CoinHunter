import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import type { Env } from '../config/env.js';
import { describeError } from '../core/errors.js';
import { createLogger, type Logger } from '../core/logger.js';
import { formatTable } from '../core/table.js';
import { getAppliedMigrationVersions, openDatabase, type Database } from '../database/client.js';
import { runSocialScanner, type SocialCycleResult, type SocialRunSummary } from '../scanner/social.js';
import { createSocialSources } from '../sources/index.js';
import type { SocialSource } from '../sources/types.js';

/**
 * `social` command.
 *
 * This is an explicit network command, like `scan`. It is additionally gated by
 * ENABLE_SOCIAL because social data is optional: a missing feed must never look
 * like a market signal, and an operator who has not opted in should not generate
 * outbound traffic.
 */

export const SOCIAL_USAGE = `Usage: npm run social -- [options]

  --once                 Poll every enabled feed once, then exit
  --interval=SECONDS     Seconds between polls (default: SOCIAL_INTERVAL_MS)
  --window-minutes=N     Trend window length (default: SOCIAL_WINDOW_MINUTES)
  --limit=N              Max mentions processed per source per poll
  --no-mastodon          Skip Mastodon tag feeds
  --no-rss               Skip crypto news RSS feeds
  --no-google-news       Skip Google News RSS search
  --json                 Print one JSON object per cycle

Social data is optional and secondary. Mentions are attributed locally; trends
are written only for windows observed without a coverage gap. Sentiment and bot
scores are never invented. This command never trades.`;

export interface SocialArgs {
  readonly once: boolean;
  readonly intervalMs: number;
  readonly windowMs: number;
  readonly limit: number;
  readonly mastodonEnabled: boolean;
  readonly rssEnabled: boolean;
  readonly googleNewsEnabled: boolean;
  readonly json: boolean;
}

export type ParseSocialArgsResult =
  | { readonly ok: true; readonly args: SocialArgs }
  | { readonly ok: false; readonly error: string };

export function parseSocialArgs(argv: readonly string[], env: Env): ParseSocialArgsResult {
  let once = false;
  let intervalMs = env.SOCIAL_INTERVAL_MS;
  let windowMs = env.SOCIAL_WINDOW_MINUTES * 60_000;
  let limit = env.SOCIAL_MENTION_LIMIT;
  let mastodonEnabled = env.ENABLE_MASTODON;
  let rssEnabled = env.ENABLE_RSS;
  let googleNewsEnabled = env.ENABLE_GOOGLE_NEWS;
  let json = false;

  for (const raw of argv) {
    if (raw === '--once') {
      once = true;
      continue;
    }
    if (raw === '--no-mastodon') {
      mastodonEnabled = false;
      continue;
    }
    if (raw === '--no-rss') {
      rssEnabled = false;
      continue;
    }
    if (raw === '--no-google-news') {
      googleNewsEnabled = false;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }

    const match = /^--([a-z-]+)=(.+)$/.exec(raw);
    if (!match) return { ok: false, error: `unrecognized option "${raw}"` };
    const key = match[1];
    const value = Number(match[2]);
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      return { ok: false, error: `option --${key} needs an integer value` };
    }

    switch (key) {
      case 'interval':
        if (value < 30 || value > 3_600) return { ok: false, error: '--interval must be 30..3600 seconds' };
        intervalMs = value * 1_000;
        break;
      case 'window-minutes':
        if (value < 5 || value > 1_440) return { ok: false, error: '--window-minutes must be 5..1440' };
        windowMs = value * 60_000;
        break;
      case 'limit':
        if (value < 1 || value > 500) return { ok: false, error: '--limit must be 1..500' };
        limit = value;
        break;
      default:
        return { ok: false, error: `unrecognized option "--${key}"` };
    }
  }

  return {
    ok: true,
    args: { once, intervalMs, windowMs, limit, mastodonEnabled, rssEnabled, googleNewsEnabled, json },
  };
}

export interface SocialCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly sources?: readonly SocialSource[];
  readonly logger?: Logger;
  readonly print?: (line: string) => void;
  readonly signal?: AbortSignal;
}

export async function runSocialCommand(options: SocialCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseSocialArgs(options.argv, options.config.env);
  if (!parsed.ok) {
    print(`social: ${parsed.error}`);
    print('');
    print(SOCIAL_USAGE);
    return 1;
  }
  const args = parsed.args;

  if (!options.config.env.ENABLE_SOCIAL) {
    print('Social scanner is disabled. Set ENABLE_SOCIAL=true in .env to poll public feeds.');
    return 0;
  }

  let database = options.database;
  let openedHere = false;
  if (!database) {
    const dbPath =
      options.config.env.DB_PATH === ':memory:'
        ? ':memory:'
        : resolve(options.cwd ?? process.cwd(), options.config.env.DB_PATH);
    if (dbPath !== ':memory:' && !existsSync(dbPath)) {
      print(`Database not found at ${dbPath}. Run "npm run db:migrate" first.`);
      return 1;
    }
    database = openDatabase({ path: dbPath });
    openedHere = true;
    if (getAppliedMigrationVersions(database).length === 0) {
      print('Database has no applied migrations. Run "npm run db:migrate" first.');
      database.driver.close();
      return 1;
    }
  }

  const logger =
    options.logger ??
    createLogger({ level: options.config.env.LOG_LEVEL, service: 'pump-ai-hunter' });

  try {
    const sources =
      options.sources ??
      createSocialSources({
        config: options.config,
        logger,
        mastodonEnabled: args.mastodonEnabled,
        rssEnabled: args.rssEnabled,
        googleNewsEnabled: args.googleNewsEnabled,
      });

    if (sources.length === 0) {
      print('social: no sources enabled. Enable Mastodon, RSS or Google News, or pass fewer --no-* flags.');
      return 1;
    }

    if (!args.json) {
      print('Pump AI Hunter - social scanner (analysis only, no trading)');
      print(
        `interval=${args.intervalMs / 1_000}s window=${args.windowMs / 60_000}min ` +
          `limit=${args.limit} sources=${sources.map((source) => source.id).join(',')} ` +
          `mode=${args.once ? 'once' : 'continuous'}`,
      );
    }

    let cycleNumber = 0;
    const summary = await runSocialScanner({
      database,
      sources,
      logger,
      signal: options.signal,
      once: args.once,
      intervalMs: args.intervalMs,
      windowMs: args.windowMs,
      limit: args.limit,
      maxItemAgeMs: options.config.env.SOCIAL_MAX_ITEM_AGE_MINUTES * 60_000,
      trendTerms: options.config.env.SOCIAL_TREND_TERMS,
      onCycle: (result) => {
        cycleNumber += 1;
        if (args.json) {
          print(JSON.stringify({ cycle: cycleNumber, ...result }));
          return;
        }
        printCycle(result, print);
      },
    });

    if (args.json) {
      print(JSON.stringify({ summary: summarize(summary) }));
    } else {
      print('');
      print(
        `Done: ${summary.cycles} cycle(s), ${summary.lastCycle?.stored ?? 0} mention(s) stored, ` +
          `${summary.lastCycle?.trendsWritten ?? 0} trend(s) written in the last cycle.`,
      );
    }
    return 0;
  } catch (error) {
    print(`social failed: ${describeError(error)}`);
    return 1;
  } finally {
    if (openedHere) database.driver.close();
  }
}

function printCycle(result: SocialCycleResult, print: (line: string) => void): void {
  print(
    formatTable(
      [
        { header: 'TIME' },
        { header: 'SOURCE' },
        { header: 'FETCHED' },
        { header: 'STORED' },
        { header: 'TOKEN' },
        { header: 'BROAD' },
        { header: 'TRENDS' },
        { header: 'FAIL' },
      ],
      result.sources.map((source) => [
        new Date(result.startedAtMs).toISOString(),
        source.source,
        String(source.fetched),
        String(source.stored),
        String(source.tokenMatched),
        String(source.broadMatched),
        String(source.trendsWritten),
        String(source.failures.length),
      ]),
    ),
  );
  for (const source of result.sources) {
    for (const failure of source.failures.slice(0, 5)) {
      print(`  ! ${source.source}/${failure.feed}: ${failure.reason}`);
    }
    if (source.failures.length > 5) {
      print(`  ! ... ${source.failures.length - 5} more failure(s) for ${source.source}`);
    }
  }
}

function summarize(summary: SocialRunSummary): Record<string, unknown> {
  return {
    cycles: summary.cycles,
    reason: summary.reason,
    lastCycle: summary.lastCycle,
  };
}
