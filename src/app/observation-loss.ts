import { compareUtcTimestamps } from '../core/domain/utc-timestamp.js';
import type { MarketObservation, ObservationLoss } from '../core/contracts/market-stream.js';

type MutableLoss = { -readonly [Key in keyof ObservationLoss]: ObservationLoss[Key] };

export function addLosses(
  groups: Map<string, MutableLoss>,
  batch: readonly Pick<
    MarketObservation,
    'sessionId' | 'symbol' | 'kind' | 'observedAt' | 'receivedAt'
  >[],
): void {
  for (const { sessionId, symbol, kind, observedAt, receivedAt } of batch) {
    const key = JSON.stringify([sessionId, symbol, kind]);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        sessionId,
        symbol,
        kind,
        count: 1,
        earliestObservedAt: observedAt,
        latestObservedAt: observedAt,
        earliestReceivedAt: receivedAt,
        latestReceivedAt: receivedAt,
      });
      continue;
    }
    group.count++;
    if (compareUtcTimestamps(observedAt, group.earliestObservedAt) < 0)
      group.earliestObservedAt = observedAt;
    if (compareUtcTimestamps(observedAt, group.latestObservedAt) > 0)
      group.latestObservedAt = observedAt;
    if (compareUtcTimestamps(receivedAt, group.earliestReceivedAt) < 0)
      group.earliestReceivedAt = receivedAt;
    if (compareUtcTimestamps(receivedAt, group.latestReceivedAt) > 0)
      group.latestReceivedAt = receivedAt;
  }
}
