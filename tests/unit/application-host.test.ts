import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationHost, type ApplicationResource } from '../../src/app/application-host.js';
import type { ApplicationConfig } from '../../src/config/config.js';
import { LifecycleError } from '../../src/core/errors/lifecycle-error.js';
import type { ApplicationLogger } from '../../src/infrastructure/logging/logger.js';

const config: ApplicationConfig = {
  applicationName: 'test',
  environment: 'test',
  logLevel: 'silent',
  heartbeatIntervalMs: 1_000,
  shutdownTimeoutMs: 1_000,
  executionMode: 'PAPER',
};

function logger(): ApplicationLogger {
  const testLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
  return testLogger;
}

function resource(overrides: Partial<ApplicationResource> = {}): ApplicationResource {
  return {
    name: 'test-resource',
    initialize: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('ApplicationHost', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('starts, schedules heartbeats, and stops cleanly', async () => {
    const log = logger();
    const dependency = resource();
    const host = new ApplicationHost(config, log, [dependency]);
    await host.start();
    expect(host.state).toBe('RUNNING');
    expect(dependency.initialize).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(log.info).toHaveBeenCalledWith({ state: 'RUNNING' }, 'Application heartbeat');

    await host.stop('test');
    expect(host.state).toBe('STOPPED');
    expect(dependency.dispose).toHaveBeenCalledOnce();
    const callsAfterStop = vi.mocked(log.info).mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(vi.mocked(log.info).mock.calls).toHaveLength(callsAfterStop);
  });

  it('prevents duplicate initialization and shutdown effects', async () => {
    const dependency = resource();
    const host = new ApplicationHost(config, logger(), [dependency]);
    await Promise.all([host.start(), host.start()]);
    await Promise.all([host.stop(), host.stop()]);
    expect(dependency.initialize).toHaveBeenCalledOnce();
    expect(dependency.dispose).toHaveBeenCalledOnce();
  });

  it('rejects stopping before startup', async () => {
    const host = new ApplicationHost(config, logger());
    await expect(host.stop()).rejects.toThrow(LifecycleError);
    expect(host.state).toBe('CREATED');
    await host.start();
    await host.stop();
    expect(host.state).toBe('STOPPED');
  });

  it('enters FAILED and releases initialized resources when initialization fails', async () => {
    const initialized = resource({ name: 'initialized' });
    const failure = new Error('initialization failed');
    const broken = resource({ name: 'broken', initialize: vi.fn().mockRejectedValue(failure) });
    const host = new ApplicationHost(config, logger(), [initialized, broken]);
    await expect(host.start()).rejects.toThrow(failure);
    expect(host.state).toBe('FAILED');
    expect(initialized.dispose).toHaveBeenCalledOnce();
  });

  it('enters FAILED when resource disposal fails', async () => {
    const broken = resource({ dispose: vi.fn().mockRejectedValue(new Error('dispose failed')) });
    const host = new ApplicationHost(config, logger(), [broken]);
    await host.start();
    await expect(host.stop()).rejects.toThrow('Resource disposal failed');
    expect(host.state).toBe('FAILED');
  });

  it.each([false, true])(
    'coordinates concurrent stops with deferred startup (failure=%s)',
    async (fails) => {
      let release!: () => void;
      let fail!: (error: Error) => void;
      const gate = new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
      const first = resource();
      const pending = resource({ initialize: vi.fn(() => gate) });
      const skipped = resource();
      const host = new ApplicationHost(config, logger(), [first, pending, skipped]);
      const startup = host.start();
      await Promise.resolve();
      await Promise.resolve();
      expect(first.initialize).toHaveBeenCalledOnce();
      expect(pending.initialize).toHaveBeenCalledOnce();
      const shutdown = host.stop();
      expect(host.stop()).toBe(shutdown);
      const failure = new Error('initialization failed');
      if (fails) {
        const assertions = Promise.all([
          expect(startup).rejects.toBe(failure),
          expect(shutdown).rejects.toBe(failure),
        ]);
        fail(failure);
        await assertions;
      } else {
        release();
        await startup;
        await shutdown;
      }
      expect(host.state).toBe(fails ? 'FAILED' : 'STOPPED');
      expect(first.dispose).toHaveBeenCalledOnce();
      expect(pending.dispose).toHaveBeenCalledTimes(fails ? 0 : 1);
      expect(skipped.initialize).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(host.stop()).toBe(shutdown);
      await expect(host.start()).rejects.toThrow(LifecycleError);
    },
  );

  it.each(['shutdown', 'rollback'])(
    'attempts all disposers and retains failures during %s',
    async (phase) => {
      const calls: string[] = [];
      const primary = new Error('startup');
      const failures = [new Error('middle disposal'), new Error('first disposal')] as const;
      const resources = ['A', 'B', 'C'].map((name) =>
        resource({
          name,
          dispose: vi.fn(async () => {
            calls.push(name);
            await Promise.resolve();
            if (name === 'A') throw failures[1];
            if (name === 'B') throw failures[0];
          }),
        }),
      );
      if (phase === 'rollback')
        resources.push(resource({ initialize: vi.fn().mockRejectedValue(primary) }));
      const host = new ApplicationHost(config, logger(), resources);
      const startup = host.start();
      if (phase === 'shutdown') await startup;
      const result = phase === 'shutdown' ? host.stop() : startup;
      await expect(result).rejects.toMatchObject({ errors: failures });
      if (phase === 'rollback') await expect(result).rejects.toMatchObject({ cause: primary });
      const shutdown = host.stop();
      expect(host.stop()).toBe(shutdown);
      await expect(shutdown).rejects.toBeInstanceOf(AggregateError);
      expect(calls).toEqual(['C', 'B', 'A']);
      expect(host.state).toBe('FAILED');
    },
  );
});
