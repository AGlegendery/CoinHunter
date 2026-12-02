import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MIGRATIONS_TABLE,
  defaultMigrationsDir,
  getAppliedMigrationVersions,
  listUserTables,
  listViews,
  migrate,
  openDatabase,
  tableExists,
} from '../src/database/client.js';
import {
  getCreator,
  labelLaunchOutcome,
  recordLaunch,
} from '../src/database/repositories/creators.repository.js';
import {
  getAiReviewByAnalysis,
  insertAiReview,
  insertAnalysis,
  insertSignal,
} from '../src/database/repositories/analyses.repository.js';
import { getSettings, updateSettings } from '../src/database/repositories/settings.repository.js';
import {
  insertCurveSnapshot,
  insertPoolSnapshot,
  listCurveSnapshots,
} from '../src/database/repositories/snapshots.repository.js';
import { upsertToken } from '../src/database/repositories/tokens.repository.js';
import { writeSystemLog } from '../src/database/repositories/logs.repository.js';
import { DataQualityError } from '../src/core/errors.js';
import { TEST_NOW_MS, createTestDatabase, provenance, seedToken } from './helpers.js';

const MINT = 'TestMint111111111111111111111111111111111111';

function freshDatabase() {
  const database = createTestDatabase();
  seedToken(database);
  return database;
}

describe('schema', () => {
  it('creates exactly 23 application tables and keeps migration metadata separate', () => {
    const database = createTestDatabase();
    const tables = listUserTables(database);

    expect(tables).toHaveLength(23);
    expect(tables).not.toContain(MIGRATIONS_TABLE);
    expect(tableExists(database, MIGRATIONS_TABLE)).toBe(true);
    expect(getAppliedMigrationVersions(database)).toEqual([
      '001_init',
      '002_research',
      '003_social',
      '004_risk',
      '005_manual_trades',
      '006_paper_trading',
      '007_alerts',
      '008_ai_reviews',
    ]);
    expect(listViews(database)).toEqual(['v_participation_summary']);
  });

  it('does not create sqlite internal tables (no AUTOINCREMENT anywhere)', () => {
    const database = createTestDatabase();
    const internal = database.driver.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sqlite_%'",
    );
    expect(internal).toBeUndefined();
  });

  it('is idempotent', () => {
    const database = createTestDatabase();
    const second = migrate(database, { nowMs: TEST_NOW_MS });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      '001_init',
      '002_research',
      '003_social',
      '004_risk',
      '005_manual_trades',
      '006_paper_trading',
      '007_alerts',
      '008_ai_reviews',
    ]);
    expect(listUserTables(database)).toHaveLength(23);
  });

  it('detects checksum drift for an already applied migration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pah-migrations-'));
    const source = defaultMigrationsDir();
    for (const file of [
      '001_init.sql',
      '002_research.sql',
      '003_social.sql',
      '004_risk.sql',
      '005_manual_trades.sql',
      '006_paper_trading.sql',
    ]) {
      writeFileSync(join(dir, file), readFileSync(join(source, file), 'utf8'));
    }

    const database = openDatabase({ path: ':memory:' });
    migrate(database, { migrationsDir: dir, nowMs: TEST_NOW_MS });

    const target = join(dir, '001_init.sql');
    writeFileSync(target, `${readFileSync(target, 'utf8')}\n-- edited after apply\n`);

    expect(() => migrate(database, { migrationsDir: dir, nowMs: TEST_NOW_MS })).toThrow(/checksum drift/);
  });
});

describe('foreign keys and constraints', () => {
  it('enforces foreign keys on wallet_participants', () => {
    const database = createTestDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO wallet_participants
           (token_mint, wallet_address, role, first_seen_at_ms, provenance_source, provenance_fetched_at_ms, data_quality)
         VALUES (?, ?, 'early_buyer', ?, 'test', ?, 'complete')`,
        ['UnknownMint', 'Wallet1', TEST_NOW_MS, TEST_NOW_MS],
      ),
    ).toThrow(/FOREIGN KEY/i);
  });

  it('requires a funding source for funder_linked rows', () => {
    const database = freshDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO wallet_participants
           (token_mint, wallet_address, role, first_seen_at_ms, provenance_source, provenance_fetched_at_ms, data_quality)
         VALUES (?, 'Wallet1', 'funder_linked', ?, 'test', ?, 'complete')`,
        [MINT, TEST_NOW_MS, TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('enforces one curve snapshot per token and offset', () => {
    const database = freshDatabase();
    const input = {
      tokenMint: MINT,
      tOffsetMin: 5 as const,
      observedAtMs: TEST_NOW_MS,
      windowStartMs: TEST_NOW_MS - 60_000,
      windowEndMs: TEST_NOW_MS + 60_000,
      provenance: provenance(),
    };
    insertCurveSnapshot(database, input);
    expect(() => insertCurveSnapshot(database, input)).toThrow();
    expect(listCurveSnapshots(database, MINT)).toHaveLength(1);
  });

  it('rejects offsets outside 5/10/30 at the database level', () => {
    const database = freshDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO curve_snapshots
           (token_mint, t_offset_min, observed_at_ms, window_start_ms, window_end_ms,
            provenance_source, provenance_fetched_at_ms, data_quality)
         VALUES (?, 7, ?, ?, ?, 'test', ?, 'complete')`,
        [MINT, TEST_NOW_MS, TEST_NOW_MS - 1, TEST_NOW_MS + 1, TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('refuses reconstructed or estimated observations', () => {
    const database = freshDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO curve_snapshots
           (token_mint, t_offset_min, observation_kind, observed_at_ms, window_start_ms, window_end_ms,
            provenance_source, provenance_fetched_at_ms, data_quality)
         VALUES (?, 5, 'reconstructed', ?, ?, ?, 'test', ?, 'complete')`,
        [MINT, TEST_NOW_MS, TEST_NOW_MS - 1, TEST_NOW_MS + 1, TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('refuses an observation outside its own window', () => {
    const database = freshDatabase();
    expect(() =>
      insertCurveSnapshot(database, {
        tokenMint: MINT,
        tOffsetMin: 10,
        observedAtMs: TEST_NOW_MS + 500_000,
        windowStartMs: TEST_NOW_MS - 60_000,
        windowEndMs: TEST_NOW_MS + 60_000,
        provenance: provenance(),
      }),
    ).toThrow(DataQualityError);
  });

  it('refuses stale provenance on curve snapshots', () => {
    const database = freshDatabase();
    expect(() =>
      insertCurveSnapshot(database, {
        tokenMint: MINT,
        tOffsetMin: 30,
        observedAtMs: TEST_NOW_MS,
        windowStartMs: TEST_NOW_MS - 60_000,
        windowEndMs: TEST_NOW_MS + 60_000,
        provenance: provenance({ quality: 'stale' }),
      }),
    ).toThrow(/provenance_quality_stale/);
  });

  it('keeps trade_count consistent with buy_count + sell_count', () => {
    const database = freshDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO curve_snapshots
           (token_mint, t_offset_min, observed_at_ms, window_start_ms, window_end_ms,
            trade_count, buy_count, sell_count, provenance_source, provenance_fetched_at_ms, data_quality)
         VALUES (?, 5, ?, ?, ?, 10, 4, 4, 'test', ?, 'complete')`,
        [MINT, TEST_NOW_MS, TEST_NOW_MS - 1, TEST_NOW_MS + 1, TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('enforces one pool snapshot per token, pool and bucket', () => {
    const database = freshDatabase();
    const input = {
      tokenMint: MINT,
      poolAddress: 'Pool111',
      venue: 'pumpswap' as const,
      bucketMin: 5 as const,
      capturedAtMs: TEST_NOW_MS,
      provenance: provenance(),
    };
    insertPoolSnapshot(database, input);
    expect(() => insertPoolSnapshot(database, input)).toThrow();
  });

  it('enforces a single user_settings row', () => {
    const database = createTestDatabase();
    expect(() => database.driver.run('INSERT INTO user_settings (id, updated_at_ms) VALUES (2, ?)', [TEST_NOW_MS])).toThrow();
  });

  it('requires an exit price for a closed trade', () => {
    const database = freshDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO trades (token_mint, side, status, entry_price_usd, quantity, invested_usd, opened_at_ms)
         VALUES (?, 'buy', 'closed', 0.001, 1000, 1, ?)`,
        [MINT, TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('only accepts manual trade records', () => {
    const database = freshDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO trades (token_mint, side, status, entry_price_usd, quantity, invested_usd, opened_at_ms, recorded_via)
         VALUES (?, 'buy', 'open', 0.001, 1000, 1, ?, 'bot')`,
        [MINT, TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('never allows an unvalidated score configuration to be active', () => {
    const database = createTestDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO score_configs (version, created_at_ms, weights_json, thresholds_json, hard_block_rules_json, validated, active)
         VALUES ('bad', ?, '{}', '{}', '[]', 0, 1)`,
        [TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('seeds the research score config as experimental, unvalidated and inactive', () => {
    const database = createTestDatabase();
    const row = database.driver.get<{ experimental: number; validated: number; active: number }>(
      "SELECT experimental, validated, active FROM score_configs WHERE version = '0.1.0-research'",
    );
    expect(row).toEqual({ experimental: 1, validated: 0, active: 0 });
  });
});

describe('analyses and signals', () => {
  it('requires both scores for a complete analysis', () => {
    const database = freshDatabase();
    expect(() =>
      insertAnalysis(database, {
        tokenMint: MINT,
        createdAtMs: TEST_NOW_MS,
        algorithmVersion: '0.1.0',
        status: 'complete',
        opportunityScore: 80,
        dataQuality: 'complete',
      }),
    ).toThrow(/both opportunity and rug risk scores/);
  });

  it('requires raw features for a complete analysis', () => {
    const database = freshDatabase();
    expect(() =>
      insertAnalysis(database, {
        tokenMint: MINT,
        createdAtMs: TEST_NOW_MS,
        algorithmVersion: '0.1.0',
        status: 'complete',
        opportunityScore: 80,
        rugRiskScore: 20,
        confidence: 0.7,
        dataQuality: 'complete',
      }),
    ).toThrow(/at least one raw feature/);
  });

  it('stores an insufficient_data analysis without scores', () => {
    const database = freshDatabase();
    const id = insertAnalysis(database, {
      tokenMint: MINT,
      createdAtMs: TEST_NOW_MS,
      algorithmVersion: '0.1.0',
      status: 'insufficient_data',
      dataQuality: 'missing',
      hardBlockReasons: ['data_quality_missing'],
    });
    const row = database.driver.get<{ opportunity_score: number | null; status: string }>(
      'SELECT opportunity_score, status FROM ai_analyses WHERE id = ?',
      [id],
    );
    expect(row).toEqual({ opportunity_score: null, status: 'insufficient_data' });
  });

  it('rejects out-of-range scores at the database level', () => {
    const database = freshDatabase();
    expect(() =>
      database.driver.run(
        `INSERT INTO ai_analyses (token_mint, created_at_ms, algorithm_version, status, opportunity_score, rug_risk_score, confidence, data_quality)
         VALUES (?, ?, '0.1.0', 'complete', 101, 20, 0.5, 'complete')`,
        [MINT, TEST_NOW_MS],
      ),
    ).toThrow();
  });

  it('stores features with provenance and rejects features without a raw value', () => {
    const database = freshDatabase();
    const analysisId = insertAnalysis(
      database,
      {
        tokenMint: MINT,
        createdAtMs: TEST_NOW_MS,
        algorithmVersion: '0.1.0',
        status: 'complete',
        opportunityScore: 80,
        rugRiskScore: 20,
        confidence: 0.7,
        dataQuality: 'complete',
        scoreConfigVersion: '0.1.0-research',
      },
      [
        {
          featureName: 'curve_progress_pct',
          rawValue: 42.5,
          normalizedValue: 0.425,
          provenance: provenance(),
        },
      ],
    );

    const feature = database.driver.get<{ raw_value: number; provenance_source: string }>(
      'SELECT raw_value, provenance_source FROM feature_vectors WHERE analysis_id = ?',
      [analysisId],
    );
    expect(feature).toEqual({ raw_value: 42.5, provenance_source: 'test-source' });

    expect(() =>
      insertAnalysis(
        database,
        {
          tokenMint: MINT,
          createdAtMs: TEST_NOW_MS,
          algorithmVersion: '0.1.0',
          status: 'complete',
          opportunityScore: 80,
          rugRiskScore: 20,
          confidence: 0.7,
          dataQuality: 'complete',
        },
        [{ featureName: 'empty', provenance: provenance() }],
      ),
    ).toThrow();
  });

  it('blocks signals built on incomplete data', () => {
    const database = freshDatabase();
    const analysisId = insertAnalysis(
      database,
      {
        tokenMint: MINT,
        createdAtMs: TEST_NOW_MS,
        algorithmVersion: '0.1.0',
        status: 'complete',
        opportunityScore: 80,
        rugRiskScore: 20,
        confidence: 0.7,
        dataQuality: 'complete',
      },
      [{ featureName: 'x', rawValue: 1, provenance: provenance() }],
    );

    expect(() =>
      insertSignal(database, {
        tokenMint: MINT,
        analysisId,
        createdAtMs: TEST_NOW_MS,
        status: 'proposed',
        opportunityScore: 80,
        rugRiskScore: 20,
        dataQuality: 'partial',
      }),
    ).toThrow(/complete data quality/);

    const id = insertSignal(database, {
      tokenMint: MINT,
      analysisId,
      createdAtMs: TEST_NOW_MS,
      status: 'watchlist',
      opportunityScore: 80,
      rugRiskScore: 20,
      dataQuality: 'complete',
      dedupeKey: 'dedupe-1',
    });
    expect(id).toBeGreaterThan(0);

    expect(() =>
      insertSignal(database, {
        tokenMint: MINT,
        analysisId,
        createdAtMs: TEST_NOW_MS,
        status: 'watchlist',
        opportunityScore: 80,
        rugRiskScore: 20,
        dataQuality: 'complete',
        dedupeKey: 'dedupe-1',
      }),
    ).toThrow();
  });
});

describe('creator history', () => {
  it('records launches once and recomputes counters from labels', () => {
    const database = freshDatabase();
    const creator = 'CreatorWallet1111111111111111111111111111111';

    recordLaunch(database, {
      creatorWallet: creator,
      tokenMint: MINT,
      launchedAtMs: TEST_NOW_MS - 1_000,
      observedAtMs: TEST_NOW_MS,
      provenance: provenance(),
    });
    recordLaunch(database, {
      creatorWallet: creator,
      tokenMint: MINT,
      launchedAtMs: TEST_NOW_MS - 1_000,
      observedAtMs: TEST_NOW_MS + 1_000,
      provenance: provenance(),
    });

    expect(getCreator(database, creator)?.launches_observed).toBe(1);
    expect(getCreator(database, creator)?.is_known).toBe(0);

    labelLaunchOutcome(database, {
      creatorWallet: creator,
      tokenMint: MINT,
      outcome: 'rug',
      labeledAtMs: TEST_NOW_MS + 2_000,
      labelSource: 'manual-review',
      confidence: 0.9,
    });

    const after = getCreator(database, creator);
    expect(after?.rug_count).toBe(1);
    expect(after?.is_known).toBe(1);
  });

  it('refuses to label a launch that was never observed', () => {
    const database = freshDatabase();
    expect(() =>
      labelLaunchOutcome(database, {
        creatorWallet: 'UnknownCreator',
        tokenMint: MINT,
        outcome: 'rug',
        labeledAtMs: TEST_NOW_MS,
        labelSource: 'manual-review',
      }),
    ).toThrow(/never recorded/);
  });

  it('refuses an observation timestamp before the launch', () => {
    const database = freshDatabase();
    expect(() =>
      recordLaunch(database, {
        creatorWallet: 'CreatorWallet1111111111111111111111111111111',
        tokenMint: MINT,
        launchedAtMs: TEST_NOW_MS,
        observedAtMs: TEST_NOW_MS - 1,
        provenance: provenance(),
      }),
    ).toThrow(/before it was created/);
  });
});

describe('settings', () => {
  it('starts unconfigured with USD-only defaults', () => {
    const database = createTestDatabase();
    const settings = getSettings(database);
    expect(settings.isConfigured).toBe(false);
    expect(settings.budgetUsd).toBe(0);
    expect(settings.maxOpenPositions).toBe(2);
    expect(settings.minAiScore).toBe(75);
    expect(settings.minRiskRewardRatio).toBe(1.5);
    expect(settings.maxDailyTrades).toBe(0);
  });

  it('updates USD settings and marks the configuration complete', () => {
    const database = createTestDatabase();
    const settings = updateSettings(
      database,
      {
        budgetUsd: 80,
        maxInvestmentPerTradeUsd: 20,
        minRiskRewardRatio: 2,
        maxDailyTrades: 4,
        isConfigured: true,
      },
      TEST_NOW_MS,
    );
    expect(settings.budgetUsd).toBe(80);
    expect(settings.maxInvestmentPerTradeUsd).toBe(20);
    expect(settings.minRiskRewardRatio).toBe(2);
    expect(settings.maxDailyTrades).toBe(4);
    expect(settings.isConfigured).toBe(true);
    expect(settings.updatedAtMs).toBe(TEST_NOW_MS);
  });

  it('rejects a negative risk-policy value', () => {
    const database = createTestDatabase();
    expect(() =>
      updateSettings(database, { minRiskRewardRatio: -1 }, TEST_NOW_MS),
    ).toThrow();
    expect(() => updateSettings(database, { maxDailyTrades: -1 }, TEST_NOW_MS)).toThrow();
  });

  it('refuses a per-trade maximum larger than the budget', () => {
    const database = createTestDatabase();
    expect(() => updateSettings(database, { budgetUsd: 10, maxInvestmentPerTradeUsd: 50 }, TEST_NOW_MS)).toThrow();
  });
});

describe('tokens and participation view', () => {
  it('preserves first_seen_at_ms across upserts', () => {
    const database = createTestDatabase();
    upsertToken(database, { mint: MINT, name: 'A', provenance: provenance({ fetchedAtMs: 100 }) });
    upsertToken(database, { mint: MINT, name: 'B', provenance: provenance({ fetchedAtMs: 200 }) });

    const row = database.driver.get<{ first_seen_at_ms: number; name: string }>(
      'SELECT first_seen_at_ms, name FROM tokens WHERE mint = ?',
      [MINT],
    );
    expect(row).toEqual({ first_seen_at_ms: 100, name: 'B' });
  });

  it('keeps the best known data quality across upserts', () => {
    const database = createTestDatabase();
    upsertToken(database, { mint: MINT, provenance: provenance({ quality: 'partial' }) });
    upsertToken(database, {
      mint: MINT,
      name: 'Complete',
      provenance: provenance({ quality: 'complete' }),
    });
    upsertToken(database, { mint: MINT, provenance: provenance({ quality: 'partial' }) });

    const row = database.driver.get<{ data_quality: string }>(
      'SELECT data_quality FROM tokens WHERE mint = ?',
      [MINT],
    );
    expect(row?.data_quality).toBe('complete');
  });

  it('distinguishes unique wallets from unique independent participants', () => {
    const database = freshDatabase();
    const insert = (wallet: string, independent: number, cluster: string): void => {
      database.driver.run(
        `INSERT INTO wallet_participants
           (token_mint, wallet_address, role, first_seen_at_ms, is_independent, cluster_id,
            provenance_source, provenance_fetched_at_ms, data_quality)
         VALUES (?, ?, 'early_buyer', ?, ?, ?, 'test', ?, 'complete')`,
        [MINT, wallet, TEST_NOW_MS, independent, cluster, TEST_NOW_MS],
      );
    };
    insert('WalletA', 1, 'cluster-1');
    insert('WalletB', 0, 'cluster-1');
    insert('WalletC', 0, 'cluster-1');

    const summary = database.driver.get<{
      unique_wallets: number;
      unique_independent_wallets: number;
      cluster_count: number;
    }>('SELECT * FROM v_participation_summary WHERE token_mint = ?', [MINT]);

    expect(summary?.unique_wallets).toBe(3);
    expect(summary?.unique_independent_wallets).toBe(1);
    expect(summary?.cluster_count).toBe(1);
  });
});

describe('system logs', () => {
  it('writes durable audit events', () => {
    const database = createTestDatabase();
    writeSystemLog(database, {
      atMs: TEST_NOW_MS,
      level: 'warn',
      component: 'source-registry',
      event: 'source_unavailable',
      detail: { source: 'dexscreener' },
    });
    const row = database.driver.get<{ event: string; detail_json: string }>(
      'SELECT event, detail_json FROM system_logs',
    );
    expect(row?.event).toBe('source_unavailable');
    expect(row?.detail_json).toContain('dexscreener');
  });
});

describe('ai_reviews schema', () => {
  it('persists one review per analysis and enforces provider, verdict and uniqueness constraints', () => {
    const database = freshDatabase();
    const analysisId = insertAnalysis(
      database,
      {
        tokenMint: MINT,
        createdAtMs: TEST_NOW_MS,
        algorithmVersion: 'hunt-0.1.0',
        status: 'complete',
        opportunityScore: 70,
        rugRiskScore: 30,
        confidence: 0.7,
        dataQuality: 'complete',
      },
      [
        {
          featureName: 'liquidity_to_market_cap',
          rawValue: 0.1,
          normalizedValue: 40,
          provenance: provenance(),
        },
      ],
    );

    insertAiReview(database, {
      analysisId,
      tokenMint: MINT,
      provider: 'openai',
      model: 'gpt-4o-mini',
      verdict: 'neutral',
      confidence: 0.65,
      summary: 'Mixed evidence.',
      reasons: ['steady volume'],
      risks: ['concentrated holders'],
      failureCode: null,
      source: 'ai:openai',
      sourceFetchedAtMs: TEST_NOW_MS,
      sourceStatus: 'ok',
      dataQuality: 'complete',
    });

    const row = getAiReviewByAnalysis(database, analysisId);
    expect(row?.provider).toBe('openai');
    expect(row?.verdict).toBe('neutral');
    expect(row?.source_status).toBe('ok');

    expect(() =>
      insertAiReview(database, {
        analysisId,
        tokenMint: MINT,
        provider: 'openai',
        model: 'gpt-4o-mini',
        verdict: 'favorable',
        confidence: 0.8,
        summary: 'Duplicate.',
        reasons: [],
        risks: [],
        failureCode: null,
        source: 'ai:openai',
        sourceFetchedAtMs: TEST_NOW_MS,
        sourceStatus: 'ok',
        dataQuality: 'complete',
      }),
    ).toThrow(/UNIQUE/i);

    expect(() =>
      database.driver.run(
        `INSERT INTO ai_reviews
           (analysis_id, token_mint, provider, model, verdict, confidence, summary, source, source_fetched_at_ms, source_status, data_quality)
         VALUES (?, ?, 'unknown_provider', 'm', 'favorable', 0.5, 's', 'ai:x', ?, 'ok', 'complete')`,
        [analysisId, MINT, TEST_NOW_MS],
      ),
    ).toThrow(/CHECK/i);
  });
});
