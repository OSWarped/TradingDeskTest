import { z } from 'zod';

export const decimalString = z
  .string()
  .max(128)
  .regex(/^-?\d+(?:\.\d+)?$/, 'Enter a plain decimal number.');
const nonnegative = (message: string) =>
  decimalString.refine((value) => !value.startsWith('-'), message);
export const objectiveSchema = z.object({
  id: z.string(),
  name: z.string().min(3).max(100),
  targetReturn: decimalString,
  baselineReturn: decimalString,
  maxDrawdown: nonnegative('Drawdown must be between 0% and 100%.').refine((value) => {
    const [whole = '', fraction = ''] = value.split('.');
    if (!/^\d+$/.test(whole)) return false;
    const integral = BigInt(whole);
    return integral < 100n || (integral === 100n && !/[1-9]/.test(fraction));
  }, 'Drawdown must be between 0% and 100%.'),
  benchmark: z.string(),
  horizon: z
    .string()
    .regex(/^[1-9]\d{0,3}(?:[–-][1-9]\d{0,3})? years$/, 'Enter a positive duration in years.')
    .refine((value) => {
      const [first, last] = value.replace(' years', '').split(/[–-]/);
      return last === undefined || Number(first) <= Number(last);
    }, 'The ending year must be at least the starting year.'),
  budget: nonnegative('Research budget must be zero or greater.'),
  instructions: z.string().min(10).max(2000),
  updatedAt: z.iso.datetime(),
});
export type Objective = z.infer<typeof objectiveSchema>;
const strategyConfiguration = z.object({
  name: z.string().min(3),
  version: z.number().int().positive(),
  parent: z.string().nullable(),
  thesis: z.string().min(10),
  equityWeight: decimalString,
  bondWeight: decimalString,
  cashWeight: decimalString,
});
export const missionDraft = z.object({
  name: z.string().trim().min(3).max(100),
  scope: z.string().trim().min(10).max(2000),
});
function validWeights(value: z.infer<typeof strategyConfiguration>) {
  const weights = [value.equityWeight, value.bondWeight, value.cashWeight];
  if (weights.some((weight) => !/^\d{1,3}(?:\.\d{1,4})?$/.test(weight))) return false;
  return (
    weights.reduce((total, weight) => {
      const [whole, fraction = ''] = weight.split('.');
      return total + BigInt(whole ?? '0') * 10000n + BigInt(fraction.padEnd(4, '0'));
    }, 0n) === 1000000n
  );
}
export const strategyDraft = strategyConfiguration
  .strict()
  .refine(validWeights, 'Nonnegative weights must total 100%');
export const strategySchema = strategyConfiguration
  .extend({
    id: z.string().min(1),
    updatedAt: z.iso.datetime(),
    restoredFromVersion: z.number().int().positive().optional(),
  })
  .strict()
  .refine(validWeights, 'Nonnegative weights must total 100%');
export type Strategy = z.infer<typeof strategySchema>;
const storeFields = z.object({
  version: z.literal(1),
  objectives: z.array(objectiveSchema),
  strategies: z.array(strategySchema),
  decisions: z.record(z.string(), z.string()),
  mission: missionDraft.optional(),
  feedback: z.record(z.string(), z.string().max(2000)).optional(),
  competition: z
    .object({ name: z.string().trim().min(3).max(100), strategyIds: z.array(z.string()).max(12) })
    .optional(),
});
const storeSchema = storeFields.refine(({ strategies }) => {
  const versions = new Map<string, Set<number>>();
  for (const item of strategies) {
    const history = versions.get(item.id) ?? new Set<number>();
    if (history.has(item.version)) return false;
    history.add(item.version);
    versions.set(item.id, history);
  }
  return strategies.every(
    (item) =>
      item.restoredFromVersion === undefined ||
      (item.restoredFromVersion < item.version &&
        versions.get(item.id)?.has(item.restoredFromVersion) === true),
  );
}, 'Strategy history has duplicate or invalid version references.');
export type SandboxStore = z.infer<typeof storeSchema>;
export interface SandboxDraftRepository {
  read(signal: AbortSignal): Promise<SandboxStore>;
  saveDrafts(
    drafts: SandboxStore,
    expectedRevision: string,
    signal: AbortSignal,
  ): Promise<{ readonly revision: string }>;
}
export const emptyStore: SandboxStore = {
  version: 1,
  objectives: [],
  strategies: [],
  decisions: {},
};
const storageKey = 'tradingdesk.sandbox.v1';
export function readStore(): { store: SandboxStore; raw?: string | null; warning?: string } {
  let raw: string | null;
  try {
    raw = localStorage.getItem(storageKey);
  } catch {
    return {
      store: emptyStore,
      warning: 'Browser storage could not be read. Reload after restoring access before saving.',
    };
  }
  if (!raw) return { store: emptyStore, raw };
  try {
    const decoded = storeFields.extend({ objectives: z.array(z.unknown()) }).parse(JSON.parse(raw));
    const objectives = decoded.objectives.flatMap((record) => {
      const result = objectiveSchema.safeParse(record);
      return result.success ? [result.data] : [];
    });
    const store = storeSchema.parse({ ...decoded, objectives });
    return objectives.length === decoded.objectives.length
      ? { store, raw }
      : {
          store,
          raw,
          warning:
            'Invalid saved objectives were excluded. The next successful save replaces those unusable records.',
        };
  } catch {
    return { store: emptyStore, warning: 'Saved sandbox data is invalid and could not be loaded.' };
  }
}
export function loadStore(): SandboxStore {
  return readStore().store;
}
export function saveStore(value: SandboxStore, expected?: string | null): string {
  if (expected !== undefined && localStorage.getItem(storageKey) !== expected) {
    throw new Error('Sandbox storage changed.');
  }
  const serialized = JSON.stringify(storeSchema.parse(value));
  localStorage.setItem(storageKey, serialized);
  return serialized;
}
export interface OperationalSnapshot {
  readonly mode: 'OPERATIONAL_READ_ONLY';
  readonly asOf: string;
  readonly portfolioValue: string | null;
  readonly health: 'AVAILABLE' | 'DEGRADED' | 'UNAVAILABLE';
}
export interface CommandCenterGateway {
  getSnapshot(signal: AbortSignal): Promise<OperationalSnapshot>;
}
