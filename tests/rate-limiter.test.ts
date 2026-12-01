import { describe, expect, it } from 'vitest';
import { createFixedClock } from '../src/core/clock.js';
import { TokenBucketRateLimiter } from '../src/core/rate-limiter.js';

function createLimiter(capacity = 2, refillPerInterval = 1, intervalMs = 1_000) {
  const clock = createFixedClock(0);
  const sleeps: number[] = [];
  const limiter = new TokenBucketRateLimiter({
    capacity,
    refillPerInterval,
    intervalMs,
    clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advance(ms);
    },
  });
  return { limiter, clock, sleeps };
}

describe('TokenBucketRateLimiter', () => {
  it('allows a burst up to capacity and then refuses', () => {
    const { limiter } = createLimiter(2);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
  });

  it('refills over time', () => {
    const { limiter, clock } = createLimiter(2, 1, 1_000);
    limiter.tryAcquire();
    limiter.tryAcquire();
    clock.advance(1_000);
    expect(limiter.tryAcquire()).toBe(true);
  });

  it('never refills above capacity', () => {
    const { limiter, clock } = createLimiter(2, 10, 1_000);
    clock.advance(60_000);
    expect(limiter.availableTokens).toBe(2);
  });

  it('acquire waits for a refill instead of failing', async () => {
    const { limiter, sleeps } = createLimiter(1, 1, 1_000);
    limiter.tryAcquire();
    await limiter.acquire();
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThan(0);
  });

  it('serialises concurrent acquire calls', async () => {
    const { limiter, sleeps } = createLimiter(1, 1, 1_000);
    limiter.tryAcquire();
    await Promise.all([limiter.acquire(), limiter.acquire()]);
    expect(sleeps.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects acquiring more than the bucket capacity', async () => {
    const { limiter } = createLimiter(2);
    await expect(limiter.acquire(3)).rejects.toThrow(/cannot acquire 3 tokens/);
  });

  it('validates constructor arguments', () => {
    expect(() => new TokenBucketRateLimiter({ capacity: 0, refillPerInterval: 1, intervalMs: 1 })).toThrow();
    expect(() => new TokenBucketRateLimiter({ capacity: 1, refillPerInterval: 0, intervalMs: 1 })).toThrow();
    expect(() => new TokenBucketRateLimiter({ capacity: 1, refillPerInterval: 1, intervalMs: 0 })).toThrow();
  });
});
