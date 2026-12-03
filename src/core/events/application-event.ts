import type { CorrelationId, EventId } from '../domain/identifiers.js';

export interface ApplicationEvent<TPayload = Readonly<Record<string, unknown>>> {
  readonly id: EventId;
  readonly type: string;
  readonly occurredAt: string;
  readonly correlationId: CorrelationId;
  readonly payload: TPayload;
}
