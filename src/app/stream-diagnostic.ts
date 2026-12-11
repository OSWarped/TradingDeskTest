import type { createMarketMonitor } from './market-monitor.js';

export async function runStreamDiagnostic(
  monitor: ReturnType<typeof createMarketMonitor>,
  windowMs: number,
  signal: AbortSignal,
) {
  await monitor.resource.initialize();
  let finish!: () => void;
  const window = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const timeout = setTimeout(finish, windowMs);
  signal.addEventListener('abort', finish, { once: true });
  if (signal.aborted) finish();
  let finalConnectionState: ReturnType<typeof monitor.snapshot>['state'];
  try {
    await window;
    finalConnectionState = monitor.snapshot().state;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', finish);
    await monitor.resource.dispose();
  }
  const result = monitor.snapshot();
  const failed = !result.persistenceHealthy || finalConnectionState === 'FAILED';
  const complete = !failed && result.readySessions > 0 && result.quotes > 0 && result.trades > 0;
  const status = complete
    ? 'VERIFIED'
    : failed || result.readySessions === 0
      ? 'FAILED'
      : 'INCONCLUSIVE';
  return { ...result, finalConnectionState, status };
}
