import { describe, expect, it, vi } from 'vitest';
import { composeApplication } from '../../src/app/composition-root.js';
import { loadConfig } from '../../src/config/config.js';
import type { ApplicationLogger } from '../../src/infrastructure/logging/logger.js';

describe('application composition', () => {
  it('starts and stops without external services or credentials', async () => {
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    } as unknown as ApplicationLogger;
    const application = composeApplication(loadConfig({ NODE_ENV: 'test' }), log);
    await application.start();
    expect(application.state).toBe('RUNNING');
    await application.stop();
    expect(application.state).toBe('STOPPED');
  });
});
