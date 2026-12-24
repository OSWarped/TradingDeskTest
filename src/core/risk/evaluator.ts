import { Decimal, DecimalError } from '../money/decimal.js';
import { supportedCurrency, toCents } from '../money/money.js';
import { orderReasonCodes, type RiskReasonCode } from '../domain/risk-reasons.js';
import { canonicalJson, digest, type CanonicalValue } from './canonical.js';
import { nanosToMillisString, parseInstant, secondsToNanos } from './instant.js';
import { symbolPattern, validatePolicy, type ValidatedPolicy } from './policy.js';
import { assessDrawdown } from './drawdown.js';
import type { DecisionAttribution, RiskEvaluation, RiskStateEffects } from './contracts.js';

/**
 * Deterministic, fail-closed risk evaluation (DI-08, ADR 0015).
 *
 * `evaluateRisk` is a pure function of the validated policy, the untrusted
 * proposal and the snapshot. It reads no clock, network, environment or global
 * state. Every path that is not a complete pass of every rule returns REJECTED.
 *
 * Rounding policy (every value in USD cents unless stated):
 * - notional, slippage, fees and open-order reservations round UP (CEILING);
 * - cash and therefore available cash round DOWN (FLOOR);
 * - the cash reserve rounds UP (a larger reserve is stricter);
 * - percentage limits compare exactly by cross-multiplication, unrounded.
 */

const maxListLength = 1000;
const maxTextLength = 4096;
const identifierPattern = /^[!-~]{1,128}$/;
const activeAccountStatus = 'ACTIVE';
const blockingCodes = new Set<RiskReasonCode>([
  'CONFIG_INVALID',
  'INPUT_MISSING',
  'INPUT_INVALID',
  'ARITHMETIC_REFUSED',
  'CURRENCY_NOT_SUPPORTED',
]);
const hundred = Decimal.parse('100');
const tenThousand = Decimal.parse('10000');

class Refusal extends Error {
  public constructor(readonly code: RiskReasonCode) {
    super(code);
  }
}

type Source = Readonly<Record<string, unknown>>;

/** Collects refusals while reading untrusted input; never throws for bad input. */
class Reader {
  readonly codes: RiskReasonCode[] = [];

  public refuse(code: RiskReasonCode): null {
    this.codes.push(code);
    return null;
  }

  public object(value: unknown): Source | null {
    if (value === undefined || value === null) return this.refuse('INPUT_MISSING');
    if (typeof value !== 'object' || Array.isArray(value)) return this.refuse('INPUT_INVALID');
    return value as Source;
  }

  public list(value: unknown): readonly unknown[] | null {
    if (value === undefined || value === null) return this.refuse('INPUT_MISSING');
    if (!Array.isArray(value) || value.length > maxListLength) return this.refuse('INPUT_INVALID');
    return value as readonly unknown[];
  }

  public text(value: unknown, pattern: RegExp = identifierPattern): string | null {
    if (value === undefined || value === null) return this.refuse('INPUT_MISSING');
    if (typeof value !== 'string' || value.length > maxTextLength || !pattern.test(value))
      return this.refuse('INPUT_INVALID');
    return value;
  }

  public boolean(value: unknown): boolean | null {
    if (value === undefined || value === null) return this.refuse('INPUT_MISSING');
    if (typeof value !== 'boolean') return this.refuse('INPUT_INVALID');
    return value;
  }

  public decimal(value: unknown): Decimal | null {
    if (value === undefined || value === null) return this.refuse('INPUT_MISSING');
    try {
      return Decimal.parse(value);
    } catch (error) {
      return this.refuse(
        error instanceof DecimalError && error.code === 'DECIMAL_BOUNDS'
          ? 'ARITHMETIC_REFUSED'
          : 'INPUT_INVALID',
      );
    }
  }

  public instant(value: unknown): bigint | null {
    if (value === undefined || value === null) return this.refuse('INPUT_MISSING');
    const parsed = parseInstant(value);
    return parsed ?? this.refuse('INPUT_INVALID');
  }
}

interface Proposal {
  readonly id: string;
  readonly symbol: string;
  /** Outside the allow-list: only a sell of held shares can pass (SELL-only rule). */
  readonly offList: boolean;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: Decimal;
  readonly limitPrice: Decimal;
}

interface Position {
  readonly symbol: string;
  readonly quantity: Decimal;
  readonly short: boolean;
}

interface Order {
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly remaining: Decimal;
  readonly limitPrice: Decimal;
}

interface Snapshot {
  readonly evaluatedAt: bigint;
  readonly executionMode: string;
  readonly account: {
    readonly asOf: bigint;
    readonly status: string;
    readonly cash: Decimal;
    readonly equity: Decimal;
    readonly lastEquity: Decimal;
    readonly tradingBlocked: boolean;
    readonly accountBlocked: boolean;
  };
  readonly positionsAsOf: bigint;
  readonly positions: readonly Position[];
  readonly ordersAsOf: bigint;
  readonly orders: readonly Order[];
  readonly marketDataSymbol: string;
  readonly marketDataAt: bigint;
  readonly clock: {
    readonly asOf: bigint;
    readonly isOpen: boolean;
    readonly nextClose: bigint;
  };
  readonly state: {
    readonly armed: boolean;
    readonly peakEquity: Decimal | null;
    readonly killSwitchLatched: boolean;
    readonly approvals: readonly { readonly symbol: string; readonly at: bigint }[];
  };
}

const noEffects: RiskStateEffects = { peakEquity: null, latchKillSwitch: false };
const emptyAttribution: DecisionAttribution = {
  proposalId: null,
  strategyId: null,
  agentId: null,
  initiatingEventId: null,
  correlationId: null,
  symbol: null,
  side: null,
};

function str(value: unknown): string | null {
  return typeof value === 'string' && identifierPattern.test(value) ? value : null;
}

function attributionOf(proposal: unknown): DecisionAttribution {
  const source =
    typeof proposal === 'object' && proposal !== null && !Array.isArray(proposal)
      ? (proposal as Source)
      : {};
  const instrument =
    typeof source.instrument === 'object' && source.instrument !== null
      ? (source.instrument as Source)
      : {};
  const symbol = str(instrument.symbol);
  return {
    proposalId: str(source.id),
    strategyId: str(source.strategyId),
    agentId: str(source.agentId),
    initiatingEventId: str(source.initiatingEventId),
    correlationId: str(source.correlationId),
    symbol: symbol !== null && symbolPattern.test(symbol) ? symbol : null,
    side: source.side === 'BUY' || source.side === 'SELL' ? source.side : null,
  };
}

/** Canonical form of a JSON-compatible untrusted value, or null if it is not one. */
function canonicalUntrusted(value: unknown, depth = 0): CanonicalValue | undefined {
  if (depth > 8) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    if (value.length > maxListLength) return undefined;
    const items = value.map((item) => canonicalUntrusted(item, depth + 1));
    return items.some((item) => item === undefined) ? undefined : (items as CanonicalValue[]);
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Source);
    if (entries.length > 64) return undefined;
    const result: Record<string, CanonicalValue> = {};
    for (const [key, member] of entries) {
      if (member === undefined) continue;
      const converted = canonicalUntrusted(member, depth + 1);
      if (converted === undefined) return undefined;
      result[key] = converted;
    }
    return result;
  }
  return undefined;
}

function readProposal(
  reader: Reader,
  input: unknown,
  policy: ValidatedPolicy['policy'],
): Proposal | null {
  const source = reader.object(input);
  if (!source) return null;
  if (source.version !== 2)
    reader.refuse(source.version === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
  const id = reader.text(source.id);
  reader.text(source.strategyId);
  reader.text(source.initiatingEventId);
  reader.text(source.correlationId);
  if (source.agentId !== undefined) reader.text(source.agentId);
  reader.text(source.rationale, /^[^\0]{0,4096}$/s);
  reader.instant(source.createdAt);
  const instrument = reader.object(source.instrument);
  let symbol: string | null = null;
  let offList = false;
  if (instrument) {
    symbol = reader.text(instrument.symbol, symbolPattern);
    offList = symbol !== null && !policy.allowedSymbols.includes(symbol);
    const assetClass = instrument.assetClass;
    if (typeof assetClass !== 'string')
      reader.refuse(assetClass === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
    else if (assetClass !== 'EQUITY' && assetClass !== 'ETF') {
      reader.refuse('INSTRUMENT_CLASS_UNSUPPORTED');
      reader.refuse('INSTRUMENT_NOT_ALLOWED');
    }
    if (instrument.currency === undefined) reader.refuse('INPUT_MISSING');
    else if (instrument.currency !== supportedCurrency) reader.refuse('CURRENCY_NOT_SUPPORTED');
  }
  const side = source.side;
  if (side !== 'BUY' && side !== 'SELL')
    reader.refuse(side === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
  if (offList && !(policy.sellHeldOutsideAllowList === true && side === 'SELL'))
    reader.refuse('INSTRUMENT_NOT_ALLOWED');
  const orderType = source.orderType;
  if (typeof orderType !== 'string')
    reader.refuse(orderType === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
  else if (!policy.selections.orderTypes.includes(orderType))
    reader.refuse('ORDER_TYPE_NOT_ALLOWED');
  const timeInForce = source.timeInForce;
  if (typeof timeInForce !== 'string')
    reader.refuse(timeInForce === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
  else if (!policy.selections.timeInForce.includes(timeInForce))
    reader.refuse('TIME_IN_FORCE_NOT_ALLOWED');
  const quantity = reader.decimal(source.quantity);
  if (quantity) {
    if (!quantity.isPositive()) reader.refuse('INPUT_INVALID');
    else if (quantity.scale > 0 && !policy.selections.fractionalShares)
      reader.refuse('FRACTIONAL_QUANTITY');
  }
  const limitPrice = reader.decimal(source.limitPrice);
  if (limitPrice && !limitPrice.isPositive()) reader.refuse('INPUT_INVALID');
  if (!id || !symbol || (side !== 'BUY' && side !== 'SELL') || !quantity || !limitPrice)
    return null;
  return { id, symbol, offList, side, quantity, limitPrice };
}

function readSnapshot(reader: Reader, input: unknown): Snapshot | null {
  const source = reader.object(input);
  if (!source) return null;
  const evaluatedAt = reader.instant(source.evaluatedAt);
  const executionMode = reader.text(source.executionMode);

  const accountWrapper = reader.object(source.account);
  const summary = accountWrapper ? reader.object(accountWrapper.summary) : null;
  const accountAsOf = accountWrapper ? reader.instant(accountWrapper.asOf) : null;
  let account: Snapshot['account'] | null = null;
  if (summary) {
    const status = reader.text(summary.status, /^[A-Z_]{1,40}$/);
    if (summary.currency === undefined) reader.refuse('INPUT_MISSING');
    else if (summary.currency !== supportedCurrency) reader.refuse('CURRENCY_NOT_SUPPORTED');
    const cash = reader.decimal(summary.cash);
    const equity = reader.decimal(summary.equity);
    const lastEquity = reader.decimal(summary.lastEquity);
    const tradingBlocked = reader.boolean(summary.tradingBlocked);
    const accountBlocked = reader.boolean(summary.accountBlocked);
    if (equity && !equity.isPositive()) reader.refuse('INPUT_INVALID');
    if (lastEquity && !lastEquity.isPositive()) reader.refuse('INPUT_INVALID');
    if (
      status !== null &&
      cash &&
      equity &&
      lastEquity &&
      tradingBlocked !== null &&
      accountBlocked !== null &&
      accountAsOf !== null
    )
      account = {
        asOf: accountAsOf,
        status,
        cash,
        equity,
        lastEquity,
        tradingBlocked,
        accountBlocked,
      };
  }

  const positionsWrapper = reader.object(source.positions);
  const positionsAsOf = positionsWrapper ? reader.instant(positionsWrapper.asOf) : null;
  const positionItems = positionsWrapper ? reader.list(positionsWrapper.items) : null;
  const positions: Position[] = [];
  const seen = new Set<string>();
  for (const item of positionItems ?? []) {
    const position = reader.object(item);
    if (!position) continue;
    const symbol = reader.text(position.symbol, /^[A-Z][A-Z0-9./-]{0,31}$/);
    const quantity = reader.decimal(position.quantity);
    const side = position.side;
    if (side !== 'long' && side !== 'short')
      reader.refuse(side === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
    if (symbol !== null && seen.has(symbol)) reader.refuse('INPUT_INVALID');
    if (symbol !== null) seen.add(symbol);
    if (symbol !== null && quantity && (side === 'long' || side === 'short')) {
      if (side === 'long' && quantity.isNegative()) reader.refuse('INPUT_INVALID');
      positions.push({ symbol, quantity, short: side === 'short' || quantity.isNegative() });
    }
  }

  const ordersWrapper = reader.object(source.openOrders);
  const ordersAsOf = ordersWrapper ? reader.instant(ordersWrapper.asOf) : null;
  const orderItems = ordersWrapper ? reader.list(ordersWrapper.items) : null;
  const orders: Order[] = [];
  for (const item of orderItems ?? []) {
    const order = reader.object(item);
    if (!order) continue;
    const symbol = reader.text(order.symbol, /^[A-Z][A-Z0-9./-]{0,31}$/);
    const side = order.side;
    if (side !== 'BUY' && side !== 'SELL')
      reader.refuse(side === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
    // An open order without a limit price cannot be reserved; refuse rather than guess.
    if (order.orderType !== 'LIMIT')
      reader.refuse(order.orderType === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');
    const remaining = reader.decimal(order.remainingQuantity);
    const limitPrice = reader.decimal(order.limitPrice);
    if (remaining && !remaining.isPositive()) reader.refuse('INPUT_INVALID');
    if (limitPrice && !limitPrice.isPositive()) reader.refuse('INPUT_INVALID');
    if (symbol !== null && (side === 'BUY' || side === 'SELL') && remaining && limitPrice)
      orders.push({ symbol, side, remaining, limitPrice });
  }

  const marketData = reader.object(source.marketData);
  const marketDataSymbol = marketData ? reader.text(marketData.symbol, symbolPattern) : null;
  const marketDataAt = marketData ? reader.instant(marketData.observedAt) : null;
  if (marketData && marketData.kind !== 'QUOTE' && marketData.kind !== 'TRADE')
    reader.refuse(marketData.kind === undefined ? 'INPUT_MISSING' : 'INPUT_INVALID');

  const clockSource = reader.object(source.clock);
  const clockAsOf = clockSource ? reader.instant(clockSource.observedAt) : null;
  const isOpen = clockSource ? reader.boolean(clockSource.isOpen) : null;
  const nextClose = clockSource ? reader.instant(clockSource.nextClose) : null;
  if (clockSource) reader.instant(clockSource.nextOpen);

  const stateSource = reader.object(source.riskState);
  let state: Snapshot['state'] | null = null;
  if (stateSource) {
    const armed = reader.boolean(stateSource.armed);
    const killSwitchLatched = reader.boolean(stateSource.killSwitchLatched);
    const peakEquity =
      stateSource.peakEquity === null ? null : reader.decimal(stateSource.peakEquity);
    if (peakEquity && !peakEquity.isPositive()) reader.refuse('INPUT_INVALID');
    const approvalItems = reader.list(stateSource.recentApprovals);
    const approvals: { symbol: string; at: bigint }[] = [];
    for (const item of approvalItems ?? []) {
      const approval = reader.object(item);
      if (!approval) continue;
      const symbol = reader.text(approval.symbol, symbolPattern);
      const at = reader.instant(approval.decidedAt);
      if (symbol !== null && at !== null) approvals.push({ symbol, at });
    }
    if (
      armed !== null &&
      killSwitchLatched !== null &&
      (stateSource.peakEquity === null || peakEquity)
    )
      state = { armed, killSwitchLatched, peakEquity: peakEquity ?? null, approvals };
  }

  if (
    evaluatedAt === null ||
    executionMode === null ||
    !account ||
    positionsAsOf === null ||
    !positionItems ||
    ordersAsOf === null ||
    !orderItems ||
    marketDataSymbol === null ||
    marketDataAt === null ||
    clockAsOf === null ||
    isOpen === null ||
    nextClose === null ||
    !state
  )
    return null;
  return {
    evaluatedAt,
    executionMode,
    account,
    positionsAsOf,
    positions,
    ordersAsOf,
    orders,
    marketDataSymbol,
    marketDataAt,
    clock: { asOf: clockAsOf, isOpen, nextClose },
    state,
  };
}

/** Canonical, order-independent form of the snapshot for the record and digest. */
function normalizedSnapshot(input: Source): CanonicalValue | undefined {
  const value = canonicalUntrusted(input);
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, CanonicalValue>;
  const sortItems = (wrapper: CanonicalValue | undefined) => {
    if (typeof wrapper !== 'object' || wrapper === null || Array.isArray(wrapper)) return wrapper;
    const w = wrapper as Record<string, CanonicalValue>;
    const items = w.items;
    if (!Array.isArray(items)) return wrapper;
    return {
      ...w,
      items: [...(items as CanonicalValue[])].sort((a, b) =>
        canonicalJson(a) < canonicalJson(b) ? -1 : canonicalJson(a) > canonicalJson(b) ? 1 : 0,
      ),
    };
  };
  const state = record.riskState;
  let riskState = state;
  if (typeof state === 'object' && state !== null && !Array.isArray(state)) {
    const s = state as Record<string, CanonicalValue>;
    const approvals = s.recentApprovals;
    riskState = Array.isArray(approvals)
      ? {
          ...s,
          recentApprovals: [...(approvals as CanonicalValue[])].sort((a, b) =>
            canonicalJson(a) < canonicalJson(b) ? -1 : canonicalJson(a) > canonicalJson(b) ? 1 : 0,
          ),
        }
      : s;
  }
  return {
    ...record,
    positions: sortItems(record.positions),
    openOrders: sortItems(record.openOrders),
    riskState,
  };
}

function sum(values: Iterable<Decimal>): Decimal {
  let total = Decimal.zero();
  for (const value of values) total = total.add(value);
  return total;
}

/** Worst-case cost of one limit order in cents: ceil(notional) + ceil(slippage) + fee. */
function worstCaseCost(
  price: Decimal,
  quantity: Decimal,
  slippageBps: Decimal,
  fee: Decimal,
): { notional: Decimal; slippage: Decimal; total: Decimal } {
  const exact = price.multiply(quantity);
  const notional = toCents(exact, 'CEILING');
  const slippage = exact.multiply(slippageBps).divide(tenThousand, 2, 'CEILING');
  return { notional, slippage, total: notional.add(slippage).add(fee) };
}

interface RuleOutcome {
  readonly codes: RiskReasonCode[];
  readonly computed: Record<string, string>;
  readonly effects: RiskStateEffects;
}

function applyRules(
  policy: ValidatedPolicy['policy'],
  proposal: Proposal,
  snapshot: Snapshot,
): RuleOutcome {
  const codes: RiskReasonCode[] = [];
  const computed: Record<string, string> = {};
  const { account, state } = snapshot;
  const buy = proposal.side === 'BUY';
  const at = snapshot.evaluatedAt;

  // Rule 6: operations.
  if (snapshot.executionMode !== 'PAPER') codes.push('MODE_NOT_PAPER');
  const age = (asOf: bigint) => at - asOf;
  const stale = (asOf: bigint, seconds: string) => age(asOf) > secondsToNanos(BigInt(seconds));
  computed.accountAgeMs = nanosToMillisString(age(account.asOf));
  computed.positionsAgeMs = nanosToMillisString(age(snapshot.positionsAsOf));
  computed.openOrdersAgeMs = nanosToMillisString(age(snapshot.ordersAsOf));
  computed.marketDataAgeMs = nanosToMillisString(age(snapshot.marketDataAt));
  computed.clockAgeMs = nanosToMillisString(age(snapshot.clock.asOf));
  const accountStale =
    stale(account.asOf, policy.accountMaxAgeSeconds) ||
    stale(snapshot.positionsAsOf, policy.accountMaxAgeSeconds) ||
    stale(snapshot.ordersAsOf, policy.accountMaxAgeSeconds);
  if (accountStale) codes.push('STALE_ACCOUNT');
  if (stale(snapshot.marketDataAt, policy.marketDataMaxAgeSeconds)) codes.push('STALE_MARKET_DATA');
  if (stale(snapshot.clock.asOf, policy.clockMaxAgeSeconds)) codes.push('STALE_CLOCK');
  if (!snapshot.clock.isOpen || at >= snapshot.clock.nextClose) codes.push('MARKET_CLOSED');
  const windowStart = at - secondsToNanos(BigInt(policy.rateWindowSeconds));
  const inWindow = state.approvals.filter((approval) => approval.at > windowStart);
  const symbolApprovals = inWindow.filter((approval) => approval.symbol === proposal.symbol);
  computed.globalApprovalsInWindow = String(inWindow.length);
  computed.symbolApprovalsInWindow = String(symbolApprovals.length);
  if (
    BigInt(inWindow.length) >= BigInt(policy.rateGlobalMax) ||
    BigInt(symbolApprovals.length) >= BigInt(policy.rateSymbolMax)
  )
    codes.push('ORDER_RATE_LIMIT');

  // Arming.
  if (!state.armed) codes.push('RISK_NOT_ARMED');

  // Rule 3: account guard.
  if (account.status !== activeAccountStatus) codes.push('ACCOUNT_STATUS');
  if (account.tradingBlocked || account.accountBlocked) codes.push('ACCOUNT_BLOCKED');
  if (account.cash.isNegative()) codes.push('ACCOUNT_NEGATIVE_CASH');
  if (snapshot.positions.some((position) => position.short)) codes.push('ACCOUNT_SHORT_POSITION');

  // Rule 5: losses.
  const equity = account.equity;
  computed.equity = equity.toString();
  computed.startOfDayEquity = account.lastEquity.toString();
  const dailyLimit = account.lastEquity.multiply(Decimal.parse(policy.dailyLossPct));
  const dailyLoss = account.lastEquity.subtract(equity);
  computed.dailyLoss = dailyLoss.toString();
  computed.dailyLossLimit = dailyLimit.divide(hundred, 2, 'FLOOR').toString();
  const dailyHalt = dailyLoss.multiply(hundred).compare(dailyLimit) >= 0;
  const drawdown = assessDrawdown(equity, state.peakEquity, policy.drawdownPct);
  const { peak, breached: drawdownBreach } = drawdown;
  computed.peakEquity = peak.toString();
  computed.drawdownLimit = drawdown.limit.toString();
  const latched = state.killSwitchLatched || drawdownBreach;
  computed.killSwitchLatched = String(latched);
  const haltApplies = buy || !policy.selections.sellsAllowedWhileHalted;
  if (dailyHalt && haltApplies) codes.push('DAILY_LOSS_HALT');
  if (latched && haltApplies) codes.push('DRAWDOWN_KILL_SWITCH');
  // State effects use only fresh, armed account data.
  const effects: RiskStateEffects =
    state.armed && !accountStale
      ? {
          peakEquity:
            state.peakEquity === null || peak.compare(state.peakEquity) !== 0
              ? peak.toString()
              : null,
          latchKillSwitch: drawdownBreach && !state.killSwitchLatched,
        }
      : noEffects;

  // Holdings and open orders for the proposal symbol.
  const held = sum(
    snapshot.positions
      .filter((position) => position.symbol === proposal.symbol && !position.short)
      .map((position) => position.quantity),
  );
  const openFor = (side: 'BUY' | 'SELL') =>
    snapshot.orders.filter((order) => order.symbol === proposal.symbol && order.side === side);
  computed.heldQuantity = held.toString();

  if (!buy) {
    // SELL-only: an off-list sale is allowed only of shares held, by Rule 1 below.
    if (proposal.offList) computed.sellOnly = 'true';
    // Rule 1: sells are limited to shares held and not already reserved by open sells.
    const reservedSell = sum(openFor('SELL').map((order) => order.remaining));
    const sellable = held.subtract(reservedSell);
    computed.reservedSellQuantity = reservedSell.toString();
    computed.sellableQuantity = sellable.toString();
    if (proposal.quantity.compare(sellable) > 0) codes.push('SELL_EXCEEDS_HOLDING');
    return { codes, computed, effects };
  }

  // Rule 2: cash-only. buying_power is never read.
  const slippageBps = Decimal.parse(policy.slippageBps);
  const fee = Decimal.parse(policy.feePerOrderUsd);
  const cost = worstCaseCost(proposal.limitPrice, proposal.quantity, slippageBps, fee);
  const reservations = sum(
    snapshot.orders
      .filter((order) => order.side === 'BUY')
      .map((order) => worstCaseCost(order.limitPrice, order.remaining, slippageBps, fee).total),
  );
  const cash = toCents(account.cash, 'FLOOR');
  const reserve = equity
    .multiply(Decimal.parse(policy.cashReservePct))
    .divide(hundred, 2, 'CEILING');
  const available = cash.subtract(reservations).subtract(reserve);
  const cashAfterFill = cash.subtract(reservations).subtract(cost.total);
  Object.assign(computed, {
    notional: cost.notional.toString(),
    slippage: cost.slippage.toString(),
    fees: fee.toString(),
    worstCaseCost: cost.total.toString(),
    cash: cash.toString(),
    openBuyReservations: reservations.toString(),
    cashReserve: reserve.toString(),
    availableCash: available.toString(),
    cashAfterFill: cashAfterFill.toString(),
  });
  if (cost.total.compare(available) > 0) codes.push('INSUFFICIENT_CASH');
  if (cashAfterFill.compare(reserve) < 0) codes.push('CASH_RESERVE');

  // Rule 4: exposure, valued at the proposal limit price including open buys.
  const pendingBuy = sum(openFor('BUY').map((order) => order.remaining));
  const valueAfterFill = held.add(pendingBuy).add(proposal.quantity).multiply(proposal.limitPrice);
  const positionLimit = equity.multiply(Decimal.parse(policy.maxPositionPct));
  computed.positionValueAfterFill = valueAfterFill.toString();
  computed.positionLimit = positionLimit.divide(hundred, 2, 'FLOOR').toString();
  if (valueAfterFill.multiply(hundred).compare(positionLimit) > 0) codes.push('POSITION_LIMIT');
  const symbols = new Set<string>([proposal.symbol]);
  for (const position of snapshot.positions)
    if (!position.short && position.quantity.isPositive()) symbols.add(position.symbol);
  for (const order of snapshot.orders) if (order.side === 'BUY') symbols.add(order.symbol);
  computed.positionsAfterFill = String(symbols.size);
  if (BigInt(symbols.size) > BigInt(policy.maxPositions)) codes.push('MAX_POSITIONS');

  return { codes, computed, effects };
}

/**
 * Evaluate one proposal. Never throws: every failure, including an invalid
 * policy object or an internal error, is a REJECTED evaluation.
 */
export function evaluateRisk(
  validated: ValidatedPolicy,
  proposalInput: unknown,
  snapshotInput: unknown,
): RiskEvaluation {
  const safely = <T>(work: () => T, fallback: T): T => {
    try {
      return work();
    } catch {
      return fallback;
    }
  };
  const attribution = safely(() => attributionOf(proposalInput), emptyAttribution);
  const proposalCanonical = safely(() => canonicalUntrusted(proposalInput), undefined);
  const proposalJson =
    proposalCanonical === undefined ||
    typeof proposalCanonical !== 'object' ||
    proposalCanonical === null
      ? null
      : canonicalJson(proposalCanonical);
  const snapshotCanonical = safely(
    () =>
      typeof snapshotInput === 'object' && snapshotInput !== null && !Array.isArray(snapshotInput)
        ? normalizedSnapshot(snapshotInput as Source)
        : undefined,
    undefined,
  );
  const snapshotJson = snapshotCanonical === undefined ? null : canonicalJson(snapshotCanonical);
  const base = {
    attribution,
    proposalJson,
    snapshotJson,
    snapshotDigest: snapshotCanonical === undefined ? null : digest(snapshotCanonical),
    policyVersion: safely(() => validated.policy.policyVersion, 'invalid'),
    configHash: safely(() => validated.configHash, 'invalid'),
  };
  const reject = (
    codes: Iterable<RiskReasonCode>,
    computed: Record<string, string> = {},
    effects: RiskStateEffects = noEffects,
  ): RiskEvaluation => ({
    ...base,
    outcome: 'REJECTED',
    reasons: orderReasonCodes(codes),
    computed,
    effects,
  });

  try {
    // Re-validate the policy so a mutated or hand-built object cannot slip through.
    let policy: ValidatedPolicy['policy'];
    try {
      const revalidated = validatePolicy(validated.policy);
      if (revalidated.configHash !== validated.configHash) throw new Refusal('CONFIG_INVALID');
      policy = revalidated.policy;
    } catch {
      return reject(['CONFIG_INVALID']);
    }
    const reader = new Reader();
    const proposal = readProposal(reader, proposalInput, policy);
    const snapshot = readSnapshot(reader, snapshotInput);
    if (snapshotCanonical === undefined && !reader.codes.length) reader.refuse('INPUT_INVALID');
    if (proposal && snapshot) {
      // Consistency and future-dated inputs.
      if (proposal.symbol !== snapshot.marketDataSymbol) reader.refuse('INPUT_INVALID');
      const tolerance = secondsToNanos(BigInt(policy.futureToleranceSeconds));
      const createdAt = parseInstant((proposalInput as Source).createdAt);
      const instants = [
        createdAt ?? snapshot.evaluatedAt,
        snapshot.account.asOf,
        snapshot.positionsAsOf,
        snapshot.ordersAsOf,
        snapshot.marketDataAt,
        snapshot.clock.asOf,
        ...snapshot.state.approvals.map((approval) => approval.at),
      ];
      if (instants.some((instant) => instant - snapshot.evaluatedAt > tolerance))
        reader.refuse('INPUT_INVALID');
    }
    if (!proposal || !snapshot || reader.codes.some((code) => blockingCodes.has(code)))
      return reject(reader.codes.length ? reader.codes : ['INPUT_INVALID']);
    let outcome: RuleOutcome;
    try {
      outcome = applyRules(policy, proposal, snapshot);
    } catch (error) {
      if (error instanceof DecimalError) return reject([...reader.codes, 'ARITHMETIC_REFUSED']);
      throw error;
    }
    const codes = [...reader.codes, ...outcome.codes];
    if (codes.length) return reject(codes, outcome.computed, outcome.effects);
    return {
      ...base,
      outcome: 'APPROVED',
      reasons: [],
      computed: outcome.computed,
      effects: outcome.effects,
    };
  } catch {
    return reject(['EVALUATION_ERROR']);
  }
}
