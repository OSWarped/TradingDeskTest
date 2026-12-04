import { useEffect, useState } from 'react';
import { z } from 'zod';
import {
  barsQuery,
  endpoints,
  envelope,
  symbol,
  timeframe,
  utcCalendarRange,
  type Endpoint,
  type Payload,
} from '../core/contracts/operational-api.js';

interface Snapshot {
  readonly data?: unknown;
  readonly refreshedAt?: string;
  readonly error?: string;
}
interface Entry {
  snapshot: Snapshot;
  controller: AbortController | null;
  subscribers: Set<(snapshot: Snapshot) => void>;
  failures: number;
  nextAttempt: number;
}
const cache = new Map<string, Entry>();
function useSnapshot<K extends Endpoint>(endpoint: K, query = '', enabled = true) {
  const key = '/api/v1/' + endpoint + query;
  const [current, setCurrent] = useState<{ key: string; snapshot: Snapshot }>();
  const [refresh, setRefresh] = useState<() => void>(() => () => undefined);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    const entry =
      cache.get(key) ??
      ({
        snapshot: {},
        controller: null,
        subscribers: new Set<(snapshot: Snapshot) => void>(),
        failures: 0,
        nextAttempt: 0,
      } satisfies Entry);
    cache.set(key, entry);
    const publish = (snapshot: Snapshot) => {
      entry.snapshot = snapshot;
      entry.subscribers.forEach((listener) => {
        listener(snapshot);
      });
    };
    const listener = (snapshot: Snapshot) => {
      setCurrent({ key, snapshot });
    };
    entry.subscribers.add(listener);
    listener(entry.snapshot);
    const run = (manual = false) => {
      if (
        entry.controller ||
        Date.now() < entry.nextAttempt ||
        (!manual && Date.now() - Date.parse(entry.snapshot.refreshedAt ?? '') < 60000)
      )
        return;
      const controller = new AbortController();
      entry.controller = controller;
      void (async () => {
        try {
          const response = await fetch(key, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
            credentials: 'same-origin',
          });
          if (!response.ok)
            throw new Error(
              response.status === 503
                ? 'Provider unavailable'
                : response.status === 502
                  ? 'Provider request failed'
                  : 'API request failed',
            );
          const result = envelope(endpoints[endpoint]).parse(await response.json());
          if (controller.signal.aborted) return;
          entry.failures = 0;
          entry.nextAttempt = Date.now() + 3000;
          publish(result);
        } catch (error) {
          if (controller.signal.aborted) return;
          entry.failures++;
          entry.nextAttempt =
            Date.now() + Math.min(240000, 15000 * 2 ** Math.min(entry.failures, 4));
          publish({
            ...entry.snapshot,
            error:
              error instanceof Error &&
              !(error instanceof z.ZodError) &&
              ['Provider unavailable', 'Provider request failed', 'API request failed'].includes(
                error.message,
              )
                ? error.message
                : 'API unavailable or invalid response',
          });
        } finally {
          if (entry.controller === controller) entry.controller = null;
        }
      })();
    };
    setRefresh(() => () => {
      run(true);
    });
    run();
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (!document.hidden && !query) run();
    }, 60000);
    return () => {
      window.clearInterval(timer);
      entry.subscribers.delete(listener);
      if (!entry.subscribers.size) {
        entry.controller?.abort();
        entry.controller = null;
        if (query) cache.delete(key);
      }
    };
  }, [endpoint, key, query, enabled]);
  const snapshot = enabled && current?.key === key ? current.snapshot : undefined;
  return {
    now,
    data: snapshot?.data as Payload<K> | undefined,
    refreshedAt: snapshot?.refreshedAt,
    error: snapshot?.error,
    stale:
      !!snapshot?.refreshedAt &&
      (!!snapshot.error || now - Date.parse(snapshot.refreshedAt) > 120000),
    refresh,
  };
}

function Readout({
  state,
}: {
  state: {
    refreshedAt?: string | undefined;
    error?: string | undefined;
    stale: boolean;
    refresh: () => void;
  };
}) {
  return (
    <div className="actions">
      <button className="secondary" onClick={state.refresh}>
        Refresh
      </button>
      <p role="status">
        {state.error ?? (state.refreshedAt ? '' : 'Loading…')}
        {state.refreshedAt && ' Last successful refresh ' + state.refreshedAt}
        {state.stale && ' · Stale data'}
      </p>
    </div>
  );
}

export function OperationalOverview({ portfolio = false }: { portfolio?: boolean }) {
  const account = useSnapshot('brokerage/account');
  const positions = useSnapshot('brokerage/positions');
  const clock = useSnapshot('market/clock', '', !portfolio);
  const health = useSnapshot('health', '', !portfolio);
  const [ascending, setAscending] = useState(true);
  return (
    <div className="page">
      <h1>{portfolio ? 'Portfolio' : 'Command Center'}</h1>
      <section className="card">
        <h2>Paper account</h2>
        <Readout state={account} />
        <dl>
          {(['equity', 'cash', 'buyingPower'] as const).map((field) => (
            <div key={field}>
              <dt>{field}</dt>
              <dd>
                {account.data ? account.data[field] + ' ' + account.data.currency : 'Unavailable'}
              </dd>
            </div>
          ))}
          <div>
            <dt>Position count</dt>
            <dd>{positions.data?.length ?? 'Unavailable'}</dd>
          </div>
        </dl>
        {!portfolio && (
          <p>
            API health {health.data?.status ?? 'Unavailable'} · Market{' '}
            {clock.data ? (clock.data.isOpen ? 'open' : 'closed') : 'unavailable'}
          </p>
        )}
        {!portfolio && <Readout state={clock} />}
      </section>
      <section className="card">
        <h2>Positions</h2>
        <Readout state={positions} />
        {positions.data?.length === 0 && <p>No open positions.</p>}
        {portfolio && !!positions.data?.length && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>
                    <button
                      onClick={() => {
                        setAscending(!ascending);
                      }}
                    >
                      Symbol {ascending ? '↑' : '↓'}
                    </button>
                  </th>
                  <th>Side</th>
                  <th>Quantity</th>
                  <th>Market value</th>
                  <th>Unrealized P/L</th>
                </tr>
              </thead>
              <tbody>
                {positions.data
                  .toSorted((a, b) => a.symbol.localeCompare(b.symbol) * (ascending ? 1 : -1))
                  .map((row) => (
                    <tr key={row.symbol}>
                      <td>{row.symbol}</td>
                      <td>{row.side}</td>
                      <td>{row.quantity}</td>
                      <td>{row.marketValue}</td>
                      <td>{row.unrealizedProfitLoss}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export function Diagnostics() {
  const system = useSnapshot('system/status');
  const capabilities = useSnapshot('capabilities');
  return (
    <div className="page">
      <h1>Diagnostics</h1>
      <section className="card">
        <h2>API runtime</h2>
        <Readout state={system} />
        <dl>
          {Object.entries(system.data ?? {}).map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{String(value)}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="card">
        <h2>Provider configuration</h2>
        <Readout state={capabilities} />
        <p>
          Brokerage {capabilities.data?.brokerage ? 'configured' : 'unavailable'} · Market data{' '}
          {capabilities.data?.marketData ? 'configured' : 'unavailable'}
        </p>
        <p>M02 continuous monitoring unavailable pending approval.</p>
      </section>
    </div>
  );
}

type Bar = Payload<'market/bars'>['bars'][number];
function Candles({ bars }: { bars: readonly Bar[] }) {
  // M01 validates strict chronological order within each provider page.
  const max = Math.max(...bars.map((b) => Number(b.high)));
  const min = Math.min(...bars.map((b) => Number(b.low)));
  const volume = Math.max(1, ...bars.map((b) => Number(b.volume)));
  const y = (price: string) => 12 + ((max - Number(price)) / (max - min || 1)) * 145;
  const width = 640 / bars.length;
  return (
    <svg
      viewBox="0 0 660 220"
      role="img"
      aria-label="Provider OHLC candles and volume, one mark per returned bar"
    >
      {bars.map((bar, index) => {
        const x = 10 + (index + 0.5) * width;
        const color = Number(bar.close) >= Number(bar.open) ? '#47d7a0' : '#ff6b78';
        const height = (Number(bar.volume) / volume) * 44;
        return (
          <g key={bar.observedAt}>
            <title>
              {bar.observedAt +
                ' O ' +
                bar.open +
                ' H ' +
                bar.high +
                ' L ' +
                bar.low +
                ' C ' +
                bar.close +
                ' V ' +
                bar.volume}
            </title>
            <line x1={x} x2={x} y1={y(bar.high)} y2={y(bar.low)} stroke={color} />
            <rect
              x={x - width * 0.3}
              width={width * 0.6}
              y={Math.min(y(bar.close), y(bar.open))}
              height={Math.max(1, Math.abs(y(bar.close) - y(bar.open)))}
              fill={color}
            />
            <rect
              x={x - width * 0.3}
              width={width * 0.6}
              y={215 - height}
              height={height}
              fill={color}
              opacity=".6"
            />
          </g>
        );
      })}
    </svg>
  );
}

export function MarketMonitor() {
  const [ticker, setTicker] = useState('SPY');
  const [interval, setInterval] = useState('1Day');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [error, setError] = useState('');
  const [selection, setSelection] = useState<{ symbol: string; query: string }>();
  const [page, setPage] = useState('');
  const latest = selection
    ? '?' + new URLSearchParams({ symbol: selection.symbol }).toString()
    : '';
  const quote = useSnapshot('market/quotes', latest, !!selection);
  const trade = useSnapshot('market/trades/latest', latest, !!selection);
  const bars = useSnapshot('market/bars', selection ? selection.query + page : '', !!selection);
  return (
    <div className="page">
      <h1>Market Monitor</h1>
      <p>Approved IEX snapshots. Continuous monitoring is unavailable.</p>
      <form
        className="card"
        onSubmit={(event) => {
          event.preventDefault();
          const input = {
            symbol: ticker.trim().toUpperCase(),
            timeframe: interval,
            ...utcCalendarRange(start, end),
            limit: '200',
          };
          if (!symbol.safeParse(input.symbol).success || !barsQuery.safeParse(input).success) {
            setError('Enter a valid symbol and a UTC date range of up to 31 days.');
            return;
          }
          setError('');
          setPage('');
          setSelection({
            symbol: input.symbol,
            query: '?' + new URLSearchParams(input).toString(),
          });
        }}
      >
        <div className="form-grid">
          <label>
            Symbol
            <input
              value={ticker}
              maxLength={10}
              onChange={(e) => {
                setTicker(e.target.value);
              }}
            />
          </label>
          <label>
            Timeframe
            <select
              value={interval}
              onChange={(e) => {
                setInterval(e.target.value);
              }}
            >
              {timeframe.options.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            Start UTC
            <input
              required
              type="date"
              value={start}
              onChange={(e) => {
                setStart(e.target.value);
              }}
            />
          </label>
          <label>
            End date (UTC, inclusive)
            <input
              required
              type="date"
              value={end}
              onChange={(e) => {
                setEnd(e.target.value);
              }}
            />
          </label>
        </div>
        <button type="submit">Load market data</button>
        {error && <p role="alert">{error}</p>}
      </form>
      {selection && (
        <>
          <div className="grid two">
            <section className="card">
              <h2>{selection.symbol} quote</h2>
              <Readout state={quote} />
              <p>
                {quote.data
                  ? 'Bid ' +
                    (quote.data.bidPrice ?? 'unavailable') +
                    ' · Ask ' +
                    (quote.data.askPrice ?? 'unavailable') +
                    ' · ' +
                    quote.data.feed +
                    ' · ' +
                    quote.data.observedAt
                  : quote.data === null
                    ? 'No quote returned.'
                    : ''}
              </p>
              {quote.data && quote.now - Date.parse(quote.data.observedAt) > 120000 && (
                <p>Source observation older than 2 minutes.</p>
              )}
            </section>
            <section className="card">
              <h2>{selection.symbol} trade</h2>
              <Readout state={trade} />
              <p>
                {trade.data
                  ? trade.data.tradePrice +
                    ' × ' +
                    trade.data.size +
                    ' · ' +
                    trade.data.feed +
                    ' · ' +
                    trade.data.observedAt
                  : trade.data === null
                    ? 'No trade returned.'
                    : ''}
              </p>
              {trade.data && trade.now - Date.parse(trade.data.observedAt) > 120000 && (
                <p>Source observation older than 2 minutes.</p>
              )}
            </section>
          </div>
          <section className="card">
            <h2>Historical bars and volume</h2>
            <Readout state={bars} />
            {bars.data &&
              (bars.data.bars.length ? (
                <>
                  <p>Feed {bars.data.bars[0]?.feed} · UTC source timestamps</p>
                  <Candles bars={bars.data.bars} />
                </>
              ) : (
                <p>No bars returned for this range.</p>
              ))}
            {bars.data?.nextPageToken && (
              <button
                onClick={() => {
                  setPage(
                    '&' +
                      new URLSearchParams({ pageToken: bars.data?.nextPageToken ?? '' }).toString(),
                  );
                }}
              >
                Next page
              </button>
            )}
          </section>
        </>
      )}
    </div>
  );
}
