import { markStorageErrorReportedOnce } from './reportStorageErrorOnce';

let persistentStorageResetError: Error | null = null;

/**
 * The error every persistence operation of the page fails with after
 * `resetPersistentStorage`, so nothing writes the data of before the reset
 * back. `null` until then. The app asked for the reset, so it is not reported.
 */
export function getPersistentStorageResetError(): Error | null {
  return persistentStorageResetError;
}

export function markPersistentStorageReset(): void {
  persistentStorageResetError ??= markStorageErrorReportedOnce(
    new Error(
      '[TSDF] persistent storage was reset; reload the page to use it again',
    ),
    true,
  );
}

/**
 * Test-only: forgets the reset, as a page reload does. Prefer
 * `resetSessionForTests()` from `tests/utils/resetSessionForTests.ts`.
 */
export function __resetPersistentStorageResetStateForTests(): void {
  if (!import.meta.env.TEST) {
    throw new Error(
      '[tsdf] __resetPersistentStorageResetStateForTests is test-only',
    );
  }
  persistentStorageResetError = null;
}
