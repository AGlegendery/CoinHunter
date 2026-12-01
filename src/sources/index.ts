import type { AppConfig } from '../config/index.js';
import { CircuitBreaker } from '../core/circuit-breaker.js';
import { ConfigError } from '../core/errors.js';
import { HttpClient } from '../core/http.js';
import type { Logger } from '../core/logger.js';
import { TokenBucketRateLimiter } from '../core/rate-limiter.js';
import { DEXSCREENER_BASE_URL, DexScreenerClient, DexScreenerMarketSource } from './dexscreener.js';
import { PUMPFUN_FRONTEND_BASE_URL, PumpFunClient, PumpFunMarketSource } from './pumpfun.js';
import { RssSocialSource, type RssFeedEndpoint } from './rss.js';
import {
  HELIUS_RPC_SOURCE_ID,
  SOLANA_RPC_SOURCE_ID,
  SolanaChainSource,
  SolanaRpcClient,
} from './solana-rpc.js';
import type { ScannerSources, SocialSource } from './types.js';

/**
 * Builds one HTTP client per upstream. Limits, breaker state and credentials
 * never leak across providers.
 *
 * Rates are deliberately conservative: pump.fun publishes no limit at all, DEX
 * Screener allows 300 req/min for token lookups, and the public Solana RPC
 * allows 100 req/10s per IP (40/10s per method). The buckets below sit well
 * inside those budgets.
 */
export interface ScannerSourcesOptions {
  readonly config: AppConfig;
  readonly logger?: Logger;
  readonly fetchImpl?: typeof fetch;
  /** Skip the Solana RPC adapter entirely (used by `scan --no-chain`). */
  readonly chainEnabled?: boolean;
}

export function createScannerSources(options: ScannerSourcesOptions): ScannerSources {
  const { config } = options;
  const common = {
    timeoutMs: config.env.HTTP_TIMEOUT_MS,
    userAgent: config.env.HTTP_USER_AGENT,
    fetchImpl: options.fetchImpl,
    logger: options.logger,
    // A scan cycle must not stall on a long Retry-After. The cycle-level
    // handler blocks the source instead and tries again next interval.
    retry: { maxRetryAfterMs: 5_000 },
  };

  const pumpfunHttp = new HttpClient({
    ...common,
    source: 'pumpfun-frontend-v3',
    baseUrl: PUMPFUN_FRONTEND_BASE_URL,
    rateLimiter: new TokenBucketRateLimiter({ capacity: 5, refillPerInterval: 2, intervalMs: 1_000 }),
    breaker: new CircuitBreaker({
      source: 'pumpfun-frontend-v3',
      failureThreshold: 5,
      cooldownMs: 60_000,
    }),
  });
  const pumpfunClient = new PumpFunClient({ http: pumpfunHttp });

  const dexHttp = new HttpClient({
    ...common,
    source: 'dexscreener',
    baseUrl: DEXSCREENER_BASE_URL,
    rateLimiter: new TokenBucketRateLimiter({ capacity: 10, refillPerInterval: 5, intervalMs: 1_000 }),
    breaker: new CircuitBreaker({ source: 'dexscreener', failureThreshold: 5, cooldownMs: 60_000 }),
  });
  const dexClient = new DexScreenerClient({ http: dexHttp });

  const heliusKey = config.env.HELIUS_API_KEY;
  const rpcSourceId = heliusKey ? HELIUS_RPC_SOURCE_ID : SOLANA_RPC_SOURCE_ID;
  const rpcUrl = heliusKey
    ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusKey)}`
    : config.env.SOLANA_RPC_URL;
  const rpcHttp = new HttpClient({
    ...common,
    source: rpcSourceId,
    baseUrl: rpcUrl,
    rateLimiter: new TokenBucketRateLimiter({ capacity: 8, refillPerInterval: 8, intervalMs: 1_000 }),
    breaker: new CircuitBreaker({ source: rpcSourceId, failureThreshold: 5, cooldownMs: 60_000 }),
  });

  return {
    discovery: pumpfunClient,
    pumpfun: new PumpFunMarketSource(pumpfunClient),
    dexscreener: new DexScreenerMarketSource(dexClient),
    chain:
      options.chainEnabled === false
        ? null
        : new SolanaChainSource({ client: new SolanaRpcClient({ http: rpcHttp }), id: rpcSourceId }),
  };
}

/**
 * Social/news adapters.
 *
 * Each upstream gets its own HTTP client, rate limiter and circuit breaker.
 * Feeds are public and keyless; nothing here authenticates, impersonates a
 * browser, or reads a protected endpoint. A feed that blocks us is reported as
 * unavailable and its mentions are simply absent.
 */
export interface SocialSourcesOptions {
  readonly config: AppConfig;
  readonly logger?: Logger;
  readonly fetchImpl?: typeof fetch;
  readonly mastodonEnabled?: boolean;
  readonly rssEnabled?: boolean;
  readonly googleNewsEnabled?: boolean;
}

export function createSocialSources(options: SocialSourcesOptions): SocialSource[] {
  const { config } = options;
  const common = {
    timeoutMs: config.env.HTTP_TIMEOUT_MS,
    userAgent: config.env.HTTP_USER_AGENT,
    fetchImpl: options.fetchImpl,
    logger: options.logger,
    retry: { maxRetryAfterMs: 5_000 },
  };
  const maxItemsPerFeed = config.env.SOCIAL_MENTION_LIMIT;
  const sources: SocialSource[] = [];

  const mastodonEnabled = options.mastodonEnabled ?? config.env.ENABLE_MASTODON;
  if (mastodonEnabled && config.env.SOCIAL_MASTODON_TAGS.length > 0) {
    const mastodonHttp = new HttpClient({
      ...common,
      source: 'mastodon-tag-rss',
      baseUrl: 'https://mastodon.social',
      rateLimiter: new TokenBucketRateLimiter({ capacity: 3, refillPerInterval: 1, intervalMs: 2_000 }),
      breaker: new CircuitBreaker({
        source: 'mastodon-tag-rss',
        failureThreshold: 3,
        cooldownMs: 5 * 60_000,
      }),
    });
    const feeds: RssFeedEndpoint[] = config.env.SOCIAL_MASTODON_TAGS.map((tag) => ({
      url: `https://mastodon.social/tags/${encodeURIComponent(tag.toLowerCase())}.rss`,
      label: `#${tag}`,
      http: mastodonHttp,
    }));
    sources.push(
      new RssSocialSource({
        id: 'mastodon-tag-rss',
        label: 'Mastodon tag feeds',
        feeds,
        authorFallback: 'none',
        maxItemsPerFeed,
      }),
    );
  }

  const rssEnabled = options.rssEnabled ?? config.env.ENABLE_RSS;
  if (rssEnabled && config.env.SOCIAL_RSS_FEEDS.length > 0) {
    const feeds: RssFeedEndpoint[] = config.env.SOCIAL_RSS_FEEDS.map((url) => {
      const origin = originOf(url);
      const http = new HttpClient({
        ...common,
        source: 'rss-news',
        baseUrl: origin,
        rateLimiter: new TokenBucketRateLimiter({ capacity: 2, refillPerInterval: 1, intervalMs: 2_000 }),
        breaker: new CircuitBreaker({ source: 'rss-news', failureThreshold: 3, cooldownMs: 5 * 60_000 }),
      });
      return { url, label: hostOf(url), http };
    });
    sources.push(
      new RssSocialSource({
        id: 'rss-news',
        label: 'Crypto news RSS',
        feeds,
        authorFallback: 'feed',
        maxItemsPerFeed,
      }),
    );
  }

  const googleNewsEnabled = options.googleNewsEnabled ?? config.env.ENABLE_GOOGLE_NEWS;
  if (googleNewsEnabled && config.env.SOCIAL_NEWS_QUERIES.length > 0) {
    const newsHttp = new HttpClient({
      ...common,
      source: 'google-news-rss',
      baseUrl: 'https://news.google.com',
      rateLimiter: new TokenBucketRateLimiter({ capacity: 1, refillPerInterval: 1, intervalMs: 5_000 }),
      breaker: new CircuitBreaker({
        source: 'google-news-rss',
        failureThreshold: 3,
        cooldownMs: 10 * 60_000,
      }),
    });
    const feeds: RssFeedEndpoint[] = config.env.SOCIAL_NEWS_QUERIES.map((query) => {
      const url = new URL('https://news.google.com/rss/search');
      url.searchParams.set('q', query);
      url.searchParams.set('hl', 'en-US');
      url.searchParams.set('gl', 'US');
      url.searchParams.set('ceid', 'US:en');
      return { url: url.toString(), label: query, http: newsHttp };
    });
    sources.push(
      new RssSocialSource({
        id: 'google-news-rss',
        label: 'Google News RSS search',
        feeds,
        authorFallback: 'none',
        maxItemsPerFeed,
      }),
    );
  }

  return sources;
}

function originOf(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    throw new ConfigError(`Invalid social feed URL: ${raw}`);
  }
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}
