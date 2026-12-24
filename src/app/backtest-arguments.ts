/**
 * Strict argument parsing for the backtest commands (same rules as
 * `risk:control`, M04-R1): a value may not be missing, empty or start with
 * `--`; a flag may not repeat unless it is declared repeatable; boolean flags
 * take no value; unknown flags and stray arguments are refused.
 */

export interface FlagSpec {
  readonly values: readonly string[];
  readonly repeatable?: readonly string[];
  readonly booleans?: readonly string[];
}

export interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly repeated: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
}

export function parseFlags(args: readonly string[], spec: FlagSpec): ParsedFlags | null {
  const values = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? '';
    if (spec.booleans?.includes(token)) {
      if (booleans.has(token)) return null;
      booleans.add(token);
      continue;
    }
    const single = spec.values.includes(token);
    const multiple = spec.repeatable?.includes(token) ?? false;
    if (!single && !multiple) return null;
    const value = args[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) return null;
    index++;
    if (multiple) {
      repeated.set(token, [...(repeated.get(token) ?? []), value]);
    } else {
      if (values.has(token)) return null;
      values.set(token, value);
    }
  }
  return { values, repeated, booleans };
}

const prefixes: Readonly<Record<string, string>> = {
  UniverseError: 'universe',
  DatasetError: 'dataset',
  RunError: 'run',
  EngineError: 'engine',
  StrategyError: 'strategy',
  BacktestFileError: 'file',
  AlpacaError: 'provider',
  MeasurementError: 'measure',
};

/**
 * The `{error, category}` line printed on failure; never a path, a price or a
 * raw message. The category is `<source>-<category>`, for example
 * `dataset-price` or `file-exists`.
 */
export function failure(error: string, cause: unknown): string {
  let category = 'unknown';
  if (cause instanceof Error) {
    if (cause.name === 'ConfigurationError') category = 'configuration';
    else if (cause.name === 'RiskPolicyError') category = 'policy';
    else {
      const prefix = prefixes[cause.name];
      const value: unknown = (cause as { category?: unknown }).category;
      if (prefix !== undefined && typeof value === 'string' && /^[a-z_-]{1,40}$/.test(value))
        category = `${prefix}-${value}`;
    }
  }
  return JSON.stringify({ error, category });
}
