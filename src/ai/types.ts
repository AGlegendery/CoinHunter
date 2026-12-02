import { z } from 'zod';
import type { DataQuality } from '../core/types.js';

/**
 * Optional AI review slot for `hunt` (Phase 13).
 *
 * The AI only produces bounded text about evidence hunt already stored. It never
 * returns a buy probability, never changes the deterministic opportunity/rug
 * ranks and never trades. A missing or failed review is `unavailable`, never a
 * fabricated verdict.
 */

export const AI_VERDICTS = ['favorable', 'neutral', 'unfavorable'] as const;

export const aiVerdictSchema = z.object({
  verdict: z.enum(AI_VERDICTS),
  confidence: z.number().min(0).max(1),
  summary: z.string().min(1).max(600),
  reasons: z.array(z.string().min(1).max(300)).max(8),
  risks: z.array(z.string().min(1).max(300)).max(8),
});

export type AiVerdict = z.infer<typeof aiVerdictSchema>;

export interface AiReviewInput {
  readonly mint: string;
  readonly symbol: string | null;
  readonly opportunityScore: number;
  readonly rugRiskScore: number;
  readonly confidence: number;
  readonly liquidityUsd: number | null;
  readonly marketCapUsd: number | null;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
  readonly features: readonly {
    readonly name: string;
    readonly label: string;
    readonly rawValue: number;
    readonly normalizedValue: number;
  }[];
}

export interface AiReview {
  readonly provider: 'openai' | 'anthropic' | 'codex';
  readonly model: string;
  readonly verdict: AiVerdict['verdict'] | null;
  readonly confidence: number | null;
  readonly summary: string;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
  /** `ok` means a validated verdict; anything else is unavailable. */
  readonly status: 'ok' | 'unavailable';
  readonly dataQuality: DataQuality;
  readonly fetchedAtMs: number;
  readonly failureCode: string | null;
}

export interface AiClient {
  readonly provider: 'openai' | 'anthropic' | 'codex';
  readonly model: string;
  review(input: AiReviewInput, signal?: AbortSignal): Promise<AiReview>;
}

export function unavailableReview(
  provider: AiClient['provider'],
  model: string,
  fetchedAtMs: number,
  failureCode: string,
): AiReview {
  return {
    provider,
    model,
    verdict: null,
    confidence: null,
    summary: `AI review unavailable (${failureCode}).`,
    reasons: [],
    risks: [],
    status: 'unavailable',
    dataQuality: 'missing',
    fetchedAtMs,
    failureCode,
  };
}
