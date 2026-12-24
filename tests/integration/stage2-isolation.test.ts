import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isOwnedClientOrderId,
  spyAccount,
  stage2Account,
  type PaperAccount,
} from '../../src/core/execution/accounts.js';
import { withoutMultiplier } from '../../src/app/trade-cycle-command.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
import { isPaperExecutionRequest } from '../../src/core/execution/validation.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
import { paperOrderUrl } from '../../src/infrastructure/alpaca/transport.js';
import { openExecutionStore } from '../../src/infrastructure/execution/sqlite-execution-store.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m10-iso-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function request(account: PaperAccount, id = 'r1', prefixFrom: PaperAccount = account) {
  return {
    id,
    proposalId: `p-${id}`,
    decisionRecordId: `d-${id}`,
    strategyId: 'S-TEST',
    initiatingEventId: 'e',
    correlationId: `c-${id}`,
    portfolioId: account.portfolioId,
    mode: 'PAPER',
    authorizedAt: '2026-12-14T15:00:00Z',
    clientOrderId: clientOrderId(`d-${id}`, prefixFrom),
    order: {
      symbol: 'AAPL',
      side: 'BUY',
      quantity: '1',
      orderType: 'LIMIT',
      limitPrice: '100.00',
      timeInForce: 'DAY',
    },
  } as unknown as ExecutionRequest;
}

const open = (path: string, account?: PaperAccount) =>
  openExecutionStore({
    path,
    maxBytes: 64 * 1024 * 1024,
    retentionDays: 3650,
    ...(account ? { account } : {}),
  });

describe('Stage 2 account isolation', () => {
  it('gives each account its own client order prefix', () => {
    expect(clientOrderId('d-1')).toMatch(/^td6-[0-9a-f]{40}$/);
    expect(clientOrderId('d-1', stage2Account)).toMatch(/^td10-[0-9a-f]{40}$/);
    expect(clientOrderId('d-1', stage2Account).slice(5)).toBe(clientOrderId('d-1').slice(4));
    for (const id of [clientOrderId('d-1'), clientOrderId('d-1', stage2Account)])
      expect(isOwnedClientOrderId(id)).toBe(true);
    for (const id of ['td7-' + 'a'.repeat(40), 'td10-' + 'a'.repeat(39), 'TD10-' + 'a'.repeat(40)])
      expect(isOwnedClientOrderId(id)).toBe(false);
  });

  it('accepts a request only for its own account, with its own prefix', () => {
    expect(isPaperExecutionRequest(request(spyAccount))).toBe(true);
    expect(isPaperExecutionRequest(request(stage2Account))).toBe(false);
    expect(isPaperExecutionRequest(request(stage2Account), [stage2Account])).toBe(true);
    expect(isPaperExecutionRequest(request(spyAccount), [stage2Account])).toBe(false);
    // The right portfolio with the other account's prefix is refused both ways.
    expect(
      isPaperExecutionRequest(request(stage2Account, 'r1', spyAccount), [
        spyAccount,
        stage2Account,
      ]),
    ).toBe(false);
    expect(
      isPaperExecutionRequest(request(spyAccount, 'r1', stage2Account), [
        spyAccount,
        stage2Account,
      ]),
    ).toBe(false);
  });

  it('marks a new Stage 2 store and keeps each store to its own account', () => {
    const stage2Path = join(root, 'stage2.db');
    const store = open(stage2Path, stage2Account);
    store.persistAuthorized(request(stage2Account), '{}');
    expect(() => {
      store.persistAuthorized(request(spyAccount, 'r2'), '{}');
    }).toThrow('request');
    store.close();
    expect(() => open(stage2Path)).toThrow('account');
    open(stage2Path, stage2Account).close();
  });

  it('leaves the SPY store unmarked and refuses to take it over as Stage 2', () => {
    const spyPath = join(root, 'execution.db');
    const store = open(spyPath);
    expect(() => {
      store.persistAuthorized(request(stage2Account), '{}');
    }).toThrow('request');
    store.persistAuthorized(request(spyAccount), '{}');
    store.close();
    expect(() => open(spyPath, stage2Account)).toThrow('account');
    const db = new DatabaseSync(spyPath);
    try {
      expect(db.prepare("SELECT 1 FROM meta WHERE key='account'").get()).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('keeps the margin multiplier out of the SPY account’s records', () => {
    const summary = {
      status: 'ACTIVE',
      currency: 'USD',
      cash: '1',
      equity: '1',
      portfolioValue: '1',
      buyingPower: '1',
      tradingBlocked: false,
      accountBlocked: false,
      transfersBlocked: false,
      lastEquity: '1',
    };
    expect(withoutMultiplier({ ...summary, multiplier: '4' })).toEqual(summary);
    expect(withoutMultiplier(summary)).toEqual(summary);
  });

  it('looks up orders by either prefix and nothing else', () => {
    for (const account of [spyAccount, stage2Account])
      expect(
        paperOrderUrl({
          operation: 'order-by-client-id',
          clientOrderId: clientOrderId('d-1', account),
        }).searchParams.get('client_order_id'),
      ).toBe(clientOrderId('d-1', account));
    expect(() =>
      paperOrderUrl({ operation: 'order-by-client-id', clientOrderId: 'manual-order' }),
    ).toThrow();
  });
});
