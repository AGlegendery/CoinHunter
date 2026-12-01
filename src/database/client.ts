import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../core/errors.js';
import type { SqlDriver } from './driver.js';
import { createSqliteNodeDriver } from './driver.sqlite-node.js';

export interface Database {
  readonly driver: SqlDriver;
  readonly path: string;
}

export interface MigrateResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
  readonly version: number;
}

/** Migration metadata lives outside the application tables. */
export const MIGRATIONS_TABLE = 'schema_migrations';

export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL('./migrations/', import.meta.url));
}

export function openDatabase(options: { readonly path: string }): Database {
  if (options.path !== ':memory:') {
    mkdirSync(dirname(options.path), { recursive: true });
  }
  return { driver: createSqliteNodeDriver(options.path), path: options.path };
}

function ensureMigrationsTable(driver: SqlDriver): void {
  driver.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      version       TEXT PRIMARY KEY,
      checksum      TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL
    ) STRICT
  `);
}

export function migrate(
  database: Database,
  options: { readonly migrationsDir?: string; readonly nowMs?: number } = {},
): MigrateResult {
  const dir = options.migrationsDir ?? defaultMigrationsDir();
  const nowMs = options.nowMs ?? Date.now();
  const { driver } = database;

  ensureMigrationsTable(driver);

  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    throw new AppError('MIGRATION_FAILED', `No migration files found in ${dir}`);
  }

  const appliedRows = driver.all<{ version: string; checksum: string }>(
    `SELECT version, checksum FROM ${MIGRATIONS_TABLE}`,
  );
  const appliedChecksums = new Map(appliedRows.map((row) => [row.version, row.checksum]));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const sql = readFileSync(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const version = file.replace(/\.sql$/, '');
    const previousChecksum = appliedChecksums.get(version);

    if (previousChecksum !== undefined) {
      if (previousChecksum !== checksum) {
        throw new AppError(
          'MIGRATION_FAILED',
          `Migration ${version} was modified after being applied (checksum drift). Refusing to continue.`,
          { details: { version, previousChecksum, checksum } },
        );
      }
      skipped.push(version);
      continue;
    }

    try {
      driver.transaction(() => {
        driver.exec(sql);
        driver.run(`INSERT INTO ${MIGRATIONS_TABLE} (version, checksum, applied_at_ms) VALUES (?, ?, ?)`, [
          version,
          checksum,
          nowMs,
        ]);
      });
      applied.push(version);
    } catch (error) {
      throw new AppError('MIGRATION_FAILED', `Migration ${version} failed: ${(error as Error).message}`, {
        cause: error,
        details: { version },
      });
    }
  }

  return { applied, skipped, version: appliedRows.length + applied.length };
}

export function listUserTables(database: Database): string[] {
  const rows = database.driver.all<{ name: string }>(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
        AND name <> ?
      ORDER BY name`,
    [MIGRATIONS_TABLE],
  );
  return rows.map((row) => row.name);
}

export function listViews(database: Database): string[] {
  const rows = database.driver.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name`,
  );
  return rows.map((row) => row.name);
}

export function getAppliedMigrationVersions(database: Database): string[] {
  ensureMigrationsTable(database.driver);
  return database.driver
    .all<{ version: string }>(`SELECT version FROM ${MIGRATIONS_TABLE} ORDER BY version`)
    .map((row) => row.version);
}

export function tableExists(database: Database, name: string): boolean {
  const row = database.driver.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [name],
  );
  return row !== undefined;
}
