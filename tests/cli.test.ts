import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runDoctor } from '../src/cli/doctor.js';
import { runMigrate } from '../src/cli/migrate.js';
import { parseScanArgs } from '../src/cli/scan.js';
import { runStatus } from '../src/cli/status.js';
import { upsertSocialSourceState } from '../src/database/repositories/social.repository.js';
import { createTestDatabase, testConfig } from './helpers.js';

describe('db:migrate command', () => {
  it('creates the database file and reports 23 tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pah-cli-'));
    const dbPath = join(dir, 'test.db');
    const result = runMigrate({ config: testConfig({ DB_PATH: dbPath }), cwd: dir, nowMs: 1 });

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(
      '001_init, 002_research, 003_social, 004_risk, 005_manual_trades, 006_paper_trading, 007_alerts, 008_ai_reviews',
    );
    expect(result.output).toContain('23 application tables');
    expect(result.output).toContain('v_participation_summary');
  });

  it('is safe to run twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pah-cli-'));
    const dbPath = join(dir, 'test.db');
    const config = testConfig({ DB_PATH: dbPath });
    runMigrate({ config, cwd: dir, nowMs: 1 });
    const second = runMigrate({ config, cwd: dir, nowMs: 2 });
    expect(second.exitCode).toBe(0);
    expect(second.output).toContain('Applied:  (none)');
  });
});

describe('status command', () => {
  it('emits JSON with no secrets and manual-only mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pah-cli-'));
    const dbPath = join(dir, 'test.db');
    const config = testConfig({ DB_PATH: dbPath });
    runMigrate({ config, cwd: dir, nowMs: 1 });

    const result = runStatus({ config, cwd: dir });
    const parsed = JSON.parse(result.output) as Record<string, unknown>;

    expect(result.exitCode).toBe(0);
    expect(parsed['phase']).toBe(10);
    expect(parsed['trading']).toEqual({ mode: 'manual-only', signing: false, automatedOrders: false });
    expect(result.output).not.toMatch(/pf_live_/);
  });

  it('reports the social coverage ledger without inventing a status', () => {
    const database = createTestDatabase();
    upsertSocialSourceState(database, {
      source: 'mastodon-tag-rss',
      coverageStartMs: 1_000,
      lastPollAtMs: 2_000,
      lastSuccessAtMs: 1_500,
      consecutiveFailures: 2,
      updatedAtMs: 2_000,
    });

    const result = runStatus({ config: testConfig(), database, dbFileExists: true });
    const parsed = JSON.parse(result.output) as {
      social: { sourceStates: unknown[]; mentions: number; trends: number };
    };

    expect(parsed.social.sourceStates).toEqual([
      {
        source: 'mastodon-tag-rss',
        coverageStartMs: 1_000,
        lastPollAtMs: 2_000,
        lastSuccessAtMs: 1_500,
        consecutiveFailures: 2,
      },
    ]);
    expect(parsed.social.mentions).toBe(0);
    expect(parsed.social.trends).toBe(0);
  });
});

describe('scan arguments', () => {
  it('uses environment defaults', () => {
    const env = testConfig().env;
    const parsed = parseScanArgs([], env);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toEqual({
      once: false,
      intervalMs: env.SCAN_INTERVAL_MS,
      limit: env.SCAN_TOKEN_LIMIT,
      maxAgeMs: env.SCAN_MAX_TOKEN_AGE_MINUTES * 60_000,
      discoverySeconds: 10,
      discoveryEnabled: true,
      chainEnabled: true,
      json: false,
    });
  });

  it('parses explicit flags', () => {
    const parsed = parseScanArgs(
      ['--once', '--interval=30', '--limit=5', '--max-age-minutes=60', '--discovery-seconds=0', '--no-chain', '--json'],
      testConfig().env,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toMatchObject({
      once: true,
      intervalMs: 30_000,
      limit: 5,
      maxAgeMs: 3_600_000,
      discoverySeconds: 0,
      chainEnabled: false,
      discoveryEnabled: true,
      json: true,
    });
  });

  it('rejects unknown and out-of-range options', () => {
    const env = testConfig().env;
    expect(parseScanArgs(['--wat'], env).ok).toBe(false);
    expect(parseScanArgs(['--limit=0'], env).ok).toBe(false);
    expect(parseScanArgs(['--interval=99999'], env).ok).toBe(false);
    expect(parseScanArgs(['--limit=abc'], env).ok).toBe(false);
  });
});

describe('real CLI process', () => {
  it('runs `doctor` as a child process and exits 0 on a migrated database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pah-cli-'));
    const dbPath = join(dir, 'test.db');
    runMigrate({ config: testConfig({ DB_PATH: dbPath }), cwd: dir, nowMs: 1 });

    const output = execFileSync('npx', ['tsx', 'src/index.ts', 'doctor'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        NODE_ENV: 'test',
        DB_PATH: dbPath,
        THRESHOLDS_PATH: 'config/thresholds.research.json',
        LOG_LEVEL: 'error',
      },
    });

    expect(output).toContain('Pump AI Hunter - doctor (offline)');
    expect(output).toContain('23 application tables');
    expect(output).toContain('Result: OK');
  });

  it('fails the process when configuration is invalid', () => {
    let failed = false;
    try {
      execFileSync('npx', ['tsx', 'src/index.ts', 'doctor'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: process.env['HOME'] ?? '',
          NODE_ENV: 'test',
          PRIVATE_KEY: 'not-a-real-key',
        },
      });
    } catch (error) {
      failed = true;
      const output = String((error as { stderr?: string }).stderr ?? '');
      expect(output).toContain('wallet secrets are never accepted');
    }
    expect(failed).toBe(true);
  });
});

describe('doctor integration with a real file', () => {
  it('reads the migrated file from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pah-cli-'));
    const dbPath = join(dir, 'test.db');
    runMigrate({ config: testConfig({ DB_PATH: dbPath }), cwd: dir, nowMs: 1 });

    const result = runDoctor({ config: testConfig({ DB_PATH: dbPath }), cwd: dir });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('23 application tables');
  });
});
