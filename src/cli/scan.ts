import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import type { Env } from '../config/env.js';
import { describeError } from '../core/errors.js';
import { createLogger, type Logger } from '../core/logger.js';
import { formatTable } from '../core/table.js';
import { getAppliedMigrationVersions, openDatabase, type Database } from '../database/client.js';
import { runScanner, type ScannerRunSummary } from '../scanner/scanner.js';
import type { WebSocketFactory } from '../sources/pumpportal.js';
import { createScannerSources } from '../sources/index.js';
import type { ScannerSources } from '../sources/types.js';

/**
 * `scan` command.
 *
 * Network use is explicit: this is the only command besides `probe` that talks
 * to the outside world. `doctor` and the test suite remain offline.
 */

export const SCAN_USAGE = `Usage: npm run scan -- [options]

  --once                 Run one discovery window and one market cycle, then exit
  --interval=SECONDS     Seconds between cycles (default: SCAN_INTERVAL_MS)
  --limit=N              Maximum tokens per cycle (default: SCAN_TOKEN_LIMIT)
  --max-age-minutes=N    Only poll tokens first seen within N minutes
  --discovery-seconds=N  Websocket listen time in --once mode (default: 10)
  --no-discovery         Do not connect to PumpPortal
  --no-chain             Do not call Solana RPC for holder concentration
  --json                 Print one JSON object per cycle

The scanner never trades. It records market and chain observations with their
source and quality; scoring and recommendations arrive in later phases.`;

export interface ScanArgs {
  readonly once: boolean;
  readonly intervalMs: number;
  readonly limit: number;
  readonly maxAgeMs: number;
  readonly discoverySeconds: number;
  readonly discoveryEnabled: boolean;
  readonly chainEnabled: boolean;
  readonly json: boolean;
}

export type ParseScanArgsResult =
  | { readonly ok: true; readonly args: ScanArgs }
  | { readonly ok: false; readonly error: string };

export function parseScanArgs(argv: readonly string[], env: Env): ParseScanArgsResult {
  let once = false;
  let intervalMs = env.SCAN_INTERVAL_MS;
  let limit = env.SCAN_TOKEN_LIMIT;
  let maxAgeMs = env.SCAN_MAX_TOKEN_AGE_MINUTES * 60_000;
  let discoverySeconds = 10;
  let discoveryEnabled = env.SCAN_DISCOVERY_ENABLED;
  let chainEnabled = env.SCAN_CHAIN_ENABLED;
  let json = false;

  for (const raw of argv) {
    if (raw === '--once') {
      once = true;
      continue;
    }
    if (raw === '--no-discovery') {
      discoveryEnabled = false;
      continue;
    }
    if (raw === '--no-chain') {
      chainEnabled = false;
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
        if (value < 1 || value > 3_600) return { ok: false, error: '--interval must be 1..3600 seconds' };
        intervalMs = value * 1_000;
        break;
      case 'limit':
        if (value < 1 || value > 200) return { ok: false, error: '--limit must be 1..200' };
        limit = value;
        break;
      case 'max-age-minutes':
        if (value < 1 || value > 10_080) return { ok: false, error: '--max-age-minutes must be 1..10080' };
        maxAgeMs = value * 60_000;
        break;
      case 'discovery-seconds':
        if (value < 0 || value > 300) return { ok: false, error: '--discovery-seconds must be 0..300' };
        discoverySeconds = value;
        break;
      default:
        return { ok: false, error: `unrecognized option "--${key}"` };
    }
  }

  return {
    ok: true,
    args: { once, intervalMs, limit, maxAgeMs, discoverySeconds, discoveryEnabled, chainEnabled, json },
  };
}

export interface ScanCommandOptions {
  readonly config: AppConfig;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly database?: Database;
  readonly sources?: ScannerSources;
  readonly logger?: Logger;
  readonly print?: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly webSocketFactory?: WebSocketFactory;
}

export async function runScanCommand(options: ScanCommandOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const parsed = parseScanArgs(options.argv, options.config.env);
  if (!parsed.ok) {
    print(`scan: ${parsed.error}`);
    print('');
    print(SCAN_USAGE);
    return 1;
  }
  const args = parsed.args;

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
      createScannerSources({
        config: options.config,
        logger,
        chainEnabled: args.chainEnabled,
      });

    if (!args.json) {
      print('Pump AI Hunter - market scanner (analysis only, no trading)');
      print(
        `interval=${args.intervalMs / 1_000}s limit=${args.limit} ` +
          `maxAge=${args.maxAgeMs / 60_000}min discovery=${args.discoveryEnabled ? 'on' : 'off'} ` +
          `chain=${args.chainEnabled ? 'on' : 'off'} mode=${args.once ? 'once' : 'continuous'}`,
      );
    }

    let cycleNumber = 0;
    const summary = await runScanner({
      config: options.config,
      database,
      sources: {
        ...sources,
        chain: args.chainEnabled ? sources.chain : null,
      },
      logger,
      signal: options.signal,
      once: args.once,
      intervalMs: args.intervalMs,
      limit: args.limit,
      maxAgeMs: args.maxAgeMs,
      discoveryEnabled: args.discoveryEnabled,
      discoverySeconds: args.discoverySeconds,
      webSocketFactory: options.webSocketFactory,
      onCycle: (result) => {
        cycleNumber += 1;
        if (args.json) {
          print(JSON.stringify({ cycle: cycleNumber, ...result }));
          return;
        }
        print(
          formatTable(
            [
              { header: 'TIME' },
              { header: 'TOKENS' },
              { header: 'MARKET' },
              { header: 'CHAIN' },
              { header: 'SKIPPED' },
              { header: 'FAILURES' },
            ],
            [
              [
                new Date(result.startedAtMs).toISOString(),
                String(result.tokensConsidered),
                String(result.marketSnapshots),
                String(result.chainSnapshots),
                String(result.skipped),
                String(result.failures.length),
              ],
            ],
          ),
        );
        for (const failure of result.failures.slice(0, 10)) {
          print(`  ! ${failure.source} ${failure.mint}: ${failure.reason}`);
        }
        if (result.failures.length > 10) {
          print(`  ! ... ${result.failures.length - 10} more failure(s)`);
        }
      },
    });

    if (args.json) {
      print(JSON.stringify({ summary: summarize(summary) }));
    } else {
      print('');
      print(
        `Done: ${summary.cycles} cycle(s), discovery ${summary.discovery?.newTokens ?? 0} new, ` +
          `${summary.discovery?.migrations ?? 0} migrations, ${summary.discovery?.errors ?? 0} ingest error(s).`,
      );
    }
    return 0;
  } catch (error) {
    print(`scan failed: ${describeError(error)}`);
    return 1;
  } finally {
    if (openedHere) database.driver.close();
  }
}

function summarize(summary: ScannerRunSummary): Record<string, unknown> {
  return {
    cycles: summary.cycles,
    reason: summary.reason,
    discovery: summary.discovery,
    lastCycle: summary.lastCycle,
  };
}
