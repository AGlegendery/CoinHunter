import { resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { listUserTables, listViews, migrate, openDatabase, type Database } from '../database/client.js';
import type { CommandResult } from './doctor.js';

export interface MigrateOptions {
  readonly config: AppConfig;
  readonly cwd?: string;
  readonly database?: Database;
  readonly nowMs?: number;
}

export function runMigrate(options: MigrateOptions): CommandResult {
  const cwd = options.cwd ?? process.cwd();
  const dbPath = options.database ? options.database.path : resolve(cwd, options.config.env.DB_PATH);
  const database = options.database ?? openDatabase({ path: dbPath });
  const openedHere = options.database === undefined;

  try {
    const result = migrate(database, { nowMs: options.nowMs });
    const tables = listUserTables(database);
    const views = listViews(database);

    const lines = [
      `Database: ${dbPath}`,
      `Applied:  ${result.applied.length > 0 ? result.applied.join(', ') : '(none)'}`,
      `Skipped:  ${result.skipped.length > 0 ? result.skipped.join(', ') : '(none)'}`,
      `Schema:   version ${result.version}`,
      `Tables:   ${tables.length} application tables`,
      `Views:    ${views.length > 0 ? views.join(', ') : '(none)'}`,
    ];
    return { exitCode: 0, output: lines.join('\n') };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, output: `Migration failed: ${message}` };
  } finally {
    if (openedHere) database.driver.close();
  }
}
