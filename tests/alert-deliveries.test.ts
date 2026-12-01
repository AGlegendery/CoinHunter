import { describe, expect, it } from 'vitest';
import type { Database } from '../src/database/client.js';
import { tableExists } from '../src/database/client.js';
import {
  countAlertDeliveries,
  countDeliveredAlerts,
  listAlertDeliveries,
  recordAlertDelivery,
  wasDelivered,
} from '../src/database/repositories/alert-deliveries.repository.js';
import { createTestDatabase, seedToken, TEST_NOW_MS } from './helpers.js';

const KEY = 'SomeMint:18000';
const OTHER_KEY = 'SomeMint:18001';

function seedSignal(database: Database): number {
  seedToken(database);
  const token = database.driver.get<{ mint: string }>(`SELECT mint FROM tokens LIMIT 1`);
  if (!token) throw new Error('seed token missing');
  database.driver.run(
    `INSERT INTO ai_analyses
       (token_mint, created_at_ms, algorithm_version, status, opportunity_score,
        rug_risk_score, confidence, data_quality, reasons_positive_json,
        reasons_negative_json, hard_block_reasons_json, score_config_version)
     VALUES (?, ?, 'hunt-0.1.0', 'complete', 80, 20, 0.8, 'complete', '[]', '[]', '[]', 'test')`,
    [token.mint, TEST_NOW_MS],
  );
  const analysis = database.driver.get<{ id: number }>(`SELECT id FROM ai_analyses LIMIT 1`);
  if (!analysis) throw new Error('seed analysis missing');
  database.driver.run(
    `INSERT INTO signals
       (token_mint, analysis_id, created_at_ms, status, opportunity_score, rug_risk_score,
        data_quality, entry_price_usd, invalidated_below_usd, stop_loss_usd, target1_usd,
        target2_usd, target3_usd, review_at_ms, reasons_json, risks_json, dedupe_key)
     VALUES (?, ?, ?, 'proposed', 80, 20, 'complete', 0.01, 0.0085, 0.009, 0.013, 0.016, 0.022,
             ?, '[]', '[]', 'test-signal')`,
    [token.mint, analysis.id, TEST_NOW_MS, TEST_NOW_MS + 600_000],
  );
  const signal = database.driver.get<{ id: number }>(`SELECT id FROM signals LIMIT 1`);
  if (!signal) throw new Error('seed signal missing');
  return signal.id;
}

describe('alert delivery ledger', () => {
  it('creates a STRICT table separated from trades and paper trades', () => {
    const database = createTestDatabase();
    expect(tableExists(database, 'alert_deliveries')).toBe(true);
    const row = database.driver.get<{ sql: string; strict: number }>(
      `SELECT sql, (sql LIKE '%STRICT%') AS strict FROM sqlite_master
        WHERE type = 'table' AND name = 'alert_deliveries'`,
    );
    expect(row?.strict).toBe(1);
  });

  it('records a successful delivery and suppresses only that recipient/bucket', () => {
    const database = createTestDatabase();
    const signalId = seedSignal(database);
    expect(wasDelivered(database, KEY, '111')).toBe(false);

    recordAlertDelivery(database, {
      dedupeKey: KEY,
      tokenMint: 'SomeMint',
      signalId,
      chatId: '111',
      sentAtMs: TEST_NOW_MS,
      status: 'sent',
    });

    expect(wasDelivered(database, KEY, '111')).toBe(true);
    expect(wasDelivered(database, KEY, '222')).toBe(false);
    expect(wasDelivered(database, OTHER_KEY, '111')).toBe(false);
    expect(countAlertDeliveries(database)).toBe(1);
    expect(countDeliveredAlerts(database)).toBe(1);
    expect(listAlertDeliveries(database)[0]?.chat_id).toBe('111');
  });

  it('does not treat a failed send as a delivered alert', () => {
    const database = createTestDatabase();
    recordAlertDelivery(database, {
      dedupeKey: KEY,
      tokenMint: 'SomeMint',
      signalId: null,
      chatId: '111',
      sentAtMs: TEST_NOW_MS,
      status: 'failed',
    });
    expect(wasDelivered(database, KEY, '111')).toBe(false);
    expect(countAlertDeliveries(database)).toBe(1);
    expect(countDeliveredAlerts(database)).toBe(0);
  });

  it('rejects unknown status values at the database level', () => {
    const database = createTestDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO alert_deliveries
           (dedupe_key, token_mint, signal_id, chat_id, sent_at_ms, status)
         VALUES (?, ?, NULL, ?, ?, ?)`,
        [KEY, 'SomeMint', '111', TEST_NOW_MS, 'executed'],
      ),
    ).toThrow();
  });
});
