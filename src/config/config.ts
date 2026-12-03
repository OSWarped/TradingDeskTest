import { z } from 'zod';

const timerMilliseconds = z.coerce.number().int().min(1).max(2_147_483_647);

const configSchema = z
  .object({
    APP_NAME: z.string().trim().min(1).default('TradingDeskTest'),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    HEARTBEAT_INTERVAL_MS: timerMilliseconds.default(30_000),
    SHUTDOWN_TIMEOUT_MS: timerMilliseconds.default(10_000),
    EXECUTION_MODE: z.literal('PAPER').default('PAPER'),
  })
  .transform((value) => ({
    applicationName: value.APP_NAME,
    environment: value.NODE_ENV,
    logLevel: value.LOG_LEVEL,
    heartbeatIntervalMs: value.HEARTBEAT_INTERVAL_MS,
    shutdownTimeoutMs: value.SHUTDOWN_TIMEOUT_MS,
    executionMode: value.EXECUTION_MODE,
  }));

export type ApplicationConfig = z.infer<typeof configSchema>;

export class ConfigurationError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigurationError';
  }
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): ApplicationConfig {
  const result = configSchema.safeParse(environment);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const key = issue.path.join('.');
        if (key === 'EXECUTION_MODE') return 'EXECUTION_MODE must be PAPER';
        if (key === 'HEARTBEAT_INTERVAL_MS' || key === 'SHUTDOWN_TIMEOUT_MS') {
          return `${key} must be an integer from 1 to 2147483647 milliseconds`;
        }
        return `${key || 'configuration'} has an invalid value`;
      })
      .join('; ');
    throw new ConfigurationError(`Invalid application configuration: ${details}`, {
      cause: result.error,
    });
  }
  return result.data;
}
