/**
 * Typed error taxonomy.
 *
 * Every failure that crosses a module boundary is an AppError so callers can
 * decide between retry, fail-safe (no signal) and hard abort without parsing
 * free-form messages.
 */

export type ErrorCode =
  | 'CONFIG_INVALID'
  | 'SECRET_KEY_REJECTED'
  | 'THRESHOLDS_NOT_VALIDATED'
  | 'DB_ERROR'
  | 'MIGRATION_FAILED'
  | 'DATA_SOURCE_ERROR'
  | 'RATE_LIMITED'
  | 'CIRCUIT_OPEN'
  | 'TIMEOUT'
  | 'DATA_QUALITY_BLOCKED'
  | 'NOT_IMPLEMENTED'
  | 'UNKNOWN';

export interface AppErrorOptions {
  readonly retryable?: boolean;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
  }
}

export class ConfigError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('CONFIG_INVALID', message, { details });
    this.name = 'ConfigError';
  }
}

export class SecretKeyRejectedError extends AppError {
  constructor(variableName: string) {
    super(
      'SECRET_KEY_REJECTED',
      `Refusing to start: environment variable "${variableName}" looks like a wallet secret. ` +
        'Pump AI Hunter never accepts private keys, seed phrases or keypairs.',
      { details: { variableName } },
    );
    this.name = 'SecretKeyRejectedError';
  }
}

export class ThresholdsNotValidatedError extends AppError {
  constructor(version: string) {
    super(
      'THRESHOLDS_NOT_VALIDATED',
      `Score configuration "${version}" is experimental/unvalidated and cannot be activated for production use.`,
      { details: { version } },
    );
    this.name = 'ThresholdsNotValidatedError';
  }
}

export class DataSourceError extends AppError {
  readonly status?: number;

  constructor(
    message: string,
    options: AppErrorOptions & { status?: number; source?: string } = {},
  ) {
    super('DATA_SOURCE_ERROR', message, options);
    this.name = 'DataSourceError';
    this.status = options.status;
  }
}

export class RateLimitError extends AppError {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number, details?: Record<string, unknown>) {
    super('RATE_LIMITED', message, { retryable: true, details });
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitOpenError extends AppError {
  readonly reopenAtMs: number;

  constructor(source: string, reopenAtMs: number) {
    super('CIRCUIT_OPEN', `Circuit breaker is open for "${source}" until ${new Date(reopenAtMs).toISOString()}`, {
      retryable: false,
      details: { source, reopenAtMs },
    });
    this.name = 'CircuitOpenError';
    this.reopenAtMs = reopenAtMs;
  }
}

export class TimeoutError extends AppError {
  constructor(message: string, timeoutMs: number) {
    super('TIMEOUT', message, { retryable: true, details: { timeoutMs } });
    this.name = 'TimeoutError';
  }
}

export class DataQualityError extends AppError {
  constructor(message: string, reasons: readonly string[]) {
    super('DATA_QUALITY_BLOCKED', `${message} (${reasons.join(', ')})`, { details: { reasons } });
    this.name = 'DataQualityError';
  }
}

export class NotImplementedError extends AppError {
  constructor(feature: string, phase: string) {
    super('NOT_IMPLEMENTED', `${feature} is not implemented yet (planned for ${phase}).`, {
      details: { feature, phase },
    });
    this.name = 'NotImplementedError';
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/**
 * Retry policy: only explicit retryable AppErrors, timeouts and network-level
 * TypeErrors (fetch throws TypeError on DNS/connection failures) are retried.
 * Anything else is a programming/contract error and must surface immediately.
 */
export function isRetryableError(error: unknown): boolean {
  if (isAppError(error)) {
    if (error.code === 'RATE_LIMITED' || error.code === 'TIMEOUT' || error.code === 'CIRCUIT_OPEN') {
      return true;
    }
    return error.retryable;
  }
  return error instanceof TypeError;
}

export function describeError(error: unknown): string {
  if (isAppError(error)) return `${error.code}: ${error.message}`;
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
