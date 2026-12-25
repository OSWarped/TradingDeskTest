/**
 * Strategies approved for paper trading in the Stage 2 account (M10 Amendment
 * 04, CMD-REFUSE). The list is empty in P2a: no strategy may trade until an
 * owner-signed amendment approves one after its holdout run, and that amendment
 * adds it here in a reviewed change. `trade:cycle-multi` checks this list before
 * it reads any configuration or contacts the provider.
 */
export const approvedStage2Strategies: readonly string[] = Object.freeze([]);

export function isApprovedForStage2(strategyId: string): boolean {
  return approvedStage2Strategies.includes(strategyId);
}
