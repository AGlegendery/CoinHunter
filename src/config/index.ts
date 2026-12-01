import { existsSync } from 'node:fs';
import { readEnvFile } from './dotenv.js';
import { parseEnv, type Env, type LoadEnvResult } from './env.js';
import { loadThresholds, type Thresholds } from './thresholds.js';

export interface AppConfig {
  readonly env: Env;
  readonly thresholds: Thresholds;
  readonly warnings: readonly string[];
}

export interface LoadConfigOptions {
  readonly envSource?: Record<string, string | undefined>;
  /** Skip thresholds loading (used by tests that only exercise env parsing). */
  readonly withThresholds?: boolean;
  /** Directory containing `.env`; defaults to the process working directory. */
  readonly cwd?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  // An explicit envSource keeps tests deterministic: they never read a real .env.
  // Normal CLI runs read .env, but real process variables take precedence.
  const source =
    options.envSource ??
    { ...readEnvFile(options.cwd ?? process.cwd()), ...process.env };
  const envResult: LoadEnvResult = parseEnv(source);
  const withThresholds = options.withThresholds ?? true;

  if (!withThresholds) {
    return { env: envResult.env, thresholds: placeholderThresholds(), warnings: envResult.warnings };
  }

  const thresholds = loadThresholds({
    path: envResult.env.THRESHOLDS_PATH,
    allowExperimental: envResult.env.ALLOW_EXPERIMENTAL_THRESHOLDS,
  });

  const warnings = [...envResult.warnings];
  if (!existsSync(envResult.env.DB_PATH)) {
    warnings.push(`Database file does not exist yet at ${envResult.env.DB_PATH}; run "npm run db:migrate".`);
  }

  return { env: envResult.env, thresholds, warnings };
}

/**
 * Structurally valid placeholder used only when thresholds are intentionally
 * skipped. It is never written to the database and never used for scoring.
 */
function placeholderThresholds(): Thresholds {
  return {
    version: '0.0.0-placeholder',
    experimental: true,
    validated: false,
    source: 'placeholder',
    reviewedAt: '1970-01-01',
    notes: 'Placeholder. Never used for scoring or signal generation.',
    observation: { windowsMinutes: [5, 10, 30], toleranceSeconds: 60, requireObservedOnly: true },
    freshness: { marketSnapshotMaxAgeSeconds: 120, solPriceMaxAgeSeconds: 120, socialTrendMaxAgeSeconds: 3600 },
    opportunityWeights: {
      socialMomentum: 20,
      buyerGrowth: 20,
      tradingVolume: 15,
      holderDistribution: 15,
      liquidityExitQuality: 15,
      creatorWalletRisk: 10,
      marketMomentum: 5,
    },
    scoreBands: { rejectBelow: 60, watchlistMin: 60, proposalMin: 75 },
    rugRiskBands: { lowMax: 25, mediumMax: 50, highMax: 75 },
    signal: {
      version: '0.0.0-placeholder',
      hunt: {
        candidateLimit: 20,
        chainLimit: 8,
        minAgeMinutes: 1,
        maxAgeMinutes: 120,
        minLiquidityUsd: 3000,
        maxMarketCapUsd: 500_000,
        includeGraduated: false,
      },
      filters: {
        minOpportunityScore: 55,
        maxRugRiskScore: 60,
        minConfidence: 0.35,
        maxMarketCapToLiquidity: 80,
        maxTop10HolderPct: 75,
      },
      targets: {
        entrySlippageBps: 150,
        stopLossPct: 18,
        invalidationPct: 22,
        target1Pct: 30,
        target2Pct: 60,
        target3Pct: 120,
        validForMinutes: 10,
      },
    },
    hardBlockRules: [],
  };
}

export { parseEnv, loadThresholds };
export type { Env, Thresholds };
