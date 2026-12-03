import { describe, expect, it } from 'vitest';
import { ConfigurationError, loadConfig } from '../../src/config/config.js';

describe('loadConfig', () => {
  it('loads valid configuration with typed values', () => {
    expect(
      loadConfig({
        APP_NAME: 'TestDesk',
        NODE_ENV: 'test',
        LOG_LEVEL: 'debug',
        HEARTBEAT_INTERVAL_MS: '100',
        SHUTDOWN_TIMEOUT_MS: '500',
        EXECUTION_MODE: 'PAPER',
      }),
    ).toEqual({
      applicationName: 'TestDesk',
      environment: 'test',
      logLevel: 'debug',
      heartbeatIntervalMs: 100,
      shutdownTimeoutMs: 500,
      executionMode: 'PAPER',
    });
  });

  it('rejects invalid values with a clear error', () => {
    expect(() => loadConfig({ HEARTBEAT_INTERVAL_MS: '0' })).toThrow(ConfigurationError);
    expect(() => loadConfig({ HEARTBEAT_INTERVAL_MS: '0' })).toThrow(
      /Invalid application configuration.*HEARTBEAT_INTERVAL_MS/,
    );
  });

  it('rejects live trading mode', () => {
    expect(() => loadConfig({ EXECUTION_MODE: 'LIVE' })).toThrow(/EXECUTION_MODE/);
  });

  it.each(['HEARTBEAT_INTERVAL_MS', 'SHUTDOWN_TIMEOUT_MS'])(
    'validates timer boundaries for %s',
    (key) => {
      const property =
        key === 'HEARTBEAT_INTERVAL_MS' ? 'heartbeatIntervalMs' : 'shutdownTimeoutMs';
      for (const value of ['1', '2147483647']) {
        expect(loadConfig({ [key]: value })[property]).toBe(Number(value));
      }
      for (const value of [
        '2147483648',
        '0',
        '-1',
        '0.5',
        'word',
        'Infinity',
        '-Infinity',
        'NaN',
      ]) {
        expect(() => loadConfig({ [key]: value })).toThrow(`${key} must be an integer`);
      }
    },
  );
});
