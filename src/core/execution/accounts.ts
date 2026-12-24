/**
 * Paper accounts this system trades, each with its own portfolio id and client
 * order prefix (M10 §4.3, A1). An order or request with one account's prefix is
 * foreign to the other, so neither cycle can mistake the other's orders for its
 * own. The SPY account (M06) is the default everywhere, unchanged.
 */
export interface PaperAccount {
  readonly portfolioId: 'paper-main' | 'paper-stage2';
  readonly clientOrderPrefix: 'td6-' | 'td10-';
}

export const spyAccount: PaperAccount = Object.freeze({
  portfolioId: 'paper-main',
  clientOrderPrefix: 'td6-',
});

export const stage2Account: PaperAccount = Object.freeze({
  portfolioId: 'paper-stage2',
  clientOrderPrefix: 'td10-',
});

export const paperAccounts: readonly PaperAccount[] = Object.freeze([spyAccount, stage2Account]);

/** A client order id this system could have issued, for either account. */
export const ownedClientOrderId = /^td(?:6|10)-[0-9a-f]{40}$/;

export function isOwnedClientOrderId(value: string): boolean {
  return ownedClientOrderId.test(value);
}
