import { systemClock, type Clock } from './clock.js';
import { CircuitOpenError } from './errors.js';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  readonly source: string;
  /** Consecutive failures before opening. */
  readonly failureThreshold: number;
  /** How long the circuit stays open before allowing a probe. */
  readonly cooldownMs: number;
  /** Probe calls allowed while half-open. */
  readonly halfOpenMaxCalls?: number;
  readonly clock?: Clock;
  readonly onStateChange?: (from: CircuitState, to: CircuitState) => void;
}

/**
 * Fail-safe circuit breaker.
 *
 * When a data source is unhealthy we stop hammering it: the scanner then
 * reports the source as degraded and the analysis layer refuses to emit
 * signals built on it (see monitoring/data-quality).
 */
export class CircuitBreaker {
  private readonly source: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenMaxCalls: number;
  private readonly clock: Clock;
  private readonly onStateChange?: (from: CircuitState, to: CircuitState) => void;

  private currentState: CircuitState = 'closed';
  private failures = 0;
  private openedAtMs = 0;
  private halfOpenCalls = 0;

  constructor(options: CircuitBreakerOptions) {
    if (options.failureThreshold < 1) throw new RangeError('failureThreshold must be >= 1');
    if (options.cooldownMs < 0) throw new RangeError('cooldownMs must be >= 0');
    this.source = options.source;
    this.failureThreshold = options.failureThreshold;
    this.cooldownMs = options.cooldownMs;
    this.halfOpenMaxCalls = options.halfOpenMaxCalls ?? 1;
    this.clock = options.clock ?? systemClock;
    this.onStateChange = options.onStateChange;
  }

  get state(): CircuitState {
    this.refreshState();
    return this.currentState;
  }

  get isOpen(): boolean {
    return this.state === 'open';
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    this.refreshState();

    if (this.currentState === 'open') {
      throw new CircuitOpenError(this.source, this.openedAtMs + this.cooldownMs);
    }
    if (this.currentState === 'half_open') {
      if (this.halfOpenCalls >= this.halfOpenMaxCalls) {
        throw new CircuitOpenError(this.source, this.openedAtMs + this.cooldownMs);
      }
      this.halfOpenCalls += 1;
    }

    try {
      const result = await operation();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }

  private onSuccess(): void {
    this.failures = 0;
    this.halfOpenCalls = 0;
    this.transitionTo('closed');
  }

  private onFailure(): void {
    this.failures += 1;
    if (this.currentState === 'half_open' || this.failures >= this.failureThreshold) {
      this.openedAtMs = this.clock.nowMs();
      this.halfOpenCalls = 0;
      this.transitionTo('open');
    }
  }

  private refreshState(): void {
    if (this.currentState === 'open' && this.clock.nowMs() - this.openedAtMs >= this.cooldownMs) {
      this.halfOpenCalls = 0;
      this.transitionTo('half_open');
    }
  }

  private transitionTo(next: CircuitState): void {
    if (this.currentState === next) return;
    const previous = this.currentState;
    this.currentState = next;
    this.onStateChange?.(previous, next);
  }
}
