import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { formatTable } from '../core/table.js';
import { openDatabase, type Database } from '../database/client.js';
import { collectHealth } from '../monitoring/health.js';
import { summarizeSources } from '../monitoring/source-registry.js';

export interface CommandResult {
  readonly exitCode: number;
  readonly output: string;
}

export interface DoctorOptions {
  readonly config: AppConfig;
  readonly cwd?: string;
  /** Injected in tests so no real file is opened. */
  readonly database?: Database;
  readonly dbFileExists?: boolean;
}

/**
 * Offline diagnostic. Never performs a network request; live checks are the
 * separate `probe` command.
 */
export function runDoctor(options: DoctorOptions): CommandResult {
  const { config } = options;
  const cwd = options.cwd ?? process.cwd();
  const dbPath = resolve(cwd, config.env.DB_PATH);

  const dbFileExists = options.dbFileExists ?? existsSync(dbPath);
  let database = options.database;
  let openedHere = false;

  if (!database && dbFileExists) {
    try {
      database = openDatabase({ path: dbPath });
      openedHere = true;
    } catch {
      database = undefined;
    }
  }

  const report = collectHealth({
    config,
    database,
    dbFileExists,
  });

  const table = formatTable(
    [
      { header: 'STATUS' },
      { header: 'CHECK' },
      { header: 'DETAIL' },
    ],
    report.checks.map((check) => [check.status.toUpperCase(), check.id, check.detail]),
  );

  const sources = summarizeSources();
  const lines: string[] = [
    'Pump AI Hunter - doctor (offline)',
    '',
    table,
    '',
    `Sources: ${sources.active.length} active, ${sources.needsKey.length} needs-key, ` +
      `${sources.optional.length} optional, ${sources.disabled.length} disabled, ` +
      `${sources.planned.length} planned`,
  ];

  if (report.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of report.warnings) lines.push(`  - ${warning}`);
  }

  lines.push('', report.ok ? 'Result: OK' : 'Result: ATTENTION REQUIRED');

  if (openedHere) database?.driver.close();

  return { exitCode: report.ok ? 0 : 1, output: lines.join('\n') };
}
