import { describe, expect, it } from 'vitest';
import { createFixedClock, MINUTE_MS } from '../src/core/clock.js';
import {
  getSocialSourceState,
  listSocialMentions,
  listSocialTrendsForWindow,
} from '../src/database/repositories/social.repository.js';
import {
  DEFAULT_SOCIAL_LIMIT,
  runSocialCycle,
  runSocialScanner,
  type SocialCycleResult,
} from '../src/scanner/social.js';
import type {
  SocialFetchResult,
  SocialMention,
  SocialSource,
  SocialSourceFailure,
} from '../src/sources/types.js';
import { createTestDatabase, seedToken, TEST_NOW_MS } from './helpers.js';

const WINDOW_MS = 10 * MINUTE_MS;
const INTERVAL_MS = MINUTE_MS;
const SOURCE_ID = 'fake-social';

class FakeSocialSource implements SocialSource {
  readonly label = 'Fake social source';
  calls = 0;

  constructor(
    readonly id: string,
    private readonly respond: (call: number) => SocialFetchResult | Promise<SocialFetchResult>,
  ) {}

  async fetchMentions(): Promise<SocialFetchResult> {
    this.calls += 1;
    return this.respond(this.calls);
  }
}

function mention(overrides: Partial<SocialMention> = {}): SocialMention {
  return {
    externalId: 'https://example.com/post/1',
    authorId: 'author-1',
    authorHandle: '@author1',
    postedAtMs: TEST_NOW_MS,
    text: '$TEST looks interesting',
    url: 'https://example.com/post/1',
    quality: 'complete',
    fetchedAtMs: TEST_NOW_MS,
    ...overrides,
  };
}

function result(
  mentions: readonly SocialMention[] = [],
  failures: readonly SocialSourceFailure[] = [],
): SocialFetchResult {
  const feedsAttempted = Math.max(1, failures.length + 1);
  return {
    mentions,
    failures,
    feedsAttempted,
    feedsSucceeded: feedsAttempted - failures.length,
  };
}

async function poll(
  database: ReturnType<typeof createTestDatabase>,
  clock: ReturnType<typeof createFixedClock>,
  source: SocialSource,
  options: { readonly limit?: number; readonly maxItemAgeMs?: number; readonly trendTerms?: readonly string[] } = {},
) {
  return runSocialCycle({
    database,
    sources: [source],
    clock,
    windowMs: WINDOW_MS,
    intervalMs: INTERVAL_MS,
    limit: options.limit,
    maxItemAgeMs: options.maxItemAgeMs,
    trendTerms: options.trendTerms,
  });
}

describe('social cycle persistence', () => {
  it('stores attributed mentions with NULL sentiment/bot fields', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () =>
      result([mention({ postedAtMs: TEST_NOW_MS - 1_000, fetchedAtMs: TEST_NOW_MS - 1_000 })]),
    );

    const cycle = await poll(database, clock, source);

    expect(cycle.stored).toBe(1);
    expect(cycle.tokenMatched).toBe(1);
    expect(cycle.broadMatched).toBe(0);
    expect(cycle.failures).toBe(0);

    const rows = listSocialMentions(database, { source: SOURCE_ID });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      token_mint: 'TestMint111111111111111111111111111111111111',
      matched_term: 'TestMint111111111111111111111111111111111111',
      sentiment: null,
      is_probable_bot: null,
      source_status: 'ok',
      data_quality: 'complete',
    });
  });

  it('deduplicates re-polled items without inflating counts', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const item = mention({ postedAtMs: TEST_NOW_MS - 1_000, fetchedAtMs: TEST_NOW_MS - 1_000 });
    const source = new FakeSocialSource(SOURCE_ID, () => result([item]));

    const first = await poll(database, clock, source);
    clock.advance(INTERVAL_MS);
    const second = await poll(database, clock, source);

    expect(first.stored).toBe(1);
    expect(second.stored).toBe(0);
    expect(second.sources[0]?.skippedDuplicate).toBe(1);
    expect(listSocialMentions(database, { source: SOURCE_ID })).toHaveLength(1);
  });

  it('bounds the cycle by item age, future tolerance and the per-source limit', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const mentions = [
      mention({ externalId: 'https://example.com/old', postedAtMs: TEST_NOW_MS - 181 * MINUTE_MS }),
      mention({ externalId: 'https://example.com/future', postedAtMs: TEST_NOW_MS + 11 * MINUTE_MS }),
      mention({ externalId: 'https://example.com/1', postedAtMs: TEST_NOW_MS - MINUTE_MS }),
      mention({ externalId: 'https://example.com/2', postedAtMs: TEST_NOW_MS - 2 * MINUTE_MS }),
      mention({ externalId: 'https://example.com/3', postedAtMs: TEST_NOW_MS - 3 * MINUTE_MS }),
    ];
    const source = new FakeSocialSource(SOURCE_ID, () => result(mentions));

    const cycle = await poll(database, clock, source, { limit: 2 });

    expect(cycle.fetched).toBe(5);
    expect(cycle.stored).toBe(2);
    expect(cycle.sources[0]?.skippedOld).toBe(1);
    expect(cycle.sources[0]?.skippedFuture).toBe(1);
    expect(cycle.sources[0]?.skippedOverLimit).toBe(1);
    expect(cycle.sources[0]?.skippedUnmatched).toBe(0);
    expect(cycle.sources[0]?.fetched).toBe(5);
    expect(listSocialMentions(database, { source: SOURCE_ID })).toHaveLength(2);
  });

  it('does not attribute an ambiguous symbol but may record a broad term', async () => {
    const database = createTestDatabase();
    seedToken(database);
    seedToken(database, 'SecondMint11111111111111111111111111111111');
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () =>
      result([
        mention({ externalId: 'https://example.com/1', text: '$TEST to the moon' }),
        mention({ externalId: 'https://example.com/2', text: '$TEST on solana' }),
      ]),
    );

    const cycle = await poll(database, clock, source, { trendTerms: ['solana'] });

    expect(cycle.stored).toBe(1);
    expect(cycle.tokenMatched).toBe(0);
    expect(cycle.broadMatched).toBe(1);
    expect(cycle.sources[0]?.ambiguousTerms).toBe(2);

    const rows = listSocialMentions(database, { source: SOURCE_ID });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ token_mint: null, matched_term: 'solana' });
  });

  it('records a failed poll without losing the previous coverage ledger', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, (call) => {
      if (call === 2) throw new Error('upstream exploded');
      return result([mention({ postedAtMs: clock.nowMs() - 1_000, fetchedAtMs: clock.nowMs() - 1_000 })]);
    });

    await poll(database, clock, source);
    clock.advance(INTERVAL_MS);
    const failed = await poll(database, clock, source);

    expect(failed.failures).toBe(1);
    expect(failed.stored).toBe(0);
    const state = getSocialSourceState(database, SOURCE_ID);
    expect(state?.consecutive_failures).toBe(1);
    expect(state?.coverage_start_ms).toBe(TEST_NOW_MS + INTERVAL_MS);
    expect(state?.last_success_at_ms).toBe(TEST_NOW_MS);

    clock.advance(INTERVAL_MS);
    const recovered = await poll(database, clock, source);
    expect(recovered.failures).toBe(0);
    expect(getSocialSourceState(database, SOURCE_ID)?.consecutive_failures).toBe(0);
  });
});

describe('social trend coverage', () => {
  it('writes trends only after a full observed window', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () => {
      if (clock.nowMs() < TEST_NOW_MS + INTERVAL_MS) return result([]);
      const fetchedAtMs = TEST_NOW_MS + INTERVAL_MS;
      return result([
        mention({ externalId: 'https://example.com/1', text: '$TEST pumping', fetchedAtMs, postedAtMs: fetchedAtMs }),
        mention({
          externalId: 'https://example.com/2',
          text: 'solana ecosystem news',
          authorId: 'author-2',
          fetchedAtMs,
          postedAtMs: fetchedAtMs,
        }),
      ]);
    });

    const cycles: SocialCycleResult[] = [];
    for (let index = 0; index <= 10; index += 1) {
      cycles.push(await poll(database, clock, source, { trendTerms: ['solana'] }));
      if (index < 10) clock.advance(INTERVAL_MS);
    }

    const early = cycles[9];
    expect(early?.trendsWritten).toBe(0);
    expect(cycles[10]?.trendsWritten).toBe(2);

    const trends = listSocialTrendsForWindow(database, SOURCE_ID, TEST_NOW_MS, TEST_NOW_MS + WINDOW_MS);
    expect(trends.map((trend) => trend.term).sort()).toEqual([
      'TestMint111111111111111111111111111111111111',
      'solana',
    ]);
    const solana = trends.find((trend) => trend.term === 'solana');
    expect(solana).toMatchObject({
      mention_count: 1,
      independent_author_count: 1,
      growth_rate: null,
      sentiment: null,
      bot_ratio: null,
      source_status: 'ok',
      data_quality: 'complete',
    });
  });

  it('withholds a trend when one feed failed inside the window', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, (call) => {
      if (call === 2) {
        return { mentions: [], failures: [{ feed: '#solana', reason: 'HTTP 503' }], feedsAttempted: 2, feedsSucceeded: 1 };
      }
      if (clock.nowMs() < TEST_NOW_MS + WINDOW_MS) return result([]);
      const fetchedAtMs = clock.nowMs();
      return result([mention({ text: 'solana news', fetchedAtMs, postedAtMs: fetchedAtMs })]);
    });

    const cycles: SocialCycleResult[] = [];
    for (let index = 0; index <= 20; index += 1) {
      cycles.push(await poll(database, clock, source, { trendTerms: ['solana'] }));
      if (index < 20) clock.advance(INTERVAL_MS);
    }

    expect(listSocialTrendsForWindow(database, SOURCE_ID, TEST_NOW_MS, TEST_NOW_MS + WINDOW_MS)).toEqual([]);
    expect(cycles[20]?.trendsWritten).toBe(1);

    const trends = listSocialTrendsForWindow(
      database,
      SOURCE_ID,
      TEST_NOW_MS + WINDOW_MS,
      TEST_NOW_MS + 2 * WINDOW_MS,
    );
    expect(trends).toHaveLength(1);
    expect(trends[0]).toMatchObject({ term: 'solana', mention_count: 1 });
    expect(getSocialSourceState(database, SOURCE_ID)?.coverage_start_ms).toBe(TEST_NOW_MS + INTERVAL_MS);
  });

  it('resets coverage when polls are further apart than the gap tolerance', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () => result([]));

    await poll(database, clock, source);
    clock.advance(5 * MINUTE_MS);
    await poll(database, clock, source);
    expect(getSocialSourceState(database, SOURCE_ID)?.coverage_start_ms).toBe(TEST_NOW_MS + 5 * MINUTE_MS);

    for (let index = 0; index < 5; index += 1) {
      clock.advance(INTERVAL_MS);
      await poll(database, clock, source);
    }

    expect(getSocialSourceState(database, SOURCE_ID)?.coverage_start_ms).toBe(TEST_NOW_MS + 5 * MINUTE_MS);
    expect(listSocialTrendsForWindow(database, SOURCE_ID, TEST_NOW_MS, TEST_NOW_MS + WINDOW_MS)).toEqual([]);
  });

  it('writes a zero row once when a term disappears in the next window', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () => {
      if (clock.nowMs() >= TEST_NOW_MS + INTERVAL_MS && clock.nowMs() < TEST_NOW_MS + WINDOW_MS) {
        const fetchedAtMs = TEST_NOW_MS + INTERVAL_MS;
        return result([mention({ text: 'solana news', fetchedAtMs, postedAtMs: fetchedAtMs })]);
      }
      return result([]);
    });

    for (let index = 0; index <= 20; index += 1) {
      await poll(database, clock, source, { trendTerms: ['solana'] });
      if (index < 20) clock.advance(INTERVAL_MS);
    }

    const first = listSocialTrendsForWindow(database, SOURCE_ID, TEST_NOW_MS, TEST_NOW_MS + WINDOW_MS);
    expect(first).toHaveLength(1);
    expect(first[0]?.mention_count).toBe(1);

    const second = listSocialTrendsForWindow(
      database,
      SOURCE_ID,
      TEST_NOW_MS + WINDOW_MS,
      TEST_NOW_MS + 2 * WINDOW_MS,
    );
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({
      term: 'solana',
      mention_count: 0,
      independent_author_count: 0,
      growth_rate: -1,
      data_quality: 'complete',
    });
  });

  it('marks a trend partial when any mention lacks a date or author', async () => {
    const database = createTestDatabase();
    seedToken(database);
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () => {
      if (clock.nowMs() < TEST_NOW_MS + INTERVAL_MS) return result([]);
      const fetchedAtMs = TEST_NOW_MS + INTERVAL_MS;
      return result([
        mention({
          text: 'solana news',
          quality: 'partial',
          authorId: null,
          authorHandle: null,
          fetchedAtMs,
          postedAtMs: fetchedAtMs,
        }),
      ]);
    });

    for (let index = 0; index <= 10; index += 1) {
      await poll(database, clock, source, { trendTerms: ['solana'] });
      if (index < 10) clock.advance(INTERVAL_MS);
    }

    const trends = listSocialTrendsForWindow(database, SOURCE_ID, TEST_NOW_MS, TEST_NOW_MS + WINDOW_MS);
    expect(trends[0]).toMatchObject({
      term: 'solana',
      data_quality: 'partial',
      source_status: 'degraded',
      independent_author_count: 0,
    });
  });
});

describe('social scanner loop', () => {
  it('runs exactly one cycle with once=true', async () => {
    const database = createTestDatabase();
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () => result([]));

    const summary = await runSocialScanner({
      database,
      sources: [source],
      clock,
      once: true,
      windowMs: WINDOW_MS,
      intervalMs: INTERVAL_MS,
    });

    expect(summary).toMatchObject({ cycles: 1, reason: 'once' });
    expect(summary.lastCycle?.sources).toHaveLength(1);
    expect(source.calls).toBe(1);
  });

  it('stops the continuous loop on abort', async () => {
    const database = createTestDatabase();
    const clock = createFixedClock(TEST_NOW_MS);
    const source = new FakeSocialSource(SOURCE_ID, () => result([]));
    const controller = new AbortController();

    const summary = await runSocialScanner({
      database,
      sources: [source],
      clock,
      signal: controller.signal,
      windowMs: WINDOW_MS,
      intervalMs: INTERVAL_MS,
      onCycle: () => controller.abort(),
    });

    expect(summary).toMatchObject({ cycles: 1, reason: 'signal' });
  });
});

describe('social defaults', () => {
  it('keeps a bounded default limit', () => {
    expect(DEFAULT_SOCIAL_LIMIT).toBeGreaterThan(0);
    expect(DEFAULT_SOCIAL_LIMIT).toBeLessThanOrEqual(500);
  });
});
