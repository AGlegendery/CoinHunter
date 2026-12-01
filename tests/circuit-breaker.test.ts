import { describe, expect, it } from 'vitest';
import { createFixedClock } from '../src/core/clock.js';
import { CircuitBreaker } from '../src/core/circuit-breaker.js';
import { CircuitOpenError } from '../src/core/errors.js';

const fail = async (): Promise<never> => {
  throw new Error('upstream down');
};
const succeed = async (): Promise<string> => 'ok';

describe('CircuitBreaker', () => {
  it('opens after the failure threshold and rejects calls', async () => {
    const clock = createFixedClock(0);
    const breaker = new CircuitBreaker({ source: 'test', failureThreshold: 2, cooldownMs: 1_000, clock });

    await expect(breaker.execute(fail)).rejects.toThrow('upstream down');
    expect(breaker.state).toBe('closed');

    await expect(breaker.execute(fail)).rejects.toThrow('upstream down');
    expect(breaker.state).toBe('open');

    await expect(breaker.execute(succeed)).rejects.toBeInstanceOf(CircuitOpenError);
  });

  it('moves to half-open after the cooldown and closes on success', async () => {
    const clock = createFixedClock(0);
    const transitions: string[] = [];
    const breaker = new CircuitBreaker({
      source: 'test',
      failureThreshold: 1,
      cooldownMs: 1_000,
      clock,
      onStateChange: (from, to) => transitions.push(`${from}->${to}`),
    });

    await expect(breaker.execute(fail)).rejects.toThrow();
    expect(breaker.state).toBe('open');

    clock.advance(1_000);
    expect(breaker.state).toBe('half_open');

    await expect(breaker.execute(succeed)).resolves.toBe('ok');
    expect(breaker.state).toBe('closed');
    expect(transitions).toEqual(['closed->open', 'open->half_open', 'half_open->closed']);
  });

  it('re-opens when the half-open probe fails', async () => {
    const clock = createFixedClock(0);
    const breaker = new CircuitBreaker({ source: 'test', failureThreshold: 1, cooldownMs: 500, clock });

    await expect(breaker.execute(fail)).rejects.toThrow();
    clock.advance(500);
    expect(breaker.state).toBe('half_open');

    await expect(breaker.execute(fail)).rejects.toThrow();
    expect(breaker.state).toBe('open');
  });

  it('limits concurrent half-open probes', async () => {
    const clock = createFixedClock(0);
    const breaker = new CircuitBreaker({
      source: 'test',
      failureThreshold: 1,
      cooldownMs: 100,
      halfOpenMaxCalls: 1,
      clock,
    });
    await expect(breaker.execute(fail)).rejects.toThrow();
    clock.advance(100);

    let release: (value: string) => void = () => undefined;
    const pending = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    await expect(breaker.execute(succeed)).rejects.toBeInstanceOf(CircuitOpenError);
    release('done');
    await expect(pending).resolves.toBe('done');
  });
});
