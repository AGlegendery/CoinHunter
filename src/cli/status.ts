import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { listUserTables, openDatabase, type Database } from '../database/client.js';
import {
  countAlertDeliveries,
  countDeliveredAlerts,
} from '../database/repositories/alert-deliveries.repository.js';
import { getSettings } from '../database/repositories/settings.repository.js';
import {
  countSocialMentions,
  countSocialTrends,
  listSocialSourceStates,
} from '../database/repositories/social.repository.js';
import { countMarketSnapshots } from '../database/repositories/snapshots.repository.js';
import { countTokens } from '../database/repositories/tokens.repository.js';
import { parseTelegramChatIds } from '../config/env.js';
import { summarizeSources } from '../monitoring/source-registry.js';
import type { CommandResult } from './doctor.js';

export interface StatusOptions {
  readonly config: AppConfig;
  readonly cwd?: string;
  readonly database?: Database;
  readonly dbFileExists?: boolean;
}

/**
 * Machine-readable status. Useful for the future dashboard and for support
 * requests; contains no secrets.
 */
export function runStatus(options: StatusOptions): CommandResult {
  const { config } = options;
  const cwd = options.cwd ?? process.cwd();
  const dbPath = resolve(cwd, config.env.DB_PATH);
  const dbFileExists = options.dbFileExists ?? existsSync(dbPath);

  let database = options.database;
  let openedHere = false;
  if (!database && dbFileExists) {
    database = openDatabase({ path: dbPath });
    openedHere = true;
  }

  const summary: Record<string, unknown> = {
    phase: 10,
    env: config.env.NODE_ENV,
    logLevel: config.env.LOG_LEVEL,
    dbPath: config.env.DB_PATH,
    dbInitialized: database !== undefined,
    thresholds: {
      version: config.thresholds.version,
      experimental: config.thresholds.experimental,
      validated: config.thresholds.validated,
    },
    sources: summarizeSources(),
    providers: {
      // The Helius key overrides SOLANA_RPC_URL in createSources(); report the
      // effective host so operators can see which provider is actually used.
      solanaRpcHost: config.env.HELIUS_API_KEY
        ? 'mainnet.helius-rpc.com'
        : safeHost(config.env.SOLANA_RPC_URL),
      heliusConfigured: Boolean(config.env.HELIUS_API_KEY),
      telegramConfigured: Boolean(config.env.TELEGRAM_BOT_TOKEN),
      aiConfigured: Boolean(config.env.AI_API_KEY),
    },
    ai: {
      enabled: config.env.ENABLE_AI_ANALYSIS,
      required: config.env.AI_REQUIRED,
      provider: config.env.AI_PROVIDER,
      model: config.env.AI_MODEL,
      configured: Boolean(config.env.AI_API_KEY),
      advisoryOnly: true,
    },
    telegram: {
      enabled: config.env.ENABLE_TELEGRAM,
      recipients: parseTelegramChatIds(config.env.TELEGRAM_ALLOWED_CHAT_IDS).ids.length,
      inboundCommands: false,
    },
    alerts: {
      enabled: config.env.ENABLE_AUTO_ALERTS,
      outboundOnly: true,
      inboundCommands: false,
      trading: false,
      intervalMs: config.env.ALERT_INTERVAL_MS,
      topN: config.env.ALERT_TOP_N,
      dedupeWindowMs: config.env.ALERT_DEDUPE_WINDOW_MS,
      deliveries: database ? countAlertDeliveries(database) : null,
      delivered: database ? countDeliveredAlerts(database) : null,
    },
    social: {
      enabled: config.env.ENABLE_SOCIAL,
      xEnabled: false,
      xPolicy: 'disabled (pay-per-use, out of budget)',
      redditEnabled: false,
      mastodonEnabled: config.env.ENABLE_MASTODON,
      rssEnabled: config.env.ENABLE_RSS,
      googleNewsEnabled: config.env.ENABLE_GOOGLE_NEWS,
      windowMinutes: config.env.SOCIAL_WINDOW_MINUTES,
      intervalMs: config.env.SOCIAL_INTERVAL_MS,
      mentionLimit: config.env.SOCIAL_MENTION_LIMIT,
      maxItemAgeMinutes: config.env.SOCIAL_MAX_ITEM_AGE_MINUTES,
      trendTerms: config.env.SOCIAL_TREND_TERMS,
      mentions: database ? countSocialMentions(database) : null,
      trends: database ? countSocialTrends(database) : null,
      sourceStates: database
        ? listSocialSourceStates(database).map((state) => ({
            source: state.source,
            coverageStartMs: state.coverage_start_ms,
            lastPollAtMs: state.last_poll_at_ms,
            lastSuccessAtMs: state.last_success_at_ms,
            consecutiveFailures: state.consecutive_failures,
          }))
        : null,
    },
    scanner: {
      discoveryEnabled: config.env.SCAN_DISCOVERY_ENABLED,
      chainEnabled: config.env.SCAN_CHAIN_ENABLED,
      intervalMs: config.env.SCAN_INTERVAL_MS,
      tokenLimit: config.env.SCAN_TOKEN_LIMIT,
      maxTokenAgeMinutes: config.env.SCAN_MAX_TOKEN_AGE_MINUTES,
      marketSnapshots: database ? countMarketSnapshots(database) : null,
    },
    trading: {
      mode: 'manual-only',
      signing: false,
      automatedOrders: false,
    },
  };

  if (database) {
    const tables = listUserTables(database);
    summary['database'] = {
      tables: tables.length,
      tokens: countTokens(database),
      settings: getSettings(database),
    };
  }

  if (openedHere) database?.driver.close();

  return { exitCode: 0, output: JSON.stringify(summary, null, 2) };
}

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return 'invalid-url';
  }
}
