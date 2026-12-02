import type { AiReview, AiReviewInput } from '../ai/types.js';
import type { AppConfig } from '../config/index.js';
import type { Thresholds } from '../config/thresholds.js';
import { MINUTE_MS, systemClock, type Clock } from '../core/clock.js';
import { describeError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { DataQuality, Provenance } from '../core/types.js';
import type { Database } from '../database/client.js';
import {
  insertAiReview,
  insertAnalysis,
  insertSignal,
  type FeatureInput,
} from '../database/repositories/analyses.repository.js';
import {
  getHuntParticipation,
  getLatestHuntPool,
  listHuntBuyerHistory,
  listHuntPriceHistory,
  listLatestHuntSocialTrends,
  selectHuntCandidates,
  type HuntCandidateRow,
} from '../database/repositories/hunt.repository.js';
import { listCurveSnapshots } from '../database/repositories/snapshots.repository.js';
import { deriveQuality, evaluateSignalGate } from '../monitoring/data-quality.js';

/**
 * On-demand target finder.
 *
 * This is a deterministic baseline, not an AI model. It reads only observations
 * already stored by the market/chain/social scanners, computes two separate
 * heuristic ranks (opportunity and rug risk), applies the data-quality gate and
 * the configured filters, and prints a ranked list with entry/stop/target
 * levels for manual review.
 *
 * Invariants:
 *  - a target requires complete, fresh market and chain evidence; social data is
 *    optional and lowers confidence when absent
 *  - a missing value is never replaced with a zero or an estimate; the feature
 *    is simply absent and the confidence falls
 *  - opportunity and rug risk are never merged into one number
 *  - every score is persisted with the raw features and provenance that produced
 *    it, so it can be reconstructed later
 *  - nothing here signs, trades or accepts wallet secrets
 */

export const HUNT_ALGORITHM_VERSION = 'hunt-0.1.0';
export const HUNT_LOOKBACK_MS = 30 * MINUTE_MS;

/** Full-credit reference values for the bounded heuristic features. */
const SOCIAL_MENTION_FULL_SCALE = 10;
const VOLUME_LIQUIDITY_FULL_SCALE = 5;
const LIQUIDITY_MARKET_CAP_FULL_SCALE = 0.25;

/**
 * Rug-risk component weights. They are deliberately separate from the
 * opportunity weights: risk is its own model and is never subtracted from the
 * opportunity score.
 */
const RISK_WEIGHTS: Readonly<Record<string, number>> = {
  risk_holder_concentration: 40,
  risk_thin_liquidity: 30,
  risk_creator: 20,
  risk_negative_momentum: 10,
};

export interface HuntFeature {
  readonly name: string;
  readonly label: string;
  readonly rawValue: number;
  readonly normalizedValue: number;
  readonly provenance: Provenance;
}

export interface HuntTarget {
  readonly mint: string;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly status: 'watchlist' | 'proposed';
  readonly opportunityScore: number;
  readonly rugRiskScore: number;
  readonly confidence: number;
  readonly dataQuality: DataQuality;
  readonly liquidityUsd: number | null;
  readonly entryPriceUsd: number;
  readonly maxEntryPriceUsd: number;
  readonly stopLossUsd: number;
  readonly invalidatedBelowUsd: number;
  readonly target1Usd: number;
  readonly target2Usd: number;
  readonly target3Usd: number;
  readonly reviewAtMs: number;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
  readonly aiReview?: AiReview | null;
  readonly analysisId: number | null;
  readonly signalId: number | null;
}

export interface HuntSkipped {
  readonly mint: string;
  readonly symbol: string | null;
  readonly status: 'insufficient_data' | 'filtered';
  readonly dataQuality: DataQuality;
  readonly reasons: readonly string[];
  readonly opportunityScore: number | null;
  readonly rugRiskScore: number | null;
  readonly confidence: number | null;
  readonly aiReview?: AiReview | null;
}

export interface HuntResult {
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly candidatesConsidered: number;
  readonly targets: readonly HuntTarget[];
  readonly skipped: readonly HuntSkipped[];
  readonly analysesWritten: number;
  readonly signalsWritten: number;
}

export interface HuntOptions {
  readonly database: Database;
  readonly config: AppConfig;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Test/experiment override; defaults to the loaded research thresholds. */
  readonly thresholds?: Thresholds;
  /** Candidate limit override; defaults to signal.hunt.candidateLimit. */
  readonly limit?: number;
  /** Optional pre-fetched advisory AI reviews keyed by token mint. */
  readonly aiReviews?: ReadonlyMap<string, AiReview>;
}

interface CandidateFeatures {
  readonly opportunity: readonly HuntFeature[];
  readonly risk: readonly HuntFeature[];
}

interface QualityVerdict {
  readonly quality: DataQuality;
  readonly allowed: boolean;
  readonly reasons: readonly string[];
}

interface CandidateEvaluation {
  readonly status: 'complete' | 'insufficient_data';
  readonly dataQuality: DataQuality;
  readonly opportunityScore: number | null;
  readonly rugRiskScore: number | null;
  readonly confidence: number | null;
  readonly reasonsPositive: readonly string[];
  readonly reasonsNegative: readonly string[];
  readonly risks: readonly string[];
  readonly hardBlockReasons: readonly string[];
  readonly filterReasons: readonly string[];
  readonly features: readonly HuntFeature[];
  readonly target: HuntTarget | null;
}

export function buildHuntAiReviewInputs(
  options: Omit<HuntOptions, 'aiReviews'>,
): readonly AiReviewInput[] {
  const clock = options.clock ?? systemClock;
  const nowMs = clock.nowMs();
  const thresholds = options.thresholds ?? options.config.thresholds;
  const limit = options.limit ?? thresholds.signal.hunt.candidateLimit;

  const candidates = selectHuntCandidates(options.database, {
    nowMs,
    minAgeMs: thresholds.signal.hunt.minAgeMinutes * MINUTE_MS,
    maxAgeMs: thresholds.signal.hunt.maxAgeMinutes * MINUTE_MS,
    minLiquidityUsd: thresholds.signal.hunt.minLiquidityUsd,
    maxMarketCapUsd: thresholds.signal.hunt.maxMarketCapUsd,
    includeGraduated: thresholds.signal.hunt.includeGraduated,
    limit,
  });

  const inputs: AiReviewInput[] = [];
  for (const candidate of candidates) {
    try {
      const evaluation = evaluateCandidate({
        database: options.database,
        candidate,
        thresholds,
        nowMs,
      });
      if (evaluation.target === null) continue;
      inputs.push({
        mint: candidate.mint,
        symbol: candidate.symbol,
        opportunityScore: evaluation.target.opportunityScore,
        rugRiskScore: evaluation.target.rugRiskScore,
        confidence: evaluation.target.confidence,
        liquidityUsd: candidate.liquidity_usd,
        marketCapUsd: candidate.market_cap_usd,
        reasons: evaluation.reasonsPositive,
        risks: evaluation.risks,
        features: evaluation.features.map((item) => ({
          name: item.name,
          label: item.label,
          rawValue: item.rawValue,
          normalizedValue: item.normalizedValue,
        })),
      });
    } catch {
      // Deterministic evaluation errors are surfaced by runHunt itself.
    }
  }
  return inputs;
}

export function runHunt(options: HuntOptions): HuntResult {
  const clock = options.clock ?? systemClock;
  const startedAtMs = clock.nowMs();
  const thresholds = options.thresholds ?? options.config.thresholds;
  const limit = options.limit ?? thresholds.signal.hunt.candidateLimit;
  const aiRequired = options.config.env.ENABLE_AI_ANALYSIS && options.config.env.AI_REQUIRED;

  const candidates = selectHuntCandidates(options.database, {
    nowMs: startedAtMs,
    minAgeMs: thresholds.signal.hunt.minAgeMinutes * MINUTE_MS,
    maxAgeMs: thresholds.signal.hunt.maxAgeMinutes * MINUTE_MS,
    minLiquidityUsd: thresholds.signal.hunt.minLiquidityUsd,
    maxMarketCapUsd: thresholds.signal.hunt.maxMarketCapUsd,
    includeGraduated: thresholds.signal.hunt.includeGraduated,
    limit,
  });

  const targets: HuntTarget[] = [];
  const skipped: HuntSkipped[] = [];
  let analysesWritten = 0;
  let signalsWritten = 0;

  for (const candidate of candidates) {
    try {
      const evaluation = evaluateCandidate({
        database: options.database,
        candidate,
        thresholds,
        nowMs: startedAtMs,
      });

      const analysisId = insertAnalysis(
        options.database,
        {
          tokenMint: candidate.mint,
          createdAtMs: startedAtMs,
          algorithmVersion: HUNT_ALGORITHM_VERSION,
          status: evaluation.status,
          opportunityScore: evaluation.opportunityScore ?? undefined,
          rugRiskScore: evaluation.rugRiskScore ?? undefined,
          confidence: evaluation.confidence ?? undefined,
          dataQuality: evaluation.dataQuality,
          reasonsPositive: evaluation.reasonsPositive,
          reasonsNegative: evaluation.reasonsNegative,
          hardBlockReasons: evaluation.hardBlockReasons,
          scoreConfigVersion: thresholds.version,
        },
        evaluation.features.map(toFeatureInput),
      );
      analysesWritten += 1;

      if (evaluation.target === null) {
        skipped.push({
          mint: candidate.mint,
          symbol: candidate.symbol,
          status: evaluation.status === 'insufficient_data' ? 'insufficient_data' : 'filtered',
          dataQuality: evaluation.dataQuality,
          reasons:
            evaluation.status === 'insufficient_data'
              ? unique([...evaluation.filterReasons, ...evaluation.reasonsNegative])
              : evaluation.filterReasons,
          opportunityScore: evaluation.opportunityScore,
          rugRiskScore: evaluation.rugRiskScore,
          confidence: evaluation.confidence,
        });
        continue;
      }

      const aiReview = options.aiReviews?.get(candidate.mint) ?? null;
      if (aiReview !== null) {
        insertAiReview(options.database, {
          analysisId,
          tokenMint: candidate.mint,
          provider: aiReview.provider,
          model: aiReview.model,
          verdict: aiReview.verdict,
          confidence: aiReview.confidence,
          summary: aiReview.summary,
          reasons: aiReview.reasons,
          risks: aiReview.risks,
          failureCode: aiReview.failureCode,
          source: `ai:${aiReview.provider}`,
          sourceFetchedAtMs: aiReview.fetchedAtMs,
          sourceStatus:
            aiReview.status === 'ok'
              ? 'ok'
              : aiReview.failureCode === 'NOT_CONFIGURED'
                ? 'unknown'
                : 'failed',
          dataQuality: aiReview.dataQuality,
        });
      }

      const aiBlockReason = evaluateAiGate(aiRequired, aiReview);
      if (aiBlockReason !== null) {
        skipped.push({
          mint: candidate.mint,
          symbol: candidate.symbol,
          status: 'filtered',
          dataQuality: evaluation.dataQuality,
          reasons: [aiBlockReason],
          opportunityScore: evaluation.opportunityScore,
          rugRiskScore: evaluation.rugRiskScore,
          confidence: evaluation.confidence,
          aiReview,
        });
        continue;
      }

      const { reasons, risks } = mergeAiNotes(
        evaluation.target.reasons,
        evaluation.target.risks,
        aiReview,
      );

      const signalId = insertSignal(options.database, {
        tokenMint: candidate.mint,
        analysisId,
        createdAtMs: startedAtMs,
        status: evaluation.target.status,
        opportunityScore: evaluation.target.opportunityScore,
        rugRiskScore: evaluation.target.rugRiskScore,
        dataQuality: 'complete',
        entryPriceUsd: evaluation.target.entryPriceUsd,
        invalidatedBelowUsd: evaluation.target.invalidatedBelowUsd,
        stopLossUsd: evaluation.target.stopLossUsd,
        target1Usd: evaluation.target.target1Usd,
        target2Usd: evaluation.target.target2Usd,
        target3Usd: evaluation.target.target3Usd,
        reviewAtMs: evaluation.target.reviewAtMs,
        reasons,
        risks,
        dedupeKey: `hunt:${candidate.mint}:${analysisId}`,
      });
      signalsWritten += 1;
      targets.push({ ...evaluation.target, reasons, risks, aiReview, analysisId, signalId });
    } catch (error) {
      skipped.push({
        mint: candidate.mint,
        symbol: candidate.symbol,
        status: 'insufficient_data',
        dataQuality: 'missing',
        reasons: [`analysis_failed: ${describeError(error)}`],
        opportunityScore: null,
        rugRiskScore: null,
        confidence: null,
      });
      options.logger?.warn({ err: error, mint: candidate.mint }, 'hunt.candidate_failed');
    }
  }

  // The SQL pre-filter orders by activity; the operator-facing shortlist is
  // ranked by the two scores instead, with rug risk breaking ties.
  targets.sort(
    (a, b) =>
      b.opportunityScore - a.opportunityScore ||
      a.rugRiskScore - b.rugRiskScore ||
      a.mint.localeCompare(b.mint),
  );

  const finishedAtMs = clock.nowMs();
  options.logger?.debug(
    {
      candidates: candidates.length,
      targets: targets.length,
      skipped: skipped.length,
      analysesWritten,
      signalsWritten,
    },
    'hunt.complete',
  );

  return {
    startedAtMs,
    finishedAtMs,
    candidatesConsidered: candidates.length,
    targets,
    skipped,
    analysesWritten,
    signalsWritten,
  };
}

function evaluateCandidate(context: {
  readonly database: Database;
  readonly candidate: HuntCandidateRow;
  readonly thresholds: Thresholds;
  readonly nowMs: number;
}): CandidateEvaluation {
  const { database, candidate, thresholds, nowMs } = context;
  const quality = evaluateQuality(candidate, thresholds, nowMs);
  const features = buildFeatures(database, candidate, thresholds, nowMs);
  const allFeatures = uniqueFeatures([...features.opportunity, ...features.risk]);

  if (!quality.allowed) {
    return {
      status: 'insufficient_data',
      dataQuality: quality.quality,
      opportunityScore: null,
      rugRiskScore: null,
      confidence: null,
      reasonsPositive: [],
      reasonsNegative: unique([...quality.reasons, ...negativeReasons(features.opportunity)]),
      risks: riskReasons(features.risk),
      hardBlockReasons: [],
      filterReasons: quality.reasons,
      features: allFeatures,
      target: null,
    };
  }

  if (features.opportunity.length === 0 || features.risk.length === 0) {
    const missing = [
      ...(features.opportunity.length === 0 ? ['missing_opportunity_features'] : []),
      ...(features.risk.length === 0 ? ['missing_risk_features'] : []),
    ];
    return {
      status: 'insufficient_data',
      dataQuality: quality.quality,
      opportunityScore: null,
      rugRiskScore: null,
      confidence: null,
      reasonsPositive: [],
      reasonsNegative: missing,
      risks: [],
      hardBlockReasons: [],
      filterReasons: missing,
      features: allFeatures,
      target: null,
    };
  }

  const opportunity = weightedScore(
    features.opportunity,
    opportunityWeightsByFeature(thresholds.opportunityWeights),
  );
  const rugRisk = weightedScore(features.risk, RISK_WEIGHTS);
  if (opportunity.availableWeight === 0 || rugRisk.availableWeight === 0) {
    const missing = ['no_weighted_features'];
    return {
      status: 'insufficient_data',
      dataQuality: quality.quality,
      opportunityScore: null,
      rugRiskScore: null,
      confidence: null,
      reasonsPositive: [],
      reasonsNegative: missing,
      risks: [],
      hardBlockReasons: [],
      filterReasons: missing,
      features: allFeatures,
      target: null,
    };
  }

  const confidence = clamp01(Math.min(opportunity.availableWeight, rugRisk.availableWeight) / 100);
  const hardBlockReasons = evaluateHardBlocks(database, candidate, thresholds);
  const reasonsPositive = positiveReasons(features.opportunity);
  const reasonsNegative = negativeReasons(features.opportunity);
  const risks = riskReasons(features.risk);

  if (candidate.price_usd === null || candidate.price_usd <= 0) {
    const missing = ['missing_entry_price'];
    return {
      status: 'insufficient_data',
      dataQuality: quality.quality,
      opportunityScore: null,
      rugRiskScore: null,
      confidence,
      reasonsPositive,
      reasonsNegative: unique([...reasonsNegative, ...missing]),
      risks,
      hardBlockReasons,
      filterReasons: missing,
      features: allFeatures,
      target: null,
    };
  }

  const filterReasons = evaluateFilters({
    candidate,
    thresholds,
    opportunityScore: opportunity.score,
    rugRiskScore: rugRisk.score,
    confidence,
    hardBlockReasons,
  });

  const target =
    filterReasons.length === 0
      ? buildTarget(candidate, thresholds, nowMs, opportunity.score, rugRisk.score, confidence, reasonsPositive, risks)
      : null;

  return {
    status: 'complete',
    dataQuality: quality.quality,
    opportunityScore: opportunity.score,
    rugRiskScore: rugRisk.score,
    confidence,
    reasonsPositive,
    reasonsNegative,
    risks,
    hardBlockReasons,
    filterReasons,
    features: allFeatures,
    target,
  };
}

function evaluateQuality(
  candidate: HuntCandidateRow,
  thresholds: Thresholds,
  nowMs: number,
): QualityVerdict {
  const market = marketProvenance(candidate);
  const chain = chainProvenance(candidate);
  const missingChain: Provenance = {
    source: 'chain',
    fetchedAtMs: 0,
    status: 'unknown',
    quality: 'missing',
  };
  const quality = deriveQuality([market, chain ?? missingChain]);
  const requiredSources = chain === null ? [market.source, 'chain'] : [market.source, chain.source];
  const availableSources = chain === null ? [market.source] : [market.source, chain.source];
  const gate = evaluateSignalGate({
    quality,
    fetchedAtMs: chain === null ? 0 : Math.min(market.fetchedAtMs, chain.fetchedAtMs),
    nowMs,
    maxAgeMs: thresholds.freshness.marketSnapshotMaxAgeSeconds * 1_000,
    requiredSources,
    availableSources,
  });

  return { quality, allowed: gate.allowed, reasons: gate.reasons };
}

function buildFeatures(
  database: Database,
  candidate: HuntCandidateRow,
  thresholds: Thresholds,
  nowMs: number,
): CandidateFeatures {
  const market = marketProvenance(candidate);
  const chain = chainProvenance(candidate);
  const lookbackStart = nowMs - HUNT_LOOKBACK_MS;
  const opportunity: HuntFeature[] = [];
  const risk: HuntFeature[] = [];

  const prices = listHuntPriceHistory(database, candidate.mint, lookbackStart);
  let momentumPct: number | null = null;
  if (prices.length >= 2) {
    const first = prices[0];
    const last = prices[prices.length - 1];
    if (first !== undefined && last !== undefined && first.price_usd > 0) {
      momentumPct = ((last.price_usd - first.price_usd) / first.price_usd) * 100;
    }
  }
  if (momentumPct !== null) {
    opportunity.push(
      feature(
        'market_momentum_pct',
        'price momentum',
        momentumPct,
        clamp(50 + momentumPct, 0, 100),
        market,
      ),
    );
    risk.push(
      feature(
        'risk_negative_momentum',
        'negative price momentum',
        momentumPct,
        momentumPct < 0 ? clamp(-momentumPct * 2, 0, 100) : 0,
        market,
      ),
    );
  }

  const liquidity = candidate.liquidity_usd;
  const marketCap = candidate.market_cap_usd;
  const volume = candidate.volume_24h_usd;

  if (volume !== null && liquidity !== null && liquidity > 0) {
    const ratio = volume / liquidity;
    opportunity.push(
      feature(
        'trading_volume_to_liquidity',
        '24h volume / liquidity',
        ratio,
        clamp((ratio / VOLUME_LIQUIDITY_FULL_SCALE) * 100, 0, 100),
        market,
      ),
    );
  }

  if (liquidity !== null && marketCap !== null && marketCap > 0) {
    const ratio = liquidity / marketCap;
    opportunity.push(
      feature(
        'liquidity_to_market_cap',
        'liquidity / market cap',
        ratio,
        clamp((ratio / LIQUIDITY_MARKET_CAP_FULL_SCALE) * 100, 0, 100),
        market,
      ),
    );
    risk.push(
      feature(
        'risk_thin_liquidity',
        'thin liquidity',
        ratio,
        clamp(100 - (ratio / LIQUIDITY_MARKET_CAP_FULL_SCALE) * 100, 0, 100),
        market,
      ),
    );
  }

  if (candidate.top10_holder_pct !== null && chain !== null) {
    const top10 = candidate.top10_holder_pct;
    opportunity.push(
      feature(
        'top10_holder_pct',
        'top-10 holder concentration',
        top10,
        clamp(100 - top10, 0, 100),
        chain,
      ),
    );
    risk.push(
      feature(
        'risk_holder_concentration',
        'top-10 holder concentration',
        top10,
        clamp(top10, 0, 100),
        chain,
      ),
    );
  }

  const buyers = listHuntBuyerHistory(database, candidate.mint, lookbackStart);
  if (buyers.length >= 2) {
    const first = buyers[0];
    const last = buyers[buyers.length - 1];
    if (
      first !== undefined &&
      last !== undefined &&
      first.unique_buyers > 0 &&
      last.unique_buyers >= 0
    ) {
      const growthPct = ((last.unique_buyers - first.unique_buyers) / first.unique_buyers) * 100;
      opportunity.push(
        feature(
          'unique_buyer_growth_pct',
          'unique buyer growth',
          growthPct,
          clamp(50 + growthPct, 0, 100),
          market,
        ),
      );
    }
  }

  const social = socialFeature(database, candidate.mint, thresholds, nowMs);
  if (social !== null) opportunity.push(social);

  const creatorRisk = computeCreatorRisk(candidate);
  const creator = creatorProvenance(candidate);
  if (creatorRisk !== null && creator !== null) {
    opportunity.push(
      feature('creator_risk_score', 'creator risk', creatorRisk, clamp(100 - creatorRisk, 0, 100), creator),
    );
    risk.push(feature('risk_creator', 'creator risk', creatorRisk, clamp(creatorRisk, 0, 100), creator));
  }

  return { opportunity, risk };
}

function socialFeature(
  database: Database,
  mint: string,
  thresholds: Thresholds,
  nowMs: number,
): HuntFeature | null {
  const maxAgeMs = thresholds.freshness.socialTrendMaxAgeSeconds * 1_000;
  const rows = listLatestHuntSocialTrends(database, mint, nowMs - maxAgeMs);
  if (rows.length === 0) return null;

  const latest = rows.reduce((best, row) =>
    row.source_fetched_at_ms >= best.source_fetched_at_ms ? row : best,
  );
  if (latest.source_fetched_at_ms > nowMs || nowMs - latest.source_fetched_at_ms > maxAgeMs) {
    return null;
  }

  const mentions = rows.reduce((sum, row) => sum + row.mention_count, 0);
  return feature(
    'social_mentions_latest_window',
    'social mentions',
    mentions,
    clamp((mentions / SOCIAL_MENTION_FULL_SCALE) * 100, 0, 100),
    {
      source: latest.source,
      fetchedAtMs: latest.source_fetched_at_ms,
      status: latest.source_status,
      quality: latest.data_quality,
    },
  );
}

/**
 * Heuristic creator-risk rank. An unknown creator is treated as moderately
 * risky, not safe; observed launches reduce risk, a labelled rug increases it.
 * No label is invented: `rug_count` is zero until a human/verified source labels
 * a past launch.
 */
function computeCreatorRisk(candidate: HuntCandidateRow): number | null {
  if (candidate.creator_wallet === null || candidate.creator_launches_observed === null) {
    return null;
  }

  const launches = candidate.creator_launches_observed;
  const rugs = candidate.creator_rug_count ?? 0;
  const graduated = candidate.creator_graduated_count ?? 0;

  let risk = 50;
  if (launches >= 2) risk -= Math.min(30, (launches - 1) * 10);
  if (rugs > 0) risk += Math.min(40, rugs * 20);
  if (graduated > 0) risk -= Math.min(15, graduated * 5);
  if (candidate.creator_is_known === 0) risk += 10;

  return clamp(Math.round(risk), 0, 100);
}

function evaluateHardBlocks(
  database: Database,
  candidate: HuntCandidateRow,
  thresholds: Thresholds,
): string[] {
  const reasons: string[] = [];

  for (const rule of thresholds.hardBlockRules) {
    if (!rule.enabled) continue;

    switch (rule.id) {
      case 'creator_unknown': {
        const minimum = rule.params['minObservedLaunches'] ?? 1;
        if (
          candidate.creator_wallet === null ||
          candidate.creator_launches_observed === null ||
          candidate.creator_launches_observed < minimum
        ) {
          reasons.push(
            `hard_block:creator_unknown (observed launches ${candidate.creator_launches_observed ?? 0} < ${minimum})`,
          );
        }
        break;
      }
      case 'creator_prior_rug': {
        const maximum = rule.params['maxPriorRugs'] ?? 0;
        if (candidate.creator_wallet === null || candidate.creator_launches_observed === null) {
          reasons.push('hard_block:creator_prior_rug (no creator history)');
        } else if ((candidate.creator_rug_count ?? 0) > maximum) {
          reasons.push(
            `hard_block:creator_prior_rug (${candidate.creator_rug_count ?? 0} prior rug(s) > ${maximum})`,
          );
        }
        break;
      }
      case 'early_cluster_holding_high': {
        const maximum = rule.params['maxHoldingT10Pct'] ?? 60;
        const participation = getHuntParticipation(database, candidate.mint);
        if (participation === undefined || participation.max_holding_t10_pct === null) {
          reasons.push('hard_block:early_cluster_holding_high (no participation observation)');
        } else if (participation.max_holding_t10_pct > maximum) {
          reasons.push(
            `hard_block:early_cluster_holding_high (${participation.max_holding_t10_pct.toFixed(1)}% > ${maximum}%)`,
          );
        }
        break;
      }
      case 'liquidity_below_minimum': {
        const minimum = rule.params['minLiquidityUsd'] ?? 0;
        if (candidate.liquidity_usd === null || candidate.liquidity_usd < minimum) {
          reasons.push(
            `hard_block:liquidity_below_minimum ($${candidate.liquidity_usd ?? 0} < $${minimum})`,
          );
        }
        break;
      }
      case 'curve_stalled': {
        const minimumDelta = rule.params['minProgressDeltaPct'] ?? 5;
        const curves = listCurveSnapshots(database, candidate.mint);
        const t10 = curves.find((row) => row.t_offset_min === 10);
        const t30 = curves.find((row) => row.t_offset_min === 30);
        const t10Pct = t10?.curve_progress_pct;
        const t30Pct = t30?.curve_progress_pct;
        if (
          t10Pct === null ||
          t10Pct === undefined ||
          t30Pct === null ||
          t30Pct === undefined
        ) {
          reasons.push('hard_block:curve_stalled (insufficient curve observations)');
        } else {
          const delta = t30Pct - t10Pct;
          if (delta < minimumDelta) {
            reasons.push(
              `hard_block:curve_stalled (${delta.toFixed(1)}% < ${minimumDelta}% between T+10 and T+30)`,
            );
          }
        }
        break;
      }
      case 'few_independent_buyers': {
        const minimum = rule.params['minIndependentBuyers'] ?? 10;
        const participation = getHuntParticipation(database, candidate.mint);
        if (participation === undefined) {
          reasons.push('hard_block:few_independent_buyers (no participation observation)');
        } else if (participation.unique_independent_wallets < minimum) {
          reasons.push(
            `hard_block:few_independent_buyers (${participation.unique_independent_wallets} < ${minimum})`,
          );
        }
        break;
      }
      case 'post_migration_dump': {
        const maximum = rule.params['maxEarlyClusterSoldPct'] ?? 70;
        const pool = getLatestHuntPool(database, candidate.mint);
        const soldPct = pool?.early_cluster_sold_pct;
        if (soldPct === null || soldPct === undefined) {
          reasons.push('hard_block:post_migration_dump (no pool observation)');
        } else if (soldPct > maximum) {
          reasons.push(
            `hard_block:post_migration_dump (${soldPct.toFixed(1)}% > ${maximum}%)`,
          );
        }
        break;
      }
      default:
        // An enabled rule that this version cannot evaluate must fail closed.
        reasons.push(`hard_block:${rule.id} (unknown rule cannot be evaluated)`);
        break;
    }
  }

  return reasons;
}

function evaluateFilters(context: {
  readonly candidate: HuntCandidateRow;
  readonly thresholds: Thresholds;
  readonly opportunityScore: number;
  readonly rugRiskScore: number;
  readonly confidence: number;
  readonly hardBlockReasons: readonly string[];
}): string[] {
  const { candidate, thresholds, opportunityScore, rugRiskScore, confidence } = context;
  const filters = thresholds.signal.filters;
  const reasons: string[] = [...context.hardBlockReasons];

  if (opportunityScore < filters.minOpportunityScore) {
    reasons.push(
      `opportunity ${opportunityScore} is below the configured minimum ${filters.minOpportunityScore}`,
    );
  }
  if (rugRiskScore > filters.maxRugRiskScore) {
    reasons.push(`rug risk ${rugRiskScore} is above the configured maximum ${filters.maxRugRiskScore}`);
  }
  if (confidence < filters.minConfidence) {
    reasons.push(
      `confidence ${confidence.toFixed(2)} is below the configured minimum ${filters.minConfidence}`,
    );
  }
  if (
    candidate.market_cap_usd !== null &&
    candidate.liquidity_usd !== null &&
    candidate.liquidity_usd > 0
  ) {
    const ratio = candidate.market_cap_usd / candidate.liquidity_usd;
    if (ratio > filters.maxMarketCapToLiquidity) {
      reasons.push(
        `market cap / liquidity ${ratio.toFixed(1)} is above the configured maximum ${filters.maxMarketCapToLiquidity}`,
      );
    }
  }
  if (
    candidate.top10_holder_pct !== null &&
    candidate.top10_holder_pct > filters.maxTop10HolderPct
  ) {
    reasons.push(
      `top-10 holders ${candidate.top10_holder_pct.toFixed(1)}% is above the configured maximum ${filters.maxTop10HolderPct}%`,
    );
  }
  if (opportunityScore < thresholds.scoreBands.watchlistMin) {
    reasons.push(
      `opportunity ${opportunityScore} is below the watchlist band ${thresholds.scoreBands.watchlistMin}`,
    );
  }

  return unique(reasons);
}

function buildTarget(
  candidate: HuntCandidateRow,
  thresholds: Thresholds,
  nowMs: number,
  opportunityScore: number,
  rugRiskScore: number,
  confidence: number,
  reasons: readonly string[],
  risks: readonly string[],
): HuntTarget {
  const entry = candidate.price_usd;
  if (entry === null || entry <= 0) {
    throw new Error('buildTarget requires a positive entry price');
  }

  const targets = thresholds.signal.targets;
  const slippage = targets.entrySlippageBps / 10_000;

  return {
    mint: candidate.mint,
    name: candidate.name,
    symbol: candidate.symbol,
    status: opportunityScore >= thresholds.scoreBands.proposalMin ? 'proposed' : 'watchlist',
    opportunityScore,
    rugRiskScore,
    confidence,
    dataQuality: 'complete',
    liquidityUsd: candidate.liquidity_usd,
    entryPriceUsd: entry,
    maxEntryPriceUsd: entry * (1 + slippage),
    stopLossUsd: entry * (1 - targets.stopLossPct / 100),
    invalidatedBelowUsd: entry * (1 - targets.invalidationPct / 100),
    target1Usd: entry * (1 + targets.target1Pct / 100),
    target2Usd: entry * (1 + targets.target2Pct / 100),
    target3Usd: entry * (1 + targets.target3Pct / 100),
    reviewAtMs: nowMs + targets.validForMinutes * MINUTE_MS,
    reasons,
    risks,
    analysisId: null,
    signalId: null,
  };
}

/**
 * Maps the stable feature names stored in `feature_vectors` to the research
 * weight keys in `thresholds.opportunityWeights`. Keeping the mapping explicit
 * means a renamed weight cannot silently zero out a feature.
 */
function opportunityWeightsByFeature(
  weights: Thresholds['opportunityWeights'],
): Readonly<Record<string, number>> {
  return {
    social_mentions_latest_window: weights.socialMomentum,
    unique_buyer_growth_pct: weights.buyerGrowth,
    trading_volume_to_liquidity: weights.tradingVolume,
    top10_holder_pct: weights.holderDistribution,
    liquidity_to_market_cap: weights.liquidityExitQuality,
    creator_risk_score: weights.creatorWalletRisk,
    market_momentum_pct: weights.marketMomentum,
  };
}

function weightedScore(
  features: readonly HuntFeature[],
  weights: Readonly<Record<string, number>>,
): { readonly score: number; readonly availableWeight: number } {
  let weighted = 0;
  let availableWeight = 0;

  for (const item of features) {
    const weight = weights[item.name] ?? 0;
    if (weight <= 0) continue;
    weighted += item.normalizedValue * weight;
    availableWeight += weight;
  }

  return {
    score: availableWeight > 0 ? Math.round(weighted / availableWeight) : 0,
    availableWeight,
  };
}

function positiveReasons(features: readonly HuntFeature[]): string[] {
  return features
    .filter((item) => item.normalizedValue >= 65)
    .map((item) => `${item.label}: ${formatFeatureValue(item)}`);
}

function negativeReasons(features: readonly HuntFeature[]): string[] {
  return features
    .filter((item) => item.normalizedValue <= 35)
    .map((item) => `${item.label}: ${formatFeatureValue(item)}`);
}

function riskReasons(features: readonly HuntFeature[]): string[] {
  return features
    .filter((item) => item.normalizedValue >= 50)
    .map((item) => `${item.label}: ${formatFeatureValue(item)}`);
}

function formatFeatureValue(item: HuntFeature): string {
  switch (item.name) {
    case 'market_momentum_pct':
    case 'unique_buyer_growth_pct':
      return `${item.rawValue >= 0 ? '+' : ''}${item.rawValue.toFixed(1)}%`;
    case 'trading_volume_to_liquidity':
      return `${item.rawValue.toFixed(2)}x`;
    case 'liquidity_to_market_cap':
      return `${(item.rawValue * 100).toFixed(1)}% of market cap`;
    case 'top10_holder_pct':
    case 'risk_holder_concentration':
      return `${item.rawValue.toFixed(1)}% held by top 10`;
    case 'social_mentions_latest_window':
      return `${item.rawValue.toFixed(0)} mention(s)`;
    case 'creator_risk_score':
    case 'risk_creator':
      return `${item.rawValue.toFixed(0)}/100 risk`;
    case 'risk_thin_liquidity':
      return `liquidity is ${(item.rawValue * 100).toFixed(1)}% of market cap`;
    case 'risk_negative_momentum':
      return `${item.rawValue >= 0 ? '+' : ''}${item.rawValue.toFixed(1)}% price change`;
    default:
      return item.rawValue.toFixed(2);
  }
}

function feature(
  name: string,
  label: string,
  rawValue: number,
  normalizedValue: number,
  provenance: Provenance,
): HuntFeature {
  return { name, label, rawValue, normalizedValue, provenance };
}

function uniqueFeatures(features: readonly HuntFeature[]): HuntFeature[] {
  const byName = new Map<string, HuntFeature>();
  for (const item of features) {
    if (!byName.has(item.name)) byName.set(item.name, item);
  }
  return [...byName.values()];
}

function marketProvenance(candidate: HuntCandidateRow): Provenance {
  return {
    source: candidate.market_source,
    fetchedAtMs: candidate.market_fetched_at_ms,
    status: candidate.market_source_status,
    quality: candidate.market_quality,
  };
}

function chainProvenance(candidate: HuntCandidateRow): Provenance | null {
  if (candidate.chain_source === null || candidate.chain_fetched_at_ms === null) return null;
  return {
    source: candidate.chain_source,
    fetchedAtMs: candidate.chain_fetched_at_ms,
    status: candidate.chain_source_status ?? 'unknown',
    quality: candidate.chain_quality ?? 'missing',
  };
}

function creatorProvenance(candidate: HuntCandidateRow): Provenance | null {
  if (candidate.creator_source === null || candidate.creator_fetched_at_ms === null) return null;
  return {
    source: candidate.creator_source,
    fetchedAtMs: candidate.creator_fetched_at_ms,
    status: candidate.creator_source_status ?? 'unknown',
    quality: candidate.creator_quality ?? 'missing',
  };
}

function toFeatureInput(item: HuntFeature): FeatureInput {
  return {
    featureName: item.name,
    rawValue: item.rawValue,
    normalizedValue: item.normalizedValue,
    provenance: item.provenance,
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function evaluateAiGate(aiRequired: boolean, review: AiReview | null): string | null {
  if (!aiRequired) return null;
  if (review === null || review.status !== 'ok') {
    const code = review?.failureCode ?? 'NOT_PROVIDED';
    return `ai_review_unavailable (${code})`;
  }
  if (review.verdict === 'unfavorable') {
    return `ai_review_unfavorable: ${review.summary}`;
  }
  return null;
}

function mergeAiNotes(
  baseReasons: readonly string[],
  baseRisks: readonly string[],
  review: AiReview | null,
): { readonly reasons: readonly string[]; readonly risks: readonly string[] } {
  if (review === null) return { reasons: baseReasons, risks: baseRisks };
  if (review.status !== 'ok') {
    return {
      reasons: baseReasons,
      risks: [...baseRisks, `ai_review_unavailable (${review.failureCode ?? 'unknown'})`],
    };
  }
  const line = `ai(${review.provider}/${review.model}): ${review.verdict} - ${review.summary}`;
  if (review.verdict === 'unfavorable') {
    return { reasons: baseReasons, risks: [...baseRisks, line] };
  }
  return { reasons: [...baseReasons, line], risks: baseRisks };
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}
