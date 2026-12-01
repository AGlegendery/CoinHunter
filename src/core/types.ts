/** Shared domain vocabulary. Kept dependency-free so every layer can import it. */

export type DataQuality = 'complete' | 'partial' | 'stale' | 'missing';
export type SourceStatus = 'ok' | 'degraded' | 'failed' | 'unknown';

export interface Provenance {
  readonly source: string;
  readonly fetchedAtMs: number;
  readonly status: SourceStatus;
  readonly quality: DataQuality;
}

export const DATA_QUALITIES: readonly DataQuality[] = ['complete', 'partial', 'stale', 'missing'];
export const SOURCE_STATUSES: readonly SourceStatus[] = ['ok', 'degraded', 'failed', 'unknown'];

export function isDataQuality(value: string): value is DataQuality {
  return (DATA_QUALITIES as readonly string[]).includes(value);
}
