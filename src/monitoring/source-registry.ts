/**
 * Data source registry.
 *
 * This is the single place that answers "where may data come from, and is that
 * source allowed right now?". Everything here was verified on 2026-11-28 and
 * 2026-11-29; see docs/DATA-SOURCES.md for the evidence and for the rules we
 * refuse to break (no anti-bot bypass, no scraping of protected endpoints, no
 * paid API without explicit operator approval).
 */

export type SourceKind = 'discovery' | 'market' | 'social' | 'chain' | 'infra';
export type SourceState = 'active' | 'needs_key' | 'optional' | 'disabled' | 'planned';

export interface SourceDefinition {
  readonly id: string;
  readonly label: string;
  readonly kind: SourceKind;
  readonly state: SourceState;
  readonly requiresKey: boolean;
  readonly costModel: string;
  readonly limits: string;
  readonly verifiedAt: string | null;
  readonly docsUrl: string;
  readonly envKeys: readonly string[];
  readonly notes: string;
}

export const SOURCE_REGISTRY: readonly SourceDefinition[] = [
  {
    id: 'pumpfun-official-api',
    label: 'pump.fun Developer API (official)',
    kind: 'social',
    state: 'needs_key',
    requiresKey: true,
    costModel: 'free for approved organisations',
    limits: '2 req/s, 120 burst, 50,000 req/day per key',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://docs.pump.fun/',
    envKeys: [],
    notes:
      'Read-only social data only (profiles, callouts, leaderboards, public wallet positions). No market/price routes. Access requires an approved application and is not wired to any adapter; the old PUMP_FUN_API_KEY switch was removed because it was never used.',
  },
  {
    id: 'pumpfun-frontend-v3',
    label: 'pump.fun frontend API v3 (undocumented)',
    kind: 'market',
    state: 'optional',
    requiresKey: false,
    costModel: 'free, no key',
    limits: 'not published; treat as low-volume best effort',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://github.com/BankkRoll/pumpfun-apis',
    envKeys: [],
    notes:
      'Optional, replaceable adapter. No stability contract: /coins/latest already returns 404 while /coins, /coins-v3/{mint} and /trades/... responded. On 2026-11-28 the same host answered /sol-price with HTTP 403 to this project\'s honest user agent (it answered a browser user agent during manual review), so it is treated as unavailable rather than impersonated. Never bypass Cloudflare or anti-bot controls; if it blocks us, report the source as unavailable.',
  },
  {
    id: 'pumpportal-ws',
    label: 'PumpPortal realtime websocket',
    kind: 'discovery',
    state: 'active',
    requiresKey: false,
    costModel: 'new-token and migration streams are free; trade streams metered',
    limits: 'one connection, <=200 subscribe messages/s, <=5000 addresses per message',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://pumpportal.fun/data-api/real-time/',
    envKeys: [],
    notes:
      'Primary low-latency discovery path for new tokens and migrations. The free streams need no key; the old PUMPPORTAL_API_KEY switch was removed because it was never used. Metered trade streams require a funded wallet and stay disabled.',
  },
  {
    id: 'dexscreener',
    label: 'DEX Screener API',
    kind: 'market',
    state: 'active',
    requiresKey: false,
    costModel: 'free, no key',
    limits: '300 req/min (pairs/tokens), 60 req/min (profiles/boosts)',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://docs.dexscreener.com/api/reference',
    envKeys: [],
    notes:
      'Indexes pools, so it only covers tokens after migration. It has no new-pairs endpoint and no OHLCV history; pairCreatedAt is filterable locally only.',
  },
  {
    id: 'solana-rpc-public',
    label: 'Solana public RPC',
    kind: 'chain',
    state: 'active',
    requiresKey: false,
    costModel: 'free',
    limits: '100 req/10s per IP, 40 req/10s per method, 40 concurrent connections',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://solana.com/developers/docs/references/clusters',
    envKeys: ['SOLANA_RPC_URL'],
    notes:
      'Default provider for holders, creator wallet history and supply checks. Officially "not intended for production"; every call is rate limited, retried with backoff and guarded by a circuit breaker.',
  },
  {
    id: 'helius-rpc',
    label: 'Helius RPC (optional key)',
    kind: 'chain',
    state: 'needs_key',
    requiresKey: true,
    costModel: 'free tier when the operator creates a key',
    limits: 'per plan; unknown until a key exists',
    verifiedAt: null,
    docsUrl: 'https://helius.dev/',
    envKeys: ['HELIUS_API_KEY'],
    notes: 'Optional provider. When HELIUS_API_KEY is set it overrides SOLANA_RPC_URL; nothing else in the code changes.',
  },
  {
    id: 'x-api',
    label: 'X / Twitter API',
    kind: 'social',
    state: 'disabled',
    requiresKey: true,
    costModel: 'pay-per-use: $0.005 per post read (2026-11-28)',
    limits: 'no free tier for new developers',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://docs.x.com/x-api/getting-started/pricing',
    envKeys: [],
    notes:
      'Disabled by policy: at a 5-10 USD monthly budget this allows roughly 1,000 post reads per month. No adapter and no env switch; social metrics are unvalidated hypotheses and must not become a paid dependency.',
  },
  {
    id: 'reddit-api',
    label: 'Reddit API',
    kind: 'social',
    state: 'disabled',
    requiresKey: true,
    costModel: 'free tier with an approved OAuth client',
    limits: '100 queries/min per OAuth client (documented)',
    verifiedAt: '2026-11-29',
    docsUrl: 'https://www.reddit.com/dev/api/',
    envKeys: [],
    notes:
      'Not usable from this host: public RSS returned 404/429, the OAuth token endpoint returned 401 with placeholder credentials, and oauth.reddit.com returned 403. No adapter and no env switch. An approved OAuth client is required before this can be revisited.',
  },
  {
    id: 'mastodon-tag-rss',
    label: 'Mastodon public tag RSS',
    kind: 'social',
    state: 'active',
    requiresKey: false,
    costModel: 'free, no key',
    limits: 'public tag feed; poll every few minutes',
    verifiedAt: '2026-11-29',
    docsUrl: 'https://docs.joinmastodon.org/',
    envKeys: ['ENABLE_MASTODON', 'SOCIAL_MASTODON_TAGS'],
    notes:
      'Public tag feeds on mastodon.social, e.g. /tags/solana.rss. Posts expose text, author handle, publication time and a stable URL. The feed is generic, so token attribution happens locally by exact mint, unique cashtag/hashtag, or a configured broad term. No sentiment or bot label is provided.',
  },
  {
    id: 'rss-news',
    label: 'Public crypto news RSS',
    kind: 'social',
    state: 'active',
    requiresKey: false,
    costModel: 'free, no key',
    limits: 'per feed; poll every few minutes',
    verifiedAt: '2026-11-29',
    docsUrl: 'https://www.rssboard.org/rss-specification',
    envKeys: ['ENABLE_RSS', 'SOCIAL_RSS_FEEDS'],
    notes:
      'Cointelegraph, Decrypt and CryptoSlate feeds responded on 2026-11-29. Used for broad context and, when an article names a tracked mint or unique symbol, token attribution. Articles are not sentiment-labelled; the sentiment column stays NULL.',
  },
  {
    id: 'google-news-rss',
    label: 'Google News RSS search',
    kind: 'social',
    state: 'optional',
    requiresKey: false,
    costModel: 'free, no key; personal, non-commercial use',
    limits: 'opt-in; low poll rate',
    verifiedAt: '2026-11-29',
    docsUrl: 'https://news.google.com/rss',
    envKeys: ['ENABLE_GOOGLE_NEWS', 'SOCIAL_NEWS_QUERIES'],
    notes:
      'Search RSS with redirect links. Opt-in because the feed is published for personal, non-commercial use and its terms are stricter than a normal publisher feed. Results are relevance-sorted and can be old; the max-item-age filter drops stale items.',
  },
  {
    id: 'telegram-public-channels',
    label: 'Telegram public channels (read)',
    kind: 'social',
    state: 'disabled',
    requiresKey: false,
    costModel: 'no official read API',
    limits: 'n/a',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://core.telegram.org/bots/api',
    envKeys: [],
    notes:
      'No official API exists for reading arbitrary public channels. Reported as unavailable; the Bot API is used only to send alerts to the operator in a later phase.',
  },
  {
    id: 'ollama-local',
    label: 'Local LLM (Ollama) for explanations',
    kind: 'infra',
    state: 'planned',
    requiresKey: false,
    costModel: 'free, local compute',
    limits: 'depends on the host machine',
    verifiedAt: null,
    docsUrl: 'https://ollama.com/',
    envKeys: [],
    notes:
      'Optional explanation layer only. Deterministic code owns every number; the model may never invent a metric or override a hard block.',
  },
  {
    id: 'sqlite',
    label: 'SQLite (node:sqlite)',
    kind: 'infra',
    state: 'active',
    requiresKey: false,
    costModel: 'free, embedded',
    limits: 'single writer',
    verifiedAt: '2026-11-28',
    docsUrl: 'https://nodejs.org/api/sqlite.html',
    envKeys: ['DB_PATH'],
    notes: 'Storage for Phase 1. Access goes through SqlDriver so better-sqlite3 remains a drop-in option.',
  },
];

export function getSource(id: string): SourceDefinition | undefined {
  return SOURCE_REGISTRY.find((source) => source.id === id);
}

export interface SourceSummary {
  readonly active: readonly string[];
  readonly needsKey: readonly string[];
  readonly optional: readonly string[];
  readonly disabled: readonly string[];
  readonly planned: readonly string[];
}

export function summarizeSources(): SourceSummary {
  const byState = (state: SourceState): string[] =>
    SOURCE_REGISTRY.filter((source) => source.state === state).map((source) => source.id);
  return {
    active: byState('active'),
    needsKey: byState('needs_key'),
    optional: byState('optional'),
    disabled: byState('disabled'),
    planned: byState('planned'),
  };
}

/** Sources a scanner may use without an operator key. */
export function keylessUsableSources(): string[] {
  return SOURCE_REGISTRY.filter((source) => source.state === 'active' && !source.requiresKey).map(
    (source) => source.id,
  );
}
