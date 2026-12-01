import { DatabaseSync } from 'node:sqlite';
import { AppError } from '../core/errors.js';
import type { RunResult, SqlDriver, SqlValue } from './driver.js';

/**
 * `node:sqlite` driver.
 *
 * Status note (documented in docs/ARCHITECTURE.md): the module works on Node
 * 26.13.0 without the `--experimental-sqlite` flag and without emitting an
 * ExperimentalWarning, but its API is still a Release Candidate. That is why it
 * lives behind SqlDriver and can be replaced by better-sqlite3 without touching
 * repositories.
 */
export function createSqliteNodeDriver(path: string): SqlDriver {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
  }

  const wrap = <T>(operation: () => T): T => {
    try {
      return operation();
    } catch (error) {
      throw new AppError('DB_ERROR', `SQLite operation failed: ${(error as Error).message}`, { cause: error });
    }
  };

  return {
    exec: (sql) => wrap(() => db.exec(sql)),

    run: (sql, params = []) =>
      wrap(() => {
        const result = db.prepare(sql).run(...(params as SqlValue[]));
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid,
        } satisfies RunResult;
      }),

    get: <T>(sql: string, params: readonly SqlValue[] = []) =>
      wrap(() => db.prepare(sql).get(...(params as SqlValue[])) as T | undefined),

    all: <T>(sql: string, params: readonly SqlValue[] = []) =>
      wrap(() => db.prepare(sql).all(...(params as SqlValue[])) as T[]),

    transaction: <T>(fn: () => T) =>
      wrap(() => {
        db.exec('BEGIN');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Rollback failure must not mask the original error.
          }
          throw error;
        }
      }),

    close: () => wrap(() => db.close()),
  };
}
