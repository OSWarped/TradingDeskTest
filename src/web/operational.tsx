import { useEffect, useState } from 'react';
import { Candles } from './financial-chart.js';
import { z } from 'zod';
import {
  bidAskSpread,
  calendarPreset,
  formatMoney,
  localTimestamp,
} from './market-presentation.js';
import { watchlistSchema, type MissionDraft } from './contracts.js';
import { InstrumentResearch } from './instrument-research.js';
import type { InstrumentDraftController } from './use-instrument-draft.js';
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
        {state.refreshedAt && (
          <>
            {' '}
            Last successful refresh{' '}
            <time dateTime={state.refreshedAt} title={state.refreshedAt}>
              {localTimestamp(state.refreshedAt)}
            </time>
          </>
        )}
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
  const refresh = () => {
    account.refresh();
    positions.refresh();
    if (!portfolio) {
      clock.refresh();
      health.refresh();
    }
  };
  const financial = [
    ['Account equity', account.data?.equity],
    ['Available cash', account.data?.cash],
    ['Brokerage-reported buying power', account.data?.buyingPower],
  ] as const;
  return (
    <div className="page operational-terminal">
      <div className="page-title">
        <div>
          <span>Operational overview · Paper account</span>
          <h1>{portfolio ? 'Portfolio' : 'Command Center'}</h1>
        </div>
        <button className="secondary" onClick={refresh}>
          Refresh
        </button>
      </div>
      <div className="terminal-metrics">
        {financial.map(([label, value]) => (
          <section key={label} className="card terminal-metric">
            <h2>{label}</h2>
            <strong title={value}>
              {value !== undefined && account.data
                ? formatMoney(value, account.data.currency)
                : account.error
                  ? 'Unavailable'
                  : 'Loading…'}
            </strong>
          </section>
        ))}
        <section className="card terminal-metric">
          <h2>Open positions</h2>
          <strong>
            {positions.data?.length ?? (positions.error ? 'Unavailable' : 'Loading…')}
          </strong>
        </section>
      </div>
      <section className="card terminal-status">
        {!portfolio && (
          <div>
            <h2>Market session</h2>
            <strong>
              {clock.data ? (clock.data.isOpen ? 'Market open' : 'Market closed') : 'Unavailable'}
            </strong>
            <p>
              {clock.error ??
                (clock.data ? localTimestamp(clock.data.observedAt) : 'Checking market clock…')}
            </p>
          </div>
        )}
        {!portfolio && (
          <div>
            <h2>System connectivity</h2>
            <strong>
              {health.error
                ? 'API unavailable'
                : health.data?.status === 'OK'
                  ? 'API reachable'
                  : 'Checking API…'}
            </strong>
            <p>{health.error ?? 'Loopback read-only service'}</p>
          </div>
        )}
        <div>
          <h2>Account freshness</h2>
          <strong>
            {account.stale
              ? 'Stale snapshot'
              : account.error
                ? 'Unavailable'
                : account.refreshedAt
                  ? 'Snapshot received'
                  : 'Waiting for snapshot'}
          </strong>
          <p>
            {account.error ??
              (account.refreshedAt ? localTimestamp(account.refreshedAt) : 'No refresh yet')}
          </p>
        </div>
        {positions.error && <p role="status">{positions.error}</p>}
      </section>
      <section className="card">
        <h2>Positions</h2>
        {positions.stale && <p role="status">Position data is stale.</p>}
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

export function MarketMonitor({
  watchlist,
  mission,
  onSaveWatchlist,
  research,
}: {
  watchlist?: readonly string[] | undefined;
  mission?: MissionDraft | undefined;
  onSaveWatchlist?: (value: string[]) => boolean;
  research?: InstrumentDraftController;
} = {}) {
  const [ticker, setTicker] = useState('SPY');
  const [interval, setInterval] = useState('1Day');
  const [start, setStart] = useState(() => calendarPreset(7).start);
  const [end, setEnd] = useState(() => calendarPreset(7).end);
  const [error, setError] = useState('');
  const [selection, setSelection] = useState<{ symbol: string; query: string }>();
  const [page, setPage] = useState('');
  const [watchDraft, setWatchDraft] = useState<string[]>();
  const [watchInput, setWatchInput] = useState('');
  const [watchError, setWatchError] = useState('');
  const watched = watchDraft ?? watchlist ?? [];
  const saveWatchlist = (next: readonly string[]) => {
    const parsed = watchlistSchema.safeParse(next);
    if (!parsed.success) {
      setWatchError('Use up to 20 unique supported symbols.');
      return;
    }
    const saved = onSaveWatchlist?.(parsed.data) === true;
    setWatchDraft(saved ? undefined : parsed.data);
    setWatchError(saved ? '' : 'Watchlist changes are unsaved. Retry when storage is available.');
  };
  const load = (instrument: string) => {
    const input = {
      symbol: instrument.trim().toUpperCase(),
      timeframe: interval,
      ...utcCalendarRange(start, end),
      limit: '200',
    };
    if (!barsQuery.safeParse(input).success) {
      setError('Enter a valid symbol and a UTC date range of up to 31 days.');
      return;
    }
    const select = () => {
      setError('');
      setPage('');
      setTicker(input.symbol);
      setSelection({ symbol: input.symbol, query: '?' + new URLSearchParams(input).toString() });
    };
    if (research?.draft && research.draft.research.instrument !== input.symbol) {
      setTicker(selection?.symbol ?? research.draft.research.instrument);
      research.leave(select);
    } else select();
  };
  const latest = selection
    ? '?' + new URLSearchParams({ symbol: selection.symbol }).toString()
    : '';
  const quote = useSnapshot('market/quotes', latest, !!selection);
  const trade = useSnapshot('market/trades/latest', latest, !!selection);
  const bars = useSnapshot('market/bars', selection ? selection.query + page : '', !!selection);
  const clock = useSnapshot('market/clock', '', !!selection);
  return (
    <div className="page operational-terminal">
      <div className="page-title">
        <div>
          <span>Instrument research · IEX snapshots</span>
          <h1>Market Monitor</h1>
        </div>
        {selection && research && (
          <button
            onClick={() => {
              research.open(selection.symbol);
            }}
          >
            Research Instrument
          </button>
        )}
      </div>
      <div className={onSaveWatchlist ? 'terminal-market-layout' : undefined}>
        {onSaveWatchlist && (
          <section className="card terminal-watchlist" aria-label="Research watchlist">
            <h2>Research watchlist</h2>
            <p>Local browser list. Streaming subscriptions are managed separately.</p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const normalized = watchInput.trim().toUpperCase();
                if (!symbol.safeParse(normalized).success) {
                  setWatchError('Enter a supported symbol.');
                  return;
                }
                if (watched.includes(normalized)) {
                  setWatchError('This instrument is already on the watchlist.');
                  return;
                }
                if (watched.length >= 20) {
                  setWatchError('Watchlist is limited to 20 instruments.');
                  return;
                }
                setWatchInput('');
                saveWatchlist([...watched, normalized]);
              }}
            >
              <label>
                Watchlist symbol
                <input
                  value={watchInput}
                  maxLength={10}
                  onChange={(e) => {
                    setWatchInput(e.target.value);
                  }}
                />
              </label>
              <button type="submit" className="secondary">
                Add instrument
              </button>
            </form>
            {!watched.length && <p>No instruments saved.</p>}
            <ul>
              {watched.map((item, index) => (
                <li key={item}>
                  <button
                    type="button"
                    className="secondary"
                    aria-pressed={selection?.symbol === item}
                    onClick={() => {
                      load(item);
                    }}
                  >
                    {item}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={'Move ' + item + ' earlier'}
                    disabled={index === 0}
                    onClick={() => {
                      const next = [...watched];
                      next.splice(index, 1);
                      next.splice(index - 1, 0, item);
                      saveWatchlist(next);
                    }}
                  >
                    Earlier
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={'Remove ' + item}
                    onClick={() => {
                      saveWatchlist(watched.filter((value) => value !== item));
                    }}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
            {watchError && <p role="status">{watchError}</p>}
            {watchDraft && (
              <button
                className="secondary"
                onClick={() => {
                  saveWatchlist(watchDraft);
                }}
              >
                Retry watchlist save
              </button>
            )}
          </section>
        )}
        <div className="market-content">
          <p className="terminal-subtle">
            Continuous monitoring unavailable. Quotes and trades are reported observations.
          </p>
          <form
            className="card"
            onSubmit={(event) => {
              event.preventDefault();
              load(ticker);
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
            <div className="actions">
              <button type="submit">Load market data</button>
              {[1, 7, 30].map((days) => (
                <button
                  type="button"
                  className="secondary"
                  key={days}
                  onClick={() => {
                    const range = calendarPreset(days);
                    setStart(range.start);
                    setEnd(range.end);
                  }}
                >
                  {days === 1 ? 'Today UTC' : String(days) + ' days UTC'}
                </button>
              ))}
            </div>
            {error && <p role="alert">{error}</p>}
          </form>
          {research?.draft && (
            <InstrumentResearch draft={research.draft} existing={mission} controller={research} />
          )}
          {selection && (
            <>
              <div className="grid two">
                <section className="card">
                  <h2>{selection.symbol} quote</h2>
                  <Readout state={quote} />
                  {quote.data ? (
                    <dl>
                      <div>
                        <dt>Bid</dt>
                        <dd>{quote.data.bidPrice ?? 'Unavailable'}</dd>
                      </div>
                      <div>
                        <dt>Ask</dt>
                        <dd>{quote.data.askPrice ?? 'Unavailable'}</dd>
                      </div>
                      <div>
                        <dt>Bid–ask spread</dt>
                        <dd>
                          {bidAskSpread(quote.data.bidPrice, quote.data.askPrice) ?? 'Unavailable'}
                        </dd>
                      </div>
                      <div>
                        <dt>Source · {quote.data.feed.toUpperCase()}</dt>
                        <dd title={quote.data.observedAt}>
                          {localTimestamp(quote.data.observedAt)}
                        </dd>
                      </div>
                    </dl>
                  ) : quote.data === null ? (
                    <p>No quote returned.</p>
                  ) : null}
                  {quote.data && quote.now - Date.parse(quote.data.observedAt) > 120000 && (
                    <p className="stale-observation">Stale observation · older than 2 minutes</p>
                  )}
                </section>
                <section className="card">
                  <h2>{selection.symbol} trade</h2>
                  <Readout state={trade} />
                  {trade.data ? (
                    <dl>
                      <div>
                        <dt>Last reported trade</dt>
                        <dd>{trade.data.tradePrice}</dd>
                      </div>
                      <div>
                        <dt>Trade quantity</dt>
                        <dd>{trade.data.size}</dd>
                      </div>
                      <div>
                        <dt>Source · {trade.data.feed.toUpperCase()}</dt>
                        <dd title={trade.data.observedAt}>
                          {localTimestamp(trade.data.observedAt)}
                        </dd>
                      </div>
                    </dl>
                  ) : trade.data === null ? (
                    <p>No trade returned.</p>
                  ) : null}
                  <p>
                    {clock.data
                      ? clock.data.isOpen
                        ? 'Market open'
                        : 'Market closed'
                      : 'Market session unavailable'}
                  </p>
                  {trade.data && trade.now - Date.parse(trade.data.observedAt) > 120000 && (
                    <p className="stale-observation">Stale observation · older than 2 minutes</p>
                  )}
                </section>
              </div>
              <section className="card">
                <h2>Historical bars and volume</h2>
                <Readout state={bars} />
                {bars.data &&
                  (bars.data.bars.length ? (
                    <>
                      <p>
                        Feed {bars.data.bars[0]?.feed.toUpperCase()} · UTC source timestamps ·{' '}
                        {new URLSearchParams(selection.query).get('timeframe')} ·{' '}
                        {new URLSearchParams(selection.query).get('start')?.slice(0, 10)} through{' '}
                        {new URLSearchParams(selection.query).get('end')?.slice(0, 10)}
                      </p>
                      <Candles key={selection.query + page} bars={bars.data.bars} />
                    </>
                  ) : (
                    <p>No bars returned for this range.</p>
                  ))}
                {bars.data?.nextPageToken && (
                  <button
                    onClick={() => {
                      setPage(
                        '&' +
                          new URLSearchParams({
                            pageToken: bars.data?.nextPageToken ?? '',
                          }).toString(),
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
      </div>
    </div>
  );
}
