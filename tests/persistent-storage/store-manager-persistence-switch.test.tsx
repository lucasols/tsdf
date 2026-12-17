import { cleanup, renderHook } from '@testing-library/react';
import { rc_number, rc_object, rc_string } from 'runcheck';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { PersistentStorageStoreInfo } from '../../src/main';
import { createStoreManager } from '../../src/storeManager';
import { createCollectionStoreTestEnv } from '../mocks/collectionStoreTestEnv';
import { createDocumentStoreTestEnv } from '../mocks/documentStoreTestEnv';
import {
  createListQueryStoreTestEnv,
  type Row,
} from '../mocks/listQueryStoreTestEnv';
import { TEST_INITIAL_TIME, normalizeError } from '../mocks/testEnvUtils';
import { flushAllTimers } from '../utils/genericTestUtils';
import { getLocalStorageTree } from '../utils/persistentStorageOptimizationTestUtils';
import { resetSessionForTests } from '../utils/resetSessionForTests';

// The store manager's `persistentStorageEnabled` decides per store whether its
// persistent storage is used. The scenario of these tests: an app gives public
// share pages a session key but persists only a few stores there, and
// everything else stays memory-only.

const sessionKey = 'org1:public';
const publicPersistedStores = new Set(['org-data']);

/** The app's rule for public pages: an allowlist of stores. */
function isPersistedOnPublicPages({ id }: PersistentStorageStoreInfo) {
  return publicPersistedStores.has(id);
}

const docNameSchema = rc_object({ value: rc_object({ name: rc_string }) });
const recordSchema = rc_object({
  value: rc_object({ id: rc_string, name: rc_string }),
});
const rowSchema = rc_object({ id: rc_number, name: rc_string });
const rowsQuery = { tableId: 'rows' };

let persistentStorageErrors: string[] = [];
type Disposable = { apiStore: { dispose: () => void } };
let openEnvs: Disposable[] = [];

function createAppStoreManager(
  persistentStorageEnabled?: (store: PersistentStorageStoreInfo) => boolean,
) {
  return createStoreManager({
    errorNormalizer: normalizeError,
    getSessionKey: () => sessionKey,
    persistentStorageEnabled,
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
  enabled?: () => boolean,
) {
  return track(
    createDocumentStoreTestEnv(
      { name },
      {
        id,
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: {
          adapter: 'local-sync',
          schema: docNameSchema,
          enabled,
        },
      },
    ),
  );
}

function createRecordsEnv(storeManager: AppStoreManager, name: string) {
  return track(
    createCollectionStoreTestEnv(
      { '1': { id: '1', name } },
      {
        id: 'records',
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: {
          adapter: 'local-sync',
          schema: recordSchema,
          payloadSchema: rc_string,
        },
      },
    ),
  );
}

function createRowsEnv(storeManager: AppStoreManager, name: string) {
  return track(
    createListQueryStoreTestEnv<Row>(
      { rows: [{ id: 1, name }] },
      {
        id: 'rows',
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: {
          adapter: 'local-sync',
          schema: rowSchema,
          itemPayloadSchema: rc_string,
          queryPayloadSchema: rc_object({ tableId: rc_string }),
        },
      },
    ),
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

    // Turned off: what was fetched is not saved (only the global maintenance
    // bookkeeping, `_m.g`, is written)
    expect(getLocalStorageTree()).toMatchInlineSnapshot(
      `"tsdf._m.g (0.05 kb)"`,
    );

    // The user signs in on the same page: the next fetch result is saved
    isPublicSession = false;
    dashboard.apiStore.invalidateData('highPriority');
    await flushAllTimers();

    expect(getLocalStorageTree()).toMatchInlineSnapshot(`
      "tsdf (0.26 kb)
      ├ _m (0.15 kb)
      │ ├ g (0.04 kb)
      │ └ r.s:org1:public.dashboard.m (0.11 kb)
      └ org1:public.dashboard (0.10 kb)"
    `);
  });
});
