import pino from 'pino';
import type { DestinationStream, Logger as PinoLogger } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

export type Logger = PinoLogger;

export interface LoggerOptions {
  readonly level: LogLevel;
  /** JSON to stderr by default; tests can inject a sink. */
  readonly destination?: DestinationStream;
  readonly service?: string;
}

const REDACT_PATHS = [
  'req.headers.authorization',
  'headers.authorization',
  'authorization',
  'apiKey',
  'api_key',
  '*.apiKey',
  '*.api_key',
  '*.token',
  '*.secret',
  '*.privateKey',
  '*.seedPhrase',
  'env.*KEY',
  'env.*TOKEN',
];

export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level,
      base: { service: options.service ?? 'pump-ai-hunter' },
      redact: { paths: REDACT_PATHS, censor: '***' },
      timestamp: pino.stdTimeFunctions.epochTime,
    },
    options.destination ?? pino.destination({ dest: 2, sync: true }),
  );
}

export function createSilentLogger(): Logger {
  return pino({ level: 'silent' });
}

export interface LogSink {
  write(chunk: string): void;
}

export function createMemoryLogger(level: LogLevel = 'info'): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const sink: LogSink = { write: (chunk: string) => lines.push(chunk) };
  const logger = pino(
    { level, base: { service: 'pump-ai-hunter' }, redact: { paths: REDACT_PATHS, censor: '***' } },
    sink as unknown as DestinationStream,
  );
  return { logger, lines };
}
