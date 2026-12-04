// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../../src/web/app.js';
import { loadStore, readStore } from '../../src/web/contracts.js';

const key = 'tradingdesk.sandbox.v1';
const time = '2026-12-03T15:00:00Z';
const mission = {
  name: 'Saved XOM research',
  scope: 'Compare XOM with sector peers.',
  research: {
    instrument: 'XOM',
    objective: 'Compare sector competitors',
    constraints: 'Only use approved sources.',
  },
};
const objective = {
  id: 'o',
  name: 'Objective',
  targetReturn: '5',
  baselineReturn: '4',
  maxDrawdown: '10',
  benchmark: 'SPY',
  horizon: '3 years',
  budget: '0',
  instructions: 'Use matching observation windows.',
  updatedAt: time,
};
const strategy = {
  id: 's',
  name: 'Paper research',
  version: 1,
  parent: null,
  thesis: 'A valid draft thesis.',
  equityWeight: '60',
  bondWeight: '30',
  cashWeight: '10',
  updatedAt: time,
};
const records = {
  version: 1,
  objectives: [objective],
  strategies: [{ ...strategy, version: 2, restoredFromVersion: 1 }, strategy],
  mission,
  decisions: { fixture: 'rejected' },
};

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response('{}', { status: 503 }))),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function market() {
  render(
    <MemoryRouter initialEntries={['/market']}>
      <App />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Show operational' }));
}
function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}
function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
function start() {
  localStorage.setItem(key, JSON.stringify({ ...records, watchlist: ['CVX', 'XOM'] }));
  market();
  click('CVX');
  click('Research Instrument');
}
function edit() {
  change('Mission name', 'CVX original plan');
  change('Research objective', 'Custom research objective');
  change('Research instructions', 'Compare CVX under the same period.');
  change('Research constraints', 'Use daily bars only.');
}
const dialog = () => screen.getByRole('alertdialog', { name: 'Unsaved research draft' });

it('cancels instrument switching without modifying selection or any edited research field', () => {
  start();
  edit();
  click('XOM');
  expect(dialog()).toBeInTheDocument();
  click('Cancel transition');
  expect(screen.getByRole('button', { name: 'CVX' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByLabelText('Mission name')).toHaveValue('CVX original plan');
  expect(screen.getByLabelText('Research objective')).toHaveValue('Custom research objective');
  expect(screen.getByLabelText('Research constraints')).toHaveValue('Use daily bars only.');
  expect(screen.getByLabelText('Research instructions')).toHaveValue(
    'Compare CVX under the same period.',
  );
  expect(loadStore().mission).toEqual(mission);
  click('XOM');
  click('Discard changes and continue');
  expect(screen.queryByRole('heading', { name: 'Research CVX' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'XOM' })).toHaveAttribute('aria-pressed', 'true');
  click('Research Instrument');
  expect(screen.getByLabelText('Research instructions')).toHaveValue(mission.scope);
  click('CVX');
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
});

it('only saves and continues after validation, replacement confirmation, and durable write', () => {
  start();
  change('Research instructions', 'short');
  click('XOM');
  click('Save draft and continue');
  expect(within(dialog()).getByRole('status')).toHaveTextContent('at least 10 characters');
  edit();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  click('Save draft and continue');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(loadStore().mission).toEqual(mission);
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('fixture', 'QuotaExceededError');
  });
  click('Save draft and continue');
  expect(within(dialog()).getByRole('status')).toHaveTextContent('Draft is unsaved');
  expect(screen.getByRole('button', { name: 'CVX' })).toHaveAttribute('aria-pressed', 'true');
  expect(loadStore().mission).toEqual(mission);
  expect(screen.getByLabelText('Research instructions')).toHaveValue(
    'Compare CVX under the same period.',
  );
  write.mockRestore();
  click('Save draft and continue');
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'XOM' })).toHaveAttribute('aria-pressed', 'true');
  expect(loadStore().mission).toEqual({
    name: 'CVX original plan',
    scope: 'Compare CVX under the same period.',
    research: {
      instrument: 'CVX',
      objective: 'Custom research objective',
      constraints: 'Use daily bars only.',
    },
  });
});

it('protects close, route links, manual symbol changes and mode switches', () => {
  start();
  edit();
  click('Close');
  click('Cancel transition');
  fireEvent.click(screen.getByRole('link', { name: 'Portfolio' }));
  expect(dialog()).toBeInTheDocument();
  click('Cancel transition');
  change('Symbol', 'XOM');
  click('Load market data');
  click('Cancel transition');
  expect(screen.getByLabelText('Symbol')).toHaveValue('CVX');
  click('Show demonstration');
  expect(dialog()).toBeInTheDocument();
  click('Cancel transition');
  expect(screen.getByLabelText('Research constraints')).toHaveValue('Use daily bars only.');
  click('Close');
  click('Discard changes and continue');
  expect(screen.queryByRole('heading', { name: 'Research CVX' })).not.toBeInTheDocument();
});

it.each(
  [
    ['CVX', 'CVX'],
    ['../INVALID'],
    false,
    null,
    {},
    Array.from({ length: 21 }, (_, i) => 'X' + String(i)),
  ].map((watchlist) => ({ watchlist })),
)('isolates an invalid watchlist without unloading valid records', ({ watchlist }) => {
  localStorage.setItem(key, JSON.stringify({ ...records, watchlist }));
  const loaded = readStore();
  expect(loaded.store).toEqual(records);
  expect(loaded.watchlistRecovery).toEqual({ original: watchlist });
});

it('accepts an absent optional watchlist and rejects unrelated invalid storage', () => {
  localStorage.setItem(key, JSON.stringify(records));
  expect(readStore().watchlistRecovery).toBeUndefined();
  expect(loadStore()).toEqual(records);
  localStorage.setItem(
    key,
    JSON.stringify({
      ...records,
      watchlist: ['CVX', 'CVX'],
      strategies: [{ ...strategy, restoredFromVersion: 4 }],
    }),
  );
  expect(readStore().watchlistRecovery).toBeUndefined();
  expect(readStore().warning).toMatch(/Saved sandbox data is invalid/);
});

it('warns in operational mode, preserves quarantine on other saves, and resets only after a durable write', () => {
  localStorage.setItem(key, JSON.stringify({ ...records, watchlist: ['CVX', 'CVX'] }));
  market();
  expect(screen.getByText(/saved research watchlist is invalid/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Export invalid watchlist' })).toBeInTheDocument();
  click('Show demonstration');
  fireEvent.click(screen.getByRole('link', { name: 'Research Missions' }));
  expect(screen.getByLabelText('Mission name')).toHaveValue(mission.name);
  change('Natural-language scope', 'Updated XOM research instructions.');
  click('Save mission draft');
  expect(readStore().watchlistRecovery).toEqual({ original: ['CVX', 'CVX'] });
  expect(loadStore().mission?.scope).toBe('Updated XOM research instructions.');
  const old = localStorage.getItem(key);
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('fixture', 'QuotaExceededError');
  });
  click('Reset watchlist');
  expect(localStorage.getItem(key)).toBe(old);
  expect(screen.getByText(/Sandbox save failed/)).toBeInTheDocument();
  write.mockRestore();
  click('Reset watchlist');
  expect(readStore().watchlistRecovery).toBeUndefined();
  expect(loadStore().strategies).toEqual(records.strategies);
  expect(loadStore().objectives).toEqual(records.objectives);
  cleanup();
  market();
  change('Watchlist symbol', 'CVX');
  click('Add instrument');
  expect(loadStore().watchlist).toEqual(['CVX']);
  expect(loadStore().mission?.scope).toBe('Updated XOM research instructions.');
});
