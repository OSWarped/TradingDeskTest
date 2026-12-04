// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  emptyStore,
  loadStore,
  objectiveSchema,
  readStore,
  saveStore,
  strategyDraft,
} from '../../src/web/contracts.js';

const objective = {
  id: 'fixture',
  name: 'Test objective',
  targetReturn: '9999.000',
  baselineReturn: '-12.0',
  maxDrawdown: '100',
  benchmark: 'S&P 500',
  horizon: '3 years',
  budget: '0',
  instructions: 'Review the input constraints.',
  updatedAt: '2026-12-03T00:00:00Z',
};

describe('sandbox persistence', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  it('round trips the versioned sandbox namespace', () => {
    saveStore(emptyStore);
    expect(loadStore()).toEqual(emptyStore);
  });
  it('fails closed for malformed or incompatible records', () => {
    localStorage.setItem('tradingdesk.sandbox.v1', '{"version":99}');
    expect(loadStore()).toEqual(emptyStore);
  });
  it('preserves financial values as exact decimal strings', () => {
    const result = objectiveSchema.parse({
      id: 'o1',
      name: 'Objective one',
      targetReturn: '9.00',
      baselineReturn: '6.00',
      maxDrawdown: '6.50',
      benchmark: 'S&P 500',
      horizon: '3 years',
      budget: '25000.00',
      instructions: 'Keep all risk constraints unchanged.',
      updatedAt: '2026-12-03T12:00:00.000Z',
    });
    expect(result.targetReturn).toBe('9.00');
    expect(objectiveSchema.safeParse({ ...result, targetReturn: '9%' }).success).toBe(false);
  });
  it.each([
    ['budget', '-1'],
    ['budget', 'NaN'],
    ['budget', 'Infinity'],
    ['maxDrawdown', '-1'],
    ['maxDrawdown', '100.0000000001'],
    ['maxDrawdown', '10%'],
    ['horizon', '0 years'],
    ['horizon', '5–3 years'],
    ['targetReturn', '1e6'],
  ])('rejects invalid %s %s', (field, value) => {
    expect(objectiveSchema.safeParse({ ...objective, [field]: value }).success).toBe(false);
  });
  it.each([
    ['0', '0'],
    ['12.001', '100.00'],
  ])('retains valid budget %s and drawdown %s on reload', (budget, maxDrawdown) => {
    saveStore({ ...emptyStore, objectives: [{ ...objective, budget, maxDrawdown }] });
    expect(loadStore().objectives[0]).toEqual({ ...objective, budget, maxDrawdown });
  });
  it('surfaces rejected legacy objectives without rewriting storage on load', () => {
    const raw = JSON.stringify({
      ...emptyStore,
      objectives: [objective, { ...objective, budget: '-1' }],
    });
    localStorage.setItem('tradingdesk.sandbox.v1', raw);
    const result = readStore();
    expect(result.store.objectives).toEqual([objective]);
    expect(result.warning).toMatch(/Invalid saved objectives/);
    expect(localStorage.getItem('tradingdesk.sandbox.v1')).toBe(raw);
  });
  it('rejects malformed and fabricated history without allowing import provenance', () => {
    const config = {
      name: 'Test strategy',
      version: 1,
      parent: null,
      thesis: 'A complete research thesis.',
      equityWeight: '60',
      bondWeight: '30',
      cashWeight: '10',
    };
    const strategy = { ...config, id: 'fixture', updatedAt: objective.updatedAt };
    expect(strategyDraft.safeParse({ ...config, restoredFromVersion: 1 }).success).toBe(false);
    for (const strategies of [
      [{ ...strategy, equityWeight: '80' }],
      [{ ...strategy, version: 2, restoredFromVersion: 1 }],
      [strategy, strategy],
    ]) {
      localStorage.setItem('tradingdesk.sandbox.v1', JSON.stringify({ ...emptyStore, strategies }));
      expect(readStore().warning).toMatch(/invalid/);
      expect(loadStore().strategies).toEqual([]);
    }
  });
  it('leaves prior storage intact when serialization fails', () => {
    const original = saveStore(emptyStore);
    const serialize = vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
      throw new TypeError('fixture');
    });
    try {
      expect(() => saveStore({ ...emptyStore, objectives: [objective] })).toThrow(TypeError);
    } finally {
      serialize.mockRestore();
    }
    expect(localStorage.getItem('tradingdesk.sandbox.v1')).toBe(original);
  });
});
