import { execFile } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function runChild(source: string, env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', source],
      {
        env: { SystemRoot: process.env.SystemRoot, ...env },
        timeout: 5_000,
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(new Error('Child did not exit normally', { cause: error }));
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      },
    );
  });
}

describe('process lifecycle', () => {
  it('starts without credentials, heartbeats, and cancels the watchdog after shutdown', async () => {
    const result = await runChild(
      `
      const originalWrite = process.stdout.write.bind(process.stdout);
      let requested = false;
      process.stdout.write = (message, ...args) => {
        if (!requested && String(message).includes('Application heartbeat')) {
          requested = true;
          queueMicrotask(() => process.emit('SIGTERM'));
        }
        return originalWrite(message, ...args);
      };
      await import('./src/main.ts');
    `,
      { HEARTBEAT_INTERVAL_MS: '5', SHUTDOWN_TIMEOUT_MS: '20000' },
    );
    expect(result.code).toBe(0);
    for (const message of ['Application running', 'Application heartbeat', 'Application stopped']) {
      expect(result.stdout).toContain(message);
    }
  }, 8_000);

  it('forces exit with an active stalled disposer and coalesces repeated signals', async () => {
    const result = await runChild(`
      import { ApplicationHost } from './src/app/application-host.ts';
      import { loadConfig } from './src/config/config.ts';
      import { createLogger } from './src/infrastructure/logging/logger.ts';
      import { runProcessLifecycle } from './src/infrastructure/process-lifecycle.ts';
      const config = loadConfig({});
      const logger = createLogger(config);
      const host = new ApplicationHost(config, logger, [{
        name: 'stalled',
        async initialize() {},
        dispose() {
          console.log('disposer entered');
          setInterval(() => {}, 100);
          return new Promise(() => {});
        }
      }]);
      let watchdogs = 0;
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (...args) => { console.log('watchdog', ++watchdogs); return schedule(...args); };
      await runProcessLifecycle(host, 50, logger);
      process.emit('SIGTERM');
      process.emit('SIGINT');
      process.emit('SIGTERM');
    `);
    expect(result.code).toBe(1);
    expect(result.stdout.match(/watchdog \d+/g)).toEqual(['watchdog 1']);
    expect(result.stdout.match(/disposer entered/g)).toHaveLength(1);
  }, 8_000);

  it.each([
    ['EXECUTION_MODE', 'LIVE'],
    ['LOG_LEVEL', 'synthetic-credential-startup'],
  ])(
    'rejects invalid %s without echoing submitted values',
    async (key, value) => {
      const result = await runChild("await import('./src/main.ts')", { [key]: value });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(key);
      expect(result.stderr).not.toContain(value);
      expect(result.stdout).toBe('');
    },
    8_000,
  );

  it('omits messages, stacks, causes, aggregate members, and direct credential fields', async () => {
    const result = await runChild(`
      import { createLogger } from './src/infrastructure/logging/logger.ts';
      import { loadConfig } from './src/config/config.ts';
      const logger = createLogger(loadConfig({}));
      const err = new Error('synthetic-credential-message', { cause: new Error('synthetic-credential-cause') });
      err.stack = 'synthetic-credential-stack';
      logger.error({ err }, 'Resource failure');
      logger.error({
        err: new AggregateError([err, new Error('synthetic-credential-cleanup')], 'synthetic-credential-aggregate'),
        token: 'synthetic-credential-token', headers: { authorization: 'synthetic-credential-header' }
      }, 'Cleanup failed');
    `);
    expect(result.code).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('synthetic-credential-');
    expect(result.stdout).toContain('"errorCount":2');
    expect(result.stdout).toContain('[REDACTED]');
    expect(result.stdout).toContain('Resource failure');
  }, 8_000);
});
