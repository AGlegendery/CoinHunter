import { loadConfig, type AppConfig } from '../src/config/index.js';
import { migrate, openDatabase, type Database } from '../src/database/client.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import type { Provenance } from '../src/core/types.js';

export const TEST_NOW_MS = 1_800_000_000_000;

export function testConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig({
    envSource: {
      NODE_ENV: 'test',
      DB_PATH: ':memory:',
      THRESHOLDS_PATH: 'config/thresholds.research.json',
      ...overrides,
    },
  });
}

export function createTestDatabase(): Database {
  const database = openDatabase({ path: ':memory:' });
  migrate(database, { nowMs: TEST_NOW_MS });
  return database;
}

export function provenance(overrides: Partial<Provenance> = {}): Provenance {
  return {
    source: 'test-source',
    fetchedAtMs: TEST_NOW_MS,
    status: 'ok',
    quality: 'complete',
    ...overrides,
  };
}

export function seedToken(database: Database, mint = 'TestMint111111111111111111111111111111111111'): void {
  upsertToken(database, {
    mint,
    name: 'Test Token',
    symbol: 'TEST',
    creatorWallet: 'CreatorWallet1111111111111111111111111111111',
    createdAtMs: TEST_NOW_MS - 60_000,
    provenance: provenance(),
  });
}
