import { parseTelegramChatIds } from '../config/env.js';
import type { AppConfig } from '../config/index.js';
import { listUserTables, getAppliedMigrationVersions, type Database } from '../database/client.js';
import { summarizeSources } from './source-registry.js';

/**
 * Local (offline) health checks.
 *
 * Nothing here touches the network: `doctor` must be usable on a machine with
 * no connectivity. Live source checks live in monitoring/probe.ts and are
 * opt-in.
 */

export const EXPECTED_USER_TABLES = [
  'ai_analyses',
  'ai_reviews',
  'alert_deliveries',
  'creator_launches',
  'creators',
  'curve_snapshots',
  'feature_vectors',
  'market_snapshots',
  'paper_trades',
  'pool_snapshots',
  'score_configs',
  'signals',
  'social_mentions',
  'social_source_state',
  'social_trends',
  'system_logs',
  'tokens',
  'trade_events',
  'trades',
  'user_settings',
  'wallet_links',
  'wallet_participants',
  'watchlist',
] as const;

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface HealthCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface HealthReport {
  readonly ok: boolean;
  readonly checks: readonly HealthCheck[];
  readonly warnings: readonly string[];
}

export interface CollectHealthOptions {
  readonly config: AppConfig;
  readonly database?: Database;
  readonly dbFileExists: boolean;
  readonly expectedTables?: readonly string[];
}

export function collectHealth(options: CollectHealthOptions): HealthReport {
  const { config, database, dbFileExists } = options;
  const expected = options.expectedTables ?? EXPECTED_USER_TABLES;
  const checks: HealthCheck[] = [];
  const warnings: string[] = [...config.warnings];

  checks.push({
    id: 'config',
    status: 'ok',
    detail: `env parsed; db=${config.env.DB_PATH}; log=${config.env.LOG_LEVEL}`,
  });

  const thresholds = config.thresholds;
  checks.push({
    id: 'thresholds',
    status: thresholds.validated ? 'ok' : 'warn',
    detail: `version=${thresholds.version} experimental=${thresholds.experimental} validated=${thresholds.validated}`,
  });
  if (!thresholds.validated) {
    warnings.push(
      `Thresholds ${thresholds.version} are experimental and unvalidated. Scores are research ranks only; do not treat them as validated or as probabilities of profit.`,
    );
  }

  checks.push({
    id: 'wallet-secrets',
    status: 'ok',
    detail: 'no wallet secret variables present (private keys / seed phrases are rejected at startup)',
  });

  if (!dbFileExists) {
    checks.push({
      id: 'database',
      status: 'warn',
      detail: `${config.env.DB_PATH} does not exist yet - run: npm run db:migrate`,
    });
  } else if (!database) {
    checks.push({ id: 'database', status: 'fail', detail: `${config.env.DB_PATH} exists but could not be opened` });
  } else {
    const tables = listUserTables(database);
    const missing = expected.filter((name) => !tables.includes(name));
    const extra = tables.filter((name) => !expected.includes(name));

    if (missing.length > 0) {
      checks.push({
        id: 'database',
        status: 'fail',
        detail: `${tables.length} tables, missing: ${missing.join(', ')}`,
      });
    } else if (extra.length > 0) {
      checks.push({
        id: 'database',
        status: 'warn',
        detail: `${tables.length} tables, unexpected extra tables: ${extra.join(', ')}`,
      });
    } else {
      checks.push({ id: 'database', status: 'ok', detail: `${tables.length} application tables` });
    }

    const versions = getAppliedMigrationVersions(database);
    checks.push({
      id: 'migrations',
      status: versions.length > 0 ? 'ok' : 'fail',
      detail: versions.length > 0 ? versions.join(', ') : 'no migrations applied',
    });
  }

  const sources = summarizeSources();
  checks.push({
    id: 'sources',
    status: 'ok',
    detail:
      `${sources.active.length} active, ${sources.needsKey.length} needs-key, ` +
      `${sources.optional.length} optional, ${sources.disabled.length} disabled, ${sources.planned.length} planned`,
  });

  const socialSources = [
    config.env.ENABLE_MASTODON ? 'mastodon' : null,
    config.env.ENABLE_RSS ? 'rss' : null,
    config.env.ENABLE_GOOGLE_NEWS ? 'google-news' : null,
  ].filter((value): value is string => value !== null);
  checks.push({
    id: 'social',
    status: 'ok',
    detail: config.env.ENABLE_SOCIAL
      ? `enabled; sources=${socialSources.length > 0 ? socialSources.join(',') : 'none'}; ` +
        `window=${config.env.SOCIAL_WINDOW_MINUTES}min; sentiment/bot=null`
      : 'disabled (set ENABLE_SOCIAL=true to poll public feeds)',
  });

  const telegramRecipients = parseTelegramChatIds(config.env.TELEGRAM_ALLOWED_CHAT_IDS).ids.length;
  checks.push({
    id: 'telegram',
    status:
      config.env.ENABLE_TELEGRAM && (!config.env.TELEGRAM_BOT_TOKEN || telegramRecipients === 0)
        ? 'warn'
        : 'ok',
    detail: config.env.ENABLE_TELEGRAM
      ? `enabled; recipients=${telegramRecipients}; token=${config.env.TELEGRAM_BOT_TOKEN ? 'set' : 'missing'}; outbound-only`
      : 'disabled (set ENABLE_TELEGRAM=true to send advisory reports)',
  });

  checks.push({
    id: 'alerts',
    status: 'ok',
    detail: config.env.ENABLE_AUTO_ALERTS
      ? `enabled; interval=${config.env.ALERT_INTERVAL_MS}ms; top=${config.env.ALERT_TOP_N}; outbound-only; no trading`
      : 'disabled (set ENABLE_AUTO_ALERTS=true for the opt-in advisory loop)',
  });

  checks.push({
    id: 'ai',
    status:
      config.env.ENABLE_AI_ANALYSIS && !config.env.AI_API_KEY
        ? 'warn'
        : 'ok',
    detail: config.env.ENABLE_AI_ANALYSIS
      ? `enabled; provider=${config.env.AI_PROVIDER}; model=${config.env.AI_MODEL}; ` +
        `key=${config.env.AI_API_KEY ? 'set' : 'missing'}; ` +
        `required=${config.env.AI_REQUIRED}; advisory-only`
      : 'disabled (set ENABLE_AI_ANALYSIS=true for optional hunt reviews)',
  });

  checks.push({
    id: 'trading',
    status: 'ok',
    detail: 'manual-only: no signing, no private keys, no automated orders',
  });

  return {
    ok: checks.every((check) => check.status !== 'fail'),
    checks,
    warnings,
  };
}
