import { isAppError, isRetryableError, RateLimitError } from './errors.js';

export interface RetryOptions {
  /** Total attempts including the first one. Must be >= 1. */
  readonly attempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** 0..1 random jitter applied to each delay. */
  readonly jitterRatio?: number;
  /**
   * Upper bound for a server-provided `Retry-After`. A longer request is
   * surfaced as an error instead of stalling the caller, which matters for
   * scan cycles that must finish inside their interval.
   */
  readonly maxRetryAfterMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly shouldRetry?: (error: unknown) => boolean;
  readonly onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function computeBackoffDelayMs(
  attempt: number,
  options: Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs' | 'jitterRatio' | 'random'>,
): number {
  const base = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const jitterRatio = options.jitterRatio ?? 0;
  if (jitterRatio <= 0) return base;
  const random = options.random ?? Math.random;
  const jitter = base * jitterRatio * (random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

/**
 * Exponential backoff with optional jitter.
 *
 * A RateLimitError carrying `retryAfterMs` always wins over the computed delay,
 * so we honour the upstream server instead of guessing.
 */
export async function withRetry<T>(operation: () => Promise<T>, options: RetryOptions): Promise<T> {
  if (options.attempts < 1) throw new RangeError('attempts must be >= 1');
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry = options.shouldRetry ?? isRetryableError;

  let lastError: unknown;
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= options.attempts || !shouldRetry(error)) throw error;

      const retryAfterMs = isAppError(error) && error instanceof RateLimitError ? error.retryAfterMs : undefined;
      const maxRetryAfterMs = options.maxRetryAfterMs ?? Number.POSITIVE_INFINITY;
      if (retryAfterMs !== undefined && retryAfterMs > maxRetryAfterMs) throw error;
      const delayMs =
        retryAfterMs !== undefined && retryAfterMs >= 0
          ? retryAfterMs
          : computeBackoffDelayMs(attempt, options);

      options.onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
  throw lastError;
}
