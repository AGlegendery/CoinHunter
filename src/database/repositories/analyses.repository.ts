import { AppError } from '../../core/errors.js';
import type { DataQuality, Provenance } from '../../core/types.js';
import type { Database } from '../client.js';

export type AnalysisStatus = 'complete' | 'insufficient_data';
export type SignalStatus = 'rejected' | 'watchlist' | 'proposed' | 'accepted' | 'expired';

export interface FeatureInput {
  readonly featureName: string;
  readonly rawValue?: number;
  readonly rawValueText?: string;
  readonly normalizedValue?: number;
  readonly provenance: Provenance;
}

export interface AnalysisInput {
  readonly tokenMint: string;
  readonly createdAtMs: number;
  readonly algorithmVersion: string;
  readonly status: AnalysisStatus;
  readonly opportunityScore?: number;
  readonly rugRiskScore?: number;
  readonly confidence?: number;
  readonly dataQuality: DataQuality;
  readonly reasonsPositive?: readonly string[];
  readonly reasonsNegative?: readonly string[];
  readonly hardBlockReasons?: readonly string[];
  readonly scoreConfigVersion?: string;
}

/**
 * Persists an analysis together with the raw features it was derived from.
 *
 * Two invariants:
 *  - a `complete` analysis must carry both scores (enforced by schema + here)
 *  - every score must be traceable to stored raw features with provenance
 */
export function insertAnalysis(
  database: Database,
  input: AnalysisInput,
  features: readonly FeatureInput[] = [],
): number {
  if (input.status === 'complete') {
    if (input.opportunityScore === undefined || input.rugRiskScore === undefined) {
      throw new AppError('DATA_QUALITY_BLOCKED', 'A complete analysis requires both opportunity and rug risk scores', {
        details: { tokenMint: input.tokenMint },
      });
    }
    if (features.length === 0) {
      throw new AppError('DATA_QUALITY_BLOCKED', 'A complete analysis must store at least one raw feature', {
        details: { tokenMint: input.tokenMint },
      });
    }
  }

  return database.driver.transaction(() => {
    const result = database.driver.run(
      `INSERT INTO ai_analyses (
         token_mint, created_at_ms, algorithm_version, status, opportunity_score,
         rug_risk_score, confidence, data_quality, reasons_positive_json,
         reasons_negative_json, hard_block_reasons_json, score_config_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.tokenMint,
        input.createdAtMs,
        input.algorithmVersion,
        input.status,
        input.opportunityScore ?? null,
        input.rugRiskScore ?? null,
        input.confidence ?? null,
        input.dataQuality,
        JSON.stringify(input.reasonsPositive ?? []),
        JSON.stringify(input.reasonsNegative ?? []),
        JSON.stringify(input.hardBlockReasons ?? []),
        input.scoreConfigVersion ?? null,
      ],
    );
    const analysisId = Number(result.lastInsertRowid);

    for (const feature of features) {
      database.driver.run(
        `INSERT INTO feature_vectors (
           analysis_id, token_mint, feature_name, raw_value, raw_value_text,
           normalized_value, provenance_source, provenance_fetched_at_ms, data_quality
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          analysisId,
          input.tokenMint,
          feature.featureName,
          feature.rawValue ?? null,
          feature.rawValueText ?? null,
          feature.normalizedValue ?? null,
          feature.provenance.source,
          feature.provenance.fetchedAtMs,
          feature.provenance.quality,
        ],
      );
    }

    return analysisId;
  });
}

export interface SignalInput {
  readonly tokenMint: string;
  readonly analysisId: number;
  readonly createdAtMs: number;
  readonly status: SignalStatus;
  readonly opportunityScore: number;
  readonly rugRiskScore: number;
  readonly dataQuality: DataQuality;
  readonly entryPriceUsd?: number;
  readonly invalidatedBelowUsd?: number;
  readonly stopLossUsd?: number;
  readonly target1Usd?: number;
  readonly target2Usd?: number;
  readonly target3Usd?: number;
  readonly suggestedInvestmentUsd?: number;
  readonly reviewAtMs?: number;
  readonly reasons?: readonly string[];
  readonly risks?: readonly string[];
  readonly dedupeKey?: string;
}

export function insertSignal(database: Database, input: SignalInput): number {
  if (input.dataQuality !== 'complete') {
    throw new AppError('DATA_QUALITY_BLOCKED', 'Signals require complete data quality', {
      details: { tokenMint: input.tokenMint, dataQuality: input.dataQuality },
    });
  }

  const result = database.driver.run(
    `INSERT INTO signals (
       token_mint, analysis_id, created_at_ms, status, opportunity_score, rug_risk_score,
       entry_price_usd, invalidated_below_usd, stop_loss_usd, target1_usd, target2_usd,
       target3_usd, suggested_investment_usd, review_at_ms, data_quality, reasons_json,
       risks_json, dedupe_key
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.tokenMint,
      input.analysisId,
      input.createdAtMs,
      input.status,
      input.opportunityScore,
      input.rugRiskScore,
      input.entryPriceUsd ?? null,
      input.invalidatedBelowUsd ?? null,
      input.stopLossUsd ?? null,
      input.target1Usd ?? null,
      input.target2Usd ?? null,
      input.target3Usd ?? null,
      input.suggestedInvestmentUsd ?? null,
      input.reviewAtMs ?? null,
      input.dataQuality,
      JSON.stringify(input.reasons ?? []),
      JSON.stringify(input.risks ?? []),
      input.dedupeKey ?? null,
    ],
  );
  return Number(result.lastInsertRowid);
}

export interface AnalysisRow {
  readonly id: number;
  readonly token_mint: string;
  readonly status: AnalysisStatus;
  readonly opportunity_score: number | null;
  readonly rug_risk_score: number | null;
  readonly data_quality: DataQuality;
}

export function getAnalysis(database: Database, id: number): AnalysisRow | undefined {
  return database.driver.get<AnalysisRow>('SELECT * FROM ai_analyses WHERE id = ?', [id]);
}

export interface SignalRecommendationInput {
  readonly status: SignalStatus;
  readonly suggestedInvestmentUsd: number | null;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
}

/**
 * Applies the risk-aware recommendation to the signal created by `hunt`.
 *
 * An accepted or expired signal is never overwritten: once the operator has
 * acted, a later scoring run must not rewrite that history.
 */
export function updateSignalRecommendation(
  database: Database,
  signalId: number,
  input: SignalRecommendationInput,
): boolean {
  const result = database.driver.run(
    `UPDATE signals
        SET status = ?,
            suggested_investment_usd = ?,
            reasons_json = ?,
            risks_json = ?
      WHERE id = ?
        AND status IN ('rejected', 'watchlist', 'proposed')`,
    [
      input.status,
      input.suggestedInvestmentUsd,
      JSON.stringify(input.reasons),
      JSON.stringify(input.risks),
      signalId,
    ],
  );
  return result.changes > 0;
}

export interface AiReviewInsertInput {
  readonly analysisId: number;
  readonly tokenMint: string;
  readonly provider: 'openai' | 'anthropic' | 'codex';
  readonly model: string;
  readonly verdict: 'favorable' | 'neutral' | 'unfavorable' | null;
  readonly confidence: number | null;
  readonly summary: string;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
  readonly failureCode: string | null;
  readonly source: string;
  readonly sourceFetchedAtMs: number;
  readonly sourceStatus: 'ok' | 'degraded' | 'failed' | 'unknown';
  readonly dataQuality: DataQuality;
}

export interface AiReviewRow {
  readonly id: number;
  readonly analysis_id: number;
  readonly token_mint: string;
  readonly provider: 'openai' | 'anthropic' | 'codex';
  readonly model: string;
  readonly verdict: 'favorable' | 'neutral' | 'unfavorable' | null;
  readonly confidence: number | null;
  readonly summary: string;
  readonly reasons_json: string;
  readonly risks_json: string;
  readonly failure_code: string | null;
  readonly source: string;
  readonly source_fetched_at_ms: number;
  readonly source_status: 'ok' | 'degraded' | 'failed' | 'unknown';
  readonly data_quality: DataQuality;
}

/**
 * Persists an optional AI review linked to an existing `ai_analyses` row, with
 * full external provenance. Never modifies deterministic scores.
 */
export function insertAiReview(database: Database, input: AiReviewInsertInput): number {
  const result = database.driver.run(
    `INSERT INTO ai_reviews (
       analysis_id, token_mint, provider, model, verdict, confidence, summary,
       reasons_json, risks_json, failure_code, source, source_fetched_at_ms,
       source_status, data_quality
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.analysisId,
      input.tokenMint,
      input.provider,
      input.model,
      input.verdict,
      input.confidence,
      input.summary,
      JSON.stringify(input.reasons),
      JSON.stringify(input.risks),
      input.failureCode,
      input.source,
      input.sourceFetchedAtMs,
      input.sourceStatus,
      input.dataQuality,
    ],
  );
  return Number(result.lastInsertRowid);
}

export function getAiReviewByAnalysis(database: Database, analysisId: number): AiReviewRow | undefined {
  return database.driver.get<AiReviewRow>('SELECT * FROM ai_reviews WHERE analysis_id = ?', [analysisId]);
}
