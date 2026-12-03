import pino, { type Logger, type LoggerOptions } from 'pino';
import type { ApplicationConfig } from '../../config/config.js';

export type ApplicationLogger = Pick<Logger, 'debug' | 'info' | 'warn' | 'error' | 'fatal'>;

function summarizeError(value: unknown): { kind: string; errorCount?: number } {
  if (value instanceof AggregateError) {
    return {
      kind: 'AggregateError',
      errorCount: Array.isArray(value.errors) ? value.errors.length : 0,
    };
  }
  return { kind: value instanceof Error ? 'Error' : 'UnknownFailure' };
}

export function createLogger(config: ApplicationConfig): Logger {
  const options: LoggerOptions = {
    name: config.applicationName,
    level: config.logLevel,
    base: { application: config.applicationName, environment: config.environment },
    serializers: { err: summarizeError, error: summarizeError },
    redact: {
      paths: [
        'password',
        'token',
        'apiKey',
        'authorization',
        'headers.authorization',
        'headers["apca-api-key-id"]',
        'headers["apca-api-secret-key"]',
        'headers["APCA-API-KEY-ID"]',
        'headers["APCA-API-SECRET-KEY"]',
      ],
      censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return pino(options);
}
