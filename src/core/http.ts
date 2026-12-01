import { systemClock, type Clock } from './clock.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { DataSourceError, TimeoutError, RateLimitError } from './errors.js';
import type { Logger } from './logger.js';
import { redactUrl } from './redact.js';
import { withRetry, type RetryOptions } from './retry.js';

export type QueryValue = string | number | boolean | undefined | null;

export interface HttpClientOptions {
  readonly source: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  /** Hard cap on response body size; protects memory against unexpected payloads. */
  readonly maxResponseBytes?: number;
  readonly userAgent: string;
  readonly defaultHeaders?: Record<string, string>;
  readonly rateLimiter?: { acquire(count?: number): Promise<void> };
  readonly breaker?: CircuitBreaker;
  readonly retry?: Partial<RetryOptions>;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: Logger;
  readonly clock?: Clock;
}

export interface RequestOptions {
  readonly query?: Record<string, QueryValue>;
  readonly headers?: Record<string, string>;
}

export interface JsonResponse<T> {
  readonly data: T;
  readonly status: number;
  readonly fetchedAtMs: number;
  readonly url: string;
}

/** Raw text response, used for RSS/Atom feeds. */
export interface TextResponse {
  readonly text: string;
  readonly status: number;
  readonly fetchedAtMs: number;
  readonly url: string;
}

const JSON_ACCEPT = 'application/json';
const FEED_ACCEPT = 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/plain;q=0.8, */*;q=0.1';
const DEFAULT_MAX_BYTES = 2_000_000;
const DEFAULT_RETRY: RetryOptions = {
  attempts: 3,
  baseDelayMs: 400,
  maxDelayMs: 8_000,
  jitterRatio: 0.2,
};

/**
 * Thin, source-agnostic HTTP client.
 *
 * Every outbound call is rate limited, retried with backoff, wrapped in a
 * circuit breaker and size-capped. Callers create one client per data source so
 * limits and breaker state never leak across providers.
 *
 * Deliberate non-goals: no browser impersonation, no proxy rotation, no header
 * spoofing. If a source blocks us we report it as unavailable.
 */
export class HttpClient {
  private readonly options: HttpClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly breaker?: CircuitBreaker;

  constructor(options: HttpClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.clock = options.clock ?? systemClock;
    this.breaker = options.breaker;
  }

  async getJson<T>(path: string, request: RequestOptions = {}): Promise<JsonResponse<T>> {
    const url = this.buildUrl(path, request.query);
    const run = async (): Promise<JsonResponse<T>> =>
      this.toJson<T>(
        await withRetry(
          () => this.requestOnce(url, request.headers, { method: 'GET', accept: JSON_ACCEPT }),
          { ...DEFAULT_RETRY, ...this.options.retry },
        ),
      );

    if (this.breaker) return this.breaker.execute(run);
    return run();
  }

  /**
   * Raw text GET for RSS/Atom feeds. Same rate limit, retry, breaker and size
   * cap as `getJson`; parsing is the caller's responsibility.
   */
  async getText(path: string, request: RequestOptions = {}): Promise<TextResponse> {
    const url = this.buildUrl(path, request.query);
    const run = async (): Promise<TextResponse> =>
      withRetry(
        () => this.requestOnce(url, request.headers, { method: 'GET', accept: FEED_ACCEPT }),
        { ...DEFAULT_RETRY, ...this.options.retry },
      );

    if (this.breaker) return this.breaker.execute(run);
    return run();
  }

  /**
   * JSON POST for read-only JSON-RPC (Solana). It is not a write client: every
   * method called through it must be a read.
   */
  async postJson<T>(path: string, body: unknown, request: RequestOptions = {}): Promise<JsonResponse<T>> {
    const url = this.buildUrl(path, request.query);
    const run = async (): Promise<JsonResponse<T>> =>
      this.toJson<T>(
        await withRetry(
          () =>
            this.requestOnce(url, request.headers, {
              method: 'POST',
              body: JSON.stringify(body),
              accept: JSON_ACCEPT,
            }),
          { ...DEFAULT_RETRY, ...this.options.retry },
        ),
      );

    if (this.breaker) return this.breaker.execute(run);
    return run();
  }

  buildUrl(path: string, query?: Record<string, QueryValue>): string {
    // An absolute http(s) URL is a destination, not a path to append to the
    // base. Social feed endpoints are absolute; joining them produced URLs like
    // https://host/https://host/feed and every feed returned 404.
    const absolute = /^https?:\/\//i.test(path.trim());
    // Parse the base as a URL: a keyed RPC base can contain a query string
    // (e.g. ?api-key=...). Appending '/' to the raw string would corrupt the
    // query value and make a valid key invalid.
    const url = absolute ? new URL(path.trim()) : new URL(this.options.baseUrl);
    if (!absolute) {
      const relative = path.startsWith('/') ? path.slice(1) : path;
      if (relative.length > 0) {
        url.pathname = `${url.pathname.replace(/\/+$/, '')}/${relative}`;
      }
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private toJson<T>(response: TextResponse): JsonResponse<T> {
    let data: T;
    try {
      data = JSON.parse(response.text) as T;
    } catch (error) {
      throw new DataSourceError(`${this.options.source} returned invalid JSON (${response.url})`, {
        status: response.status,
        source: this.options.source,
        cause: error,
      });
    }
    return {
      data,
      status: response.status,
      fetchedAtMs: response.fetchedAtMs,
      url: response.url,
    };
  }

  private async requestOnce(
    url: string,
    headers?: Record<string, string>,
    init: { readonly method: 'GET' | 'POST'; readonly body?: string; readonly accept?: string } = {
      method: 'GET',
    },
  ): Promise<TextResponse> {
    const { source, timeoutMs, userAgent, defaultHeaders, rateLimiter, maxResponseBytes } = this.options;
    await rateLimiter?.acquire();

    const safeUrl = redactUrl(url);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method,
        redirect: 'follow',
        headers: {
          accept: init.accept ?? JSON_ACCEPT,
          'user-agent': userAgent,
          ...defaultHeaders,
          ...(init.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw new TimeoutError(`Request to ${source} timed out after ${timeoutMs}ms (${safeUrl})`, timeoutMs);
      }
      throw new DataSourceError(`Network failure calling ${source} (${safeUrl})`, {
        retryable: true,
        source,
        cause: error,
      });
    }

    if (response.status === 429) {
      throw new RateLimitError(
        `${source} rate limited the request (${safeUrl})`,
        parseRetryAfterMs(response.headers.get('retry-after')),
        { source },
      );
    }
    if (!response.ok) {
      throw new DataSourceError(`${source} responded with HTTP ${response.status} (${safeUrl})`, {
        retryable: response.status >= 500,
        status: response.status,
        source,
      });
    }

    const limit = maxResponseBytes ?? DEFAULT_MAX_BYTES;
    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > limit) {
      throw new DataSourceError(`${source} response exceeds ${limit} bytes (${safeUrl})`, {
        status: response.status,
        source,
        details: { declaredLength, limit },
      });
    }

    const text = await response.text();
    if (text.length > limit) {
      throw new DataSourceError(`${source} response exceeds ${limit} bytes (${safeUrl})`, {
        status: response.status,
        source,
        details: { actualLength: text.length, limit },
      });
    }

    const fetchedAtMs = this.clock.nowMs();
    this.options.logger?.debug({ source, status: response.status, url: safeUrl, fetchedAtMs }, 'http.request.ok');
    return { text, status: response.status, fetchedAtMs, url: safeUrl };
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError' || error.name === 'DOMException')
  );
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return undefined;
}
