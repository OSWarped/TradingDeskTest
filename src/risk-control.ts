import { ConfigurationError } from './config/config.js';
import { loadRiskConfig } from './config/risk-config.js';
import { runRiskControl } from './app/risk-control-command.js';

// Owner-invoked entry point. See src/app/risk-control-command.ts.
try {
  process.exitCode = runRiskControl(process.argv.slice(2), loadRiskConfig(), {
    write: (line) => {
      console.log(line);
    },
    now: () => new Date().toISOString(),
  });
} catch (error) {
  console.error(error instanceof ConfigurationError ? error.message : 'Risk control failed');
  process.exitCode = 1;
}
