import { act, cleanup, renderHook } from '@testing-library/react';
import { rc_number, rc_object, rc_string } from 'runcheck';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from 'vitest';
import type {
  PersistentStorageStoreInfo,
  RemovedStore,
  StorageAdapter,
} from '../../src/main';
import { createIndexedDbPersistentStorageForTests } from '../../src/persistentStorage/indexedDbAsyncStorageAdapter';
import { createStoreManager } from '../../src/storeManager';
import { createOfflineNetworkMock } from '../../src/testing';
import { createCollectionStoreTestEnv } from '../mocks/collectionStoreTestEnv';
import { createDocumentStoreTestEnv } from '../mocks/documentStoreTestEnv';
import {
  createListQueryStoreTestEnv,
  type Row,
} from '../mocks/listQueryStoreTestEnv';
import { TEST_INITIAL_TIME, normalizeError } from '../mocks/testEnvUtils';
import type { UpdateValueOperations } from '../offline/offlineReplayTestShared';
import {
  docMutationInputSchema,
  docSchema,
} from '../offline/offlineTestShared';
import {
  advanceTime,
  flushAllTimers,
  resolveAfterAllTimers,
} from '../utils/genericTestUtils';
import { getLocalStorageTree } from '../utils/persistentStorageOptimizationTestUtils';
import { resetSessionForTests } from '../utils/resetSessionForTests';

// The store manager's `persistentStorageEnabled` decides per store whether its
// persistent storage is used. The scenario of these tests: an app gives public
// share pages a session key but persists only a few small `localStorage`
// stores there, and everything else stays memory-only.

const sessionKey = 'org1:public';
const publicPersistedStores = new Set(['org-data']);

/** The app's rule for public pages: an allowlist of `'local-sync'` stores. */
function isPersistedOnPublicPages({ id, adapter }: PersistentStorageStoreInfo) {
  return publicPersistedStores.has(id) && adapter === 'local-sync';
}

const docNameSchema = rc_object({ value: rc_object({ name: rc_string }) });
const recordSchema = rc_object({
  value: rc_object({ id: rc_string, name: rc_string }),
});
const rowSchema = rc_object({ id: rc_number, name: rc_string });
const rowsQuery = { tableId: 'rows' };

let network = createOfflineNetworkMock();
let persistentStorageErrors: string[] = [];
type Disposable = { apiStore: { dispose: () => void } };
let openEnvs: Disposable[] = [];

function createAppStoreManager(
  persistentStorageEnabled?: (store: PersistentStorageStoreInfo) => boolean,
  removedStores?: RemovedStore[],
) {
  return createStoreManager({
    errorNormalizer: normalizeError,
    getSessionKey: () => sessionKey,
    offlineSession: { network: network.config },
    persistentStorageEnabled,
    removedStores,
    onPersistentStorageError: (error) => {
      persistentStorageErrors.push(
        error instanceof Error ? error.message : String(error),
      );
    },
  });
}

function track<T extends Disposable>(env: T): T {
  openEnvs.push(env);
  return env;
}

type AppStoreManager = ReturnType<typeof createAppStoreManager>;

function createNamedDocEnv(
  storeManager: AppStoreManager,
  id: string,
  name: string,
  adapter: StorageAdapter = 'local-sync',
  enabled?: () => boolean,
) {
  return track(
    createDocumentStoreTestEnv(
      { name },
      {
        id,
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: { adapter, schema: docNameSchema, enabled },
      },
    ),
  );
}

function createRecordsEnv(
  storeManager: AppStoreManager,
  name: string,
  adapter: StorageAdapter = 'local-sync',
) {
  return track(
    createCollectionStoreTestEnv(
      { '1': { id: '1', name } },
      {
        id: 'records',
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: {
          adapter,
          schema: recordSchema,
          payloadSchema: rc_string,
        },
      },
    ),
  );
}

function createRowsEnv(
  storeManager: AppStoreManager,
  name: string,
  adapter: StorageAdapter = 'local-sync',
  /** Joins the offline session, without operations of its own. */
  withOffline = false,
) {
  return track(
    createListQueryStoreTestEnv<Row>(
      { rows: [{ id: 1, name }] },
      {
        id: 'rows',
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: {
          adapter,
          schema: rowSchema,
          itemPayloadSchema: rc_string,
          queryPayloadSchema: rc_object({ tableId: rc_string }),
          offline: withOffline ? {} : undefined,
        },
      },
    ),
  );
}

/** Document store with one offline operation. */
function createOfflineCounterEnv(
  storeManager: AppStoreManager,
  adapter: StorageAdapter = 'local-sync',
) {
  const envRef: {
    current: ReturnType<
      typeof createDocumentStoreTestEnv<number, UpdateValueOperations>
    > | null;
  } = { current: null };

  const env = createDocumentStoreTestEnv<number, UpdateValueOperations>(1, {
    id: 'counter',
    getSessionKey: storeManager.getSessionKey,
    storeManager,
    testScenario: 'loaded',
    persistentStorage: {
      adapter,
      schema: docSchema,
      offline: {
        operations: {
          updateValue: {
            inputSchema: docMutationInputSchema,
            kind: 'update',
            execute: async ({ input }) => {
              await envRef.current?.serverMock.delayedSetData(input.value);
              return input;
            },
          },
        },
      },
    },
  });
  envRef.current = env;

  return track(env);
}

/** The user edits the counter; offline the edit goes to the offline queue. */
function editCounter(
  counter: ReturnType<typeof createOfflineCounterEnv>,
  value: number,
) {
  return resolveAfterAllTimers(
    counter.apiStore.performMutation({
      optimisticUpdate: () => {
        counter.apiStore.updateState((draft) => {
          draft.value = value;
        });
      },
      mutation: async () => {
        await counter.serverMock.delayedSetData(value);
        return value;
      },
      offline: { operation: 'updateValue', input: { value } },
    }),
  );
}

/**
 * A visit to the page: mounts one store of each kind plus the allowlisted
 * `org-data`, with the server answering `serverName`, and returns what the
 * page shows on its first render, before the server answers.
 */
function openPage(
  storeManager: AppStoreManager,
  serverName: string,
  options: { orgDataEnabled?: () => boolean } = {},
) {
  const orgData = createNamedDocEnv(
    storeManager,
    'org-data',
    `org ${serverName}`,
    'local-sync',
    options.orgDataEnabled,
  );
  const dashboard = createNamedDocEnv(
    storeManager,
    'dashboard',
    `dashboard ${serverName}`,
  );
  const records = createRecordsEnv(storeManager, `record ${serverName}`);
  const rows = createRowsEnv(storeManager, `row ${serverName}`);

  const orgDataHook = renderHook(() => orgData.apiStore.useDocument());
  const dashboardHook = renderHook(() => dashboard.apiStore.useDocument());
  const recordHook = renderHook(() => records.apiStore.useItem('1'));
  const rowsHook = renderHook(() => rows.apiStore.useListQuery(rowsQuery));

  const shown = () => ({
    'org-data': orgDataHook.result.current.data?.value.name ?? 'loading',
    dashboard: dashboardHook.result.current.data?.value.name ?? 'loading',
    records: recordHook.result.current.data?.value.name ?? 'loading',
    rows: rowsHook.result.current.items[0]?.name ?? 'loading',
  });

  return { firstRender: shown(), shown };
}

/**
 * Simulates closing the tab and opening the page again: in-memory stores and
 * session runtime are gone, persisted storage stays.
 */
function reloadPage() {
  cleanup();

  // A closed tab never runs `dispose()`. It is only called here so the
  // previous store instances stop reacting to the next ones, and whatever it
  // writes is rolled back to what the closed tab left in localStorage.
  const entriesLeftByClosedTab: Array<[key: string, value: string]> = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    const value = key === null ? null : localStorage.getItem(key);
    if (key !== null && value !== null)
      entriesLeftByClosedTab.push([key, value]);
  }
  for (const env of openEnvs.splice(0)) {
    env.apiStore.dispose();
  }
  resetSessionForTests();
  localStorage.clear();
  for (const [key, value] of entriesLeftByClosedTab) {
    localStorage.setItem(key, value);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TEST_INITIAL_TIME);
  network = createOfflineNetworkMock();
  network.install();
  persistentStorageErrors = [];
  openEnvs = [];
  resetSessionForTests({ clearStorage: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  cleanup();
  // Drain background maintenance so it cannot write into the next test.
  await flushAllTimers();
  for (const env of openEnvs.splice(0)) {
    env.apiStore.dispose();
  }
  vi.useRealTimers();
  resetSessionForTests({ clearStorage: true });
});

describe('store manager persistentStorageEnabled', () => {
  test('stores the option turns off are neither restored nor saved, while an allowed store of the same session is', async () => {
    // -- Visit 1: no `persistentStorageEnabled`, every store persists --
    const firstVisit = openPage(createAppStoreManager(), 'v1');
    await flushAllTimers();

    expect(firstVisit.shown()).toMatchInlineSnapshot(`
      dashboard: 'dashboard v1'
      org-data: 'org v1'
      records: 'record v1'
      rows: 'row v1'
    `);

    // -- Visit 2: only `org-data` is allowed, the server has newer data --
    reloadPage();
    const secondVisit = openPage(
      createAppStoreManager(isPersistedOnPublicPages),
      'v2',
    );

    // Only the allowed store shows the data saved in visit 1 right away: the
    // others load from the server as if nothing was saved.
    expect(secondVisit.firstRender).toMatchInlineSnapshot(`
      dashboard: 'loading'
      org-data: 'org v1'
      records: 'loading'
      rows: 'loading'
    `);

    await flushAllTimers();
    expect(secondVisit.shown()).toMatchInlineSnapshot(`
      dashboard: 'dashboard v2'
      org-data: 'org v2'
      records: 'record v2'
      rows: 'row v2'
    `);

    // -- Visit 3: every store allowed again --
    reloadPage();
    const thirdVisit = openPage(createAppStoreManager(), 'v3');

    // `org-data` saved what visit 2 fetched; the stores turned off in visit 2
    // saved nothing then, and the data of visit 1 stayed in storage.
    expect(thirdVisit.firstRender).toMatchInlineSnapshot(`
      dashboard: 'dashboard v1'
      org-data: 'org v2'
      records: 'record v1'
      rows: 'row v1'
    `);
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });

  test('the store-level persistentStorage.enabled still turns off a store the option allows', async () => {
    const firstVisit = openPage(createAppStoreManager(), 'v1');
    await flushAllTimers();
    expect(firstVisit.shown()['org-data']).toMatchInlineSnapshot(`"org v1"`);

    // `org-data` is in the allowlist, but its own switch is off
    reloadPage();
    const secondVisit = openPage(
      createAppStoreManager(isPersistedOnPublicPages),
      'v2',
      { orgDataEnabled: () => false },
    );
    expect(secondVisit.firstRender['org-data']).toMatchInlineSnapshot(
      `"loading"`,
    );
  });

  test('the option is read again on each storage access', async () => {
    let isPublicSession = true;
    const storeManager = createAppStoreManager(
      (store) => !isPublicSession || isPersistedOnPublicPages(store),
    );
    const dashboard = createNamedDocEnv(storeManager, 'dashboard', 'v1');
    renderHook(() => dashboard.apiStore.useDocument());
    await flushAllTimers();

    // Turned off: what was fetched is not saved
    expect(getLocalStorageTree()).toMatchInlineSnapshot(`"empty"`);

    // The user signs in on the same page: the next fetch result is saved
    isPublicSession = false;
    dashboard.apiStore.invalidateData('highPriority');
    await flushAllTimers();

    expect(getLocalStorageTree()).toMatchInlineSnapshot(`
      "tsdf (0.21 kb)
      ├ _m.r.s:org1:public.dashboard.m (0.11 kb)
      └ org1:public.dashboard (0.10 kb)"
    `);
  });

  test('a removed store the option turns off is cleaned on a later page load that allows it', async () => {
    // -- Visit 1: `old-settings` still exists and persists its data --
    const oldSettings = createNamedDocEnv(
      createAppStoreManager(),
      'old-settings',
      'dark',
    );
    renderHook(() => oldSettings.apiStore.useDocument());
    await flushAllTimers();

    // -- Visit 2: the store was deleted from the app, on a public page that
    // doesn't allow it: its data is left alone --
    reloadPage();
    const removedStores: RemovedStore[] = [
      { id: 'old-settings', adapter: 'local-sync' },
    ];
    createAppStoreManager(isPersistedOnPublicPages, removedStores);
    await flushAllTimers();

    expect(getLocalStorageTree()).toMatchInlineSnapshot(`
      "tsdf (0.27 kb)
      ├ _m (0.16 kb)
      │ ├ g (0.04 kb)
      │ └ r.s:org1:public.old-settings.m (0.11 kb)
      └ org1:public.old-settings (0.11 kb)"
    `);

    // -- Visit 3: a page that allows it removes it --
    reloadPage();
    createAppStoreManager(undefined, removedStores);
    await flushAllTimers();

    expect(getLocalStorageTree()).toMatchInlineSnapshot(`
      "tsdf._m (0.12 kb)
      ├ g (0.04 kb)
      └ rs (0.06 kb)"
    `);
  });

  test('an offline-enabled list query the option turns off fetches from the server while the session is in offline mode, like the other stores', async () => {
    const storeManager = createAppStoreManager(isPersistedOnPublicPages);
    const rows = createRowsEnv(storeManager, 'row v1', 'local-sync', true);
    const counter = createOfflineCounterEnv(storeManager);

    // Only the offline session goes offline: requests that don't go through
    // it, such as those of stores whose offline work is off, still reach the
    // server
    (await storeManager.setForcedOfflineMode(true)).unwrap();

    const rowsHook = renderHook(() => rows.apiStore.useListQuery(rowsQuery));
    const counterHook = renderHook(() => counter.apiStore.useDocument());
    counter.apiStore.invalidateData('highPriority');
    await flushAllTimers();

    expect({
      rows: {
        status: rowsHook.result.current.status,
        items: rowsHook.result.current.items.map((row) => row.name),
        requests: rows.serverTable.getRequestHistory('list').length,
      },
      counter: {
        status: counterHook.result.current.status,
        requests: counter.serverMock.fetchHistory.length,
      },
    }).toMatchInlineSnapshot(`
      counter: { requests: 1, status: 'success' }
      rows:
        items: ['row v1']
        requests: 1
        status: 'success'
    `);
  });

  test('offline-enabled mutations of a store the option turns off run online, and its queued changes are kept for a session that allows it', async () => {
    // -- Visit 1: the counter is allowed; the user edits it while offline --
    const firstCounter = createOfflineCounterEnv(createAppStoreManager());
    network.goOffline();
    await editCounter(firstCounter, 2);
    expect(
      firstCounter.apiStore
        .getOfflineEntities()
        .map((entity) => ({
          entityKey: entity.entityKey,
          pendingMutations: entity.pendingMutations,
        })),
    ).toMatchInlineSnapshot(`- { entityKey: 'document', pendingMutations: 1 }`);

    // -- Visit 2: the counter is turned off, the device is back online --
    reloadPage();
    network.goOnline();
    const secondCounter = createOfflineCounterEnv(
      createAppStoreManager(isPersistedOnPublicPages),
    );
    renderHook(() => secondCounter.apiStore.useDocument());
    await flushAllTimers();

    // The queued edit is not restored nor sent: the store works as if it had
    // no offline work
    expect({
      offlineEntities: secondCounter.apiStore.getOfflineEntities(),
      serverValue: secondCounter.serverMock.current,
    }).toMatchInlineSnapshot(`
      offlineEntities: []
      serverValue: 1
    `);

    // Offline, a new edit is not queued: it is sent to the server right away,
    // as a plain online mutation
    network.goOffline();
    const offlineEdit = await act(() => editCounter(secondCounter, 3));
    expect({
      result: offlineEdit.ok ? offlineEdit.value : offlineEdit.error,
      offlineEntities: secondCounter.apiStore.getOfflineEntities(),
      serverValue: secondCounter.serverMock.current,
    }).toMatchInlineSnapshot(`
      offlineEntities: []
      result: { data: 3, kind: 'online' }
      serverValue: 3
    `);

    // -- Visit 3: allowed again, the edit queued in visit 1 is sent --
    reloadPage();
    network.goOnline();
    const thirdCounter = createOfflineCounterEnv(createAppStoreManager());
    renderHook(() => thirdCounter.apiStore.useDocument());
    await flushAllTimers();

    expect({
      offlineEntities: thirdCounter.apiStore.getOfflineEntities(),
      serverValue: thirdCounter.serverMock.current,
    }).toMatchInlineSnapshot(`
      offlineEntities: []
      serverValue: 2
    `);
  });
});

describe('stores on an adapter the option turns off', () => {
  let databaseName = '';
  /** Every `indexedDB.open` call. */
  let openDatabase: MockInstance<IDBFactory['open']>;

  beforeEach(() => {
    databaseName = `tsdf-persistence-switch-${Math.random().toString(36).slice(2, 10)}`;
    openDatabase = vi.spyOn(indexedDB, 'open');
  });

  /** One store of each kind on IndexedDB, next to the allowed `org-data`. */
  function openPageWithIndexedDbStores(
    storeManager: AppStoreManager,
    adapter: StorageAdapter,
  ) {
    const orgData = createNamedDocEnv(storeManager, 'org-data', 'org');
    const dashboard = createNamedDocEnv(
      storeManager,
      'dashboard',
      'dashboard',
      adapter,
    );
    const records = createRecordsEnv(storeManager, 'record', adapter);
    const rows = createRowsEnv(storeManager, 'row', adapter);
    const counter = createOfflineCounterEnv(storeManager, adapter);

    renderHook(() => orgData.apiStore.useDocument());
    renderHook(() => dashboard.apiStore.useDocument());
    renderHook(() => records.apiStore.useItem('1'));
    renderHook(() => rows.apiStore.useListQuery(rowsQuery));
    renderHook(() => counter.apiStore.useDocument());

    return { counter };
  }

  test('an IndexedDB store the option turns off never opens its database', async () => {
    // -- Visit 1: a signed-in session persists everything, so the device has
    // the IndexedDB database --
    openPageWithIndexedDbStores(
      createAppStoreManager(),
      createIndexedDbPersistentStorageForTests({ databaseName }).adapter,
    );
    await flushAllTimers();
    expect(openDatabase).toHaveBeenCalled();

    // -- Visit 2, 13 hours later (past the 12h cooldown of the expiry sweep):
    // a public page that only allows `localStorage` stores, with a store
    // deleted from the app that used the same database --
    reloadPage();
    openDatabase.mockClear();
    await advanceTime(13 * 60 * 60_000);
    const { adapter } = createIndexedDbPersistentStorageForTests({
      databaseName,
    });
    const storeManager = createStoreManager({
      errorNormalizer: normalizeError,
      getSessionKey: () => sessionKey,
      offlineSession: { network: network.config },
      persistentStorageEnabled: isPersistedOnPublicPages,
      removedStores: [{ id: 'old-feed', adapter }],
      onPersistentStorageError: (error) => {
        persistentStorageErrors.push(String(error));
      },
    });
    const { counter } = openPageWithIndexedDbStores(storeManager, adapter);
    await flushAllTimers();

    // The user edits the offline-enabled counter, then the page stays open
    // past every startup and idle-time cleanup (expiry sweeps, removed
    // stores, localStorage leftovers)
    await act(() => editCounter(counter, 2));
    await advanceTime(10 * 60_000);
    await flushAllTimers();

    expect(openDatabase).not.toHaveBeenCalled();
    expect(persistentStorageErrors).toMatchInlineSnapshot(`[]`);
  });
});
