import { rc_array, rc_number, rc_object, rc_parse, rc_string } from 'runcheck';

/**
 * What a device remembers about its IndexedDB databases, in `localStorage`:
 * the database generation in use after IndexedDB stopped responding, and the
 * databases to delete. Kept apart from the IndexedDB adapter so
 * `resetPersistentStorage` can move the device to fresh databases without
 * loading it.
 */

export const DEFAULT_INDEXED_DB_NAME =
  'tsdf-persistent-storage-compact-alpha-reset';

/**
 * After IndexedDB stopped responding, how long the device keeps persistence
 * off when a fresh database stopped responding too.
 */
export const INDEXED_DB_DISABLED_AFTER_REPEATED_STALLS_MS: number =
  24 * 60 * 60 * 1000;
/** A stall this long after the previous one counts as the first again. */
export const INDEXED_DB_STALL_COUNT_RESET_MS: number = 7 * 24 * 60 * 60 * 1000;
/**
 * `localStorage` key of the device's IndexedDB recovery state, outside the
 * `tsdf.` keys the managed `localStorage` maintenance owns.
 */
const INDEXED_DB_RECOVERY_KEY_PREFIX = 'tsdf-indexeddb-recovery:';

/**
 * What a device remembers after IndexedDB stopped responding, per base
 * database name. Absent on devices where it never did.
 */
const indexedDbRecoveryStateSchema = rc_object({
  /**
   * Generation of the database in use: a fresh one after it stopped
   * responding on two page loads in a row.
   */
  g: rc_number,
  /** Stalls in a row, each less than a week after the previous one. */
  n: rc_number,
  /** When the last stall happened. */
  t: rc_number,
  /** Persistence stays off on the device until then. */
  u: rc_number.optionalKey(),
  /** Databases given up on, deleted in the background. */
  p: rc_array(rc_string).optionalKey(),
});

function getIndexedDbRecoveryKey(baseDatabaseName: string): string {
  return `${INDEXED_DB_RECOVERY_KEY_PREFIX}${baseDatabaseName}`;
}

export type IndexedDbRecoveryState = {
  g: number;
  n: number;
  t: number;
  u?: number;
  p?: string[];
};

export function readIndexedDbRecoveryState(
  baseDatabaseName: string,
): IndexedDbRecoveryState | null {
  try {
    const raw = localStorage.getItem(getIndexedDbRecoveryKey(baseDatabaseName));
    if (raw === null) return null;
    return rc_parse(
      JSON.parse(raw),
      indexedDbRecoveryStateSchema,
    ).unwrapOrNull();
  } catch {
    // Unavailable `localStorage` or a damaged value: nothing to recover from.
    return null;
  }
}

/** Returns whether the state was saved. */
export function writeIndexedDbRecoveryState(
  baseDatabaseName: string,
  state: IndexedDbRecoveryState,
): boolean {
  try {
    localStorage.setItem(
      getIndexedDbRecoveryKey(baseDatabaseName),
      JSON.stringify(state),
    );
    return true;
  } catch {
    // Without `localStorage` the next page load opens the same database
    // again, and gives it up again if it still does not answer.
    return false;
  }
}

/**
 * Between the base name and the generation of a fresh database's name,
 * unlikely to be in a name an app gives another database of its own.
 */
const INDEXED_DB_GENERATION_SUFFIX = '-tsdf-recovery-';
const GENERATION_NUMBER_REGEX = /^\d+$/;

/** Name of the database of a recovery generation. */
export function getGenerationDatabaseName(
  baseDatabaseName: string,
  generation: number,
): string {
  return generation === 0
    ? baseDatabaseName
    : `${baseDatabaseName}${INDEXED_DB_GENERATION_SUFFIX}${generation}`;
}

/**
 * Whether `name` is a database of `baseDatabaseName`: the base one or a fresh
 * one opened after a stall.
 */
export function isGenerationDatabaseName(
  baseDatabaseName: string,
  name: string,
): boolean {
  if (name === baseDatabaseName) return true;
  const prefix = `${baseDatabaseName}${INDEXED_DB_GENERATION_SUFFIX}`;
  return (
    name.startsWith(prefix) &&
    GENERATION_NUMBER_REGEX.test(name.slice(prefix.length))
  );
}

/**
 * Name of the database the device uses now, or `null` while IndexedDB
 * persistence is disabled on the device.
 */
export function getCurrentDatabaseName(
  baseDatabaseName: string,
  state: IndexedDbRecoveryState | null,
): string | null {
  if (state?.u !== undefined && state.u > Date.now()) return null;
  return getGenerationDatabaseName(baseDatabaseName, state?.g ?? 0);
}

/**
 * Deletes databases given up on, e.g. in an earlier page load. Never awaited:
 * a delete can hang like the database did. One that does not succeed is tried
 * again on a later page load.
 */
export function deleteAbandonedDatabases(
  baseDatabaseName: string,
  databaseNames: string[],
): void {
  for (const databaseName of databaseNames) {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.deleteDatabase(databaseName);
    } catch {
      continue;
    }
    request.onsuccess = () => {
      const state = readIndexedDbRecoveryState(baseDatabaseName);
      if (state?.p === undefined) return;
      const pending = state.p.filter((name) => name !== databaseName);
      writeIndexedDbRecoveryState(baseDatabaseName, {
        g: state.g,
        n: state.n,
        t: state.t,
        ...(state.u !== undefined ? { u: state.u } : {}),
        ...(pending.length > 0 ? { p: pending } : {}),
      });
    };
  }
}

/**
 * The databases of the IndexedDB adapters created in the page, and the
 * adapters, held weakly: an app that creates adapters again and again does
 * not keep the old ones alive.
 */
const pageIndexedDbDatabaseNames = new Set<string>();
/** What `resetPersistentStorage` needs from an IndexedDB adapter of the page. */
type PageIndexedDbAdapter = {
  readonly databaseName: string;
  /** Closes the adapter's connection, after the reset. */
  releaseConnection(): void;
};

const pageIndexedDbAdapters = new Set<WeakRef<PageIndexedDbAdapter>>();

export function registerPageIndexedDbAdapter(
  adapter: PageIndexedDbAdapter,
): void {
  pageIndexedDbDatabaseNames.add(adapter.databaseName);
  pageIndexedDbAdapters.add(new WeakRef(adapter));
}

function listLocalStorageKeys(): string[] {
  const keys: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key !== null) keys.push(key);
    }
  } catch {
    // Unavailable `localStorage`: there is no recovery state either
  }
  return keys;
}

/**
 * Moves the device to a fresh database for each IndexedDB database TSDF knows
 * of: the default one, the ones of the page's adapters, and the ones a stall
 * was remembered for. The databases in use are deleted in the background,
 * and tried again on later page loads until it succeeds; nothing waits for
 * IndexedDB. Persistence that was disabled after repeated stalls is tried
 * again.
 *
 * The adapters of the page must already fail every operation (see
 * `getPersistentStorageResetError`): their connections are closed here so
 * they don't hold the deletes back.
 */
export function moveIndexedDbStorageToFreshDatabases(): void {
  const baseDatabaseNames = new Set([
    DEFAULT_INDEXED_DB_NAME,
    ...pageIndexedDbDatabaseNames,
  ]);
  for (const adapterRef of pageIndexedDbAdapters) {
    const adapter = adapterRef.deref();
    if (adapter === undefined) pageIndexedDbAdapters.delete(adapterRef);
    else adapter.releaseConnection();
  }
  for (const key of listLocalStorageKeys()) {
    if (key.startsWith(INDEXED_DB_RECOVERY_KEY_PREFIX)) {
      baseDatabaseNames.add(key.slice(INDEXED_DB_RECOVERY_KEY_PREFIX.length));
    }
  }

  for (const baseDatabaseName of baseDatabaseNames) {
    const state = readIndexedDbRecoveryState(baseDatabaseName);
    const generation = state?.g ?? 0;
    const databaseName = getGenerationDatabaseName(
      baseDatabaseName,
      generation,
    );
    const previousAbandonedDatabaseNames = state?.p ?? [];
    const abandonedDatabaseNames = previousAbandonedDatabaseNames.includes(
      databaseName,
    )
      ? previousAbandonedDatabaseNames
      : [...previousAbandonedDatabaseNames, databaseName];
    writeIndexedDbRecoveryState(baseDatabaseName, {
      // Not just the next one: a device that forgot the recovery state (the
      // app cleared `localStorage`) may still have that database, with the
      // data and queued changes of before an earlier reset
      g: Math.max(generation + 1, Date.now()),
      n: 0,
      t: 0,
      p: abandonedDatabaseNames,
    });
    deleteAbandonedDatabases(baseDatabaseName, abandonedDatabaseNames);
  }
}

/**
 * Test-only: forgets the page's adapters, as a page reload does. Prefer
 * `resetSessionForTests()` from `tests/utils/resetSessionForTests.ts`.
 */
export function __resetPageIndexedDbAdaptersForTests(): void {
  if (!import.meta.env.TEST) {
    throw new Error('[tsdf] __resetPageIndexedDbAdaptersForTests is test-only');
  }
  pageIndexedDbAdapters.clear();
  pageIndexedDbDatabaseNames.clear();
}
