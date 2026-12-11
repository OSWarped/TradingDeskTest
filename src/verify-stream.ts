import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeMonitor } from './app/composition-root.js';
import { runStreamDiagnostic } from './app/stream-diagnostic.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { loadMonitorConfig } from './config/monitor-config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { createLogger } from './infrastructure/logging/logger.js';

async function main() {
  const app = loadConfig();
  const providers = loadProviderConfig();
  const config = loadMonitorConfig(providers);
  if (!config.MARKET_STREAM_ENABLED)
    throw new ConfigurationError('Set MARKET_STREAM_ENABLED=true for the diagnostic');
  const dir = await mkdtemp(join(tmpdir(), 'tradingdesk-stream-'));
  const abort = new AbortController();
  const finish = () => {
    abort.abort();
  };
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
  try {
    const monitor = composeMonitor(
      config,
      providers,
      createLogger({ ...app, logLevel: 'silent' }),
      join(dir, 'diagnostic.db'),
    );
    if (!monitor) throw new ConfigurationError('Streaming is unavailable');
    const result = await runStreamDiagnostic(
      monitor,
      config.STREAM_DIAGNOSTIC_WINDOW_MS,
      abort.signal,
    );
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'VERIFIED') process.exitCode = result.status === 'INCONCLUSIVE' ? 2 : 1;
  } finally {
    process.off('SIGINT', finish);
    process.off('SIGTERM', finish);
    await rm(dir, { recursive: true });
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError ? error.message : 'Streaming diagnostic failed',
  );
  process.exitCode = 1;
});
