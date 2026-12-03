import { describe, expect, it, vi } from 'vitest';
import { composeApplication, composeProviders } from '../../src/app/composition-root.js';
import { verifyConnectivity } from '../../src/app/connectivity-diagnostic.js';
import { loadConfig } from '../../src/config/config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';

const config = loadConfig({ LOG_LEVEL: 'silent' });
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const enabled = loadProviderConfig({
  BROKERAGE_PROVIDER: 'ALPACA',
  MARKET_DATA_PROVIDER: 'ALPACA',
  ALPACA_API_KEY_ID: 'fixture-key',
  ALPACA_API_SECRET_KEY: 'fixture-secret',
});

describe('provider composition', () => {
  it('leaves the disabled host credential-free', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const providers = composeProviders(loadProviderConfig({}), fetcher);
    const host = composeApplication(config, logger, [], providers);
    await host.start();
    await host.stop();
    expect(providers).toEqual({});
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rolls back provider access when a later initializer fails', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const providers = composeProviders(enabled, fetcher);
    const host = composeApplication(
      config,
      logger,
      [
        {
          name: 'broken',
          initialize: () => Promise.reject(new Error('fixture failure')),
          dispose: vi.fn().mockResolvedValue(undefined),
        },
      ],
      providers,
    );
    await expect(host.start()).rejects.toThrow('fixture failure');
    await expect(providers.brokerage?.getAccount()).rejects.toMatchObject({
      category: 'cancelled',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['request', 'backoff'])(
    'cancels an outstanding provider %s on host shutdown',
    async (phase) => {
      const fetcher = vi.fn<typeof fetch>((_url, init) => {
        if (phase === 'backoff') return Promise.resolve(new Response(null, { status: 503 }));
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new Error('fixture transport error'));
            },
            { once: true },
          );
        });
      });
      const providers = composeProviders(enabled, fetcher);
      const host = composeApplication(config, logger, [], providers);
      await host.start();
      expect(fetcher).not.toHaveBeenCalled();
      const pending = expect(providers.brokerage?.getAccount()).rejects.toMatchObject({
        category: 'cancelled',
      });
      await host.stop();
      await pending;
      expect(host.state).toBe('STOPPED');
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  it('supports a read-only diagnostic using injected provider interfaces', async () => {
    const timestamp = '2025-01-01T00:00:00Z';
    const observation = {
      provider: 'fake',
      feed: 'iex',
      symbol: 'SPY',
      receivedAt: timestamp,
      observedAt: timestamp,
    };
    const account = vi.fn().mockResolvedValue({ accountNumber: 'private-fixture' });
    const history = vi
      .fn()
      .mockResolvedValue({ bars: [{ ...observation, close: '12' }], nextPageToken: 'opaque' });
    const result = await verifyConnectivity(
      {
        provider: 'fake',
        getAccount: account,
        getPositions: vi.fn().mockResolvedValue([]),
        getMarketClock: vi.fn().mockResolvedValue({ isOpen: false }),
      },
      {
        provider: 'fake',
        feed: 'iex',
        getLatestQuote: vi.fn().mockResolvedValue(observation),
        getLatestTrade: vi.fn().mockResolvedValue(observation),
        getHistoricalBars: history,
      },
      'SPY',
      new AbortController().signal,
      Date.parse(timestamp),
    );
    expect(result).toMatchObject({ account: 'validated', barCount: 1, moreBarsAvailable: true });
    expect(JSON.stringify(result)).not.toMatch(/private-fixture|opaque/);
    expect(account).toHaveBeenCalledOnce();
    expect(history).toHaveBeenCalledOnce();
  });
});
