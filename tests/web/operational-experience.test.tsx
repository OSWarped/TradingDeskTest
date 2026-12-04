// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../../src/web/app.js';
import { loadStore, missionDraft, watchlistSchema } from '../../src/web/contracts.js';
import { bidAskSpread, formatMoney, localTimestamp } from '../../src/web/market-presentation.js';

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('formats cash without rounding exact cents or coercing large amounts', () => {
  expect(formatMoney('9007199254740993.12001', 'USD')).toBe('$9,007,199,254,740,993.12001');
  expect(formatMoney('-0.1', 'USD')).toBe('−$0.10');
  expect(formatMoney('0', 'CAD')).toBe('CAD 0.00');
  expect(localTimestamp('2026-12-03T18:00:00.000000001Z', 'America/Chicago')).toMatch(
    /12:00:00 PM CST/,
  );
  expect(bidAskSpread('100.0000000000000001', '1.000000000000000002e2')).toBe('0.0000000000000001');
  expect(bidAskSpread('1', null)).toBeNull();
});

it('validates bounded, unique symbols and instrument research metadata', () => {
  expect(watchlistSchema.safeParse(['CVX', 'CVX']).success).toBe(false);
  expect(
    watchlistSchema.safeParse(Array.from({ length: 21 }, (_, i) => 'X' + String(i))).success,
  ).toBe(false);
  expect(watchlistSchema.safeParse(['CVX', '../secret']).success).toBe(false);
  expect(
    missionDraft.safeParse({
      name: 'Test draft',
      scope: 'A long test scope.',
      research: { instrument: 'CVX', objective: 'unapproved enum value', constraints: '' },
    }).success,
  ).toBe(false);
});

function market() {
  render(
    <MemoryRouter initialEntries={['/market']}>
      <App />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Show operational' }));
}
function add(value: string) {
  fireEvent.change(screen.getByLabelText('Watchlist symbol'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Add instrument' }));
}
function fixtureRequest() {
  return vi.fn((target: string) => {
    const body = target.includes('/bars?') ? { bars: [], nextPageToken: null } : null;
    return Promise.resolve(
      Response.json({
        mode: 'OPERATIONAL_READ_ONLY',
        refreshedAt: '2026-12-03T18:00:00Z',
        data: body,
      }),
    );
  });
}

it('persists watchlist order, recovers failed writes, and queries only explicit selection', async () => {
  const request = fixtureRequest();
  vi.stubGlobal('fetch', request);
  market();
  add('cvx');
  add('XOM');
  fireEvent.click(screen.getByRole('button', { name: 'Move XOM earlier' }));
  expect(loadStore().watchlist).toEqual(['XOM', 'CVX']);
  const failing = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('test', 'QuotaExceededError');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Remove XOM' }));
  expect(screen.getByText(/Watchlist changes are unsaved/)).toBeInTheDocument();
  expect(loadStore().watchlist).toEqual(['XOM', 'CVX']);
  failing.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Retry watchlist save' }));
  expect(loadStore().watchlist).toEqual(['CVX']);
  expect(request).not.toHaveBeenCalled();
  cleanup();
  market();
  fireEvent.click(screen.getByRole('button', { name: 'CVX' }));
  expect(await screen.findByText('No bars returned for this range.')).toBeInTheDocument();
  expect(request.mock.calls.filter(([target]) => target.includes('/bars?'))).toHaveLength(1);
  expect(request.mock.calls.filter(([target]) => target.includes('symbol=CVX'))).toHaveLength(3);
});

it('rejects malformed history without rendering a chart or synthetic substitutes', async () => {
  const request = vi.fn((target: string) =>
    Promise.resolve(
      Response.json({
        mode: 'OPERATIONAL_READ_ONLY',
        refreshedAt: '2026-12-03T18:00:00Z',
        data: target.includes('/bars?')
          ? { bars: [{ observedAt: 'invalid' }], nextPageToken: null }
          : null,
      }),
    ),
  );
  vi.stubGlobal('fetch', request);
  market();
  add('CVX');
  fireEvent.click(screen.getByRole('button', { name: 'CVX' }));
  expect(
    (await screen.findAllByText('API unavailable or invalid response')).length,
  ).toBeGreaterThan(0);
  expect(screen.queryByRole('img', { name: /one mark per returned bar/ })).not.toBeInTheDocument();
});

it('saves selected-instrument research only after validation and explicit local save', async () => {
  vi.stubGlobal('fetch', fixtureRequest());
  market();
  add('CVX');
  fireEvent.click(screen.getByRole('button', { name: 'CVX' }));
  fireEvent.click(screen.getByRole('button', { name: 'Research Instrument' }));
  const draft = screen.getByRole('heading', { name: 'Research CVX' }).closest('form');
  if (!draft) throw new Error('Missing draft form');
  const fields = within(draft);
  fireEvent.change(fields.getByLabelText('Research instructions'), { target: { value: 'short' } });
  fireEvent.click(fields.getByRole('button', { name: 'Save research draft' }));
  expect(fields.getByRole('status')).toHaveTextContent('at least 10 characters');
  expect(loadStore().mission).toBeUndefined();
  fireEvent.change(fields.getByLabelText('Research objective'), {
    target: { value: 'Compare sector competitors' },
  });
  fireEvent.change(fields.getByLabelText('Research instructions'), {
    target: { value: 'Compare returns with major sector peers.' },
  });
  fireEvent.change(fields.getByLabelText('Research constraints'), {
    target: { value: 'Use paper account context only.' },
  });
  fireEvent.click(fields.getByRole('button', { name: 'Save research draft' }));
  expect(fields.getByRole('status')).toHaveTextContent('Research has not started.');
  expect(loadStore().mission?.research).toEqual({
    instrument: 'CVX',
    objective: 'Compare sector competitors',
    constraints: 'Use paper account context only.',
  });
  expect(await screen.findByText('No bars returned for this range.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show demonstration' }));
  expect(screen.queryByRole('button', { name: 'Research Instrument' })).not.toBeInTheDocument();
});
