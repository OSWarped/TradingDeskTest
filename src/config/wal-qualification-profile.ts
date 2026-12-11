const MiB = 1024 * 1024;

export const walQualificationProfiles = {
  singleSymbol: {
    logicalBytes: 16_384 * MiB,
    aggregateBytes: 20_480 * MiB,
    logicalMetadataReserveBytes: 128 * MiB,
    aggregateMetadataReserveBytes: 256 * MiB,
    retentionDays: 7,
    symbols: ['SPY'],
  },
  protectiveStop: {
    logicalBytes: 128 * MiB,
    aggregateBytes: 192 * MiB,
    logicalMetadataReserveBytes: 8 * MiB,
    aggregateMetadataReserveBytes: 16 * MiB,
    retentionDays: 7,
    symbols: ['SPY'],
  },
} as const;

const GiB = 1024 * MiB;

export const walStorageDesign = {
  mainBytes: 96 * GiB,
  aggregateBytes: 128 * GiB,
  volumeFreeBytes: 64 * GiB,
  stagingBytes: 384 * GiB,
  retentionDays: 7,
} as const;

export const disposableWalStorage = {
  mainBytes: 16 * MiB,
  aggregateBytes: 192 * MiB,
  admissionBytes: 136 * MiB,
  warningBytes: 128 * MiB,
  checkpointBytes: 8 * MiB,
  volumeFreeBytes: 10 * GiB,
  retentionDays: 7,
} as const;

export const disposableWalPressure = {
  ...disposableWalStorage,
  mainBytes: 4 * MiB,
  aggregateBytes: 48 * MiB,
  admissionBytes: 28 * MiB,
  warningBytes: 24 * MiB,
  checkpointBytes: 256 * 1024,
} as const;

export type WalStorageProfile = {
  readonly [Field in keyof typeof disposableWalStorage]: number;
};
