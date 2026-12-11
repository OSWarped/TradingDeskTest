import {
  disposableWalStorage,
  type WalStorageProfile,
} from '../../config/wal-qualification-profile.js';
import type { OwnedStorageSample } from './ownership.js';

const page = 4096n;
const frame = page + 24n;
const overhead = 2n * 1024n * 1024n;

export class WalStoragePressure extends Error {
  constructor() {
    super('STORAGE_PRESSURE');
  }
}

export function checkWalStorage(
  storage: OwnedStorageSample,
  phase: 'batch' | 'transaction' | 'maintenance',
  profile: WalStorageProfile = disposableWalStorage,
) {
  const occupied =
    storage.main + storage.wal + storage.shm + storage.journal + storage.lease + storage.auxiliary;
  const main = BigInt(profile.mainBytes);
  // Account for the whole configured page count in each write transaction, plus
  // checkpoint overlap and estimated allocation/SHM overhead. The writer uses
  // FULL, no savepoints, disabled cache spill, and a single SQLite connection.
  const transactions = phase === 'batch' ? 5n : 1n;
  const logicalGrowth = main > storage.main ? main - storage.main : 0n;
  const growth = logicalGrowth + transactions * (main / page) * frame + overhead;
  const limit = BigInt(phase === 'transaction' ? profile.aggregateBytes : profile.admissionBytes);
  if (
    storage.journal !== 0n ||
    occupied + growth > limit ||
    storage.available < BigInt(profile.volumeFreeBytes) + growth
  )
    throw new WalStoragePressure();
  return { occupied, growth, warning: occupied + growth >= BigInt(profile.warningBytes) };
}
