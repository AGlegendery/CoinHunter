import { describe, expect, it } from 'vitest';
import { parseSocialArgs, runSocialCommand, SOCIAL_USAGE } from '../src/cli/social.js';
import { createTestDatabase, testConfig } from './helpers.js';
import type { SocialFetchResult, SocialSource } from '../src/sources/types.js';

class StubSocialSource implements SocialSource {
  readonly label = 'Stub source';
  calls = 0;

  constructor(
    readonly id = 'stub-social',
    private readonly response: SocialFetchResult = {
      mentions: [],
      failures: [],
      feedsAttempted: 1,
      feedsSucceeded: 1,
    },
  ) {}

  async fetchMentions(): Promise<SocialFetchResult> {
    this.calls += 1;
    return this.response;
  }
}

function capture(): { lines: string[]; print: (line: string) => void } {
  const lines: string[] = [];
  return { lines, print: (line: string) => lines.push(line) };
}

describe('social arguments', () => {
  it('uses environment defaults', () => {
    const env = testConfig().env;
    const parsed = parseSocialArgs([], env);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toEqual({
      once: false,
      intervalMs: env.SOCIAL_INTERVAL_MS,
      windowMs: env.SOCIAL_WINDOW_MINUTES * 60_000,
      limit: env.SOCIAL_MENTION_LIMIT,
      mastodonEnabled: env.ENABLE_MASTODON,
      rssEnabled: env.ENABLE_RSS,
      googleNewsEnabled: env.ENABLE_GOOGLE_NEWS,
      json: false,
    });
  });

  it('parses explicit flags', () => {
    const parsed = parseSocialArgs(
      ['--once', '--interval=60', '--window-minutes=30', '--limit=7', '--no-mastodon', '--no-rss', '--no-google-news', '--json'],
      testConfig().env,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toEqual({
      once: true,
      intervalMs: 60_000,
      windowMs: 30 * 60_000,
      limit: 7,
      mastodonEnabled: false,
      rssEnabled: false,
      googleNewsEnabled: false,
      json: true,
    });
  });

  it('rejects unknown and out-of-range options', () => {
    const env = testConfig().env;
    for (const argv of [
      ['--nope'],
      ['--interval=5'],
      ['--interval=99999'],
      ['--window-minutes=1'],
      ['--limit=0'],
      ['--limit=abc'],
      ['--limit=501'],
    ]) {
      const parsed = parseSocialArgs(argv, env);
      expect(parsed.ok, argv.join(' ')).toBe(false);
    }
  });
});

describe('social command', () => {
  it('does nothing when ENABLE_SOCIAL is false', async () => {
    const { lines, print } = capture();
    const source = new StubSocialSource();

    const exitCode = await runSocialCommand({
      config: testConfig({ ENABLE_SOCIAL: 'false' }),
      argv: ['--once'],
      sources: [source],
      print,
    });

    expect(exitCode).toBe(0);
    expect(source.calls).toBe(0);
    expect(lines.join('\n')).toContain('disabled');
    expect(lines.join('\n')).toContain('ENABLE_SOCIAL=true');
  });

  it('runs one poll and prints a table', async () => {
    const database = createTestDatabase();
    const { lines, print } = capture();
    const source = new StubSocialSource();

    const exitCode = await runSocialCommand({
      config: testConfig({ ENABLE_SOCIAL: 'true' }),
      argv: ['--once'],
      database,
      sources: [source],
      print,
    });

    expect(exitCode).toBe(0);
    expect(source.calls).toBe(1);
    const output = lines.join('\n');
    expect(output).toContain('Pump AI Hunter - social scanner (analysis only, no trading)');
    expect(output).toContain('SOURCE');
    expect(output).toContain('Done: 1 cycle(s)');
  });

  it('emits one JSON object per cycle plus a summary', async () => {
    const database = createTestDatabase();
    const { lines, print } = capture();
    const source = new StubSocialSource();

    const exitCode = await runSocialCommand({
      config: testConfig({ ENABLE_SOCIAL: 'true' }),
      argv: ['--once', '--json'],
      database,
      sources: [source],
      print,
    });

    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(2);
    const cycle = JSON.parse(lines[0] ?? '{}') as { cycle: number; sources: unknown[] };
    const summary = JSON.parse(lines[1] ?? '{}') as { summary: { cycles: number; reason: string } };
    expect(cycle.cycle).toBe(1);
    expect(cycle.sources).toHaveLength(1);
    expect(summary.summary).toMatchObject({ cycles: 1, reason: 'once' });
  });

  it('fails when no source is enabled', async () => {
    const database = createTestDatabase();
    const { lines, print } = capture();

    const exitCode = await runSocialCommand({
      config: testConfig({ ENABLE_SOCIAL: 'true' }),
      argv: ['--once'],
      database,
      sources: [],
      print,
    });

    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain('no sources enabled');
  });

  it('prints usage on invalid arguments', async () => {
    const { lines, print } = capture();

    const exitCode = await runSocialCommand({
      config: testConfig({ ENABLE_SOCIAL: 'true' }),
      argv: ['--interval=1'],
      print,
    });

    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain('social: --interval must be 30..3600 seconds');
    expect(lines.join('\n')).toContain(SOCIAL_USAGE);
  });
});
