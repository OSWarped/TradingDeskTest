export class StorageError extends Error {
  constructor(readonly diagnostic: Readonly<Record<string, string | number | boolean>>) {
    super('Monitoring storage operation failed');
  }
}
