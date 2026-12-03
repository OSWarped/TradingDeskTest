import type { ApplicationHost } from '../app/application-host.js';
import type { ApplicationLogger } from './logging/logger.js';

export async function runProcessLifecycle(
  application: Pick<ApplicationHost, 'start' | 'stop'>,
  timeoutMs: number,
  logger: ApplicationLogger,
): Promise<void> {
  let stopping = false;
  const detach = (): void => {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  };
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) return;
    stopping = true;
    const watchdog = setTimeout(() => process.exit(1), timeoutMs);
    try {
      await application.stop(signal);
    } catch (error) {
      process.exitCode = 1;
      logger.error({ err: error }, 'Graceful shutdown failed');
    } finally {
      clearTimeout(watchdog);
      detach();
    }
  };
  const onInterrupt = (): void => {
    void shutdown('SIGINT');
  };
  const onTerminate = (): void => {
    void shutdown('SIGTERM');
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    await application.start();
  } catch (error) {
    detach();
    throw error;
  }
}
