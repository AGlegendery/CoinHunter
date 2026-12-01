import { describe, expect, it } from 'vitest';
import { deriveQuality, evaluateSignalGate, newestFetchMs } from '../src/monitoring/data-quality.js';
import type { Provenance } from '../src/core/types.js';

const NOW = 1_800_000_000_000;

function provenance(overrides: Partial<Provenance> = {}): Provenance {
  return { source: 'test', fetchedAtMs: NOW, status: 'ok', quality: 'complete', ...overrides };
}

describe('evaluateSignalGate', () => {
  it('allows complete, fresh data', () => {
    const result = evaluateSignalGate({ quality: 'complete', fetchedAtMs: NOW, nowMs: NOW, maxAgeMs: 60_000 });
    expect(result).toEqual({ allowed: true, reasons: [] });
  });

  it('blocks partial, stale and missing quality', () => {
    for (const quality of ['partial', 'stale', 'missing'] as const) {
      const result = evaluateSignalGate({ quality, fetchedAtMs: NOW, nowMs: NOW, maxAgeMs: 60_000 });
      expect(result.allowed).toBe(false);
      expect(result.reasons).toContain(`data_quality_${quality}`);
    }
  });

  it('blocks data older than the freshness budget', () => {
    const result = evaluateSignalGate({
      quality: 'complete',
      fetchedAtMs: NOW - 120_001,
      nowMs: NOW,
      maxAgeMs: 120_000,
    });
    expect(result.allowed).toBe(false);
    expect(result.reasons).toContain('data_stale');
  });

  it('blocks timestamps in the future (clock skew / bad source)', () => {
    const result = evaluateSignalGate({
      quality: 'complete',
      fetchedAtMs: NOW + 5_000,
      nowMs: NOW,
      maxAgeMs: 120_000,
    });
    expect(result.allowed).toBe(false);
    expect(result.reasons).toContain('timestamp_in_future');
  });

  it('blocks when a required source is absent', () => {
    const result = evaluateSignalGate({
      quality: 'complete',
      fetchedAtMs: NOW,
      nowMs: NOW,
      maxAgeMs: 60_000,
      requiredSources: ['curve_snapshots', 'creator_history'],
      availableSources: ['curve_snapshots'],
    });
    expect(result.allowed).toBe(false);
    expect(result.reasons).toContain('source_missing:creator_history');
  });
});

describe('deriveQuality', () => {
  it('returns missing when there is no data', () => {
    expect(deriveQuality([])).toBe('missing');
  });

  it('takes the weakest input', () => {
    expect(deriveQuality([provenance(), provenance({ quality: 'partial' })])).toBe('partial');
    expect(deriveQuality([provenance({ quality: 'partial' }), provenance({ quality: 'stale' })])).toBe('stale');
    expect(deriveQuality([provenance({ quality: 'stale' }), provenance({ quality: 'missing' })])).toBe('missing');
    expect(deriveQuality([provenance(), provenance()])).toBe('complete');
  });
});

describe('newestFetchMs', () => {
  it('returns the newest timestamp, or 0 for no input', () => {
    expect(newestFetchMs([])).toBe(0);
    expect(newestFetchMs([provenance({ fetchedAtMs: 10 }), provenance({ fetchedAtMs: 30 })])).toBe(30);
  });
});
