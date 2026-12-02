import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/index.js';
import { readEnvFile } from '../src/config/dotenv.js';
import { parseEnv } from '../src/config/env.js';
import { loadThresholds, parseThresholds } from '../src/config/thresholds.js';
import { AppError, ThresholdsNotValidatedError } from '../src/core/errors.js';

const THRESHOLDS_PATH = 'config/thresholds.research.json';
const rawThresholds = readFileSync(THRESHOLDS_PATH, 'utf8');

function mutateThresholds(mutator: (data: Record<string, unknown>) => void): string {
  const data = JSON.parse(rawThresholds) as Record<string, unknown>;
  mutator(data);
  return JSON.stringify(data);
}

describe('.env file loading', () => {
  function tempEnv(text: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'pah-env-'));
    writeFileSync(join(dir, '.env'), text);
    return dir;
  }

  it('parses comments, quotes, export and inline comments', () => {
    const dir = tempEnv([
      '# comment',
      '',
      'HELIUS_API_KEY=plain-value',
      'export QUOTED="double quoted"',
      "SINGLE='single quoted'",
      'WITH_COMMENT=value # trailing note',
      'not-a-valid-key=ignored',
    ].join('\n'));
    expect(readEnvFile(dir)).toEqual({
      HELIUS_API_KEY: 'plain-value',
      QUOTED: 'double quoted',
      SINGLE: 'single quoted',
      WITH_COMMENT: 'value',
    });
  });

  it('loads .env for normal CLI config when no envSource is injected', () => {
    const dir = tempEnv('HELIUS_API_KEY=from-file\nENABLE_TELEGRAM=true\n');
    const previous = process.env['HELIUS_API_KEY'];
    delete process.env['HELIUS_API_KEY'];
    try {
      const config = loadConfig({ cwd: dir, withThresholds: false });
      expect(config.env.HELIUS_API_KEY).toBe('from-file');
      expect(config.env.ENABLE_TELEGRAM).toBe(true);
    } finally {
      if (previous === undefined) delete process.env['HELIUS_API_KEY'];
      else process.env['HELIUS_API_KEY'] = previous;
    }
  });

  it('never reads .env when an envSource is injected (tests stay deterministic)', () => {
    const dir = tempEnv('HELIUS_API_KEY=from-file\n');
    const config = loadConfig({
      cwd: dir,
      envSource: { NODE_ENV: 'test' },
      withThresholds: false,
    });
    expect(config.env.HELIUS_API_KEY).toBeUndefined();
  });

  it('lets real process variables override .env values', () => {
    const dir = tempEnv('HELIUS_API_KEY=from-file\n');
    const previous = process.env['HELIUS_API_KEY'];
    process.env['HELIUS_API_KEY'] = 'from-process';
    try {
      const config = loadConfig({ cwd: dir, withThresholds: false });
      expect(config.env.HELIUS_API_KEY).toBe('from-process');
    } finally {
      if (previous === undefined) delete process.env['HELIUS_API_KEY'];
      else process.env['HELIUS_API_KEY'] = previous;
    }
  });

  it('still rejects wallet secrets that appear in .env', () => {
    const dir = tempEnv('PRIVATE_KEY=not-a-real-key\n');
    expect(() => loadConfig({ cwd: dir, withThresholds: false })).toThrow(
      /wallet secrets are never accepted/i,
    );
  });
});

describe('environment configuration', () => {
  it('applies safe defaults', () => {
    const { env } = parseEnv({ NODE_ENV: 'test' });
    expect(env.DB_PATH).toBe('data/pump-ai-hunter.db');
    expect(env.SOLANA_RPC_URL).toBe('https://api.mainnet-beta.solana.com');
    expect(env.ENABLE_AUTO_ALERTS).toBe(false);
    expect(env.ALLOW_EXPERIMENTAL_THRESHOLDS).toBe(false);
    expect(env.HTTP_TIMEOUT_MS).toBe(8000);
  });

  it('parses the string "false" as false (regression guard for z.coerce.boolean)', () => {
    const { env } = parseEnv({ NODE_ENV: 'test', ENABLE_AUTO_ALERTS: 'false', ENABLE_TELEGRAM: 'true' });
    expect(env.ENABLE_AUTO_ALERTS).toBe(false);
    expect(env.ENABLE_TELEGRAM).toBe(true);
  });

  it('rejects wallet secret variables before validation', () => {
    for (const name of ['PRIVATE_KEY', 'WALLET_SECRET_KEY', 'SEED_PHRASE', 'MNEMONIC', 'SOLANA_KEYPAIR']) {
      expect(() => parseEnv({ NODE_ENV: 'test', [name]: 'value' })).toThrow(/wallet secrets are never accepted/i);
    }
  });

  it('treats empty optional credentials as absent (copy-safe .env.example)', () => {
    const { env } = parseEnv({
      NODE_ENV: 'test',
      HELIUS_API_KEY: '',
      TELEGRAM_BOT_TOKEN: '',
    });
    expect(env.HELIUS_API_KEY).toBeUndefined();
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
  });

  it('does not reject ordinary credential variables', () => {
    const { env } = parseEnv({
      NODE_ENV: 'test',
      HELIUS_API_KEY: 'abc',
      TELEGRAM_BOT_TOKEN: '123:abc',
    });
    expect(env.HELIUS_API_KEY).toBe('abc');
    expect(env.TELEGRAM_BOT_TOKEN).toBe('123:abc');
  });

  it('warns that the opt-in alert loop is advisory only', () => {
    const { warnings } = parseEnv({ NODE_ENV: 'test', ENABLE_AUTO_ALERTS: 'true' });
    const text = warnings.join(' ');
    expect(text).toMatch(/advisory alert loop/);
    expect(text).toMatch(/never trades/);
    expect(text).toMatch(/ENABLE_TELEGRAM=false/);
  });

  it('applies bounded alert-loop defaults', () => {
    const { env } = parseEnv({ NODE_ENV: 'test' });
    expect(env.ALERT_INTERVAL_MS).toBe(120_000);
    expect(env.ALERT_TOP_N).toBe(3);
    expect(env.ALERT_DEDUPE_WINDOW_MS).toBe(3_600_000);
    expect(() => parseEnv({ NODE_ENV: 'test', ALERT_TOP_N: '0' })).toThrow();
  });

  it('rejects an invalid RPC url', () => {
    expect(() => parseEnv({ NODE_ENV: 'test', SOLANA_RPC_URL: 'not-a-url' })).toThrow();
  });

  it('keeps AI analysis disabled by default and warns on misconfiguration', () => {
    const defaults = parseEnv({ NODE_ENV: 'test' });
    expect(defaults.env.ENABLE_AI_ANALYSIS).toBe(false);
    expect(defaults.env.AI_REQUIRED).toBe(false);
    expect(defaults.env.AI_PROVIDER).toBe('openai');

    const missingKey = parseEnv({
      NODE_ENV: 'test',
      ENABLE_AI_ANALYSIS: 'true',
      AI_REQUIRED: 'true',
    });
    const text = missingKey.warnings.join(' ');
    expect(text).toContain('AI_API_KEY is not set');
    expect(text).toContain('fail closed');
    expect(text).toContain('never replace opportunity/rug ranks');

    const requiredWhileDisabled = parseEnv({
      NODE_ENV: 'test',
      ENABLE_AI_ANALYSIS: 'false',
      AI_REQUIRED: 'true',
    });
    expect(requiredWhileDisabled.warnings.join(' ')).toContain('AI_REQUIRED has no effect');
  });
});

describe('social configuration', () => {
  it('applies safe social defaults', () => {
    const { env } = parseEnv({ NODE_ENV: 'test' });
    expect(env.ENABLE_SOCIAL).toBe(false);
    expect(env.ENABLE_MASTODON).toBe(true);
    expect(env.ENABLE_RSS).toBe(true);
    expect(env.ENABLE_GOOGLE_NEWS).toBe(false);
    expect(env.SOCIAL_MASTODON_TAGS).toEqual(['solana', 'pumpfun', 'memecoin']);
    expect(env.SOCIAL_RSS_FEEDS).toHaveLength(3);
    expect(env.SOCIAL_WINDOW_MINUTES).toBe(15);
    expect(env.SOCIAL_INTERVAL_MS).toBe(300_000);
    expect(env.SOCIAL_MENTION_LIMIT).toBe(100);
    expect(env.SOCIAL_MAX_ITEM_AGE_MINUTES).toBe(180);
    expect(env.SOCIAL_TREND_TERMS).toEqual(['solana', 'memecoin', 'pump.fun', 'pumpfun']);
  });

  it('parses custom tags and rejects unsafe tag values', () => {
    const { env } = parseEnv({ NODE_ENV: 'test', SOCIAL_MASTODON_TAGS: 'solana,pump_fun' });
    expect(env.SOCIAL_MASTODON_TAGS).toEqual(['solana', 'pump_fun']);

    for (const value of ['solana meme', 'solana/../admin', 'solana,pump.fun']) {
      expect(() => parseEnv({ NODE_ENV: 'test', SOCIAL_MASTODON_TAGS: value })).toThrow();
    }
  });

  it('rejects a feed list with a non-http URL', () => {
    expect(() =>
      parseEnv({ NODE_ENV: 'test', SOCIAL_RSS_FEEDS: 'file:///etc/passwd' }),
    ).toThrow();
  });

  it('warns when social is enabled without a source', () => {
    const { warnings } = parseEnv({
      NODE_ENV: 'test',
      ENABLE_SOCIAL: 'true',
      ENABLE_MASTODON: 'false',
      ENABLE_RSS: 'false',
      ENABLE_GOOGLE_NEWS: 'false',
    });
    expect(warnings.join(' ')).toContain('the social scanner has nothing to poll');
  });

  it('warns when the poll interval is longer than the trend window', () => {
    const { warnings } = parseEnv({
      NODE_ENV: 'test',
      ENABLE_SOCIAL: 'true',
      SOCIAL_INTERVAL_MS: '600000',
      SOCIAL_WINDOW_MINUTES: '5',
    });
    expect(warnings.join(' ')).toContain('trends will usually be withheld');
  });

  it('warns about the Google News terms when it is enabled', () => {
    const { warnings } = parseEnv({ NODE_ENV: 'test', ENABLE_SOCIAL: 'true', ENABLE_GOOGLE_NEWS: 'true' });
    expect(warnings.join(' ')).toContain('personal, non-commercial use');
  });
});

describe('research thresholds', () => {
  it('loads the shipped file as experimental and unvalidated', () => {
    const thresholds = loadThresholds({ path: THRESHOLDS_PATH });
    expect(thresholds.version).toBe('0.1.0-research');
    expect(thresholds.experimental).toBe(true);
    expect(thresholds.validated).toBe(false);
    expect(thresholds.observation.windowsMinutes).toEqual([5, 10, 30]);
    expect(thresholds.hardBlockRules.every((rule) => rule.enabled === false)).toBe(true);
  });

  it('keeps weights summing to 100', () => {
    const thresholds = loadThresholds({ path: THRESHOLDS_PATH });
    const sum = Object.values(thresholds.opportunityWeights).reduce((total, value) => total + value, 0);
    expect(sum).toBe(100);
  });

  it('refuses to activate an unvalidated hard-block rule without an override', () => {
    const json = mutateThresholds((data) => {
      const rules = data['hardBlockRules'] as { enabled: boolean }[];
      if (rules[0]) rules[0].enabled = true;
    });
    expect(() => parseThresholds(json)).toThrow(ThresholdsNotValidatedError);
  });

  it('allows the override explicitly and still reports validated=false', () => {
    const json = mutateThresholds((data) => {
      const rules = data['hardBlockRules'] as { enabled: boolean }[];
      if (rules[0]) rules[0].enabled = true;
    });
    const thresholds = parseThresholds(json, { allowExperimental: true });
    expect(thresholds.validated).toBe(false);
  });

  it('rejects weights that do not sum to 100', () => {
    const json = mutateThresholds((data) => {
      const weights = data['opportunityWeights'] as Record<string, number>;
      weights['socialMomentum'] = 21;
    });
    expect(() => parseThresholds(json)).toThrow(AppError);
  });

  it('rejects observation windows other than 5/10/30', () => {
    const json = mutateThresholds((data) => {
      const observation = data['observation'] as Record<string, unknown>;
      observation['windowsMinutes'] = [5, 10];
    });
    expect(() => parseThresholds(json)).toThrow(/exactly \[5, 10, 30\]/);
  });

  it('rejects malformed JSON', () => {
    expect(() => parseThresholds('{ nope')).toThrow(/not valid JSON/);
  });
});
