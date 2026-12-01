/**
 * Injectable clock. All time-dependent logic (freshness, TTL, circuit breaker
 * cooldown, token bucket refill) takes a Clock so tests stay deterministic.
 */

export interface Clock {
  nowMs(): number;
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
};

export interface MutableClock extends Clock {
  set(ms: number): void;
  advance(ms: number): void;
}

export function createFixedClock(startMs: number): MutableClock {
  let current = startMs;
  return {
    nowMs: () => current,
    set: (ms: number) => {
      current = ms;
    },
    advance: (ms: number) => {
      current += ms;
    },
  };
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** UTC midnight for the day containing `ms`. Risk limits reset on this boundary. */
export function startOfUtcDay(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}
