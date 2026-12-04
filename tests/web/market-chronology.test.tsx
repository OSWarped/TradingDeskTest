// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MarketMonitor } from '../../src/web/operational.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('renders mixed-precision candles and volumes in provider order on each history page', async () => {
  const timestamps = [
    '2026-12-03T00:00:00Z',
    '2026-12-03T00:00:00.000000001Z',
    '2026-12-03T00:00:00.001Z',
    '2026-12-03T00:00:00.01Z',
    '2026-12-03T00:00:00.1Z',
    '2026-12-03T00:00:00.999999999Z',
    '2026-12-03T00:00:01Z',
    '2026-12-03T23:59:59.999999999Z',
  ];
  const bars = timestamps.map((observedAt, index) => ({
    symbol: 'CVX',
    feed: 'iex',
    observedAt,
    receivedAt: observedAt,
    open: '50.0100000000000001',
    high: '51.00',
    low: '49.000',
    close: '50.0' + String(index + 2),
    volume: String((index + 1) * 10),
  }));
  const first = bars.slice(0, 6);
  const second = bars.slice(6);
  const cursor = 'CVX.+&/page';
  const request = vi.fn((target: string) => {
    const url = new URL(target, 'http://127.0.0.1');
    const token = url.searchParams.get('pageToken');
    const data = url.pathname.endsWith('/bars')
      ? { bars: token ? second : first, nextPageToken: token ? null : cursor }
      : null;
    return Promise.resolve(
      Response.json({ mode: 'OPERATIONAL_READ_ONLY', refreshedAt: timestamps[0], data }),
    );
  });
  vi.stubGlobal('fetch', request);
  render(<MarketMonitor />);
  fireEvent.change(screen.getByLabelText('Symbol'), { target: { value: 'CVX' } });
  fireEvent.change(screen.getByLabelText('Start UTC'), { target: { value: '2026-12-03' } });
  fireEvent.change(screen.getByLabelText('End date (UTC, inclusive)'), {
    target: { value: '2026-12-03' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Load market data' }));

  const checkChart = async (expected: typeof bars) => {
    const chart = await screen.findByRole('img', { name: /one mark per returned bar/ });
    const marks = [...chart.querySelectorAll('g')];
    expect(marks.map((mark) => mark.querySelector('title')?.textContent)).toEqual(
      expected.map((bar) =>
        [
          bar.observedAt,
          'O',
          bar.open,
          'H',
          bar.high,
          'L',
          bar.low,
          'C',
          bar.close,
          'V',
          bar.volume,
        ].join(' '),
      ),
    );
    const maxVolume = Math.max(...expected.map((bar) => Number(bar.volume)));
    for (const [index, mark] of marks.entries()) {
      const candle = mark.querySelector('line');
      const [body, volume] = mark.querySelectorAll('rect');
      expect(body?.getAttribute('x')).toBe(volume?.getAttribute('x'));
      expect(Number(candle?.getAttribute('x1'))).toBeCloseTo(
        10 + ((index + 0.5) * 640) / expected.length,
      );
      expect(Number(body?.getAttribute('height'))).toBeCloseTo(
        Math.max(
          1,
          (Math.abs(Number(expected[index]?.close) - Number(expected[index]?.open)) * 145) / 2,
        ),
      );
      expect(Number(volume?.getAttribute('height'))).toBeCloseTo(
        (Number(expected[index]?.volume) / maxVolume) * 44,
      );
    }
  };
  await checkChart(first);
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await checkChart(second);
  expect(screen.queryByRole('button', { name: 'Next page' })).not.toBeInTheDocument();
  const requests = request.mock.calls
    .map(([target]) => new URL(target, 'http://127.0.0.1'))
    .filter((url) => url.pathname.endsWith('/bars'));
  expect(requests.map((url) => url.searchParams.get('pageToken'))).toEqual([null, cursor]);
  for (const url of requests) {
    expect(url.searchParams.get('start')).toBe(timestamps[0]);
    expect(url.searchParams.get('end')).toBe(timestamps.at(-1));
  }
});
