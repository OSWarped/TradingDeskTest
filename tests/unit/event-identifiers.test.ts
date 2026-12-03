import { expectTypeOf, it } from 'vitest';
import type { CorrelationId, EventId } from '../../src/core/domain/identifiers.js';
import type { MarketDataEvent, TradeProposal } from '../../src/core/domain/trading.js';
import type { ApplicationEvent } from '../../src/core/events/application-event.js';

it('distinguishes the initiating event from its correlation group', () => {
  expectTypeOf<TradeProposal['initiatingEventId']>().toEqualTypeOf<EventId>();
  expectTypeOf<MarketDataEvent['id']>().toEqualTypeOf<EventId>();
  expectTypeOf<ApplicationEvent['id']>().toEqualTypeOf<EventId>();
  expectTypeOf<EventId>().not.toExtend<CorrelationId>();
});
