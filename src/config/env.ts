import { z } from 'zod';

/**
 * Environment contract.
 *
 * Hard rule: no wallet secrets. The loader rejects any variable whose name looks
 * like a private key / seed phrase before schema validation runs.
 */

const WALLET_SECRET_NAME = /(PRIVATE_?KEY|SECRET_?KEY|SEED_?PHRASE|MNEMONIC|KEYPAIR|WALLET_?SECRET|SIGNER_?KEY)/i;

/**
 * Explicit boolean parsing. `z.coerce.boolean()` is deliberately avoided because
 * it turns the string "false" into true.
 */
/**
 * Optional credentials: an empty line in `.env` means "not configured", not an
 * invalid value. The empty string is normalised to undefined before validation,
 * so the shipped `.env.example` placeholders are safe to copy verbatim.
 */
const optionalCredential = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === '' ? undefined : value));

const envBoolean = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .default(defaultValue)
    .transform((value) => (typeof value === 'boolean' ? value : value === 'true' || value === '1'));

/** Comma-separated list. An explicit empty string means "none". */
const envCsv = (defaultValue: string) =>
  z
    .string()
    .default(defaultValue)
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    );

const envUrlCsv = (defaultValue: string) =>
  envCsv(defaultValue).refine((items) => items.every(isHttpUrl), {
    message: 'must be a comma-separated list of http(s) URLs',
  });

const envTagCsv = (defaultValue: string) =>
  envCsv(defaultValue).refine((items) => items.every((item) => /^[A-Za-z0-9_]{1,64}$/.test(item)), {
    message: 'must be a comma-separated list of Mastodon tags (letters, digits, underscore)',
  });

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DB_PATH: z.string().min(1).default('data/pump-ai-hunter.db'),
  DATA_DIR: z.string().min(1).default('data'),

  /** Solana RPC. Public endpoint by default; a keyed provider can override it. */
  SOLANA_RPC_URL: z.url().default('https://api.mainnet-beta.solana.com'),
  HELIUS_API_KEY: optionalCredential,

  /** Social sources are off by default. X and Reddit have no adapter and no env
   * switch: X is disabled by policy (pay-per-use) and Reddit has no keyless route. */
  ENABLE_SOCIAL: envBoolean(false),
  ENABLE_MASTODON: envBoolean(true),
  ENABLE_RSS: envBoolean(true),
  ENABLE_GOOGLE_NEWS: envBoolean(false),
  SOCIAL_MASTODON_TAGS: envTagCsv('solana,pumpfun,memecoin'),
  SOCIAL_RSS_FEEDS: envUrlCsv(
    'https://cointelegraph.com/rss,https://decrypt.co/feed,https://cryptoslate.com/feed/',
  ),
  SOCIAL_NEWS_QUERIES: envCsv('solana memecoin,pump.fun'),
  SOCIAL_WINDOW_MINUTES: z.coerce.number().int().min(5).max(1_440).default(15),
  SOCIAL_INTERVAL_MS: z.coerce.number().int().min(30_000).max(3_600_000).default(300_000),
  SOCIAL_MENTION_LIMIT: z.coerce.number().int().min(1).max(500).default(100),
  SOCIAL_MAX_ITEM_AGE_MINUTES: z.coerce.number().int().min(5).max(10_080).default(180),
  SOCIAL_TREND_TERMS: envCsv('solana,memecoin,pump.fun,pumpfun'),

  /** Outbound-only delivery. No chat command can trigger a trade. */
  ENABLE_TELEGRAM: envBoolean(false),
  TELEGRAM_BOT_TOKEN: optionalCredential,
  TELEGRAM_ALLOWED_CHAT_IDS: z.string().default(''),

  /**
   * Opt-in advisory alert loop. It may run hunt + recommend and send outbound
   * messages, but it never trades, signs or reads chat commands.
   */
  ENABLE_AUTO_ALERTS: envBoolean(false),
  ALERT_INTERVAL_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(120_000),
  ALERT_TOP_N: z.coerce.number().int().min(1).max(20).default(3),
  ALERT_DEDUPE_WINDOW_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(3_600_000),

  /** Live probing of external sources is opt-in and never used by doctor/tests. */
  ENABLE_NETWORK_PROBE: envBoolean(false),
  HTTP_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(8_000),
  HTTP_USER_AGENT: z.string().min(1).default('pump-ai-hunter/0.1 (research tool; contact via repo)'),

  /** Scanner cadence and workload bounds. One token per mint per cycle. */
  SCAN_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  SCAN_TOKEN_LIMIT: z.coerce.number().int().min(1).max(200).default(20),
  SCAN_MAX_TOKEN_AGE_MINUTES: z.coerce.number().int().min(1).max(10_080).default(180),
  SCAN_DISCOVERY_ENABLED: envBoolean(true),
  SCAN_CHAIN_ENABLED: envBoolean(true),

  /**
   * Optional AI review slot for hunt. Opt-in and fail-closed: no key means no
   * review. AI verdicts are advisory and never replace the deterministic ranks;
   * with AI_REQUIRED=true an absent or negative verdict blocks a target.
   */
  ENABLE_AI_ANALYSIS: envBoolean(false),
  AI_REQUIRED: envBoolean(false),
  AI_PROVIDER: z.enum(['openai', 'anthropic', 'codex']).default('openai'),
  AI_API_KEY: optionalCredential,
  AI_BASE_URL: z.url().default('https://api.openai.com/v1'),
  AI_MODEL: z.string().min(1).default('gpt-4o-mini'),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(8_000),

  /** Experimental research thresholds stay disabled until paper-traded. */
  ALLOW_EXPERIMENTAL_THRESHOLDS: envBoolean(false),
  THRESHOLDS_PATH: z.string().min(1).default('config/thresholds.research.json'),
});

export type Env = z.infer<typeof envSchema>;

export interface LoadEnvResult {
  readonly env: Env;
  readonly warnings: readonly string[];
}

export class EnvValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

/** Exported for tests and for the secret-scan guard in doctor. */
export function findWalletSecretVariables(source: Record<string, string | undefined>): string[] {
  return Object.keys(source).filter((name) => WALLET_SECRET_NAME.test(name) && (source[name] ?? '').length > 0);
}

/**
 * Telegram chat IDs are numeric and operator-supplied. They are the only allowed
 * recipients; no chat message is ever parsed as a command.
 */
export interface ParsedTelegramChatIds {
  readonly ids: readonly string[];
  readonly invalid: readonly string[];
}

export function parseTelegramChatIds(raw: string): ParsedTelegramChatIds {
  const ids: string[] = [];
  const invalid: string[] = [];
  for (const item of raw.split(',').map((value) => value.trim()).filter((value) => value.length > 0)) {
    if (!/^-?\d{1,15}$/.test(item)) {
      invalid.push(item);
    } else if (!ids.includes(item)) {
      ids.push(item);
    }
  }
  return { ids, invalid };
}

export function parseEnv(source: Record<string, string | undefined>): LoadEnvResult {
  const secretVars = findWalletSecretVariables(source);
  if (secretVars.length > 0) {
    throw new EnvValidationError(
      secretVars.map((name) => `${name}: wallet secrets are never accepted by this project`),
    );
  }

  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
  }

  const warnings: string[] = [];
  if (result.data.ENABLE_SOCIAL) {
    const anySource =
      result.data.ENABLE_MASTODON || result.data.ENABLE_RSS || result.data.ENABLE_GOOGLE_NEWS;
    if (!anySource) {
      warnings.push(
        'ENABLE_SOCIAL=true but ENABLE_MASTODON, ENABLE_RSS and ENABLE_GOOGLE_NEWS are all false: the social scanner has nothing to poll.',
      );
    }
    if (result.data.ENABLE_MASTODON && result.data.SOCIAL_MASTODON_TAGS.length === 0) {
      warnings.push('ENABLE_MASTODON=true but SOCIAL_MASTODON_TAGS is empty: no Mastodon feed will be polled.');
    }
    if (result.data.ENABLE_RSS && result.data.SOCIAL_RSS_FEEDS.length === 0) {
      warnings.push('ENABLE_RSS=true but SOCIAL_RSS_FEEDS is empty: no news feed will be polled.');
    }
    if (result.data.SOCIAL_INTERVAL_MS > result.data.SOCIAL_WINDOW_MINUTES * 60_000) {
      warnings.push(
        'SOCIAL_INTERVAL_MS is longer than SOCIAL_WINDOW_MINUTES: a poll is not guaranteed inside every trend window, so trends will usually be withheld.',
      );
    }
    if (result.data.ENABLE_GOOGLE_NEWS) {
      warnings.push(
        'ENABLE_GOOGLE_NEWS=true: Google News RSS is intended for personal, non-commercial use. Keep the poll rate low and review its terms before any other use.',
      );
    }
    warnings.push(
      'ENABLE_SOCIAL=true: social feeds are public and unverified. Sentiment and bot scores stay NULL because no keyless source provides evidence for them.',
    );
  }
  if (result.data.ALLOW_EXPERIMENTAL_THRESHOLDS) {
    warnings.push(
      'ALLOW_EXPERIMENTAL_THRESHOLDS=true: experimental research thresholds may be loaded. They are NOT validated trading rules and must not be used for real decisions.',
    );
  }
  if (result.data.ENABLE_TELEGRAM) {
    const recipients = parseTelegramChatIds(result.data.TELEGRAM_ALLOWED_CHAT_IDS);
    if (!result.data.TELEGRAM_BOT_TOKEN) {
      warnings.push('ENABLE_TELEGRAM=true but TELEGRAM_BOT_TOKEN is not set: delivery will be refused.');
    }
    if (recipients.ids.length === 0) {
      warnings.push('ENABLE_TELEGRAM=true but TELEGRAM_ALLOWED_CHAT_IDS has no numeric chat id: delivery will be refused.');
    }
    if (recipients.invalid.length > 0) {
      warnings.push(`TELEGRAM_ALLOWED_CHAT_IDS contains ${recipients.invalid.length} non-numeric value(s); they are ignored.`);
    }
    warnings.push(
      'Telegram delivery is outbound-only: it sends analysis, reads no chat commands and never trades.',
    );
  }
  if (result.data.ENABLE_AI_ANALYSIS) {
    if (!result.data.AI_API_KEY) {
      warnings.push(
        'ENABLE_AI_ANALYSIS=true but AI_API_KEY is not set: AI reviews will be unavailable. Set AI_REQUIRED=false to keep deterministic scoring, or configure the key.',
      );
    }
    if (result.data.AI_REQUIRED && !result.data.AI_API_KEY) {
      warnings.push(
        'AI_REQUIRED=true without AI_API_KEY: every hunt target will fail closed until a review is available.',
      );
    }
    warnings.push(
      'AI reviews are advisory text about stored evidence. They never replace opportunity/rug ranks, never estimate probability of profit and never trade.',
    );
  }
  if (result.data.AI_REQUIRED && !result.data.ENABLE_AI_ANALYSIS) {
    warnings.push(
      'AI_REQUIRED=true but ENABLE_AI_ANALYSIS=false: AI_REQUIRED has no effect.',
    );
  }
  if (result.data.ENABLE_AUTO_ALERTS) {
    if (!result.data.ENABLE_TELEGRAM) {
      warnings.push(
        'ENABLE_AUTO_ALERTS=true but ENABLE_TELEGRAM=false: the alert loop will analyse but cannot send. Set ENABLE_TELEGRAM=true to deliver advisory messages.',
      );
    }
    warnings.push(
      'ENABLE_AUTO_ALERTS=true: the advisory alert loop may run hunt + recommend on a timer. It never trades, signs or reads chat commands; every message stays advisory and scores remain experimental ranks.',
    );
  }
  if (result.data.NODE_ENV === 'production' && !result.data.TELEGRAM_BOT_TOKEN) {
    warnings.push('NODE_ENV=production without TELEGRAM_BOT_TOKEN: alerting is unavailable.');
  }

  return { env: result.data, warnings };
}
