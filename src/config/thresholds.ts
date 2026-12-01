import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ConfigError, ThresholdsNotValidatedError } from '../core/errors.js';

/**
 * Research thresholds are configuration, not code.
 *
 * The loader enforces three invariants:
 *  1. the file is structurally valid and the weights sum to 100
 *  2. nothing marked `validated: false` may be activated without an explicit
 *     operator override
 *  3. observation windows stay at the researched values (5/10/30 minutes)
 */

const weightSchema = z.number().int().min(0).max(100);

export const thresholdsSchema = z.object({
  version: z.string().min(1),
  experimental: z.boolean(),
  validated: z.boolean(),
  source: z.string().min(1),
  reviewedAt: z.string().min(1),
  notes: z.string().default(''),
  observation: z.object({
    windowsMinutes: z.array(z.number().int().positive()),
    toleranceSeconds: z.number().int().nonnegative(),
    requireObservedOnly: z.boolean(),
  }),
  freshness: z.object({
    marketSnapshotMaxAgeSeconds: z.number().int().positive(),
    solPriceMaxAgeSeconds: z.number().int().positive(),
    socialTrendMaxAgeSeconds: z.number().int().positive(),
  }),
  opportunityWeights: z.object({
    socialMomentum: weightSchema,
    buyerGrowth: weightSchema,
    tradingVolume: weightSchema,
    holderDistribution: weightSchema,
    liquidityExitQuality: weightSchema,
    creatorWalletRisk: weightSchema,
    marketMomentum: weightSchema,
  }),
  scoreBands: z.object({
    rejectBelow: z.number().int().min(0).max(100),
    watchlistMin: z.number().int().min(0).max(100),
    proposalMin: z.number().int().min(0).max(100),
  }),
  rugRiskBands: z.object({
    lowMax: z.number().int().min(0).max(100),
    mediumMax: z.number().int().min(0).max(100),
    highMax: z.number().int().min(0).max(100),
  }),
  /**
   * On-demand signal hunt. These are operational guard rails around the
   * research scores, not a second scoring model: they decide which already
   * observed tokens are worth showing to the operator, and where the target
   * levels sit relative to the observed entry price.
   */
  signal: z.object({
    version: z.string().min(1),
    hunt: z.object({
      candidateLimit: z.number().int().min(1).max(100),
      chainLimit: z.number().int().min(0).max(50),
      minAgeMinutes: z.number().int().min(0).max(1_440),
      maxAgeMinutes: z.number().int().min(1).max(10_080),
      minLiquidityUsd: z.number().nonnegative(),
      maxMarketCapUsd: z.number().positive(),
      includeGraduated: z.boolean(),
    }),
    filters: z.object({
      minOpportunityScore: z.number().int().min(0).max(100),
      maxRugRiskScore: z.number().int().min(0).max(100),
      minConfidence: z.number().min(0).max(1),
      maxMarketCapToLiquidity: z.number().positive(),
      maxTop10HolderPct: z.number().min(0).max(100),
    }),
    targets: z.object({
      entrySlippageBps: z.number().int().min(0).max(10_000),
      stopLossPct: z.number().positive().max(99),
      invalidationPct: z.number().positive().max(99),
      target1Pct: z.number().positive().max(10_000),
      target2Pct: z.number().positive().max(10_000),
      target3Pct: z.number().positive().max(10_000),
      validForMinutes: z.number().int().min(1).max(1_440),
    }),
  }),
  hardBlockRules: z.array(
    z.object({
      id: z.string().min(1),
      description: z.string().min(1),
      enabled: z.boolean(),
      params: z.record(z.string(), z.number()),
    }),
  ),
});

export type Thresholds = z.infer<typeof thresholdsSchema>;

export interface LoadThresholdsOptions {
  readonly path: string;
  /** Operator override; still never marks the config validated. */
  readonly allowExperimental?: boolean;
  readonly readFile?: (path: string) => string;
}

export function parseThresholds(raw: string, options: Omit<LoadThresholdsOptions, 'path'> = {}): Thresholds {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`Thresholds file is not valid JSON: ${String(error)}`);
  }

  const parsed = thresholdsSchema.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(
      'Thresholds file failed validation',
      { issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) },
    );
  }

  const thresholds = parsed.data;
  const weightSum = Object.values(thresholds.opportunityWeights).reduce((sum, value) => sum + value, 0);
  if (weightSum !== 100) {
    throw new ConfigError(`Opportunity weights must sum to 100, got ${weightSum}`);
  }

  const expectedWindows = [5, 10, 30];
  const windows = [...thresholds.observation.windowsMinutes].sort((a, b) => a - b);
  if (windows.length !== expectedWindows.length || windows.some((value, index) => value !== expectedWindows[index])) {
    throw new ConfigError(`Observation windows must be exactly [5, 10, 30], got [${windows.join(', ')}]`);
  }

  const signal = thresholds.signal;
  if (signal.hunt.minAgeMinutes > signal.hunt.maxAgeMinutes) {
    throw new ConfigError('signal.hunt.minAgeMinutes must be <= maxAgeMinutes');
  }
  if (signal.hunt.minLiquidityUsd >= signal.hunt.maxMarketCapUsd) {
    throw new ConfigError('signal.hunt.minLiquidityUsd must be < maxMarketCapUsd');
  }
  if (!(signal.targets.target1Pct < signal.targets.target2Pct && signal.targets.target2Pct < signal.targets.target3Pct)) {
    throw new ConfigError('signal.targets target percentages must increase: target1 < target2 < target3');
  }
  if (signal.targets.stopLossPct > signal.targets.invalidationPct) {
    throw new ConfigError('signal.targets.stopLossPct must be <= invalidationPct');
  }

  const enabledRules = thresholds.hardBlockRules.filter((rule) => rule.enabled);
  if (!thresholds.validated) {
    if (enabledRules.length > 0 && !options.allowExperimental) {
      throw new ThresholdsNotValidatedError(thresholds.version);
    }
    if (!options.allowExperimental) {
      const bands = thresholds.scoreBands;
      if (bands.watchlistMin < bands.rejectBelow) {
        throw new ConfigError('scoreBands.watchlistMin must be >= rejectBelow');
      }
    }
  }

  return thresholds;
}

export function loadThresholds(options: LoadThresholdsOptions): Thresholds {
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
  let raw: string;
  try {
    raw = readFile(options.path);
  } catch (error) {
    throw new ConfigError(`Cannot read thresholds file at ${options.path}`, { cause: String(error) });
  }
  return parseThresholds(raw, { allowExperimental: options.allowExperimental });
}
