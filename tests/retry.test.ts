import { describe, expect, it } from 'vitest';
import { computeBackoffDelayMs, withRetry } from '../src/core/retry.js';
import { AppError, DataSourceError, RateLimitError } from '../src/core/errors.js';

describe('withRetry', () => {
  it('retries retryable errors with exponential backoff and then succeeds', async () => {
    const delays: number[] = [];
    let attempts = 0;

    const result = await withRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new DataSourceError('upstream 503', { retryable: true });
        return 'ok';
      },
      {
        attempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 1_000,
        jitterRatio: 0,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it('honours retryAfterMs from a rate limit instead of the computed delay', async () => {
    const delays: number[] = [];
    let attempts = 0;

    await withRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new RateLimitError('slow down', 5_000);
        return 'ok';
      },
      {
        attempts: 2,
        baseDelayMs: 10,
        maxDelayMs: 20,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    expect(delays).toEqual([5_000]);
  });

  it('fails fast when the server asks to wait longer than the cap', async () => {
    const delays: number[] = [];
    let attempts = 0;

    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw new RateLimitError('slow down', 30_000);
        },
        {
          attempts: 3,
          baseDelayMs: 10,
          maxDelayMs: 20,
          maxRetryAfterMs: 5_000,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
      ),
    ).rejects.toBeInstanceOf(RateLimitError);

    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
  });

  it('does not retry non-retryable errors', async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw new AppError('CONFIG_INVALID', 'bad config');
        },
        { attempts: 5, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => undefined },
      ),
    ).rejects.toThrow('bad config');
    expect(attempts).toBe(1);
  });

  it('stops after the configured number of attempts', async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw new DataSourceError('always down', { retryable: true });
        },
        { attempts: 3, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => undefined },
      ),
    ).rejects.toThrow('always down');
    expect(attempts).toBe(3);
  });

  it('rejects an invalid attempt count', async () => {
    await expect(withRetry(async () => 'x', { attempts: 0, baseDelayMs: 1, maxDelayMs: 1 })).rejects.toThrow(
      /attempts must be >= 1/,
    );
  });
});

describe('computeBackoffDelayMs', () => {
  it('doubles per attempt and respects the ceiling', () => {
    expect(computeBackoffDelayMs(1, { baseDelayMs: 100, maxDelayMs: 10_000, jitterRatio: 0 })).toBe(100);
    expect(computeBackoffDelayMs(2, { baseDelayMs: 100, maxDelayMs: 10_000, jitterRatio: 0 })).toBe(200);
    expect(computeBackoffDelayMs(10, { baseDelayMs: 100, maxDelayMs: 10_000, jitterRatio: 0 })).toBe(10_000);
  });

  it('applies deterministic jitter bounds', () => {
    expect(
      computeBackoffDelayMs(2, { baseDelayMs: 100, maxDelayMs: 10_000, jitterRatio: 0.5, random: () => 0 }),
    ).toBe(100);
    expect(
      computeBackoffDelayMs(2, { baseDelayMs: 100, maxDelayMs: 10_000, jitterRatio: 0.5, random: () => 1 }),
    ).toBe(300);
  });
});
