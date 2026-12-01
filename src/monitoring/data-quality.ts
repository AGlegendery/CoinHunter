import type { DataQuality, Provenance } from '../core/types.js';

/**
 * Data-quality gate.
 *
 * Invariant (always on, not configurable): a signal may only be produced from
 * complete, fresh data. Missing, partial or stale inputs reduce confidence and
 * block emission outright. This is deliberately not a research threshold.
 */

export type GateReason =
  | 'data_quality_missing'
  | 'data_quality_partial'
  | 'data_quality_stale'
  | 'data_quality_unknown'
  | 'data_stale'
  | 'timestamp_in_future'
  | `source_missing:${string}`;

export interface SignalGateInput {
  readonly quality: DataQuality;
  readonly fetchedAtMs: number;
  readonly nowMs: number;
  readonly maxAgeMs: number;
  /** Sources that must be present for this decision. */
  readonly requiredSources?: readonly string[];
  /** Sources actually available for this decision. */
  readonly availableSources?: readonly string[];
}

export interface SignalGateResult {
  readonly allowed: boolean;
  readonly reasons: readonly GateReason[];
}

export function evaluateSignalGate(input: SignalGateInput): SignalGateResult {
  const reasons: GateReason[] = [];

  switch (input.quality) {
    case 'complete':
      break;
    case 'partial':
      reasons.push('data_quality_partial');
      break;
    case 'stale':
      reasons.push('data_quality_stale');
      break;
    case 'missing':
      reasons.push('data_quality_missing');
      break;
    default:
      reasons.push('data_quality_unknown');
  }

  if (input.fetchedAtMs > input.nowMs) {
    reasons.push('timestamp_in_future');
  } else if (input.nowMs - input.fetchedAtMs > input.maxAgeMs) {
    reasons.push('data_stale');
  }

  for (const source of input.requiredSources ?? []) {
    if (!(input.availableSources ?? []).includes(source)) {
      reasons.push(`source_missing:${source}`);
    }
  }

  return { allowed: reasons.length === 0, reasons };
}

/**
 * Combines per-source provenance into one quality verdict for a decision.
 * The weakest input wins: one missing source makes the whole decision missing.
 */
export function deriveQuality(provenances: readonly Provenance[]): DataQuality {
  if (provenances.length === 0) return 'missing';
  const qualities = new Set(provenances.map((item) => item.quality));
  if (qualities.has('missing')) return 'missing';
  if (qualities.has('stale')) return 'stale';
  if (qualities.has('partial')) return 'partial';
  return 'complete';
}

export function newestFetchMs(provenances: readonly Provenance[]): number {
  return provenances.reduce((max, item) => Math.max(max, item.fetchedAtMs), 0);
}
