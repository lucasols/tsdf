import type { PersistentStorageErrorHandler } from './types';

/**
 * Errors a storage throws again on every later operation after it gave up for
 * the page (e.g. IndexedDB that stopped responding), with whether the app was
 * told already.
 */
const reportOnceErrors = new WeakMap<object, { reported: boolean }>();

/**
 * Marks an error the storage will throw from every later operation, so the
 * app hears about it once instead of on every read and save. With
 * `alreadyReported`, it is never reported.
 */
export function markStorageErrorReportedOnce(
  error: Error,
  alreadyReported = false,
): Error {
  reportOnceErrors.set(error, { reported: alreadyReported });
  return error;
}

/**
 * Wraps the app's `onPersistentStorageError` so an error marked with
 * `markStorageErrorReportedOnce` reaches it once per page.
 */
export function reportMarkedStorageErrorsOnce<T extends null | undefined>(
  handler: PersistentStorageErrorHandler | T,
): PersistentStorageErrorHandler | T {
  if (!handler) return handler;

  return (error) => {
    if (typeof error === 'object' && error !== null) {
      const state = reportOnceErrors.get(error);
      if (state !== undefined) {
        if (state.reported) return;
        state.reported = true;
      }
    }
    handler(error);
  };
}
