import { useRef, useState } from 'react';
import { NavLink, Route, Routes, useNavigate } from 'react-router-dom';
import { Diagnostics, MarketMonitor, OperationalOverview } from './operational.js';
import { missionDraft, strategyDraft } from './contracts.js';
import { useInstrumentDraft } from './use-instrument-draft.js';
import {
  Activity,
  Bot,
  BrainCircuit,
  ChevronLeft,
  FlaskConical,
  Gauge,
  LayoutDashboard,
  Menu,
  Search,
  Settings,
  ShieldCheck,
  Swords,
  Target,
  Trophy,
  WalletCards,
  X,
} from 'lucide-react';
import {
  readStore,
  objectiveSchema,
  saveStore,
  strategySchema,
  type Objective,
  type SandboxStore,
  type Strategy,
} from './contracts.js';

const groups = [
  [
    'Operations',
    [
      ['Command Center', '/', LayoutDashboard],
      ['Market Monitor', '/market', Activity],
      ['Portfolio', '/portfolio', WalletCards],
      ['Trade Journal', '/journal', Search],
    ],
  ],
  [
    'Investment Intelligence',
    [
      ['Research Missions', '/missions', FlaskConical],
      ['AI Agents', '/agents', Bot],
      ['Strategy Proposals', '/proposals', BrainCircuit],
      ['Strategy Workshop', '/workshop', Settings],
      ['Strategy Arena', '/arena', Swords],
      ['Backtesting Laboratory', '/backtesting', Gauge],
      ['Learning Center', '/learning', BrainCircuit],
    ],
  ],
  [
    'Progression',
    [
      ['Investment Objectives', '/objectives', Target],
      ['Performance Campaign', '/campaign', Gauge],
      ['Achievements', '/achievements', Trophy],
    ],
  ],
  [
    'Administration',
    [
      ['Risk Management', '/risk', ShieldCheck],
      ['Diagnostics', '/diagnostics', Activity],
      ['Settings', '/settings', Settings],
    ],
  ],
] as const;

type SaveSandbox = (store: SandboxStore) => boolean;

function downloadDraft(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
const firstChallenger = {
  id: 'adaptive',
  name: 'Adaptive Market Regime',
  status: 'PAPER VALIDATION',
  ret: '8.7%',
  draw: '6.1%',
  score: 'Preferred',
  note: 'Promising evidence; requires forward paper validation.',
};
const challengers = [
  firstChallenger,
  {
    id: 'sector',
    name: 'Sector Rotation',
    status: 'REJECTED',
    ret: '10.2%',
    draw: '12.8%',
    score: 'Risk breach',
    note: 'Highest return, but violates the unchanged drawdown constraint.',
  },
  {
    id: 'volatility',
    name: 'Volatility-Adjusted Hybrid',
    status: 'INCONCLUSIVE',
    ret: '7.4%',
    draw: '5.2%',
    score: 'More evidence',
    note: 'Lower drawdown; insufficient out-of-sample coverage.',
  },
];

export function App() {
  const navigate = useNavigate();
  const [operational, setOperational] = useState(
    () => new URLSearchParams(window.location.search).get('mode') === 'operational',
  );
  const [collapsed, setCollapsed] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [loaded] = useState(readStore);
  const [store, setStoreState] = useState(loaded.store);
  const expected = useRef(loaded.raw);
  const [failed, setFailed] = useState<SandboxStore>();
  const [watchlistRecovery, setWatchlistRecovery] = useState(loaded.watchlistRecovery);
  const [watchlistResetStatus, setWatchlistResetStatus] = useState('');
  const persistStore = (next: SandboxStore, resetWatchlist = false) => {
    try {
      expected.current = saveStore(
        next,
        expected.current ?? null,
        resetWatchlist ? undefined : watchlistRecovery,
      );
      setStoreState(next);
      setFailed(undefined);
      return true;
    } catch {
      setFailed(next);
      return false;
    }
  };
  const setStore: SaveSandbox = (next) => persistStore(next);
  const research = useInstrumentDraft(store.mission, (mission) => setStore({ ...store, mission }));
  return (
    <div className="app">
      <aside className={`${collapsed ? 'collapsed' : ''} ${mobile ? 'open' : ''}`}>
        <div className="brand">
          <div className="mark">TD</div>
          <div>
            <strong>TradingDesk</strong>
            <span>Investment Intelligence</span>
          </div>
          <button
            className="icon mobile-close"
            onClick={() => {
              setMobile(false);
            }}
            aria-label="Close navigation"
          >
            <X />
          </button>
        </div>
        <nav>
          {groups.map(([title, items]) => (
            <section key={title}>
              <h2>{title}</h2>
              {items.map(([label, to, Icon]) => (
                <NavLink
                  key={to}
                  to={to}
                  onClick={(event) => {
                    if (
                      research.draft &&
                      to !== '/market' &&
                      !event.metaKey &&
                      !event.ctrlKey &&
                      !event.shiftKey &&
                      !event.altKey
                    ) {
                      event.preventDefault();
                      research.leave(() => {
                        setMobile(false);
                        void navigate(to);
                      });
                      return;
                    }
                    setMobile(false);
                  }}
                >
                  <Icon />
                  <span>{label}</span>
                </NavLink>
              ))}
            </section>
          ))}
        </nav>
        <button
          className="collapse"
          onClick={() => {
            setCollapsed(!collapsed);
          }}
        >
          <ChevronLeft />
          <span>Collapse navigation</span>
        </button>
      </aside>
      <main>
        <header>
          <button
            className="icon menu"
            onClick={() => {
              setMobile(true);
            }}
            aria-label="Open navigation"
          >
            <Menu />
          </button>
          <div className="mode">
            <b>{operational ? 'OPERATIONAL_READ_ONLY' : 'DEMONSTRATION'}</b>
            <span>{operational ? 'Approved paper services' : 'Fictional data · no execution'}</span>
          </div>
          <button
            className="secondary"
            onClick={() => {
              research.leave(() => {
                setOperational(!operational);
              });
            }}
          >
            {operational ? 'Show demonstration' : 'Show operational'}
          </button>
          {!operational && (
            <div className="status">
              <span className="pill blue">PAPER</span>
              <span className="health">● System healthy</span>
              <span>Market closed</span>
              <span>10:42 CST</span>
            </div>
          )}
        </header>
        {loaded.warning && (
          <p className="notice" role="alert">
            {loaded.warning}
          </p>
        )}
        {watchlistRecovery && (
          <section className="notice" role="alert">
            The saved research watchlist is invalid and has been isolated. Other valid sandbox
            records are available. Reset replaces only the watchlist with an empty list.
            <div className="actions">
              <button
                className="secondary"
                onClick={() => {
                  downloadDraft('tradingdesk-invalid-watchlist.json', watchlistRecovery.original);
                }}
              >
                Export invalid watchlist
              </button>
              <button
                className="secondary"
                onClick={() => {
                  if (persistStore({ ...store, watchlist: [] }, true)) {
                    setWatchlistRecovery(undefined);
                    setWatchlistResetStatus(
                      'Watchlist reset saved. Other valid sandbox records were kept.',
                    );
                  }
                }}
              >
                Reset watchlist
              </button>
            </div>
          </section>
        )}
        {watchlistResetStatus && (
          <p className="notice" role="status">
            {watchlistResetStatus}
          </p>
        )}
        {research.pending && (
          <section className="notice" role="alertdialog" aria-label="Unsaved research draft">
            <p>Keep your research draft before continuing?</p>
            {research.status && <p role="status">{research.status}</p>}
            <div className="actions">
              <button onClick={research.save}>Save draft and continue</button>
              <button className="secondary" onClick={research.discard}>
                Discard changes and continue
              </button>
              <button className="secondary" onClick={research.cancel}>
                Cancel transition
              </button>
            </div>
          </section>
        )}
        {failed && (
          <div className="notice" role="alert">
            Sandbox save failed. Your changes are unsaved. Retry after restoring storage access. If
            saved data changed in another tab, export your draft before reloading.
            <button
              className="secondary"
              onClick={() => {
                downloadDraft('tradingdesk-unsaved-recovery.json', failed);
              }}
            >
              Export unsaved recovery copy
            </button>
          </div>
        )}
        <Routes>
          <Route
            path="/"
            element={operational ? <OperationalOverview key="overview" /> : <Dashboard />}
          />
          <Route
            path="/portfolio"
            element={
              operational ? <OperationalOverview key="portfolio" portfolio /> : <Unavailable />
            }
          />
          <Route
            path="/market"
            element={
              operational ? (
                <MarketMonitor
                  watchlist={store.watchlist}
                  mission={store.mission}
                  {...(!watchlistRecovery && {
                    onSaveWatchlist: (watchlist: string[]) => setStore({ ...store, watchlist }),
                  })}
                  research={research}
                />
              ) : (
                <Unavailable />
              )
            }
          />
          <Route path="/diagnostics" element={operational ? <Diagnostics /> : <Unavailable />} />
          {operational ? (
            <Route path="*" element={<Unavailable />} />
          ) : (
            <>
              <Route
                path="/objectives"
                element={<Objectives store={store} setStore={setStore} />}
              />
              <Route path="/missions" element={<Missions store={store} setStore={setStore} />} />
              <Route path="/proposals" element={<Proposals store={store} setStore={setStore} />} />
              <Route path="/workshop" element={<Workshop store={store} setStore={setStore} />} />
              <Route path="/arena" element={<Arena store={store} setStore={setStore} />} />
              <Route path="/agents" element={<Agents />} />
              <Route path="/learning" element={<Learning />} />
              <Route path="/campaign" element={<Campaign />} />
              <Route path="/achievements" element={<Achievements />} />
              <Route path="*" element={<Unavailable />} />
            </>
          )}
        </Routes>
      </main>
    </div>
  );
}

function Page({
  eyebrow,
  title,
  children,
  action,
}: {
  eyebrow: string;
  title: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="page">
      <div className="page-title">
        <div>
          <span>{eyebrow}</span>
          <h1>{title}</h1>
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}
const Card = ({
  title,
  children,
  className = '',
}: {
  title: string;
  children: React.ReactNode;
  className?: string;
}) => (
  <section className={`card ${className}`}>
    <h2>{title}</h2>
    {children}
  </section>
);
const Stat = ({ label, value, sub }: { label: string; value: string; sub: string }) => (
  <div className="stat">
    <span>{label}</span>
    <strong>{value}</strong>
    <small>{sub}</small>
  </div>
);

function Dashboard() {
  return (
    <Page
      eyebrow="Executive overview"
      title="Command Center"
      action={<button className="secondary">Daily briefing</button>}
    >
      <div className="notice">
        <b>Demonstration environment</b> All financial results on this page are fixed, fictional
        examples. Operational portfolio data is unavailable.
      </div>
      <div className="stats">
        <Stat label="Illustrative portfolio" value="$1,248,630" sub="Fictional · +0.42% today" />
        <Stat label="Validated baseline" value="6.0%" sub="Illustrative annualized return" />
        <Stat label="Research objective" value="9.0%" sub="Risk limits unchanged" />
        <Stat label="Research budget" value="$18,420" sub="of fictional $25,000 remaining" />
      </div>
      <div className="grid two">
        <Card title="Performance trajectory">
          <div className="chart">
            <svg
              viewBox="0 0 600 180"
              role="img"
              aria-label="Fictional portfolio and benchmark chart"
            >
              <path
                className="area"
                d="M0 160 L0 145 60 132 120 138 180 104 240 112 300 80 360 91 420 51 480 62 540 29 600 38 L600 180Z"
              />
              <path
                className="line"
                d="M0 145 60 132 120 138 180 104 240 112 300 80 360 91 420 51 480 62 540 29 600 38"
              />
              <path
                className="benchmark"
                d="M0 151 60 148 120 131 180 126 240 115 300 107 360 94 420 83 480 78 540 68 600 60"
              />
            </svg>
            <div className="legend">
              <span>● Baseline Hybrid</span>
              <span>— Benchmark</span>
            </div>
          </div>
        </Card>
        <Card title="Owner attention">
          <ul className="attention">
            <li>
              <b>Review challenger evidence</b>
              <span>Adaptive Market Regime awaits a sandbox decision.</span>
              <em>HIGH</em>
            </li>
            <li>
              <b>Experiment inconclusive</b>
              <span>Volatility model needs broader regime coverage.</span>
              <em>MEDIUM</em>
            </li>
            <li>
              <b>Budget threshold</b>
              <span>Research Mission RM-104 has used 73%.</span>
              <em>WATCH</em>
            </li>
          </ul>
        </Card>
      </div>
      <div className="grid three">
        <Card title="Research operations">
          <Stat label="Active missions" value="3" sub="2 experimenting · 1 review" />
          <Stat label="Agent tasks" value="12" sub="7 complete · 1 failed" />
        </Card>
        <Card title="Continuous improvement">
          <div className="progress-label">
            <span>Evidence plan</span>
            <b>7 / 11 gates</b>
          </div>
          <div className="progress">
            <i style={{ width: '64%' }} />
          </div>
          <p>
            Champion: <b>Baseline Hybrid v1.0</b>
          </p>
          <p>
            Leading challenger: <b>Adaptive Market Regime</b>
          </p>
        </Card>
        <Card title="Capability status">
          <dl>
            <div>
              <dt>Operational brokerage</dt>
              <dd>Read-only contract</dd>
            </div>
            <div>
              <dt>AI research</dt>
              <dd>Unavailable</dd>
            </div>
            <div>
              <dt>Strategy execution</dt>
              <dd>Not authorized</dd>
            </div>
          </dl>
        </Card>
      </div>
    </Page>
  );
}

function Objectives({ store, setStore }: { store: SandboxStore; setStore: SaveSandbox }) {
  const existing = store.objectives[0];
  const [form, setForm] = useState<Omit<Objective, 'id' | 'updatedAt'>>(
    existing ?? {
      name: 'Improve risk-adjusted performance',
      targetReturn: '9.0',
      baselineReturn: '6.0',
      maxDrawdown: '6.5',
      benchmark: 'S&P 500',
      horizon: '3–5 years',
      budget: '25000',
      instructions: 'Improve annualized return toward 9% without increasing existing risk limits.',
    },
  );
  const [message, setMessage] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof Objective, string>>>({});
  const update = (k: keyof typeof form, v: string) => {
    setForm({ ...form, [k]: v });
    setMessage('');
  };
  const save = () => {
    const candidate = {
      ...form,
      id: existing?.id ?? crypto.randomUUID(),
      updatedAt: new Date().toISOString(),
    };
    const result = objectiveSchema.safeParse(candidate);
    if (!result.success) {
      const errors: Partial<Record<keyof Objective, string>> = {};
      for (const issue of result.error.issues) {
        const field = issue.path[0] as keyof Objective;
        errors[field] ??= issue.message;
      }
      setFieldErrors(errors);
      setMessage('');
      return;
    }
    setFieldErrors({});
    setMessage('');
    if (!setStore({ ...store, objectives: [result.data, ...store.objectives.slice(1)] })) return;
    setMessage('Sandbox objective saved locally. No research was started.');
  };
  return (
    <Page
      eyebrow="Owner-directed research"
      title="Investment Objectives"
      action={<button onClick={save}>Save sandbox draft</button>}
    >
      <div className="notice">
        <b>Desired outcome ≠ authorization.</b> Return targets never relax risk constraints or
        authorize research, validation, or deployment.
      </div>
      <div className="grid objective">
        <Card title="Objective definition">
          <div className="form-grid">
            <label>
              Objective name
              <input
                value={form.name}
                onChange={(e) => {
                  update('name', e.target.value);
                }}
              />
            </label>
            <label>
              Target annualized return (%)
              <input
                inputMode="decimal"
                value={form.targetReturn}
                onChange={(e) => {
                  update('targetReturn', e.target.value);
                }}
              />
            </label>
            <label>
              Validated baseline reference (%)
              <input
                value={form.baselineReturn}
                onChange={(e) => {
                  update('baselineReturn', e.target.value);
                }}
                readOnly
              />
            </label>
            <label>
              Maximum validation drawdown (%)
              <input
                value={form.maxDrawdown}
                onChange={(e) => {
                  update('maxDrawdown', e.target.value);
                }}
              />
            </label>
            <label>
              Benchmark
              <select
                value={form.benchmark}
                onChange={(e) => {
                  update('benchmark', e.target.value);
                }}
              >
                <option>S&amp;P 500</option>
                <option>60/40 Portfolio</option>
              </select>
            </label>
            <label>
              Investment horizon
              <select
                value={form.horizon}
                onChange={(e) => {
                  update('horizon', e.target.value);
                }}
              >
                <option>3–5 years</option>
                <option>5–10 years</option>
              </select>
            </label>
            <label>
              Research budget (USD)
              <input
                value={form.budget}
                onChange={(e) => {
                  update('budget', e.target.value);
                }}
              />
            </label>
            <label className="wide">
              Owner instructions
              <textarea
                value={form.instructions}
                onChange={(e) => {
                  update('instructions', e.target.value);
                }}
              />
            </label>
          </div>
          {Object.entries(fieldErrors).length > 0 && (
            <ul role="alert">
              {Object.entries(fieldErrors).map(([field, error]) => (
                <li key={field}>
                  {(
                    {
                      targetReturn: 'Target return',
                      baselineReturn: 'Baseline return',
                      maxDrawdown: 'Maximum drawdown',
                      budget: 'Research budget',
                      horizon: 'Investment horizon',
                    } as Record<string, string>
                  )[field] ?? field}
                  : {error}
                </li>
              ))}
            </ul>
          )}
          {message && (
            <p className="success" role="status">
              {message}
            </p>
          )}
        </Card>
        <Card title="Constraint lock">
          <div className="lock">
            <ShieldCheck />
            <b>Existing risk limits preserved</b>
            <p>
              Changing the performance objective does not alter maximum drawdown, exposure,
              leverage, or authorization controls.
            </p>
          </div>
          <h3>Authorization ladder</h3>
          <ol className="ladder">
            <li className="active">Draft objective</li>
            <li>Authorize research</li>
            <li>Authorize experiments</li>
            <li>Begin paper validation</li>
            <li>Promote validated paper strategy</li>
          </ol>
        </Card>
      </div>
    </Page>
  );
}

function Missions({ store, setStore }: { store: SandboxStore; setStore: SaveSandbox }) {
  const [name, setName] = useState(store.mission?.name ?? 'Regime-aware improvement study');
  const [scope, setScope] = useState(
    store.mission?.scope ??
      'Develop and compare alternatives while preserving existing risk constraints.',
  );
  const [message, setMessage] = useState('');
  return (
    <Page
      eyebrow="Research planning"
      title="Research Missions"
      action={
        <button
          onClick={() => {
            const result = missionDraft.safeParse({ name, scope });
            if (!result.success) {
              setMessage('Enter a mission name and scope.');
              return;
            }
            setMessage('');
            if (!setStore({ ...store, mission: { ...store.mission, ...result.data } })) return;
            setMessage('Sandbox mission saved locally.');
          }}
        >
          Save mission draft
        </button>
      }
    >
      <div className="grid two">
        <Card title={store.mission?.research ? 'Sandbox instrument mission' : 'Mission RM-104'}>
          {store.mission?.research && (
            <p>
              {store.mission.research.instrument} · {store.mission.research.objective}
              {store.mission.research.constraints &&
                ' · Constraints: ' + store.mission.research.constraints}
            </p>
          )}
          <label>
            Mission name
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </label>
          <label>
            Natural-language scope
            <textarea
              value={scope}
              maxLength={2000}
              onChange={(e) => {
                setScope(e.target.value);
              }}
            />
          </label>
          <div className="tags">
            <span>DRAFT</span>
            <span>$6,500 experiment cap</span>
            <span>No execution</span>
          </div>
          {message && <p role="status">{message}</p>}
        </Card>
        <Card title="Demonstration activity">
          <div className="timeline">
            <div>
              <b>Objective interpreted</b>
              <span>Fictional · 09:12</span>
              <p>Constraints separated from desired outcome.</p>
            </div>
            <div>
              <b>Three hypotheses proposed</b>
              <span>Fictional · 09:34</span>
              <p>Regime, sector, and volatility adaptations.</p>
            </div>
            <div>
              <b>Independent critique</b>
              <span>Fictional · 10:08</span>
              <p>Sector challenger flagged for drawdown breach.</p>
            </div>
          </div>
        </Card>
      </div>
    </Page>
  );
}

function Proposals({ store, setStore }: { store: SandboxStore; setStore: SaveSandbox }) {
  const [selected, setSelected] = useState(firstChallenger);
  const [feedback, setFeedback] = useState(store.feedback?.[firstChallenger.id] ?? '');
  const decide = (decision: string) => {
    setStore({
      ...store,
      decisions: { ...store.decisions, [selected.id]: decision },
      feedback: { ...store.feedback, [selected.id]: feedback },
    });
  };
  return (
    <Page eyebrow="Fictional strategy evidence" title="Strategy Proposals">
      <div className="proposal-layout">
        <div className="proposal-list">
          {challengers.map((p) => (
            <button
              className={selected.id === p.id ? 'selected' : ''}
              onClick={() => {
                setSelected(p);
                setFeedback(store.feedback?.[p.id] ?? '');
              }}
              key={p.id}
            >
              <span>{p.status}</span>
              <b>{p.name}</b>
              <small>{p.note}</small>
            </button>
          ))}
        </div>
        <Card title={selected.name}>
          <div className="comparison">
            <Stat label="Illustrative return" value={selected.ret} sub="Not a forecast" />
            <Stat label="Max drawdown" value={selected.draw} sub="Fictional validation" />
            <Stat label="Review outcome" value={selected.score} sub="Independent demo review" />
          </div>
          <h3>Evidence summary</h3>
          <p>
            {selected.note} Results use a fixed demonstration dataset and do not change when a
            configuration is edited.
          </p>
          <div className="evidence">
            <span>Out-of-sample: 24 months</span>
            <span>Sample: 1,248 sessions</span>
            <span>Costs included: illustrative</span>
          </div>
          <label>
            Owner feedback
            <textarea
              value={feedback}
              maxLength={2000}
              onChange={(e) => {
                setFeedback(e.target.value);
              }}
              placeholder="Request additional evidence or explain your decision"
            />
          </label>
          <div className="actions">
            <button
              onClick={() => {
                decide('ACCEPTED_FOR_SANDBOX_VALIDATION');
              }}
            >
              Accept for sandbox validation
            </button>
            <button
              className="secondary"
              onClick={() => {
                decide('REVISION_REQUESTED');
              }}
            >
              Request revision
            </button>
            <button
              className="danger"
              onClick={() => {
                decide('REJECTED');
              }}
            >
              Reject
            </button>
          </div>
          {store.decisions[selected.id] && (
            <p className="success">
              Recorded: {store.decisions[selected.id]}. This is not deployment authorization.
            </p>
          )}
        </Card>
      </div>
    </Page>
  );
}

function Workshop({ store, setStore }: { store: SandboxStore; setStore: SaveSandbox }) {
  const current = store.strategies[0];
  const [clone, setClone] = useState(false);
  const [inspected, setInspected] = useState<Strategy>();
  const [restoring, setRestoring] = useState<Strategy>();
  const [dirty, setDirty] = useState(false);
  const [form, setForm] = useState<Omit<Strategy, 'id' | 'updatedAt' | 'restoredFromVersion'>>(
    current ?? {
      name: 'Adaptive Market Regime — Sandbox',
      version: 1,
      parent: 'Adaptive Market Regime',
      thesis: 'Adjust allocation bands using a bounded, reviewable market regime signal.',
      equityWeight: '60',
      bondWeight: '30',
      cashWeight: '10',
    },
  );
  const [message, setMessage] = useState('');
  const update = (k: keyof typeof form, v: string) => {
    setForm({ ...form, [k]: v });
    setDirty(true);
    setMessage('');
  };
  const loadVersion = (version: Strategy) => {
    if (dirty && !window.confirm('Discard unsaved strategy edits and load this version?')) return;
    setRestoring(version);
    setClone(false);
    setDirty(true);
    setForm(version);
    setMessage('Historical configuration loaded into an unsaved draft.');
  };
  const save = () => {
    const config = strategyDraft.safeParse({
      name: form.name,
      version: form.version,
      parent: form.parent,
      thesis: form.thesis,
      equityWeight: form.equityWeight,
      bondWeight: form.bondWeight,
      cashWeight: form.cashWeight,
    });
    if (!config.success) {
      setMessage('Check the required fields and enter nonnegative weights totaling exactly 100%.');
      return;
    }
    const id = clone ? crypto.randomUUID() : (restoring?.id ?? current?.id ?? crypto.randomUUID());
    const latest = Math.max(
      0,
      ...store.strategies.filter((item) => item.id === id).map((item) => item.version),
    );
    const result = strategySchema.safeParse({
      ...config.data,
      id,
      version: latest + 1,
      ...(restoring && !clone ? { restoredFromVersion: restoring.version } : {}),
      updatedAt: new Date().toISOString(),
    });
    if (!result.success) {
      setMessage('Review the configuration fields.');
      return;
    }
    setMessage('');
    if (!setStore({ ...store, strategies: [result.data, ...store.strategies] })) return;
    setClone(false);
    setRestoring(undefined);
    setDirty(false);
    setForm(result.data);
    setMessage(`Saved version ${String(result.data.version)}. No results were generated.`);
  };
  const exportDraft = () => {
    const { name, version, parent, thesis, equityWeight, bondWeight, cashWeight } = form;
    const blob = new Blob(
      [
        JSON.stringify(
          { name, version, parent, thesis, equityWeight, bondWeight, cashWeight },
          null,
          2,
        ),
      ],
      { type: 'application/json' },
    );
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'strategy-draft.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Page
      eyebrow="Sandbox configuration"
      title="Strategy Workshop"
      action={
        <div className="actions">
          <button className="secondary" onClick={exportDraft}>
            Export
          </button>
          <button onClick={save}>Save new version</button>
        </div>
      }
    >
      <div className="notice">
        <b>Configuration only.</b> Editing a draft does not run a backtest, improve performance, or
        deploy a strategy.
      </div>
      <div className="grid objective">
        <Card title="Strategy editor">
          <button
            className="secondary"
            onClick={() => {
              setClone(true);
              setRestoring(undefined);
              setDirty(true);
              setForm({ ...form, name: form.name + ' copy', parent: form.name });
              setMessage('Clone prepared. Save to create a separate strategy.');
            }}
          >
            Clone as draft
          </button>
          <label>
            Import strategy JSON
            <input
              type="file"
              accept=".json,application/json"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                event.target.value = '';
                if (
                  dirty &&
                  !window.confirm('Discard unsaved strategy edits and import this draft?')
                )
                  return;
                if (file.size > 16000) {
                  setMessage('Import exceeds 16 KB.');
                  return;
                }
                void file
                  .text()
                  .then((raw) => {
                    const imported = strategyDraft.parse(JSON.parse(raw));
                    setForm(imported);
                    setClone(true);
                    setRestoring(undefined);
                    setDirty(true);
                    setMessage('Import validated. Save to create a separate local draft.');
                  })
                  .catch(() => {
                    setMessage('Invalid strategy configuration.');
                  });
              }}
            />
          </label>
          <div className="form-grid">
            <label className="wide">
              Strategy name
              <input
                value={form.name}
                onChange={(e) => {
                  update('name', e.target.value);
                }}
              />
            </label>
            <label>
              Equity weight (%)
              <input
                value={form.equityWeight}
                onChange={(e) => {
                  update('equityWeight', e.target.value);
                }}
              />
            </label>
            <label>
              Bond weight (%)
              <input
                value={form.bondWeight}
                onChange={(e) => {
                  update('bondWeight', e.target.value);
                }}
              />
            </label>
            <label>
              Cash weight (%)
              <input
                value={form.cashWeight}
                onChange={(e) => {
                  update('cashWeight', e.target.value);
                }}
              />
            </label>
            <label className="wide">
              Investment thesis
              <textarea
                value={form.thesis}
                onChange={(e) => {
                  update('thesis', e.target.value);
                }}
              />
            </label>
          </div>
          <div className="weightbar">
            <i style={{ width: `${form.equityWeight}%` }} />
            <i style={{ width: `${form.bondWeight}%` }} />
            <i />
          </div>
          {message && (
            <p className={message.startsWith('Saved') ? 'success' : 'error'}>{message}</p>
          )}
        </Card>
        <Card title="Version history">
          {inspected && (
            <section aria-label="Historical version comparison">
              <h3>
                {inspected.name} · Version {inspected.version}
              </h3>
              <p>
                Strategy ID {inspected.id}. Saved {inspected.updatedAt}.
              </p>
              <table>
                <thead>
                  <tr>
                    <th>Configuration</th>
                    <th>Saved version</th>
                    <th>Current draft</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ['name', 'Name'],
                      ['version', 'Version'],
                      ['parent', 'Parent'],
                      ['thesis', 'Thesis'],
                      ['equityWeight', 'Equity weight'],
                      ['bondWeight', 'Bond weight'],
                      ['cashWeight', 'Cash weight'],
                    ] as const
                  ).map(([field, label]) => (
                    <tr key={field}>
                      <th scope="row">{label}</th>
                      <td>{inspected[field] ?? 'None'}</td>
                      <td>{form[field] ?? 'None'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button
                className="secondary"
                onClick={() => {
                  loadVersion(inspected);
                }}
              >
                Load into editable draft
              </button>
            </section>
          )}
          {store.strategies.length === 0 ? (
            <div className="empty">No saved versions yet.</div>
          ) : (
            store.strategies.map((s, i) => (
              <div className="version" key={`${s.id}-${String(i)}`}>
                <b>
                  v{s.version} · {s.name}
                </b>
                <span>{new Date(s.updatedAt).toLocaleString()}</span>
                <small>
                  {s.equityWeight}/{s.bondWeight}/{s.cashWeight} allocation
                </small>
                {s.restoredFromVersion !== undefined && (
                  <small>Restored from version {s.restoredFromVersion}</small>
                )}
                <button
                  className="secondary"
                  onClick={() => {
                    setInspected(s);
                  }}
                >
                  Inspect {s.name} v{s.version}
                </button>
              </div>
            ))
          )}
        </Card>
      </div>
    </Page>
  );
}

function Arena({ store, setStore }: { store: SandboxStore; setStore: SaveSandbox }) {
  const [name, setName] = useState(store.competition?.name ?? 'Research competition');
  const [strategyIds, setStrategyIds] = useState(store.competition?.strategyIds ?? []);
  const [saved, setSaved] = useState(false);
  const strategies = [...new Set(store.strategies.map((strategy) => strategy.id))].slice(0, 12);
  const [running, setRunning] = useState(false);
  return (
    <Page
      eyebrow="Demonstration competition"
      title="Strategy Arena"
      action={
        <button
          onClick={() => {
            setRunning(true);
          }}
        >
          Run fixed replay
        </button>
      }
    >
      <div className="notice">
        <b>Historical replay demonstration.</b> This uses fixed fictional results, not an
        authoritative backtest.
      </div>
      <div className="grid two">
        <Card title="Competition configuration">
          <label>
            Sandbox competition name
            <input
              value={name}
              maxLength={100}
              onChange={(e) => {
                setName(e.target.value);
                setSaved(false);
              }}
            />
          </label>
          {strategies.map((id) => (
            <label key={id}>
              <span>
                <input
                  type="checkbox"
                  checked={strategyIds.includes(id)}
                  onChange={(e) => {
                    setStrategyIds(
                      e.target.checked
                        ? [...strategyIds, id]
                        : strategyIds.filter((selected) => selected !== id),
                    );
                    setSaved(false);
                  }}
                />
                {store.strategies.find((strategy) => strategy.id === id)?.name}
              </span>
            </label>
          ))}
          <button
            className="secondary"
            disabled={name.trim().length < 3}
            onClick={() => {
              setSaved(setStore({ ...store, competition: { name: name.trim(), strategyIds } }));
            }}
          >
            Save competition draft
          </button>
          {saved && (
            <p role="status">Saved locally. The fixed replay uses fictional contestants.</p>
          )}
          <label>
            Replay period
            <select>
              <option>2020 volatility regime · fictional</option>
            </select>
          </label>
          <label>
            Benchmark
            <select>
              <option>S&amp;P 500 demonstration series</option>
            </select>
          </label>
          <div className="contestants">
            <span>Baseline Hybrid v1.0</span>
            <span>Adaptive Market Regime</span>
            <span>Volatility-Adjusted Hybrid</span>
          </div>
        </Card>
        <Card title="Replay state">
          {running ? (
            <>
              <div className="race">
                <div style={{ width: '84%' }}>Adaptive · 8.7%</div>
                <div style={{ width: '66%' }}>Baseline · 6.0%</div>
                <div style={{ width: '73%' }}>Volatility · 7.4%</div>
              </div>
              <p className="success">Replay complete. Fixed illustrative evidence loaded.</p>
            </>
          ) : (
            <div className="empty">Configure the competition, then run the fixed replay.</div>
          )}
        </Card>
      </div>
    </Page>
  );
}

function Agents() {
  const [node, setNode] = useState('Strategy Architect');
  return (
    <Page eyebrow="Demonstration workflow" title="AI Agent Operations">
      <div className="grid objective">
        <Card title="Research workflow">
          <div className="workflow">
            {[
              'Chief Strategist',
              'Market Researcher',
              'Strategy Architect',
              'Quant Analyst',
              'Critical Reviewer',
              'Executive Reporter',
            ].map((n, i) => (
              <button
                key={n}
                className={node === n ? 'active' : ''}
                onClick={() => {
                  setNode(n);
                }}
              >
                <Bot />
                <b>{n}</b>
                <span>{i < 4 ? 'Demo complete' : 'Awaiting input'}</span>
              </button>
            ))}
          </div>
        </Card>
        <Card title={node}>
          <span className="pill blue">DEMONSTRATION TASK</span>
          <h3>Structured finding</h3>
          <p>
            Evaluated a bounded fictional hypothesis. Evidence and uncertainty are shown; private
            model reasoning is not exposed.
          </p>
          <dl>
            <div>
              <dt>Model version</dt>
              <dd>Demonstration only</dd>
            </div>
            <div>
              <dt>Authorized tools</dt>
              <dd>None connected</dd>
            </div>
            <div>
              <dt>Cost</dt>
              <dd>$0 operational</dd>
            </div>
          </dl>
        </Card>
      </div>
    </Page>
  );
}
function Learning() {
  return (
    <Page eyebrow="Validated knowledge design" title="Learning Center">
      <div className="grid three">
        <Card title="Validated lesson">
          <span className="pill green">RETAIN</span>
          <h3>Drawdown discipline</h3>
          <p>
            The highest fictional return was rejected because it breached the unchanged risk
            boundary.
          </p>
        </Card>
        <Card title="Rejected hypothesis">
          <span className="pill amber">ARCHIVE</span>
          <h3>Unbounded sector rotation</h3>
          <p>Evidence did not justify the increased concentration and turnover.</p>
        </Card>
        <Card title="Open question">
          <span className="pill blue">INVESTIGATE</span>
          <h3>Regime persistence</h3>
          <p>Additional forward paper evidence is required across market conditions.</p>
        </Card>
      </div>
    </Page>
  );
}
function Campaign() {
  return (
    <Page eyebrow="Evidence, not returns" title="Performance Campaign">
      <div className="campaign">
        <div>
          <span>Current chapter</span>
          <h2>Strengthen the evidence base</h2>
          <p>Complete methodological gates without relaxing financial controls.</p>
          <div className="progress">
            <i style={{ width: '64%' }} />
          </div>
        </div>
        <ol>
          <li className="done">Define objective and constraints</li>
          <li className="done">Generate independent alternatives</li>
          <li className="active">Expand out-of-sample coverage</li>
          <li>Complete forward paper validation</li>
          <li>Owner evidence review</li>
        </ol>
      </div>
    </Page>
  );
}
function Achievements() {
  return (
    <Page eyebrow="Responsible research progression" title="Achievements">
      <div className="grid three">
        <Card title="Evidence over excitement">
          <Trophy className="award" />
          <p>Rejected a higher-return demonstration that violated risk constraints.</p>
        </Card>
        <Card title="Reproducible research">
          <Trophy className="award muted" />
          <p>Locked until a future backend can preserve immutable experiment provenance.</p>
        </Card>
        <Card title="Learning discipline">
          <Trophy className="award" />
          <p>Recorded both a validated lesson and a rejected hypothesis.</p>
        </Card>
      </div>
    </Page>
  );
}
function Unavailable() {
  return (
    <Page eyebrow="Capability boundary" title="Not available in M02.5">
      <Card title="Operational capability unavailable">
        <div className="empty">
          <ShieldCheck />
          <b>This route is intentionally non-operational.</b>
          <p>
            The frontend exposes no trading, brokerage mutation, authoritative backtesting, or risk
            authorization controls.
          </p>
        </div>
      </Card>
    </Page>
  );
}
