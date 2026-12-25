import {
  AcknowledgeUsageError,
  parseAcknowledgeArguments,
  runAcknowledgeCommand,
} from './app/stage2-acknowledge-command.js';
import { ConfigurationError } from './config/config.js';
import { loadStage2Config } from './config/stage2-config.js';
import { openStage2ExecutionStore } from './infrastructure/execution/sqlite-stage2-store.js';

// Owner-invoked, store only (M10 C1, CORP). It never contacts the provider.
function main() {
  const request = parseAcknowledgeArguments(process.argv.slice(2));
  const { execution } = loadStage2Config();
  const store = openStage2ExecutionStore({
    path: execution.databasePath,
    maxBytes: execution.maxBytes,
    retentionDays: execution.retentionDays,
  });
  try {
    process.exitCode = runAcknowledgeCommand(
      store,
      request,
      () => new Date().toISOString(),
      (line) => {
        console.log(line);
      },
    );
  } finally {
    store.close();
  }
}
try {
  main();
} catch (error: unknown) {
  console.error(
    error instanceof ConfigurationError || error instanceof AcknowledgeUsageError
      ? error.message
      : JSON.stringify({ error: 'Acknowledgment refused', category: 'unknown' }),
  );
  process.exitCode = 1;
}
