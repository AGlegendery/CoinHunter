import { systemClock, type Clock } from './clock.js';

export interface RateLimiterOptions {
  /** Maximum burst size. */
  readonly capacity: number;
  /** Tokens added per interval. */
  readonly refillPerInterval: number;
  readonly intervalMs: number;
  readonly clock?: Clock;
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Token bucket. One instance per upstream source; never shared between hosts.
 *
 * `acquire()` waits as long as needed, which makes it safe to place directly in
 * front of every outbound request. `tryAcquire()` is for callers that prefer to
 * skip work instead of queueing.
 */
export class TokenBucketRateLimiter {
  private readonly capacity: number;
  private readonly refillPerInterval: number;
  private readonly intervalMs: number;
  private readonly clock: Clock;
  private readonly sleep: (ms: number) => Promise<void>;

  private tokens: number;
  private lastRefillMs: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: RateLimiterOptions) {
    if (options.capacity <= 0) throw new RangeError('capacity must be > 0');
    if (options.refillPerInterval <= 0) throw new RangeError('refillPerInterval must be > 0');
    if (options.intervalMs <= 0) throw new RangeError('intervalMs must be > 0');

    this.capacity = options.capacity;
    this.refillPerInterval = options.refillPerInterval;
    this.intervalMs = options.intervalMs;
    this.clock = options.clock ?? systemClock;
    this.sleep = options.sleep ?? defaultSleep;
    this.tokens = options.capacity;
    this.lastRefillMs = this.clock.nowMs();
  }

  get availableTokens(): number {
    this.refill();
    return this.tokens;
  }

  tryAcquire(count = 1): boolean {
    this.refill();
    if (this.tokens < count) return false;
    this.tokens -= count;
    return true;
  }

  /** Serialised so concurrent callers cannot race past the bucket. */
  async acquire(count = 1): Promise<void> {
    if (count > this.capacity) {
      throw new RangeError(`cannot acquire ${count} tokens from a bucket of ${this.capacity}`);
    }
    const run = this.queue.then(async () => {
      for (;;) {
        this.refill();
        if (this.tokens >= count) {
          this.tokens -= count;
          return;
        }
        const missing = count - this.tokens;
        const waitMs = Math.ceil((missing / this.refillPerInterval) * this.intervalMs);
        await this.sleep(Math.max(1, waitMs));
      }
    });
    // Keep the chain alive even if a caller aborts.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  private refill(): void {
    const now = this.clock.nowMs();
    const elapsed = now - this.lastRefillMs;
    if (elapsed <= 0) return;
    const intervals = elapsed / this.intervalMs;
    const added = intervals * this.refillPerInterval;
    if (added <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + added);
    this.lastRefillMs = now;
  }
}
