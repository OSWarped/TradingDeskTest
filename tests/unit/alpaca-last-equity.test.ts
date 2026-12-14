import { expect, it, vi } from 'vitest';
import { AlpacaTransport } from '../../src/infrastructure/alpaca/transport.js';
import { createBrokerageReader } from '../../src/infrastructure/alpaca/readers.js';

const account = {
  status: 'ACTIVE',
  currency: 'USD',
  cash: '100.00',
  equity: '100.00',
  portfolio_value: '100.00',
  buying_power: '200.00',
  trading_blocked: false,
  account_blocked: false,
  transfers_blocked: false,
};
const reader = (body: unknown) =>
  createBrokerageReader(
    new AlpacaTransport({
      credentials: { key: 'fixture-key', secret: 'fixture-secret' },
      fetcher: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body))),
      maxRetries: 0,
      timeoutMs: 1000,
    }),
  );

it('maps last_equity from the existing account endpoint as an exact string', async () => {
  const summary = await reader({ ...account, last_equity: '98000.123' }).getAccount();
  expect(summary.lastEquity).toBe('98000.123');
});

it('omits last_equity when the provider does not supply it', async () => {
  expect(await reader(account).getAccount()).not.toHaveProperty('lastEquity');
});

it.each(['1e3', '', 'abc'])('rejects a malformed last_equity %j', async (value) => {
  await expect(reader({ ...account, last_equity: value }).getAccount()).rejects.toThrow();
});
