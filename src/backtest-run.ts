import { execFileSync } from 'node:child_process';
import { defaultRunDeps, runBacktestCommand } from './app/backtest-run-command.js';

// Owner-invoked entry point (M05). See src/app/backtest-run-command.ts.
function codeVersion(): string {
  try {
    const options = {
      encoding: 'utf8' as const,
      stdio: ['ignore', 'pipe', 'ignore'] as ('ignore' | 'pipe')[],
    };
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], options).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], options).trim() !== '';
    return /^[0-9a-f]{40}$/.test(commit) ? `${commit}${dirty ? '-dirty' : ''}` : 'unknown';
  } catch {
    return 'unknown';
  }
}

try {
  process.exitCode = runBacktestCommand(
    process.argv.slice(2),
    {
      write: (line) => {
        console.log(line);
      },
    },
    defaultRunDeps(codeVersion()),
  );
} catch {
  console.error(JSON.stringify({ error: 'Backtest failed', category: 'unknown' }));
  process.exitCode = 1;
}
