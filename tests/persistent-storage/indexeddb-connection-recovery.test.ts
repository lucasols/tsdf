import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { cleanup, renderHook } from '@testing-library/react';
import { forceCloseDatabase } from 'fake-indexeddb';
import { act } from 'react';
import {
  rc_number,
  rc_object,
  rc_parse,
  rc_string,
  rc_unknown,
} from 'runcheck';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from 'vitest';
import {
  __resetGivenUpIndexedDbDatabasesForTests,
  createIndexedDbPersistentStorageForTests,
} from '../../src/persistentStorage/indexedDbAsyncStorageAdapter';
import { resetPersistentStorage } from '../../src/persistentStorage/persistentStorageManager';
import type { PersistentStorageSchema } from '../../src/persistentStorage/types';
import { createStoreManager } from '../../src/storeManager';
import { createOfflineNetworkMock } from '../../src/testing';
import { createCollectionStoreTestEnv } from '../mocks/collectionStoreTestEnv';
import { createDocumentStoreTestEnv } from '../mocks/documentStoreTestEnv';
import {
  createListQueryStoreTestEnv,
  type Row,
} from '../mocks/listQueryStoreTestEnv';
import { normalizeError, TEST_INITIAL_TIME } from '../mocks/testEnvUtils';
import type { UpdateValueOperations } from '../offline/offlineReplayTestShared';
import {
  docMutationInputSchema,
  docSchema,
} from '../offline/offlineTestShared';
import {
  advanceTime,
  flushAllTimers,
  range,
  resolveAfterAllTimers,
} from '../utils/genericTestUtils';
import { resetSessionForTests } from '../utils/resetSessionForTests';

const sessionKey = 'sess1';
const collectionItemSchema = rc_object({
  value: rc_object({ id: rc_string, name: rc_string }),
});
const documentSchema = rc_object({ value: rc_number });

/** Time without progress after which a stalled operation is given up. */
const STALL_CHECK_INTERVAL_MS = 15_000;

let network = createOfflineNetworkMock();
let databaseName = '';
type TestApp = { adapter: { resetForTests?: () => void }; dispose: () => void };

let apps: TestApp[] = [];
/** Connections the adapter under test opened, oldest first. */
let adapterConnections: IDBDatabase[] = [];
/** Databases the adapter under test asked to open, in order. */
let adapterOpenedDatabaseNames: string[] = [];
let isTestOwnedOpen = false;
/** Every `indexedDB.open` call, the adapter's and the test's own. */
let openDatabase: MockInstance<IDBFactory['open']>;
/** `indexedDB.open` recording the connections the adapter opens. */
let openTrackedDatabase: IDBFactory['open'];
let persistentStorageErrors: string[] = [];
/** The device says it is online, but requests to the server fail. */
let isServerUnreachable = false;
/** Window-close blocks held through the store manager's `blockWindowClose`. */
let heldWindowCloseBlocks = 0;

function blockWindowClose() {
  heldWindowCloseBlocks++;
  let released = false;
  return {
    unblock: () => {
      if (released) return;
      released = true;
      heldWindowCloseBlocks--;
    },
  };
}

function onPersistentStorageError(error: unknown): void {
  persistentStorageErrors.push(
    error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  );
}

function getAdapterConnection(): IDBDatabase {
  const connection = adapterConnections.at(-1);
  if (connection === undefined) {
    throw new Error('The adapter has not opened a connection yet.');
  }
  return connection;
}

/** The browser dropping a connection on its own: `close` fires on it. */
function dropConnectionLikeTheBrowser(connection: IDBDatabase): void {
  forceCloseDatabase(
    // WORKAROUND: fake-indexeddb types this test-only helper against its own
    // FDBDatabase class, which is what the global IDBDatabase is in tests.
    __LEGIT_CAST__<Parameters<typeof forceCloseDatabase>[0], IDBDatabase>(
      connection,
    ),
  );
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('failed'));
  });
}

/** Name of the item in a row handed to IndexedDB. */
function getPersistedName(row: unknown): string {
  const parsed = rc_parse(
    row,
    rc_object({ d: rc_object({ value: rc_object({ name: rc_string }) }) }),
  ).unwrapOrNull();
  return parsed === null ? '(store bookkeeping row)' : parsed.d.value.name;
}

/** `storeName/entryKey` of a persisted row. */
function getEntryLabel(key: IDBValidKey): string {
  const [scopeId, entryKey] = Array.isArray(key) ? key : [];
  if (typeof scopeId !== 'string' || typeof entryKey !== 'string') {
    return JSON.stringify(key);
  }

  const scope: unknown = JSON.parse(scopeId);
  const storeName: unknown = Array.isArray(scope) ? scope[1] : undefined;
  return `${typeof storeName === 'string' ? storeName : scopeId}/${entryKey}`;
}

/**
 * Reads what is on disk through a separate connection, the way another tab
 * or a later page load would see it.
 */
async function readPersistedEntries(
  name = databaseName,
): Promise<Record<string, unknown>> {
  isTestOwnedOpen = true;
  const openRequest = indexedDB.open(name);
  isTestOwnedOpen = false;

  return resolveAfterAllTimers(
    (async () => {
      const database = await requestResult(openRequest);
      const store = database
        .transaction('entries', 'readonly')
        .objectStore('entries');
      const [keys, rows]: [IDBValidKey[], unknown[]] = await Promise.all([
        requestResult(store.getAllKeys()),
        requestResult(store.getAll()),
      ]);
      database.close();

      return Object.fromEntries(
        keys.map((key, index) => [
          getEntryLabel(key),
          rc_parse(rows[index], rc_object({ d: rc_unknown })).unwrapOrNull()?.d,
        ]),
      );
    })(),
  );
}

function createAdapter() {
  return createIndexedDbPersistentStorageForTests({ databaseName }).adapter;
}

function createDocumentApp(
  storeName: string,
  serverValue: number,
  adapter = createAdapter(),
) {
  const env = createDocumentStoreTestEnv(serverValue, {
    id: storeName,
    getSessionKey: () => sessionKey,
    persistentStorage: {
      adapter,
      schema: documentSchema,
      onPersistentStorageError,
    },
  });
  apps.push({ adapter, dispose: () => env.apiStore.dispose() });
  return { adapter, env };
}

function createOfflineDocumentApp(
  storeName: string,
  testScenario: 'idle' | 'loaded',
) {
  const adapter = createAdapter();
  const envRef: {
    current: ReturnType<
      typeof createDocumentStoreTestEnv<number, UpdateValueOperations>
    > | null;
  } = { current: null };

  const storeManager = createStoreManager({
    errorNormalizer: normalizeError,
    getSessionKey: () => sessionKey,
    offlineSession: {
      network: network.config,
      classifyFailure: (error) =>
        error instanceof TypeError ? 'network' : 'unknown',
    },
    onPersistentStorageError,
    blockWindowClose,
  });
  const env = createDocumentStoreTestEnv<number, UpdateValueOperations>(1, {
    id: storeName,
    getSessionKey: () => sessionKey,
    storeManager,
    testScenario,
    persistentStorage: {
      adapter,
      schema: docSchema,
      offline: {
        operations: {
          updateValue: {
            inputSchema: docMutationInputSchema,
            kind: 'update',
            execute: async ({ input }) => {
              if (isServerUnreachable) throw new TypeError('Failed to fetch');
              await envRef.current?.serverMock.delayedSetData(input.value);
              return input;
            },
            onSuccessExecute: ({ input }) => {
              envRef.current?.apiStore.updateState((draft) => {
                draft.value = input.value;
              });
            },
          },
        },
      },
    },
  });
  envRef.current = env;
  apps.push({ adapter, dispose: () => env.apiStore.dispose() });
  return { adapter, env, storeManager };
}

/**
 * What the app can show about the queued changes that are not stored on the
 * device: the offline status count, the entities flagged, and whether closing
 * or reloading the tab is blocked.
 */
function getInMemoryOnlyWork(app: ReturnType<typeof createOfflineDocumentApp>) {
  return {
    inMemoryOnlyMutations:
      app.storeManager.getOfflineStatus().inMemoryOnlyMutations,
    inMemoryOnlyEntities: app.storeManager
      .getOfflineEntities()
      .filter((entity) => entity.isInMemoryOnly)
      .map((entity) => entity.entityKey),
    windowCloseBlocked: heldWindowCloseBlocks > 0,
  };
}

function queueOfflineUpdate(
  env: ReturnType<typeof createOfflineDocumentApp>['env'],
  value: number,
) {
  return env.apiStore.performMutation({
    optimisticUpdate: () => {
      env.apiStore.updateState((draft) => {
        draft.value = value;
      });
    },
    mutation: async () => {
      await env.serverMock.delayedSetData(value);
      return value;
    },
    offline: { operation: 'updateValue', input: { value } },
  });
}

function getPendingOfflineEntities(
  env: ReturnType<typeof createOfflineDocumentApp>['env'],
) {
  return env.apiStore
    .getOfflineEntities()
    .map(({ entityKey, pendingMutations, syncState }) => ({
      entityKey,
      pendingMutations,
      syncState,
    }));
}

/** A page reload: every in-memory store, session and connection is gone. */
function closeApps(): void {
  cleanup();
  for (const app of apps.splice(0)) {
    app.dispose();
  }
  for (const connection of adapterConnections.splice(0)) {
    connection.close();
  }
  resetSessionForTests();
}

/**
 * The app was used on the device before: a previous page load saved a
 * document, so the database exists and the next page load opens it right
 * away for its first reads (they skip a database that doesn't exist).
 */
async function loadPreviousPage(): Promise<void> {
  const previousLoad = createDocumentApp('doc-previous-load', 1);
  renderHook(() => previousLoad.env.apiStore.useDocument());
  await flushAllTimers();
  closeApps();
}

function editDocument(
  env: ReturnType<typeof createDocumentApp>['env'],
  value: number,
): void {
  act(() => {
    env.apiStore.updateState((draft) => {
      draft.value = value;
    });
  });
}

/** The user switches away from the tab (`hidden`) or back to it. */
function setTabVisibility(visibilityState: DocumentVisibilityState): void {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibilityState);
  document.dispatchEvent(new Event('visibilitychange'));
}

/**
 * The browser's storage backend stops answering: requests, transactions and
 * opens stay pending and no IndexedDB event is delivered. fake-indexeddb runs
 * all of its work through `setImmediate`, so holding those tasks back is the
 * same thing seen from the page.
 */
function freezeStorage() {
  const heldTasks: Array<() => void> = [];
  vi.stubGlobal('setImmediate', (task: () => void) => {
    heldTasks.push(task);
    return 0;
  });
  // fake-indexeddb answers the list of databases right away, without a task
  const listDatabases = indexedDB.databases.bind(indexedDB);
  const listDatabasesSpy = vi.spyOn(indexedDB, 'databases').mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        heldTasks.push(() => {
          listDatabases().then(resolve, reject);
        });
      }),
  );

  return {
    /** Lets the backend do one more piece of work. */
    runNextTask(): boolean {
      const task = heldTasks.shift();
      task?.();
      return task !== undefined;
    },
    /** The backend answers again, starting with what it was holding back. */
    resume(): void {
      vi.unstubAllGlobals();
      listDatabasesSpy.mockRestore();
      for (const task of heldTasks.splice(0)) {
        task();
      }
    },
    /** New work is answered again; what was asked while frozen is lost. */
    recoverLosingPendingWork(): void {
      vi.unstubAllGlobals();
      listDatabasesSpy.mockRestore();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TEST_INITIAL_TIME);
  network = createOfflineNetworkMock();
  network.install();
  resetSessionForTests({ clearStorage: true });
  databaseName = `tsdf-connection-recovery-${Math.random().toString(36).slice(2, 10)}`;
  apps = [];
  adapterConnections = [];
  adapterOpenedDatabaseNames = [];
  persistentStorageErrors = [];
  heldWindowCloseBlocks = 0;
  isServerUnreachable = false;

  // Observe the connections the adapter opens, at the IndexedDB boundary.
  const open = indexedDB.open.bind(indexedDB);
  openDatabase = vi.spyOn(indexedDB, 'open');
  openTrackedDatabase = (name, version) => {
    const request = open(name, version);
    if (!isTestOwnedOpen) {
      adapterOpenedDatabaseNames.push(name);
      request.addEventListener('success', () => {
        adapterConnections.push(request.result);
      });
    }
    return request;
  };
  openDatabase.mockImplementation(openTrackedDatabase);
});

/**
 * Storage is gone: the connection is dead and the browser refuses new ones,
 * like Safari after it lost its IndexedDB connection.
 */
function loseStorage(): void {
  getAdapterConnection().close();
  openDatabase.mockImplementation(() => {
    throw new DOMException(
      'Connection to Indexed Database server lost. Refresh the page to try again',
      'UnknownError',
    );
  });
}

/** The browser accepts new connections again. */
function recoverStorage(): void {
  openDatabase.mockImplementation(openTrackedDatabase);
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const adapters = apps.map((app) => app.adapter);
  closeApps();
  await flushAllTimers();
  for (const adapter of adapters) {
    adapter.resetForTests?.();
  }
  await flushAllTimers();
  resetSessionForTests({ clearStorage: true });
  vi.useRealTimers();
});

describe('opening the database', () => {
  test('a failed open is not remembered: the app is told once and later saves work', async () => {
    await loadPreviousPage();
    // The first operation finds the IndexedDB backend broken, including the
    // immediate second attempt the adapter makes on its own.
    openDatabase
      .mockImplementationOnce(() => {
        throw new DOMException('Backing store is unavailable', 'UnknownError');
      })
      .mockImplementationOnce(() => {
        throw new DOMException('Backing store is unavailable', 'UnknownError');
      });

    const { env } = createDocumentApp('doc-open-fails', 5);
    const hook = renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    // The cache read failed, so the store fell back to the server, and the
    // failure reached the app instead of being swallowed.
    expect(hook.result.current.data).toMatchInlineSnapshot(`value: 5`);
    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `['UnknownError: Backing store is unavailable']`,
    );

    // The backend works again: nothing kept the earlier failure around, so the
    // fetched document was saved without a page reload.
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `
      doc-open-fails/d: { value: 5 }
      doc-previous-load/d: { value: 1 }
    `,
    );
  });

  test('an open that never settles is abandoned and retried', async () => {
    // Old Safari: the first open of a page stays pending forever, with no
    // success, error or blocked event.
    openDatabase.mockImplementationOnce(() => new IDBOpenDBRequest());

    const { env } = createDocumentApp('doc-open-hangs', 5);
    const hook = renderHook(() => env.apiStore.useDocument());

    // One check without progress is not enough to give up.
    await advanceTime(STALL_CHECK_INTERVAL_MS);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    // The second one is: the adapter opens again and carries on.
    await advanceTime(STALL_CHECK_INTERVAL_MS);
    await flushAllTimers();

    expect(hook.result.current.data).toMatchInlineSnapshot(`value: 5`);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-open-hangs/d: { value: 5 }`,
    );
  });
});

describe('losing the connection between operations', () => {
  test('after the browser closes the connection the next save and the next read use a new one', async () => {
    // A previous page load left a second document on disk.
    const previousLoad = createDocumentApp('doc-other', 70);
    renderHook(() => previousLoad.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();

    const { adapter, env } = createDocumentApp('doc-closed', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    // The browser drops the connection while the tab sits idle.
    dropConnectionLikeTheBrowser(getAdapterConnection());

    // Next save.
    editDocument(env, 2);
    await flushAllTimers();

    // Next read: a store that was not loaded yet hydrates from disk.
    const other = createDocumentApp('doc-other', 71, adapter);
    const otherHook = renderHook(() => other.env.apiStore.useDocument());
    // Sooner than the server could answer, so 70 can only come from disk.
    await advanceTime(50);

    expect(otherHook.result.current.data).toMatchInlineSnapshot(`value: 70`);
    await flushAllTimers();
    expect(await readPersistedEntries()).toMatchInlineSnapshot(`
      doc-closed/d: { value: 2 }
      doc-other/d: { value: 71 }
    `);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a connection that closed without telling the page is replaced when the next save hits it', async () => {
    const { env } = createDocumentApp('doc-silent-close', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    // Reported for Safari: the connection is gone but no `close` event fired,
    // so the adapter only finds out when `transaction()` throws.
    getAdapterConnection().close();

    editDocument(env, 2);
    await flushAllTimers();

    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-silent-close/d: { value: 2 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });
});

describe('losing the connection in the middle of an operation', () => {
  test('a batch interrupted by a lost connection is written again in full, once', async () => {
    const adapter = createAdapter();
    const env = createCollectionStoreTestEnv(
      {
        a: { id: 'a', name: 'Ada' },
        b: { id: 'b', name: 'Grace' },
        c: { id: 'c', name: 'Linus' },
      },
      {
        id: 'col-interrupted',
        getSessionKey: () => sessionKey,
        persistentStorage: {
          adapter,
          payloadSchema: rc_string,
          schema: collectionItemSchema,
          onPersistentStorageError,
        },
      },
    );
    apps.push({ adapter, dispose: () => env.apiStore.dispose() });

    // Observe every row handed to IndexedDB.
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');

    // Three items are fetched together and saved as one batch. Storage answers
    // one step at a time until the batch has started writing its items...
    const storage = freezeStorage();
    renderHook(() => [
      env.apiStore.useItem('a'),
      env.apiStore.useItem('b'),
      env.apiStore.useItem('c'),
    ]);
    while (put.mock.calls.length === 0) {
      storage.runNextTask();
      await advanceTime(100);
    }

    // ...and right then the connection dies: the transaction of the batch is
    // aborted before it could commit, and the connection is closing.
    const store = put.mock.contexts[0];
    if (!(store instanceof IDBObjectStore)) {
      throw new Error('No item was handed to IndexedDB.');
    }
    store.transaction.abort();
    store.transaction.db.close();
    storage.resume();
    await flushAllTimers();

    // The interrupted attempt got as far as its first item. After one
    // reconnect the whole batch was handed over again.
    expect(
      put.mock.calls.map(([value]) => getPersistedName(value)),
    ).toMatchInlineSnapshot(
      `['Ada', 'Ada', 'Grace', 'Linus', '(store bookkeeping row)']`,
    );
    expect(openDatabase).toHaveBeenCalledTimes(2);
    // Nothing of the aborted attempt is left half-written, every item is there
    // exactly once, and the app saw no error.
    expect(await readPersistedEntries()).toMatchInlineSnapshot(`
      col-interrupted/"a:
        value: { id: 'a', name: 'Ada' }

      col-interrupted/"b:
        value: { id: 'b', name: 'Grace' }

      col-interrupted/"c:
        value: { id: 'c', name: 'Linus' }
    `);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });
});

describe('another tab changing the database', () => {
  test('another tab can delete the database, and this tab starts over on its next save', async () => {
    const { env } = createDocumentApp('doc-deleted-elsewhere', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    // Another tab deletes the database. It can only finish if this tab lets go
    // of its connection when asked to.
    let deletedByOtherTab = false;
    indexedDB.deleteDatabase(databaseName).onsuccess = () => {
      deletedByOtherTab = true;
    };
    await flushAllTimers();
    expect(deletedByOtherTab).toBe(true);

    // This tab keeps working: the next save recreates the database.
    editDocument(env, 2);
    await flushAllTimers();

    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-deleted-elsewhere/d: { value: 2 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a newer version of the app in another tab is not blocked from upgrading the database', async () => {
    const { env } = createDocumentApp('doc-upgraded-elsewhere', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    // Another tab runs a newer app that needs a schema upgrade.
    isTestOwnedOpen = true;
    const upgradeRequest = indexedDB.open(databaseName, 2);
    isTestOwnedOpen = false;
    let upgradedByOtherTab = false;
    upgradeRequest.onsuccess = () => {
      upgradedByOtherTab = true;
      upgradeRequest.result.close();
    };
    await flushAllTimers();
    expect(upgradedByOtherTab).toBe(true);

    // This tab cannot use the newer schema, and says so instead of hanging.
    editDocument(env, 2);
    await flushAllTimers();

    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `- 'VersionError: An attempt was made to open a database using a lower version than the existing version.'`,
    );
  });
});

describe('operations that stop making progress', () => {
  test('a save that hangs is given up after two checks without progress and written again', async () => {
    const { env } = createDocumentApp('doc-hung-save', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    const storage = freezeStorage();
    editDocument(env, 2);
    // The debounced save starts and gets no answer. One check without
    // progress is not enough to give up on it.
    await advanceTime(2000 + STALL_CHECK_INTERVAL_MS);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    // Storage works again for new connections, the old one stays dead. The
    // second check drops it and the save runs again on a new connection.
    storage.recoverLosingPendingWork();
    await advanceTime(STALL_CHECK_INTERVAL_MS);
    await flushAllTimers();

    expect(openDatabase).toHaveBeenCalledTimes(2);
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-hung-save/d: { value: 2 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a save that hangs while the tab is in the background is not given up until the tab is visible again', async () => {
    const { env } = createDocumentApp('doc-hung-hidden', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    setTabVisibility('hidden');
    const storage = freezeStorage();
    editDocument(env, 2);

    // Browsers may pause storage for background tabs, so however long the tab
    // stays hidden the pending save is left alone: no second attempt is made.
    await advanceTime(10 * 60_000);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    // Back in the foreground the save still gets two full checks of visible
    // time before it is considered stuck, so a save that completes on resume
    // is never failed. The first check after becoming visible mostly covers
    // hidden time, so it does not count.
    setTabVisibility('visible');
    storage.recoverLosingPendingWork();
    await advanceTime(2 * STALL_CHECK_INTERVAL_MS);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    await advanceTime(STALL_CHECK_INTERVAL_MS);
    await flushAllTimers();

    expect(openDatabase).toHaveBeenCalledTimes(2);
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-hung-hidden/d: { value: 2 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a save that hangs is not given up right after the user briefly switches to another tab', async () => {
    const { env } = createDocumentApp('doc-hung-tab-switch', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    const storage = freezeStorage();
    editDocument(env, 2);
    // The debounced save starts and its first check sees no progress.
    await advanceTime(2000 + STALL_CHECK_INTERVAL_MS);

    // The user looks at another tab for a few seconds and comes back before
    // the next check. Storage may have been paused while the tab was hidden,
    // so that check does not count, even though the tab is visible again when
    // it runs: the save is not given up.
    setTabVisibility('hidden');
    await advanceTime(5000);
    setTabVisibility('visible');
    await advanceTime(STALL_CHECK_INTERVAL_MS - 5000);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    // Storage answers: the original save completes on the original
    // connection, without a second attempt.
    storage.resume();
    await flushAllTimers();

    expect(openDatabase).toHaveBeenCalledTimes(1);
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-hung-tab-switch/d: { value: 2 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a save left pending while the device sleeps is not given up the moment it wakes', async () => {
    const { env } = createDocumentApp('doc-hung-asleep', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    const storage = freezeStorage();
    editDocument(env, 2);
    // The save is already one check behind when the lid is closed.
    await advanceTime(2000 + STALL_CHECK_INTERVAL_MS);

    // An hour later the device wakes up. Nothing ran meanwhile, so the next
    // check is long overdue, and it does not count against the save.
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await advanceTime(STALL_CHECK_INTERVAL_MS);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    // Storage answers shortly after waking up: the original save completes on
    // the original connection, without a second attempt.
    storage.resume();
    await flushAllTimers();

    expect(openDatabase).toHaveBeenCalledTimes(1);
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-hung-asleep/d: { value: 2 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a save left pending while the device sleeps before its first check still gets two full checks after it wakes', async () => {
    const { env } = createDocumentApp('doc-hung-asleep-early', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    const storage = freezeStorage();
    editDocument(env, 2);
    // The debounced save starts, and the lid is closed right away.
    await advanceTime(2000);

    // An hour later the device wakes up. The overdue first check does not
    // count against the save, and one more check is not enough to give up.
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await advanceTime(2 * STALL_CHECK_INTERVAL_MS);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    // Storage answers: the original save completes on the original
    // connection, without a second attempt.
    storage.resume();
    await flushAllTimers();

    expect(openDatabase).toHaveBeenCalledTimes(1);
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-hung-asleep-early/d: { value: 2 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a save that hangs again after the retry is reported once, and storage is left alone for the rest of the page', async () => {
    const { env } = createDocumentApp('doc-hung-twice', 1);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    const storage = freezeStorage();
    editDocument(env, 2);
    // Two checks give up on the save, two more on the reconnect that follows.
    await advanceTime(2000 + 4 * STALL_CHECK_INTERVAL_MS);

    // The app is told, instead of the save staying pending forever with every
    // later save of the session queued behind it.
    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `- 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'`,
    );

    // Even if IndexedDB answers again, this page does not try it anymore: a
    // database that stopped answering twice would likely stall every later
    // save for another minute. The later saves fail right away, unreported.
    storage.recoverLosingPendingWork();
    const opensBefore = openDatabase.mock.calls.length;
    editDocument(env, 3);
    await flushAllTimers();

    expect(openDatabase.mock.calls.length).toBe(opensBefore);
    expect(persistentStorageErrors).toHaveLength(1);
    expect(env.apiStore.store.state.data).toMatchInlineSnapshot(`value: 3`);
  });

  test('a slow batch that keeps making progress is never interrupted, however long it takes', async () => {
    const adapter = createAdapter();
    const env = createCollectionStoreTestEnv(
      {
        a: { id: 'a', name: 'Ada' },
        b: { id: 'b', name: 'Grace' },
        c: { id: 'c', name: 'Linus' },
        d: { id: 'd', name: 'Margaret' },
        e: { id: 'e', name: 'Barbara' },
        f: { id: 'f', name: 'Edsger' },
      },
      {
        id: 'col-slow',
        getSessionKey: () => sessionKey,
        persistentStorage: {
          adapter,
          payloadSchema: rc_string,
          schema: collectionItemSchema,
          onPersistentStorageError,
        },
      },
    );
    apps.push({ adapter, dispose: () => env.apiStore.dispose() });

    // The app is up and its connection is open.
    renderHook(() => env.apiStore.useItem('a'));
    await flushAllTimers();

    // Measure how long each transaction stays open from here on.
    const connection = getAdapterConnection();
    const openTransaction = connection.transaction.bind(connection);
    const transactionDurations: number[] = [];
    vi.spyOn(connection, 'transaction').mockImplementation(
      (storeNames, mode, options) => {
        const transaction = openTransaction(storeNames, mode, options);
        const startedAt = Date.now();
        transaction.addEventListener('complete', () => {
          transactionDurations.push(Date.now() - startedAt);
        });
        return transaction;
      },
    );

    // A very slow device: storage needs 4s for every single step of work.
    const storage = freezeStorage();
    renderHook(() => [
      env.apiStore.useItem('b'),
      env.apiStore.useItem('c'),
      env.apiStore.useItem('d'),
      env.apiStore.useItem('e'),
      env.apiStore.useItem('f'),
    ]);

    let idleSteps = 0;
    while (idleSteps < 5) {
      idleSteps = storage.runNextTask() ? 0 : idleSteps + 1;
      await advanceTime(4000);
    }
    storage.recoverLosingPendingWork();

    // Saving the batch was one transaction that ran for longer than the 45s a
    // stalled operation gets at most, yet nothing was abandoned or retried.
    expect(Math.max(...transactionDurations)).toBeGreaterThan(
      3 * STALL_CHECK_INTERVAL_MS,
    );
    expect(openDatabase).toHaveBeenCalledTimes(1);
    expect(Object.keys(await readPersistedEntries())).toMatchInlineSnapshot(`
      - 'col-slow/"a'
      - 'col-slow/"b'
      - 'col-slow/"c'
      - 'col-slow/"d'
      - 'col-slow/"e'
      - 'col-slow/"f'
    `);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a slow removal of many items keeps making progress and is never interrupted', async () => {
    const itemIds = range(1, 12).map((index) => `item-${index}`);
    const adapter = createAdapter();
    const env = createCollectionStoreTestEnv(
      {},
      {
        id: 'col-slow-removal',
        getSessionKey: () => sessionKey,
        persistentStorage: {
          adapter,
          payloadSchema: rc_string,
          schema: collectionItemSchema,
          onPersistentStorageError,
        },
      },
    );
    apps.push({ adapter, dispose: () => env.apiStore.dispose() });

    // The items are saved while storage is fast.
    for (const id of itemIds) {
      env.apiStore.addItemToState(id, { value: { id, name: `Name ${id}` } });
    }
    await flushAllTimers();
    expect(Object.keys(await readPersistedEntries())).toHaveLength(12);

    // A very slow device: storage needs 4s for every single step of work, so
    // deleting all the items takes far longer than two stall checks.
    const storage = freezeStorage();
    for (const id of itemIds) {
      env.apiStore.deleteItemState(id);
    }

    let idleSteps = 0;
    while (idleSteps < 5) {
      idleSteps = storage.runNextTask() ? 0 : idleSteps + 1;
      await advanceTime(4000);
    }
    storage.recoverLosingPendingWork();
    await flushAllTimers();

    // Every deletion that completes counts as progress, so the removal is
    // neither abandoned nor retried on a new connection.
    expect(adapterConnections).toHaveLength(1);
    expect(await readPersistedEntries()).toMatchInlineSnapshot(`{}`);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('the cleanup of a store removed from the app finishes when storage stops answering while it lists the stored data', async () => {
    // Previous app version: two stores cached their documents in IndexedDB.
    const previousRemoved = createDocumentApp('doc-removed', 5);
    const previousKept = createDocumentApp('doc-kept', 7);
    renderHook(() => previousRemoved.env.apiStore.useDocument());
    renderHook(() => previousKept.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();
    // Count only the connections of the next app version.
    openDatabase.mockClear();

    // Next app version: `doc-removed` was deleted from the code and declared
    // as removed. The cleanup runs on its own in idle time after startup.
    const adapter = createAdapter();
    apps.push({ adapter, dispose: () => {} });
    const listScopes = vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor');
    const storage = freezeStorage();
    createStoreManager({
      errorNormalizer: normalizeError,
      getSessionKey: () => sessionKey,
      onPersistentStorageError,
      removedStores: [{ id: 'doc-removed', adapter }],
    });

    // Storage answers one step at a time until the cleanup starts listing what
    // is stored, and then stops answering.
    while (listScopes.mock.calls.length === 0) {
      storage.runNextTask();
      await advanceTime(1000);
    }
    storage.recoverLosingPendingWork();

    // One check without progress is not enough to give up on the listing.
    await advanceTime(STALL_CHECK_INTERVAL_MS);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    // The second one is: the listing runs again on a new connection and the
    // cleanup carries on instead of staying pending until a reload.
    await advanceTime(STALL_CHECK_INTERVAL_MS);
    await flushAllTimers();

    expect(openDatabase).toHaveBeenCalledTimes(2);
    // Only the removed store's data is gone, and the app saw no error.
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-kept/d: { value: 7 }`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });
});

describe('queued offline mutations', () => {
  test('a mutation queued right after the connection was lost is still queued after a reload', async () => {
    network.setOffline();

    await loadPreviousPage();
    const { env } = createOfflineDocumentApp('doc-offline-recovered', 'loaded');
    await flushAllTimers();

    // A backgrounded mobile tab comes back with a dead connection, and the
    // user edits while still offline.
    getAdapterConnection().close();
    const result = await resolveAfterAllTimers(queueOfflineUpdate(env, 2));
    await flushAllTimers();

    expect(result.ok ? result.value : result.error).toMatchInlineSnapshot(
      `kind: 'queued'`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);

    // The page is reloaded while still offline: the queue comes from disk.
    closeApps();
    const reloaded = createOfflineDocumentApp('doc-offline-recovered', 'idle');
    const hook = renderHook(() =>
      reloaded.env.apiStore.useDocument({ returnRefetchingStatus: true }),
    );
    await flushAllTimers();

    expect(hook.result.current).toMatchInlineSnapshot(`
      data: { value: 2 }
      error: null
      isLoading: '❌'
      pendingSync: '✅'
      status: 'success'
    `);
    expect(getPendingOfflineEntities(reloaded.env)).toMatchInlineSnapshot(
      `- { entityKey: 'document', pendingMutations: 1, syncState: 'pending' }`,
    );
  });

  test('a change that cannot be stored on the device is flagged as only in memory until the page reloads', async () => {
    network.setOffline();

    await loadPreviousPage();
    const app = createOfflineDocumentApp('doc-offline-unsaved', 'loaded');
    const { env } = app;
    await flushAllTimers();

    loseStorage();
    const result = await resolveAfterAllTimers(queueOfflineUpdate(env, 2));
    await flushAllTimers();

    // The mutation promise still resolves as queued, but tells the queue write
    // failed, and the optimistic value stays. Every failed write is reported.
    expect(result.ok ? result.value : result.error).toMatchInlineSnapshot(`
      inMemoryOnly: '✅'
      kind: 'queued'
    `);
    expect(env.apiStore.store.state.data).toMatchInlineSnapshot(`value: 2`);
    expect(getPendingOfflineEntities(env)).toMatchInlineSnapshot(
      `- { entityKey: 'document', pendingMutations: 1, syncState: 'pending' }`,
    );
    expect([...new Set(persistentStorageErrors)]).toMatchInlineSnapshot(
      `- 'UnknownError: Connection to Indexed Database server lost. Refresh the page to try again'`,
    );

    // The app can warn that the change is not stored on this device, and
    // closing or reloading the tab stays blocked, since that would lose it.
    expect(getInMemoryOnlyWork(app)).toMatchInlineSnapshot(`
      inMemoryOnlyEntities: ['document']
      inMemoryOnlyMutations: 1
      windowCloseBlocked: '✅'
    `);

    // Nothing reached the disk, so a reload loses the queued mutation.
    recoverStorage();
    closeApps();
    const reloaded = createOfflineDocumentApp('doc-offline-unsaved', 'idle');
    renderHook(() => reloaded.env.apiStore.useDocument());
    await flushAllTimers();

    expect(getPendingOfflineEntities(reloaded.env)).toMatchInlineSnapshot(`[]`);
  });

  test('a mutation whose queue write failed is still sent when the network comes back before a reload, which clears the warning', async () => {
    network.setOffline();

    await loadPreviousPage();
    const app = createOfflineDocumentApp('doc-offline-replayed', 'loaded');
    const { env } = app;
    await flushAllTimers();

    // Storage is gone for good, so the queued mutation only lives in memory.
    loseStorage();
    await resolveAfterAllTimers(queueOfflineUpdate(env, 2));
    await flushAllTimers();
    expect(env.serverMock.history).toMatchInlineSnapshot(`[1]`);
    expect(getInMemoryOnlyWork(app).inMemoryOnlyMutations).toBe(1);

    act(() => {
      network.goOnline();
    });
    await flushAllTimers();

    // The server received the queued value and nothing is pending anymore.
    expect(env.serverMock.history).toMatchInlineSnapshot(`[1, 2]`);
    expect(getPendingOfflineEntities(env)).toMatchInlineSnapshot(`[]`);
    // Nothing is at risk anymore: the warning clears and the tab can close.
    expect(getInMemoryOnlyWork(app)).toMatchInlineSnapshot(`
      inMemoryOnlyEntities: []
      inMemoryOnlyMutations: 0
      windowCloseBlocked: '❌'
    `);
  });

  test('a change only kept in memory is stored once a later write works again, and survives a reload', async () => {
    network.setOffline();

    await loadPreviousPage();
    const app = createOfflineDocumentApp('doc-offline-stored-later', 'loaded');
    const { env } = app;
    await flushAllTimers();

    loseStorage();
    await resolveAfterAllTimers(queueOfflineUpdate(env, 2));
    await flushAllTimers();
    expect(getInMemoryOnlyWork(app).inMemoryOnlyMutations).toBe(1);

    // The browser accepts a new connection again, and the user makes another
    // change while still offline: its write succeeds, and the change that was
    // only in memory is written with it.
    recoverStorage();
    const result = await resolveAfterAllTimers(queueOfflineUpdate(env, 3));
    await flushAllTimers();

    expect(result.ok ? result.value : result.error).toMatchInlineSnapshot(
      `kind: 'queued'`,
    );
    expect(getInMemoryOnlyWork(app)).toMatchInlineSnapshot(`
      inMemoryOnlyEntities: []
      inMemoryOnlyMutations: 0
      windowCloseBlocked: '❌'
    `);

    // Both changes are on disk: a reload still has them queued.
    closeApps();
    const reloaded = createOfflineDocumentApp(
      'doc-offline-stored-later',
      'idle',
    );
    renderHook(() => reloaded.env.apiStore.useDocument());
    await flushAllTimers();

    expect(getPendingOfflineEntities(reloaded.env)).toMatchInlineSnapshot(
      `- { entityKey: 'document', pendingMutations: 2, syncState: 'pending' }`,
    );

    // And they are sent in order once the network is back.
    act(() => {
      network.goOnline();
    });
    await flushAllTimers();
    expect(reloaded.env.serverMock.history).toMatchInlineSnapshot(`[1, 2, 3]`);
  });

  test('a change already stored on the device is not flagged when storage is lost and sending it fails', async () => {
    network.setOffline();

    const app = createOfflineDocumentApp(
      'doc-offline-stored-send-fails',
      'loaded',
    );
    const { env } = app;
    await flushAllTimers();

    // The change is queued and stored while storage still works.
    await resolveAfterAllTimers(queueOfflineUpdate(env, 2));
    await flushAllTimers();
    expect(getInMemoryOnlyWork(app).inMemoryOnlyMutations).toBe(0);

    // Storage is lost, and the device comes back online, but the server can't
    // be reached: sending the change fails, and so do the writes that record
    // the attempt.
    loseStorage();
    isServerUnreachable = true;
    act(() => {
      network.goOnline();
    });
    await flushAllTimers();
    expect(getPendingOfflineEntities(env)).toMatchInlineSnapshot(
      `- { entityKey: 'document', pendingMutations: 1, syncState: 'pending' }`,
    );

    // The stored change still holds the same work, so the app doesn't warn
    // about it and closing the tab is not blocked.
    expect(getInMemoryOnlyWork(app)).toMatchInlineSnapshot(`
      inMemoryOnlyEntities: []
      inMemoryOnlyMutations: 0
      windowCloseBlocked: '❌'
    `);

    // Indeed, a reload still has it queued.
    recoverStorage();
    closeApps();
    const reloaded = createOfflineDocumentApp(
      'doc-offline-stored-send-fails',
      'idle',
    );
    renderHook(() => reloaded.env.apiStore.useDocument());
    await flushAllTimers();
    expect(getPendingOfflineEntities(reloaded.env)).toMatchInlineSnapshot(
      `- { entityKey: 'document', pendingMutations: 1, syncState: 'pending' }`,
    );
  });
});

const listQueryRowSchema = __LEGIT_CAST__<
  PersistentStorageSchema<Row>,
  unknown
>(rc_object({ id: rc_number, name: rc_string }));

function createCollectionApp(storeName: string, adapter = createAdapter()) {
  const env = createCollectionStoreTestEnv(
    { a: { id: 'a', name: 'Ada' }, b: { id: 'b', name: 'Grace' } },
    {
      id: storeName,
      getSessionKey: () => sessionKey,
      persistentStorage: {
        adapter,
        payloadSchema: rc_string,
        schema: collectionItemSchema,
        onPersistentStorageError,
      },
    },
  );
  apps.push({ adapter, dispose: () => env.apiStore.dispose() });
  return { adapter, env };
}

function createListQueryApp(storeName: string, adapter = createAdapter()) {
  const env = createListQueryStoreTestEnv(
    { users: [{ id: 1, name: 'Ada' }] },
    {
      id: storeName,
      getSessionKey: () => sessionKey,
      persistentStorage: {
        adapter,
        itemPayloadSchema: rc_string,
        queryPayloadSchema: rc_object({ tableId: rc_string }),
        schema: listQueryRowSchema,
        onPersistentStorageError,
      },
    },
  );
  apps.push({ adapter, dispose: () => env.apiStore.dispose() });
  return { adapter, env };
}

/** Fake time a promise takes to settle, from now. */
function measureSettleTime(promise: Promise<unknown>): { elapsedMs?: number } {
  const startedAt = Date.now();
  const measurement: { elapsedMs?: number } = {};
  void promise.then(() => {
    measurement.elapsedMs = Date.now() - startedAt;
  });
  return measurement;
}

/** Database names with the test's random base name shown as `db`. */
/** The generation a reset moves to: the time of the reset. */
const RESET_GENERATION_SUFFIX = /-tsdf-recovery-\d{13}$/;

function labelDatabaseNames(names: string[]): string[] {
  return names.map((name) =>
    `db${name.slice(databaseName.length)}`.replace(
      RESET_GENERATION_SUFFIX,
      '-tsdf-recovery-<reset time>',
    ),
  );
}

/** Names of the test's databases on the device, labeled as `db…`. */
async function listDatabaseNames(): Promise<string[]> {
  const databases = await indexedDB.databases();
  return labelDatabaseNames(
    databases.flatMap(({ name }) =>
      name?.startsWith(databaseName) ? [name] : [],
    ),
  );
}

/**
 * Gives up on IndexedDB that does not answer: two checks without progress on
 * the first connection, and two more on the new one the adapter retries with.
 */
async function waitUntilIndexedDbIsGivenUp(): Promise<void> {
  await advanceTime(4 * STALL_CHECK_INTERVAL_MS);
}

describe('IndexedDB that stops responding does not hold back the network', () => {
  // The browser's IndexedDB does not answer from page load on (a stuck or
  // damaged database, or an antivirus holding it). Without a bound, every
  // store waited for its cache restore until IndexedDB was given up on, a
  // minute or more, before fetching.

  test('a document shows the server data a few seconds after page load, and stores mounted after IndexedDB was given up fetch right away', async () => {
    freezeStorage();
    const { env } = createDocumentApp('doc-frozen', 5);
    const hook = renderHook(
      () => env.apiStore.useDocument().data?.value ?? null,
    );
    const fetchSettleTime = measureSettleTime(env.apiStore.awaitFetch());

    // The store first tries to show cached data, so nothing is fetched yet: a
    // working cache answers well within that time.
    await advanceTime(2_900);
    expect(hook.result.current).toBe(null);
    expect(env.serverMock.numOfStartedFetches).toBe(0);

    // Three seconds after page load the restore is given up and the store
    // fetches: the data shows after the request time.
    await advanceTime(1_100);
    expect(hook.result.current).toBe(5);
    expect(fetchSettleTime).toMatchInlineSnapshot(`elapsedMs: 3810`);

    // IndexedDB itself is given up on later, and the app is told once.
    await waitUntilIndexedDbIsGivenUp();
    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `- 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'`,
    );

    // A store mounted from now on does not wait for an IndexedDB known not to
    // answer, and does not open it again, nor a fresh database: here with an
    // adapter of its own on the same database (another
    // `createIndexedDbPersistentStorage()` of the app).
    const opensBefore = adapterOpenedDatabaseNames.length;
    const late = createDocumentApp('doc-frozen-late', 9).env;
    const lateHook = renderHook(
      () => late.apiStore.useDocument().data?.value ?? null,
    );
    await advanceTime(1_000);
    expect(lateHook.result.current).toBe(9);
    expect(adapterOpenedDatabaseNames).toHaveLength(opensBefore);
    expect(persistentStorageErrors).toHaveLength(1);
  });

  test('collection items show the server data a few seconds after page load, and stores mounted after IndexedDB was given up fetch right away', async () => {
    freezeStorage();
    const { adapter, env } = createCollectionApp('col-frozen');
    const hook = renderHook(() => ({
      item: env.apiStore.useItem('a', {
        selector: (item) => item?.value.name ?? null,
      }).data,
      items: env.apiStore
        .useMultipleItems([{ payload: 'b' }])
        .map((item) => item.data?.value.name ?? null),
    }));
    const fetchSettleTime = measureSettleTime(env.apiStore.awaitFetch('a'));

    await advanceTime(2_900);
    expect(hook.result.current).toMatchInlineSnapshot(`
      item: null
      items: [null]
    `);
    expect(env.serverTable.fetchHistory).toHaveLength(0);

    await advanceTime(1_100);
    expect(hook.result.current).toMatchInlineSnapshot(`
      item: 'Ada'
      items: ['Grace']
    `);
    expect(fetchSettleTime).toMatchInlineSnapshot(`elapsedMs: 3810`);

    await waitUntilIndexedDbIsGivenUp();
    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `- 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'`,
    );

    const opensBefore = adapterOpenedDatabaseNames.length;
    const late = createCollectionApp('col-frozen-late', adapter).env;
    const lateHook = renderHook(
      () =>
        late.apiStore.useItem('b', {
          selector: (item) => item?.value.name ?? null,
        }).data,
    );
    await advanceTime(1_000);
    expect(lateHook.result.current).toBe('Grace');
    expect(adapterOpenedDatabaseNames).toHaveLength(opensBefore);
    expect(persistentStorageErrors).toHaveLength(1);
  });

  test('list queries and their items show the server data a few seconds after page load, and stores mounted after IndexedDB was given up fetch right away', async () => {
    freezeStorage();
    const { adapter, env } = createListQueryApp('list-frozen');
    const hook = renderHook(() => ({
      list: env.apiStore
        .useListQuery({ tableId: 'users' })
        .items.map((item) => item.name),
      item: env.apiStore.useItem('users||1').data?.name ?? null,
    }));
    const fetchSettleTimes = {
      list: measureSettleTime(
        env.apiStore.awaitListQueryFetch({ tableId: 'users' }),
      ),
      item: measureSettleTime(env.apiStore.awaitItemFetch('users||1')),
    };

    await advanceTime(2_900);
    expect(hook.result.current).toMatchInlineSnapshot(`
      item: null
      list: []
    `);
    expect(env.serverTable.fetchHistory).toHaveLength(0);

    await advanceTime(1_100);
    expect(hook.result.current).toMatchInlineSnapshot(`
      item: 'Ada'
      list: ['Ada']
    `);
    expect(fetchSettleTimes).toMatchInlineSnapshot(`
      item: { elapsedMs: 3810 }
      list: { elapsedMs: 3810 }
    `);

    await waitUntilIndexedDbIsGivenUp();
    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `- 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'`,
    );

    const opensBefore = adapterOpenedDatabaseNames.length;
    const late = createListQueryApp('list-frozen-late', adapter).env;
    const lateHook = renderHook(() =>
      late.apiStore
        .useListQuery({ tableId: 'users' })
        .items.map((item) => item.name),
    );
    await advanceTime(1_000);
    expect(lateHook.result.current).toMatchInlineSnapshot(`['Ada']`);
    expect(adapterOpenedDatabaseNames).toHaveLength(opensBefore);
    expect(persistentStorageErrors).toHaveLength(1);
  });

  test('a document of a store with offline support shows the server data a few seconds after page load, without waiting for its queued changes to be read', async () => {
    freezeStorage();
    // Before fetching, a store with offline support reads the changes queued
    // on the device, from the same IndexedDB that does not answer.
    const app = createOfflineDocumentApp('doc-offline-frozen', 'idle');
    const hook = renderHook(
      () => app.env.apiStore.useDocument().data?.value ?? null,
    );
    const fetchSettleTime = measureSettleTime(app.env.apiStore.awaitFetch());

    await advanceTime(2_900);
    expect(hook.result.current).toBe(null);
    expect(app.env.serverMock.numOfStartedFetches).toBe(0);

    // Neither the cache restore nor the read of the queued changes holds back
    // the fetch for more than three seconds.
    await advanceTime(1_100);
    expect(hook.result.current).toBe(1);
    expect(fetchSettleTime).toMatchInlineSnapshot(`elapsedMs: 3811`);

    await waitUntilIndexedDbIsGivenUp();
    expect(persistentStorageErrors).toHaveLength(1);
  });

  test('while the device is offline, a cache that answers after a few seconds is still shown', async () => {
    // A previous visit cached the document.
    const previousVisit = createOfflineDocumentApp('doc-offline-slow', 'idle');
    renderHook(() => previousVisit.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();

    // The page is reloaded offline, and IndexedDB is slow to answer.
    network.setOffline();
    const storage = freezeStorage();
    const app = createOfflineDocumentApp('doc-offline-slow', 'idle');
    const hook = renderHook(() => {
      const { data, error } = app.env.apiStore.useDocument();
      return { value: data?.value ?? null, error: error?.message ?? null };
    });
    await advanceTime(4_000);
    storage.resume();
    await advanceTime(100);

    // No fetch can replace the cache while offline, so it is waited for
    // instead of being given up after 3 seconds.
    expect(hook.result.current).toMatchInlineSnapshot(`
      error: null
      value: 1
    `);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a cached item that answers after the store fetched it never replaces the fetched data', async () => {
    // A previous visit cached the item.
    const previousVisit = createCollectionApp('col-late-cache').env;
    renderHook(() => previousVisit.apiStore.useItem('a'));
    await flushAllTimers();
    closeApps();

    // The server data changed since, and on the next load IndexedDB is slow
    // to answer.
    const storage = freezeStorage();
    const { env } = createCollectionApp('col-late-cache');
    env.serverTable.updateItem('a', { name: 'Ada Lovelace' });
    const hook = renderHook(
      () =>
        env.apiStore.useItem('a', {
          selector: (item) => item?.value.name ?? null,
        }).data,
    );

    // The store stops waiting for the cache after 3 seconds and shows what
    // it fetched.
    await advanceTime(4_000);
    expect(hook.result.current).toBe('Ada Lovelace');

    // The cache answers now, with the older data: it only fills in what the
    // store does not have, so the fetched data stays.
    storage.resume();
    await advanceTime(1_000);
    expect(hook.result.current).toBe('Ada Lovelace');
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a cached list that answers after the store fetched it never replaces the fetched data', async () => {
    // A previous visit cached the list.
    const previousVisit = createListQueryApp('list-late-cache').env;
    renderHook(() => previousVisit.apiStore.useListQuery({ tableId: 'users' }));
    await flushAllTimers();
    closeApps();

    // The server data changed since, and on the next load IndexedDB is slow
    // to answer.
    const storage = freezeStorage();
    const { env } = createListQueryApp('list-late-cache');
    env.serverTable.updateItem('users||1', { name: 'Ada Lovelace' });
    const hook = renderHook(() =>
      env.apiStore
        .useListQuery({ tableId: 'users' })
        .items.map((item) => item.name),
    );

    // The store stops waiting for the cache after 3 seconds and shows what
    // it fetched.
    await advanceTime(4_000);
    expect(hook.result.current).toMatchInlineSnapshot(`['Ada Lovelace']`);

    // The cache answers now, with the older list and item: they only fill in
    // what the store does not have, so the fetched data stays.
    storage.resume();
    await advanceTime(1_000);
    expect(hook.result.current).toMatchInlineSnapshot(`['Ada Lovelace']`);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('collection items keep their few seconds of waiting for the cache when the screen rerenders meanwhile', async () => {
    // A screen that rerenders often, e.g. on every keystroke or realtime
    // update, while IndexedDB does not answer.
    freezeStorage();
    const { env } = createCollectionApp('col-rerender');
    const hook = renderHook(
      ({ renders }: { renders: number }) => ({
        renders,
        item: env.apiStore.useItem('a', {
          selector: (item) => item?.value.name ?? null,
        }).data,
      }),
      { initialProps: { renders: 0 } },
    );

    // Each rerender would otherwise start waiting 3 seconds again, and the
    // fetch would only start once the screen stops rerendering.
    for (const renders of range(1, 7)) {
      await advanceTime(500);
      hook.rerender({ renders });
    }

    // The fetch started 3 seconds after the first render, like without
    // rerenders.
    await advanceTime(500);
    expect(hook.result.current).toMatchInlineSnapshot(`
      item: 'Ada'
      renders: 7
    `);
    expect(
      env.serverTable.fetchHistory.map(({ startedAt }) => startedAt),
    ).toMatchInlineSnapshot(`[3010]`);
  });

  test('an item keeps its few seconds of waiting for the cache when the other items of the screen keep changing', async () => {
    // A screen that shows item a next to an item the user keeps changing
    // (e.g. with a picker), while IndexedDB does not answer.
    freezeStorage();
    const { env } = createCollectionApp('col-changing-items');
    const hook = renderHook(
      ({ other }: { other: string }) =>
        env.apiStore
          .useMultipleItems([{ payload: 'a' }, { payload: other }])
          .map((item) => item.data?.value.name ?? null),
      { initialProps: { other: 'b' } },
    );

    // Each item the screen asks for waits for the cache from when it was
    // first asked for: item a must not wait for the newest one.
    for (const other of ['c', 'd', 'b']) {
      await advanceTime(1_000);
      hook.rerender({ other });
    }
    await advanceTime(1_000);
    expect(hook.result.current).toMatchInlineSnapshot(`['Ada', 'Grace']`);
    expect(
      env.serverTable.fetchHistory.flatMap((entry) =>
        entry.type === 'fetch' ? [`${entry.itemId} ${entry.startedAt}`] : [],
      ),
    ).toMatchInlineSnapshot(`['a 3010', 'd 3010', 'b 3010']`);
  });

  test('list queries keep their few seconds of waiting for the cache when the screen rerenders meanwhile', async () => {
    freezeStorage();
    const { env } = createListQueryApp('list-rerender');
    const hook = renderHook(
      ({ renders }: { renders: number }) => ({
        renders,
        list: env.apiStore
          .useListQuery({ tableId: 'users' })
          .items.map((item) => item.name),
      }),
      { initialProps: { renders: 0 } },
    );

    for (const renders of range(1, 7)) {
      await advanceTime(500);
      hook.rerender({ renders });
    }

    // The list was fetched 3 seconds after the first render.
    await advanceTime(500);
    expect(hook.result.current).toMatchInlineSnapshot(`
      list: ['Ada']
      renders: 7
    `);
  });
});

/**
 * A page load of a document store where IndexedDB stops answering and is
 * given up on. The user then reloads, and IndexedDB answers again.
 */
async function loadPageWhereIndexedDbStalls(
  storeName: string,
  serverValue: number,
): Promise<void> {
  const storage = freezeStorage();
  const stalledLoad = createDocumentApp(storeName, serverValue);
  renderHook(() => stalledLoad.env.apiStore.useDocument());
  await advanceTime(4 * STALL_CHECK_INTERVAL_MS + 3_000);
  storage.recoverLosingPendingWork();
  closeApps();
}

describe('recovering from an IndexedDB that stopped responding', () => {
  test('after a stall the next page load tries the same database again, with the data cached in it', async () => {
    // A previous visit cached a document.
    const previousVisit = createDocumentApp('doc-retry', 1);
    renderHook(() => previousVisit.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();

    // This page load, the database stops answering and is given up on.
    await loadPageWhereIndexedDbStalls('doc-retry', 2);
    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `- 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'`,
    );

    // The stall was probably temporary (e.g. a browser whose IndexedDB only
    // answers again after a reload): the next page load opens the same
    // database, and shows the cached document sooner than the server could.
    persistentStorageErrors = [];
    adapterOpenedDatabaseNames = [];
    const nextLoad = createDocumentApp('doc-retry', 3);
    const hook = renderHook(
      () => nextLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    await advanceTime(50);
    expect(hook.result.current).toBe(1);
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db']`);
    expect(await listDatabaseNames()).toMatchInlineSnapshot(`['db']`);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('when the same database stops responding on the next page load too, the one after starts over on a fresh database and deletes the stuck one in the background', async () => {
    // A previous visit cached a document.
    const previousVisit = createDocumentApp('doc-recover', 1);
    renderHook(() => previousVisit.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();

    // Two page loads in a row, the database stops answering and is given up
    // on.
    await loadPageWhereIndexedDbStalls('doc-recover', 2);
    await loadPageWhereIndexedDbStalls('doc-recover', 2);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`
      - 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'
      - 'TimeoutError: IndexedDB operation made no progress, even on a new connection: it stopped responding on an earlier page load too, so the next page load uses a fresh database.'
    `);

    // The user reloads the page. IndexedDB answers again, but the database
    // that got stuck again may be damaged, so a fresh one is used instead.
    persistentStorageErrors = [];
    adapterOpenedDatabaseNames = [];
    const nextLoad = createDocumentApp('doc-recover', 3);
    const hook = renderHook(
      () => nextLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    await flushAllTimers();

    expect(hook.result.current).toBe(3);
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db-tsdf-recovery-1']`);
    expect(
      await readPersistedEntries(`${databaseName}-tsdf-recovery-1`),
    ).toMatchInlineSnapshot(`doc-recover/d: { value: 3 }`);
    // The stuck database was deleted in idle time, without the page waiting.
    expect(await listDatabaseNames()).toMatchInlineSnapshot(
      `['db-tsdf-recovery-1']`,
    );
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);

    // Later page loads keep using the fresh database.
    closeApps();
    adapterOpenedDatabaseNames = [];
    const laterLoad = createDocumentApp('doc-recover', 3);
    const laterHook = renderHook(
      () => laterLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    // Shown from the cache, sooner than the server could answer.
    await advanceTime(50);
    expect(laterHook.result.current).toBe(3);
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db-tsdf-recovery-1']`);
  });

  test('when a fresh database stops responding too, IndexedDB is left alone on the device for a day', async () => {
    // Starts half a day early, so the day the test waits stays near the time
    // the test envs expect.
    vi.setSystemTime(TEST_INITIAL_TIME - 12 * 60 * 60 * 1000);

    // Two page loads: the database stops answering on both, so the next one
    // uses a fresh database.
    await loadPageWhereIndexedDbStalls('doc-hung-device', 1);
    await loadPageWhereIndexedDbStalls('doc-hung-device', 1);

    // Third page load: the fresh database stops answering as well, so the
    // browser's whole IndexedDB is probably hung.
    await loadPageWhereIndexedDbStalls('doc-hung-device', 2);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`
      - 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'
      - 'TimeoutError: IndexedDB operation made no progress, even on a new connection: it stopped responding on an earlier page load too, so the next page load uses a fresh database.'
      - 'TimeoutError: IndexedDB operation made no progress, even on a new connection: a fresh database stopped responding too, so persistence is disabled on this device for 24 hours.'
    `);
    persistentStorageErrors = [];
    adapterOpenedDatabaseNames = [];

    // The next page loads run on the network alone: IndexedDB is not even
    // opened, so nothing waits on it, and the app is not told again.
    const disabledLoad = createDocumentApp('doc-hung-device', 3);
    const hook = renderHook(
      () => disabledLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    await advanceTime(800 + 100);
    expect(hook.result.current).toBe(3);
    editDocument(disabledLoad.env, 4);
    await flushAllTimers();
    expect(adapterOpenedDatabaseNames).toMatchInlineSnapshot(`[]`);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);

    // A day later IndexedDB is tried again, on yet another fresh database,
    // also by the page still open since then.
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    editDocument(disabledLoad.env, 5);
    await flushAllTimers();
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db-tsdf-recovery-2']`);
    expect(
      await readPersistedEntries(`${databaseName}-tsdf-recovery-2`),
    ).toMatchInlineSnapshot(`doc-hung-device/d: { value: 5 }`);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('the page where a fresh database also stopped responding tries IndexedDB again a day later', async () => {
    // Starts half a day early, so the day the test waits stays near the time
    // the test envs expect.
    vi.setSystemTime(TEST_INITIAL_TIME - 12 * 60 * 60 * 1000);

    // Two page loads: the database stops answering on both, so the next one
    // uses a fresh database.
    await loadPageWhereIndexedDbStalls('doc-hung-page', 1);
    await loadPageWhereIndexedDbStalls('doc-hung-page', 1);

    // Third page load: the fresh database stops answering as well, which
    // turns IndexedDB off on the device for a day. The user keeps this page
    // open, and IndexedDB answers again meanwhile.
    const storage = freezeStorage();
    const secondLoad = createDocumentApp('doc-hung-page', 2);
    renderHook(() => secondLoad.env.apiStore.useDocument());
    await advanceTime(4 * STALL_CHECK_INTERVAL_MS + 3_000);
    expect(persistentStorageErrors).toHaveLength(3);
    storage.recoverLosingPendingWork();
    adapterOpenedDatabaseNames = [];

    // Within the day, the page leaves IndexedDB alone.
    editDocument(secondLoad.env, 3);
    await flushAllTimers();
    expect(adapterOpenedDatabaseNames).toMatchInlineSnapshot(`[]`);

    // A day later the same page tries again, on yet another fresh database.
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    editDocument(secondLoad.env, 4);
    await flushAllTimers();
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db-tsdf-recovery-2']`);
    expect(
      await readPersistedEntries(`${databaseName}-tsdf-recovery-2`),
    ).toMatchInlineSnapshot(`doc-hung-page/d: { value: 4 }`);
    expect(persistentStorageErrors).toHaveLength(3);
  });

  test('the tabs open while IndexedDB stops responding count as one stall, so the next page load still tries the same database again', async () => {
    // A previous visit cached a document.
    const previousVisit = createDocumentApp('doc-tabs', 1);
    renderHook(() => previousVisit.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();

    // Two tabs of the app are open when IndexedDB stops answering for every
    // tab at once. The first one gives up on it.
    const storage = freezeStorage();
    const firstTab = createDocumentApp('doc-tabs', 2);
    const secondTab = createDocumentApp('doc-tabs', 2);
    renderHook(() => firstTab.env.apiStore.useDocument());
    await waitUntilIndexedDbIsGivenUp();

    // The user switches to the other tab, a page of its own, which then gives
    // up on IndexedDB too. It was open before the stall the first tab
    // recorded, so it is the same incident, not a second stall.
    __resetGivenUpIndexedDbDatabasesForTests();
    renderHook(() => secondTab.env.apiStore.useDocument());
    await waitUntilIndexedDbIsGivenUp();
    expect(persistentStorageErrors).toMatchInlineSnapshot(`
      - 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'
      - 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page; the next page load tries it again.'
    `);

    // The next page load opens the same database, with the cached document.
    storage.recoverLosingPendingWork();
    closeApps();
    adapterOpenedDatabaseNames = [];
    const nextLoad = createDocumentApp('doc-tabs', 3);
    const hook = renderHook(
      () => nextLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    await advanceTime(50);
    expect(hook.result.current).toBe(1);
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db']`);
  });

  test('when the device cannot remember the stall, the report does not promise a fresh database', async () => {
    // `localStorage` is full, so the stall cannot be remembered.
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException(
        'The quota has been exceeded.',
        'QuotaExceededError',
      );
    });
    const storage = freezeStorage();
    const stalledLoad = createDocumentApp('doc-no-memory', 1);
    renderHook(() => stalledLoad.env.apiStore.useDocument());
    await waitUntilIndexedDbIsGivenUp();

    expect(persistentStorageErrors).toMatchInlineSnapshot(
      `- 'TimeoutError: IndexedDB operation made no progress, even on a new connection: persistence is off for the rest of this page.'`,
    );

    // The next page load opens the same database again.
    setItem.mockRestore();
    storage.recoverLosingPendingWork();
    closeApps();
    adapterOpenedDatabaseNames = [];
    const nextLoad = createDocumentApp('doc-no-memory', 1);
    const nextHook = renderHook(
      () => nextLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    await flushAllTimers();
    expect(nextHook.result.current).toBe(1);
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db']`);
  });

  test('a page that stores nothing, e.g. signed out, still deletes the stuck database', async () => {
    // A previous visit created the database, then two page loads in a row
    // gave it up, so the device abandons it for a fresh one.
    const previousVisit = createDocumentApp('doc-signed-out', 0);
    renderHook(() => previousVisit.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();
    await loadPageWhereIndexedDbStalls('doc-signed-out', 1);
    await loadPageWhereIndexedDbStalls('doc-signed-out', 1);

    // The user signs out and comes back the next day, after the cleanup
    // cooldown: the page has no session to store anything for, so it never
    // opens a database, but its startup cleanup still deletes the stuck one.
    vi.setSystemTime(Date.now() + 13 * 60 * 60 * 1000);
    const adapter = createAdapter();
    const env = createDocumentStoreTestEnv(2, {
      id: 'doc-signed-out',
      getSessionKey: () => false,
      persistentStorage: { adapter, schema: documentSchema },
    });
    apps.push({ adapter, dispose: () => env.apiStore.dispose() });
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    expect(await listDatabaseNames()).toMatchInlineSnapshot(`[]`);
    expect(persistentStorageErrors).toHaveLength(2);
  });

  test('a fresh database is still deleted after the app cleared localStorage, which held the recovery state of the device', async () => {
    // Two page loads in a row gave the database up, and the next one moved
    // to a fresh database and stored the document there.
    await loadPageWhereIndexedDbStalls('doc-cleared', 1);
    await loadPageWhereIndexedDbStalls('doc-cleared', 1);
    const nextLoad = createDocumentApp('doc-cleared', 2);
    renderHook(() => nextLoad.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();
    expect(await listDatabaseNames()).toMatchInlineSnapshot(
      `['db-tsdf-recovery-1']`,
    );

    // On sign-out the app clears localStorage, which makes the device forget
    // it moved to the fresh database. The next day's signed-out page deletes
    // that database in its startup cleanup, instead of leaving the signed-out
    // user's cached data on the device for good.
    localStorage.clear();
    vi.setSystemTime(Date.now() + 13 * 60 * 60 * 1000);
    const adapter = createAdapter();
    const env = createDocumentStoreTestEnv(3, {
      id: 'doc-cleared',
      getSessionKey: () => false,
      persistentStorage: { adapter, schema: documentSchema },
    });
    apps.push({ adapter, dispose: () => env.apiStore.dispose() });
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();

    expect(await listDatabaseNames()).toMatchInlineSnapshot(`[]`);
    expect(persistentStorageErrors).toHaveLength(2);
  });

  test('a store of another adapter instance stops using the stuck database, even with a connection already open', async () => {
    // Two adapter instances of the app share the database, e.g. the default
    // adapter and one created with the default name. One of them has a
    // connection open already.
    const settings = createDocumentApp('doc-settings', 1);
    renderHook(() => settings.env.apiStore.useDocument());
    await flushAllTimers();

    // The database stops answering for the other one, and is given up on.
    const storage = freezeStorage();
    const profile = createDocumentApp('doc-profile', 2);
    renderHook(() => profile.env.apiStore.useDocument());
    await waitUntilIndexedDbIsGivenUp();
    expect(persistentStorageErrors).toHaveLength(1);

    // IndexedDB answers again later in the page, but the page gave it up:
    // nothing is written to it anymore, by any adapter, until a reload.
    storage.recoverLosingPendingWork();
    editDocument(settings.env, 5);
    await flushAllTimers();
    expect(await readPersistedEntries()).toMatchInlineSnapshot(
      `doc-settings/d: { value: 1 }`,
    );
    expect(persistentStorageErrors).toHaveLength(1);
  });

  test('a delete of the stuck database that hangs is tried again on later page loads', async () => {
    // A previous visit created the database.
    const previousVisit = createDocumentApp('doc-delete-retry', 0);
    renderHook(() => previousVisit.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();

    // Two page loads in a row gave it up, so the device abandons it.
    await loadPageWhereIndexedDbStalls('doc-delete-retry', 1);
    await loadPageWhereIndexedDbStalls('doc-delete-retry', 1);

    // Next page load: deleting the stuck database hangs like the database
    // did. The page does not wait for it and works on the fresh database.
    const deleteDatabase = vi
      .spyOn(indexedDB, 'deleteDatabase')
      .mockImplementationOnce(() => new IDBOpenDBRequest());
    const nextLoad = createDocumentApp('doc-delete-retry', 2);
    const hook = renderHook(
      () => nextLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    await flushAllTimers();
    expect(hook.result.current).toBe(2);
    expect(deleteDatabase).toHaveBeenCalledTimes(1);
    expect(await listDatabaseNames()).toMatchInlineSnapshot(
      `['db', 'db-tsdf-recovery-1']`,
    );
    closeApps();

    // The page load after that deletes it.
    const laterLoad = createDocumentApp('doc-delete-retry', 3);
    renderHook(() => laterLoad.env.apiStore.useDocument());
    await flushAllTimers();
    expect(deleteDatabase).toHaveBeenCalledTimes(2);
    expect(await listDatabaseNames()).toMatchInlineSnapshot(
      `['db-tsdf-recovery-1']`,
    );
    closeApps();

    // Once deleted, it is not tried anymore.
    const lastLoad = createDocumentApp('doc-delete-retry', 4);
    renderHook(() => lastLoad.env.apiStore.useDocument());
    await flushAllTimers();
    expect(deleteDatabase).toHaveBeenCalledTimes(2);
    expect(persistentStorageErrors).toHaveLength(2);
  });

  test('a mutation queued after IndexedDB was given up on stays in memory and is sent when the network comes back', async () => {
    network.setOffline();
    const app = createOfflineDocumentApp('doc-offline-given-up', 'loaded');
    await flushAllTimers();

    // IndexedDB stops answering while a change is queued, and is given up on
    // for the page.
    freezeStorage();
    void queueOfflineUpdate(app.env, 2);
    // The queue write and its retry on a new connection are both given up.
    await advanceTime(5 * STALL_CHECK_INTERVAL_MS);
    expect(persistentStorageErrors).toHaveLength(1);

    // A later change made offline cannot be stored on the device either: the
    // app can warn about it, and closing the tab stays blocked, since that
    // would lose them.
    const result = await resolveAfterAllTimers(queueOfflineUpdate(app.env, 3));
    expect(result.ok ? result.value : result.error).toMatchInlineSnapshot(`
      inMemoryOnly: '✅'
      kind: 'queued'
    `);
    expect(getInMemoryOnlyWork(app)).toMatchInlineSnapshot(`
      inMemoryOnlyEntities: ['document']
      inMemoryOnlyMutations: 2
      windowCloseBlocked: '✅'
    `);

    // Back online, the changes are sent from memory, which clears the warning.
    act(() => {
      network.goOnline();
    });
    await flushAllTimers();
    expect(app.env.serverMock.history).toMatchInlineSnapshot(`[1, 2, 3]`);
    expect(getInMemoryOnlyWork(app)).toMatchInlineSnapshot(`
      inMemoryOnlyEntities: []
      inMemoryOnlyMutations: 0
      windowCloseBlocked: '❌'
    `);
    expect(persistentStorageErrors).toHaveLength(1);
  });
});

/** `localStorage` keys, with the test's random database name shown as `db`. */
function listLocalStorageKeys(): string[] {
  return Object.keys(localStorage)
    .map((key) => key.replace(databaseName, 'db'))
    .sort();
}

describe('resetting persistent storage', () => {
  // A "reset local data" action of the app, for a device whose cached data is
  // wrong or whose IndexedDB is too slow to use. The app reloads the page
  // right after it.

  test('a reset settles right away when IndexedDB does not answer, and the next page load starts over on a fresh database', async () => {
    // A previous visit cached a document. The app keeps its login token in
    // `localStorage` too.
    localStorage.setItem('app-login-token', 'token');
    const previousVisit = createDocumentApp('doc-reset', 1);
    renderHook(() => previousVisit.env.apiStore.useDocument());
    await flushAllTimers();
    closeApps();

    // This page load, IndexedDB does not answer. The user asks for a reset.
    const storage = freezeStorage();
    const stuckLoad = createDocumentApp('doc-reset', 2);
    renderHook(() => stuckLoad.env.apiStore.useDocument());
    await advanceTime(5_000);
    const resetAt = Date.now();
    const resetSettleTime = measureSettleTime(resetPersistentStorage());
    await advanceTime(100);
    // Nothing waits for IndexedDB
    expect(resetSettleTime).toMatchInlineSnapshot(`elapsedMs: 2`);

    // Until the page reloads, nothing is written back: IndexedDB is not even
    // opened again. Nothing is reported either: the app asked for it.
    const opensBeforeEdit = adapterOpenedDatabaseNames.length;
    editDocument(stuckLoad.env, 3);
    await advanceTime(4 * STALL_CHECK_INTERVAL_MS);
    expect(adapterOpenedDatabaseNames).toHaveLength(opensBeforeEdit);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);

    // The app reloads the page, and IndexedDB answers again. The cache is
    // gone: the document comes from the server, and is stored in a fresh
    // database. The previous one is deleted in the background.
    storage.recoverLosingPendingWork();
    closeApps();
    adapterOpenedDatabaseNames = [];
    const nextLoad = createDocumentApp('doc-reset', 4);
    const hook = renderHook(
      () => nextLoad.env.apiStore.useDocument().data?.value ?? null,
    );
    await advanceTime(50);
    expect(hook.result.current).toBe(null);
    await flushAllTimers();
    expect(hook.result.current).toBe(4);
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db-tsdf-recovery-<reset time>']`);
    expect(await listDatabaseNames()).toMatchInlineSnapshot(
      `['db-tsdf-recovery-<reset time>']`,
    );
    expect(
      await readPersistedEntries(`${databaseName}-tsdf-recovery-${resetAt}`),
    ).toMatchInlineSnapshot(`doc-reset/d: { value: 4 }`);
    // The user stays logged in.
    expect(listLocalStorageKeys()).toMatchInlineSnapshot(`
      - 'app-login-token'
      - 'tsdf-indexeddb-recovery:db'
      - 'tsdf-indexeddb-recovery:tsdf-persistent-storage-compact-alpha-reset'
      - 'tsdf._am.g'
    `);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('a reset lets a device where IndexedDB was turned off after it stopped responding use it again', async () => {
    // Starts half a day early, so the test stays near the time the test envs
    // expect.
    vi.setSystemTime(TEST_INITIAL_TIME - 12 * 60 * 60 * 1000);

    // Three page loads where IndexedDB stopped responding turned it off on the
    // device for a day.
    await loadPageWhereIndexedDbStalls('doc-reset-hung', 1);
    await loadPageWhereIndexedDbStalls('doc-reset-hung', 1);
    await loadPageWhereIndexedDbStalls('doc-reset-hung', 1);
    expect(persistentStorageErrors).toHaveLength(3);

    // The user resets the local data, and the app reloads the page.
    const resetLoad = createDocumentApp('doc-reset-hung', 2);
    renderHook(() => resetLoad.env.apiStore.useDocument());
    await resolveAfterAllTimers(resetPersistentStorage());
    closeApps();

    // IndexedDB is used again right away, on a fresh database.
    adapterOpenedDatabaseNames = [];
    const nextLoad = createDocumentApp('doc-reset-hung', 3);
    renderHook(() => nextLoad.env.apiStore.useDocument());
    await flushAllTimers();
    expect(
      labelDatabaseNames(adapterOpenedDatabaseNames),
    ).toMatchInlineSnapshot(`['db-tsdf-recovery-<reset time>']`);
    expect(await listDatabaseNames()).toMatchInlineSnapshot(
      `['db-tsdf-recovery-<reset time>']`,
    );
    expect(persistentStorageErrors).toHaveLength(3);
  });

  test("a reset removes the data of 'local-sync' stores of every session, and keeps the app's own localStorage keys", async () => {
    localStorage.setItem('app-login-token', 'token');
    localStorage.setItem('app-settings', '{"theme":"dark"}');

    // The user used the app in two orgs, whose stores cache in `localStorage`.
    function createLocalSyncDocumentApp(org: string, serverValue: number) {
      const env = createDocumentStoreTestEnv(serverValue, {
        id: 'doc-local',
        getSessionKey: () => org,
        persistentStorage: {
          adapter: 'local-sync',
          schema: documentSchema,
          onPersistentStorageError,
        },
      });
      apps.push({ adapter: {}, dispose: () => env.apiStore.dispose() });
      return env;
    }
    for (const org of ['org-a', 'org-b']) {
      renderHook(() =>
        createLocalSyncDocumentApp(org, 1).apiStore.useDocument(),
      );
      await flushAllTimers();
      closeApps();
    }
    expect(listLocalStorageKeys()).toMatchInlineSnapshot(`
      - 'app-login-token'
      - 'app-settings'
      - 'tsdf._m.g'
      - 'tsdf._m.r.s:org-a.doc-local.m'
      - 'tsdf._m.r.s:org-b.doc-local.m'
      - 'tsdf.org-a.doc-local'
      - 'tsdf.org-b.doc-local'
    `);

    // In this page load, the user resets the local data.
    const env = createLocalSyncDocumentApp('org-a', 2);
    renderHook(() => env.apiStore.useDocument());
    await flushAllTimers();
    await resolveAfterAllTimers(resetPersistentStorage());

    // Only TSDF's keys are removed. The IndexedDB recovery state moves the
    // default database to a fresh one, in case the app uses IndexedDB.
    expect(listLocalStorageKeys()).toMatchInlineSnapshot(`
      - 'app-login-token'
      - 'app-settings'
      - 'tsdf-indexeddb-recovery:tsdf-persistent-storage-compact-alpha-reset'
    `);

    // The store's state of before the reset is not written back before the
    // app reloads the page.
    editDocument(env, 3);
    await flushAllTimers();
    expect(listLocalStorageKeys()).toMatchInlineSnapshot(`
      - 'app-login-token'
      - 'app-settings'
      - 'tsdf-indexeddb-recovery:tsdf-persistent-storage-compact-alpha-reset'
    `);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });
});
