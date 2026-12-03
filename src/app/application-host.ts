import type { ApplicationConfig } from '../config/config.js';
import { LifecycleError } from '../core/errors/lifecycle-error.js';
import type { ApplicationLogger } from '../infrastructure/logging/logger.js';

export const lifecycleStates = [
  'CREATED',
  'STARTING',
  'RUNNING',
  'STOPPING',
  'STOPPED',
  'FAILED',
] as const;
export type LifecycleState = (typeof lifecycleStates)[number];

export interface ApplicationResource {
  readonly name: string;
  /** On rejection, the initializer owns cleanup of any partially acquired resources. */
  initialize(): Promise<void>;
  dispose(): Promise<void>;
}

export interface Scheduler {
  setInterval(callback: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

const defaultScheduler: Scheduler = {
  setInterval: (callback, intervalMs) => globalThis.setInterval(callback, intervalMs),
  clearInterval: (handle) => {
    globalThis.clearInterval(handle as NodeJS.Timeout);
  },
};

const validTransitions: Readonly<Record<LifecycleState, readonly LifecycleState[]>> = {
  CREATED: ['STARTING'],
  STARTING: ['RUNNING', 'STOPPING', 'FAILED'],
  RUNNING: ['STOPPING'],
  STOPPING: ['STOPPED', 'FAILED'],
  STOPPED: [],
  FAILED: [],
};

export class ApplicationHost {
  private currentState: LifecycleState = 'CREATED';
  private heartbeatHandle: unknown;
  private readonly initializedResources: ApplicationResource[] = [];
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;

  public constructor(
    private readonly config: ApplicationConfig,
    private readonly logger: ApplicationLogger,
    private readonly resources: readonly ApplicationResource[] = [],
    private readonly scheduler: Scheduler = defaultScheduler,
  ) {}

  public get state(): LifecycleState {
    return this.currentState;
  }

  public start(): Promise<void> {
    if (this.stopPromise || this.currentState === 'FAILED') {
      return Promise.reject(new LifecycleError('Application host cannot be restarted'));
    }
    if (!this.startPromise) {
      this.transitionTo('STARTING');
      this.startPromise = Promise.resolve().then(() => this.performStart());
    }
    return this.startPromise;
  }

  public stop(reason = 'requested'): Promise<void> {
    if (!this.startPromise) {
      return Promise.reject(new LifecycleError('Cannot stop application while CREATED'));
    }
    const startup = this.startPromise;
    this.stopPromise ??= startup.then(() => this.performStop(reason));
    return this.stopPromise;
  }

  private async performStart(): Promise<void> {
    this.logger.info({ executionMode: this.config.executionMode }, 'Application starting');
    try {
      for (const resource of this.resources) {
        if (this.stopPromise) return;
        await resource.initialize();
        this.initializedResources.push(resource);
      }
      if (this.stopPromise) return;
      this.heartbeatHandle = this.scheduler.setInterval(() => {
        this.logger.info({ state: this.currentState }, 'Application heartbeat');
      }, this.config.heartbeatIntervalMs);
      this.transitionTo('RUNNING');
      this.logger.info({ state: this.currentState }, 'Application running');
    } catch (error) {
      this.transitionTo('FAILED');
      const cleanupErrors = await this.disposeResources();
      this.logger.error(
        { cleanupFailureCount: cleanupErrors.length },
        'Application initialization failed',
      );
      if (cleanupErrors.length) {
        throw new AggregateError(cleanupErrors, 'Startup rollback failed', { cause: error });
      }
      throw error;
    }
  }

  private async performStop(reason: string): Promise<void> {
    this.transitionTo('STOPPING');
    this.logger.info({ reason }, 'Application stopping');
    if (this.heartbeatHandle !== undefined) {
      this.scheduler.clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = undefined;
    }
    try {
      const cleanupErrors = await this.disposeResources();
      if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Resource disposal failed');
      this.transitionTo('STOPPED');
      this.logger.info('Application stopped');
    } catch (error) {
      this.transitionTo('FAILED');
      this.logger.error('Application shutdown failed');
      throw error;
    }
  }

  private async disposeResources(): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const resource of this.initializedResources.splice(0).reverse()) {
      try {
        await resource.dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  private transitionTo(next: LifecycleState): void {
    if (!validTransitions[this.currentState].includes(next)) {
      throw new LifecycleError(`Invalid lifecycle transition: ${this.currentState} -> ${next}`);
    }
    this.currentState = next;
  }
}
