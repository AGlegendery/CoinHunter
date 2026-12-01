import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { getAppliedMigrationVersions, openDatabase, type Database } from '../database/client.js';

export interface CliDatabaseHandle {
  readonly database: Database | null;
  readonly openedHere: boolean;
  readonly error: string | null;
}

/**
 * Shared database bootstrap for foreground commands. Tests inject a database,
 * so the file/migration checks only run when the command owns the handle.
 */
export function openCliDatabase(options: {
  readonly config: AppConfig;
  readonly cwd?: string;
  readonly database?: Database;
}): CliDatabaseHandle {
  if (options.database) {
    return { database: options.database, openedHere: false, error: null };
  }

  const dbPath =
    options.config.env.DB_PATH === ':memory:'
      ? ':memory:'
      : resolve(options.cwd ?? process.cwd(), options.config.env.DB_PATH);

  if (dbPath !== ':memory:' && !existsSync(dbPath)) {
    return {
      database: null,
      openedHere: false,
      error: `Database not found at ${dbPath}. Run "npm run db:migrate" first.`,
    };
  }

  const database = openDatabase({ path: dbPath });
  if (getAppliedMigrationVersions(database).length === 0) {
    database.driver.close();
    return {
      database: null,
      openedHere: false,
      error: 'Database has no applied migrations. Run "npm run db:migrate" first.',
    };
  }

  return { database, openedHere: true, error: null };
}
