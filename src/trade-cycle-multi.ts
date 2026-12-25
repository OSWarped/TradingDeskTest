import { approvedStage2Strategies } from './core/strategies/stage2-approval.js';

// Owner-invoked entry point for the Stage 2 account (M10 Amendment 04, CMD-REFUSE).
// While no strategy is approved it refuses before it reads any configuration,
// opens any store or contacts the provider.
if (approvedStage2Strategies.length === 0) {
  console.error(
    JSON.stringify({
      error: 'Stage 2 trading is not authorized',
      reason: 'NO_APPROVED_STRATEGY',
    }),
  );
  process.exitCode = 1;
} else {
  await import('./trade-cycle-multi-main.js');
}
