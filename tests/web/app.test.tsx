// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app.js';
import { loadStore } from '../../src/web/contracts.js';

describe('TradingDesk web application', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    localStorage.clear();
  });
  it('renders the command center with explicit fictional provenance', () => {
    render(
      <MemoryRouter>
        <App />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Command Center' })).toBeInTheDocument();
    expect(screen.getByText(/fixed, fictional examples/i)).toBeInTheDocument();
  });
  it('saves an objective without implying execution', () => {
    render(
      <MemoryRouter initialEntries={['/objectives']}>
        <App />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save sandbox draft' }));
    expect(screen.getByRole('status')).toHaveTextContent(/No research was started/i);
    expect(localStorage.getItem('tradingdesk.sandbox.v1')).toContain('risk limits');
  });
  it('renders unavailable operational routes safely', () => {
    render(
      <MemoryRouter initialEntries={['/risk']}>
        <App />
      </MemoryRouter>,
    );
    expect(screen.getByText(/intentionally non-operational/i)).toBeInTheDocument();
    expect(screen.queryByText(/live trading/i)).not.toBeInTheDocument();
  });
  it('keeps operational failure separate from fictional account data', async () => {
    const request = vi.fn(() => Promise.resolve(new Response('{}', { status: 503 })));
    vi.stubGlobal('fetch', request);
    render(
      <MemoryRouter>
        <App />
      </MemoryRouter>,
    );
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Show operational' }));
    expect(screen.getByText('OPERATIONAL_READ_ONLY')).toBeInTheDocument();
    for (const refresh of screen.getAllByRole('button', { name: 'Refresh' }))
      fireEvent.click(refresh);
    expect(request).toHaveBeenCalledTimes(4);
    expect(await screen.findAllByText('Provider unavailable')).not.toHaveLength(0);
    expect(screen.queryByText(/fixed, fictional examples/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show demonstration' }));
    expect(screen.getByText(/fixed, fictional examples/i)).toBeInTheDocument();
  });

  it('restores an inspected strategy as a new version and keeps intervening snapshots', () => {
    const renderWorkshop = () =>
      render(
        <MemoryRouter initialEntries={['/workshop']}>
          <App />
        </MemoryRouter>,
      );
    const save = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save new version' }));
    };
    renderWorkshop();
    fireEvent.change(screen.getByLabelText('Strategy name'), {
      target: { value: 'Restoration fixture' },
    });
    save();
    const original = loadStore().strategies[0];
    fireEvent.change(screen.getByLabelText('Equity weight (%)'), { target: { value: '55' } });
    fireEvent.change(screen.getByLabelText('Cash weight (%)'), { target: { value: '15' } });
    save();
    fireEvent.change(screen.getByLabelText('Investment thesis'), {
      target: { value: 'Unsaved research thesis' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Restoration fixture v1' }));
    expect(screen.getByRole('table')).toHaveTextContent('Unsaved research thesis');
    expect(loadStore().strategies).toHaveLength(2);
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const load = screen.getByRole('button', { name: 'Load into editable draft' });
    fireEvent.click(load);
    expect(screen.getByLabelText('Investment thesis')).toHaveValue('Unsaved research thesis');
    fireEvent.click(load);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Equity weight (%)')).toHaveValue('60');
    expect(loadStore().strategies).toHaveLength(2);
    save();
    expect(loadStore().strategies.map((s) => s.version)).toEqual([3, 2, 1]);
    expect(loadStore().strategies[0]).toMatchObject({
      ...original,
      version: 3,
      restoredFromVersion: 1,
      updatedAt: loadStore().strategies[0]?.updatedAt,
    });
    expect(loadStore().strategies[1]?.equityWeight).toBe('55');
    cleanup();
    renderWorkshop();
    expect(screen.getByText('Restored from version 1')).toBeInTheDocument();
    expect(screen.getByLabelText('Equity weight (%)')).toHaveValue('60');
  });

  it('reports invalid objective fields and never persists them', () => {
    render(
      <MemoryRouter initialEntries={['/objectives']}>
        <App />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText('Research budget (USD)'), { target: { value: '-1' } });
    fireEvent.change(screen.getByLabelText('Maximum validation drawdown (%)'), {
      target: { value: '101' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save sandbox draft' }));
    const error = screen.getByRole('alert');
    expect(error).toHaveTextContent('Research budget must be zero or greater.');
    expect(error).toHaveTextContent('Drawdown must be between 0% and 100%.');
    expect(loadStore().objectives).toHaveLength(0);
  });

  it.each(['QuotaExceededError', 'SecurityError'])(
    'preserves unsaved edits and durable records after %s',
    (name) => {
      const renderObjectives = () =>
        render(
          <MemoryRouter initialEntries={['/objectives']}>
            <App />
          </MemoryRouter>,
        );
      renderObjectives();
      const save = () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save sandbox draft' }));
      };
      save();
      const saved = loadStore().objectives[0]?.budget;
      fireEvent.change(screen.getByLabelText('Research budget (USD)'), { target: { value: '0' } });
      const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('fixture', name);
      });
      save();
      expect(screen.getByRole('alert')).toHaveTextContent('Your changes are unsaved');
      expect(screen.queryByText(/Sandbox objective saved locally/)).not.toBeInTheDocument();
      expect(screen.getByLabelText('Research budget (USD)')).toHaveValue('0');
      expect(loadStore().objectives[0]?.budget).toBe(saved);
      cleanup();
      renderObjectives();
      expect(screen.getByLabelText('Research budget (USD)')).toHaveValue(saved);
      write.mockRestore();
      fireEvent.change(screen.getByLabelText('Research budget (USD)'), { target: { value: '0' } });
      save();
      expect(loadStore().objectives[0]?.budget).toBe('0');
      expect(screen.getByRole('status')).toHaveTextContent('Sandbox objective saved locally');
    },
  );
});
