import type { Database } from '../client.js';

/**
 * Write/query model for the advisory alert ledger. It records deliveries only;
 * it never writes signals, trades or any portfolio state.
 */

export type AlertDeliveryStatus = 'sent' | 'failed';

export interface AlertDeliveryRow {
  readonly id: number;
  readonly dedupe_key: string;
  readonly token_mint: string;
  readonly signal_id: number | null;
  readonly chat_id: string;
  readonly sent_at_ms: number;
  readonly status: AlertDeliveryStatus;
}

export interface RecordAlertDeliveryInput {
  readonly dedupeKey: string;
  readonly tokenMint: string;
  readonly signalId: number | null;
  readonly chatId: string;
  readonly sentAtMs: number;
  readonly status: AlertDeliveryStatus;
}

/** Only a successful send suppresses future alerts in the same bucket. */
export function wasDelivered(database: Database, dedupeKey: string, chatId: string): boolean {
  const row = database.driver.get<{ id: number }>(
    `SELECT id FROM alert_deliveries
      WHERE dedupe_key = ? AND chat_id = ? AND status = 'sent' LIMIT 1`,
    [dedupeKey, chatId],
  );
  return row !== undefined;
}

export function recordAlertDelivery(database: Database, input: RecordAlertDeliveryInput): void {
  database.driver.run(
    `INSERT INTO alert_deliveries
       (dedupe_key, token_mint, signal_id, chat_id, sent_at_ms, status)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (dedupe_key, chat_id, status) DO NOTHING`,
    [
      input.dedupeKey,
      input.tokenMint,
      input.signalId,
      input.chatId,
      input.sentAtMs,
      input.status,
    ],
  );
}

export function countAlertDeliveries(database: Database): number {
  return database.driver.get<{ n: number }>(`SELECT COUNT(*) AS n FROM alert_deliveries`)?.n ?? 0;
}

export function countDeliveredAlerts(database: Database): number {
  return (
    database.driver.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM alert_deliveries WHERE status = 'sent'`,
    )?.n ?? 0
  );
}

export function listAlertDeliveries(database: Database, limit = 20): readonly AlertDeliveryRow[] {
  return database.driver.all<AlertDeliveryRow>(
    `SELECT id, dedupe_key, token_mint, signal_id, chat_id, sent_at_ms, status
       FROM alert_deliveries ORDER BY sent_at_ms DESC, id DESC LIMIT ?`,
    [limit],
  );
}
