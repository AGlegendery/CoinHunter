/**
 * Database driver boundary.
 *
 * The interface is intentionally synchronous because both `node:sqlite`
 * (current) and `better-sqlite3` (future) are synchronous. Swapping the driver
 * must not change a single repository.
 */

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface SqlDriver {
  exec(sql: string): void;
  run(sql: string, params?: readonly SqlValue[]): RunResult;
  get<T>(sql: string, params?: readonly SqlValue[]): T | undefined;
  all<T>(sql: string, params?: readonly SqlValue[]): T[];
  transaction<T>(fn: () => T): T;
  close(): void;
}
