import { describe, expect, it } from 'vitest';
import { runDoctor } from '../src/cli/doctor.js';
import { openDatabase } from '../src/database/client.js';
import { createTestDatabase, testConfig } from './helpers.js';

describe('doctor (offline)', () => {
  it('passes on a migrated database without touching the network', () => {
    const database = createTestDatabase();
    const result = runDoctor({ config: testConfig(), database, dbFileExists: true });

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Pump AI Hunter - doctor (offline)');
    expect(result.output).toContain('23 application tables');
    expect(result.output).toContain('manual-only: no signing, no private keys, no automated orders');
    expect(result.output).toContain('Result: OK');
  });

  it('warns (but does not fail) when the database was never created', () => {
    const result = runDoctor({ config: testConfig(), dbFileExists: false });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('does not exist yet');
    expect(result.output).toContain('npm run db:migrate');
  });

  it('fails when the database exists but has no schema', () => {
    const empty = openDatabase({ path: ':memory:' });
    const result = runDoctor({ config: testConfig(), database: empty, dbFileExists: true });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('ATTENTION REQUIRED');
    expect(result.output).toContain('missing:');
  });

  it('always surfaces the experimental-threshold warning', () => {
    const database = createTestDatabase();
    const result = runDoctor({ config: testConfig(), database, dbFileExists: true });
    expect(result.output).toContain('experimental and unvalidated');
  });

  it('reports source counts from the registry', () => {
    const database = createTestDatabase();
    const result = runDoctor({ config: testConfig(), database, dbFileExists: true });
    expect(result.output).toMatch(/Sources: \d+ active, \d+ needs-key, \d+ optional, \d+ disabled, \d+ planned/);
  });
});
