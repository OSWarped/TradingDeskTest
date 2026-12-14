import { Decimal } from '../money/decimal.js';
import type { Bar, ValidatedDataset } from './dataset.js';

/**
 * Strategy contract (M05 §3.2). A strategy is a pure function of a read-only
 * view of bars up to and including the current day. It returns target weights
 * as fractions of equity: each ≥ 0, summing to ≤ 1, no shorting and no
 * leverage. The rest is cash. Strategies receive no clock, I/O or environment.
 */

export class FutureAccessError extends Error {
  public constructor() {
    super('Bar view refused access beyond the current day');
    this.name = 'FutureAccessError';
  }
}

export class StrategyError extends Error {
  public constructor(readonly category: 'parameters' | 'targets') {
    super(`Strategy refused: ${category}`);
    this.name = 'StrategyError';
  }
}

/**
 * Read-only access to the dataset up to day `today`. Every accessor refuses an
 * index after `today` by throwing `FutureAccessError`; nothing in the view
 * exposes the underlying arrays.
 */
export class BarView {
  readonly #dataset: ValidatedDataset;
  readonly #today: number;

  public constructor(dataset: ValidatedDataset, today: number) {
    if (!Number.isSafeInteger(today) || today < 0 || today >= dataset.calendar.length)
      throw new FutureAccessError();
    this.#dataset = dataset;
    this.#today = today;
  }

  /** Index of the current day in the calendar. */
  public get today(): number {
    return this.#today;
  }

  public get symbols(): readonly string[] {
    return Object.freeze([...this.#dataset.content.symbols]);
  }

  public date(index: number = this.#today): string {
    this.#check(index);
    return this.#dataset.calendar[index] ?? '';
  }

  /** The bar of `symbol` on day `index`, or undefined for a gap or unknown symbol. */
  public bar(symbol: string, index: number = this.#today): Bar | undefined {
    this.#check(index);
    return this.#dataset.series.get(symbol)?.[index];
  }

  /**
   * The last `count` closes of `symbol` ending today, oldest first, skipping
   * gaps. Returns fewer when history is shorter.
   */
  public closes(symbol: string, count: number): readonly Decimal[] {
    if (!Number.isSafeInteger(count) || count < 1) throw new StrategyError('parameters');
    const series = this.#dataset.series.get(symbol);
    const result: Decimal[] = [];
    for (let index = this.#today; index >= 0 && result.length < count; index--) {
      const bar = series?.[index];
      if (bar) result.push(bar.close);
    }
    return result.reverse();
  }

  #check(index: number): void {
    if (!Number.isSafeInteger(index) || index < 0) throw new FutureAccessError();
    if (index > this.#today) throw new FutureAccessError();
  }
}

/** Target weights per symbol as canonical decimal strings. */
export type TargetWeights = Readonly<Record<string, string>>;

export interface StrategyDecision {
  readonly weights: TargetWeights;
  /** Re-issue the target even when the weights are unchanged (for example a monthly rebalance). */
  readonly rebalance: boolean;
}

export interface Strategy {
  readonly id: string;
  readonly version: string;
  /** Canonical parameters; hashed into the run manifest. */
  readonly parameters: Readonly<Record<string, string>>;
  /** Decide after the close of `view.today`; null keeps the current target. */
  decide(view: BarView): StrategyDecision | null;
}

const one = Decimal.parse('1');

/** Validate target weights against the dataset symbols; returns parsed weights. */
export function validateTargets(
  weights: TargetWeights,
  symbols: readonly string[],
): ReadonlyMap<string, Decimal> {
  const parsed = new Map<string, Decimal>();
  let total = Decimal.zero();
  for (const [symbol, value] of Object.entries(weights)) {
    if (!symbols.includes(symbol)) throw new StrategyError('targets');
    let weight: Decimal;
    try {
      weight = Decimal.parse(value);
    } catch {
      throw new StrategyError('targets');
    }
    if (weight.isNegative() || weight.scale > 12) throw new StrategyError('targets');
    if (!weight.isZero()) parsed.set(symbol, weight);
    total = total.add(weight);
  }
  if (total.compare(one) > 0) throw new StrategyError('targets');
  return new Map([...parsed.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
