import type { Database } from '../client.js';

export type SystemLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface SystemLogInput {
  readonly atMs: number;
  readonly level: SystemLogLevel;
  readonly component: string;
  readonly event: string;
  readonly tokenMint?: string;
  readonly detail?: Record<string, unknown>;
}

/**
 * Durable event log for things an operator must be able to audit later
 * (source outages, blocked signals, manual trade records). Operational logs
 * still go to stdout via pino.
 */
export function writeSystemLog(database: Database, input: SystemLogInput): void {
  database.driver.run(
    `INSERT INTO system_logs (at_ms, level, component, event, token_mint, detail_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      input.atMs,
      input.level,
      input.component,
      input.event,
      input.tokenMint ?? null,
      JSON.stringify(input.detail ?? {}),
    ],
  );
}

export function listRecentLogs(database: Database, limit = 20): { at_ms: number; level: string; component: string; event: string }[] {
  return database.driver.all<{ at_ms: number; level: string; component: string; event: string }>(
    'SELECT at_ms, level, component, event FROM system_logs ORDER BY at_ms DESC LIMIT ?',
    [limit],
  );
}
