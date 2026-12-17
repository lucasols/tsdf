import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { rc_number, rc_object } from 'runcheck';
import { describe, expect, test, vi } from 'vitest';
import type { DocumentOfflineOperationDefinition } from '../../../src/main';
import { ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY } from '../../../src/persistentStorage/asyncStorageAdapter';
import { DOCUMENT_PERSISTED_ENTRY_KEY } from '../../../src/persistentStorage/documentEntryKey';
import { clearSessionProtectedKeysSnapshot } from '../../../src/persistentStorage/offline/sessionProtectionRegistry';
import { resetExpirationScanTracking } from '../../../src/persistentStorage/persistentStorageManager';
import type { AsyncStorageNamespaceScope } from '../../../src/persistentStorage/types';
import { createStoreManager } from '../../../src/storeManager';
import { createOfflineNetworkMock } from '../../../src/testing';
import { createDocumentStoreTestEnv } from '../../mocks/documentStoreTestEnv';
import { normalizeError } from '../../mocks/testEnvUtils';
import { advanceTime } from '../../utils/genericTestUtils';
import {
  getIndexedDbNamespaceSnapshot,
  getIndexedDbStructureSnapshot,
  getParsedIndexedDbRecordData,
  getParsedLocalStorageValue,
  startIndexedDbPersistentStorageOperationCapture,
  startPersistentStorageOperationCapture,
} from '../../utils/indexedDbPersistentStorageOptimizationTestUtils';
import { createIndexedDbPersistentStorageTestStore } from '../../utils/indexedDbPersistentStorageTestStore';
import {
  createDocumentEnv,
  createListQueryEnv,
  resolveAfterIndexedDbStorage,
  setupAsyncStorageEfficiencyTestSuite,
  waitForScheduledCleanup,
  wrappedDocumentSchema,
} from './shared';

setupAsyncStorageEfficiencyTestSuite();

async function resolveAfterIndexedDbTimers<T>(promise: Promise<T>): Promise<T> {
  const pendingResult = Symbol('pendingResult');

  const settledResultPromise = promise.then(
    (value) => ({ status: 'resolved' as const, value }),
    (error) => ({ status: 'rejected' as const, error }),
  );

  let stableIdlePasses = 0;
  for (let pass = 0; pass < 200; pass++) {
    if (vi.getTimerCount() > 0) {
      stableIdlePasses = 0;
      await vi.advanceTimersToNextTimerAsync();
    } else {
      await Promise.resolve();
    }

    await vi.advanceTimersByTimeAsync(0);

    if (vi.getTimerCount() === 0) {
      stableIdlePasses += 1;
    } else {
      stableIdlePasses = 0;
    }

    if (stableIdlePasses < 2) continue;

    const settledResult = await Promise.race([
      settledResultPromise,
      Promise.resolve(pendingResult),
    ]);
    if (settledResult === pendingResult) continue;
    if (settledResult.status === 'rejected') {
      throw settledResult.error;
    }

    return settledResult.value;
  }

  const settledResult = await Promise.race([
    settledResultPromise,
    Promise.resolve(pendingResult),
  ]);

  if (settledResult === pendingResult) {
    throw new Error('Promise did not settle while advancing IndexedDB timers.');
  }

  if (settledResult.status === 'rejected') {
    throw settledResult.error;
  }

  return settledResult.value;
}

const ENTRY_STORE_NAME = 'entries';
const NAMESPACE_POLICY_STORE_NAME = 'namespacePolicies';

function matchesScopeKey(
  rawKey: unknown,
  scope: AsyncStorageNamespaceScope,
): boolean {
  return (
    Array.isArray(rawKey) &&
    rawKey[0] === scope.sessionKey &&
    rawKey[1] === scope.storeName &&
    rawKey[2] === scope.kind
  );
}

type MockIndexedDbAdapter = ReturnType<
  typeof createIndexedDbPersistentStorageTestStore
>;

async function listScopeEntryRows(
  mockAdapter: MockIndexedDbAdapter,
  scope: AsyncStorageNamespaceScope,
): Promise<Array<{ key: unknown; value: unknown }>> {
  return (await mockAdapter.indexedDb.listRows(ENTRY_STORE_NAME)).filter(
    (row) => matchesScopeKey(row.key, scope),
  );
}

async function listScopePolicyRows(
  mockAdapter: MockIndexedDbAdapter,
  scope: AsyncStorageNamespaceScope,
): Promise<Array<{ key: unknown; value: unknown }>> {
  return (
    await mockAdapter.indexedDb.listRows(NAMESPACE_POLICY_STORE_NAME)
  ).filter(
    (row) =>
      Array.isArray(row.key) &&
      row.key[0] === scope.sessionKey &&
      row.key[1] === scope.storeName &&
      row.key[2] === scope.kind,
  );
}

function corruptEntryRow(args: {
  key?: string;
  mockAdapter: MockIndexedDbAdapter;
  scope: AsyncStorageNamespaceScope;
  value?: Record<string, unknown>;
}): void {
  args.mockAdapter.indexedDb.queueMutateRawRow(
    ENTRY_STORE_NAME,
    [
      args.scope.sessionKey,
      args.scope.storeName,
      args.scope.kind,
      args.key ?? DOCUMENT_PERSISTED_ENTRY_KEY,
    ],
    (current) => ({
      ...(typeof current === 'object' && current !== null
        ? __LEGIT_CAST__<Record<string, unknown>, unknown>(current)
        : {}),
      ...(args.value ?? { a: 'bad' }),
    }),
  );
}

function corruptNamespacePolicyRow(args: {
  mockAdapter: MockIndexedDbAdapter;
  scope: AsyncStorageNamespaceScope;
  value?: Record<string, unknown>;
}): void {
  args.mockAdapter.indexedDb.queueMutateRawRow(
    NAMESPACE_POLICY_STORE_NAME,
    [args.scope.sessionKey, args.scope.storeName, args.scope.kind],
    (current) => ({
      ...(typeof current === 'object' && current !== null
        ? __LEGIT_CAST__<Record<string, unknown>, unknown>(current)
        : {}),
      ...(args.value ?? { n: 123 }),
    }),
  );
}

type ProtectedDocumentOfflineOperations = {
  markProtected: DocumentOfflineOperationDefinition<
    { value: { name: string; value: number } },
    { input: { value: number } }
  >;
};

describe('indexeddb async storage efficiency: maintenance', () => {
  test('startup cleanup removes expired entries and snapshots the full metadata scan history', async () => {
    const oneWeekAgo = Date.now() - 15 * 24 * 60 * 60 * 1000;
    // A fixed name keeps the storage id in the maintenance state snapshot stable
    const mockAdapter = createIndexedDbPersistentStorageTestStore({
      databaseName: 'startup-cleanup-db',
    });
    const expiredDoc = mockAdapter.scope('expired-doc', 'sess1');
    const freshDoc = mockAdapter.scope('fresh-doc', 'sess1');
    const expiredKey = expiredDoc.document.storageKey();
    const freshKey = freshDoc.document.storageKey();

    // Seed one expired entry and one fresh entry so the cleanup pass has work to do.
    expiredDoc.document.seed(
      { value: { name: 'old', value: 1 } },
      { timestamp: oneWeekAgo },
    );
    freshDoc.document.seed({ value: { name: 'fresh', value: 2 } });
    // Startup should only schedule the sweep; it should not perform storage I/O yet.
    const startupReadCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    createDocumentEnv({ storeName: 'fresh-doc', sessionKey: 'sess1' });
    const startupOperations = startupReadCapture.finish().timelineString;

    expect(startupOperations).toMatchInlineSnapshot(`"empty"`);

    // Once the scheduled sweep runs, snapshot the complete maintenance history.
    const localStorageCapture = startPersistentStorageOperationCapture();
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;
    const localStorageOperations = localStorageCapture.finish().timelineString;

    expect({
      expiredEntryExists: await mockAdapter.has(expiredKey),
      freshEntryExists: await mockAdapter.has(freshKey),
    }).toMatchInlineSnapshot(`
      expiredEntryExists: '❌'
      freshEntryExists: '✅'
    `);
    expect(operationsBreakdown).not.toContain('📄 file-open');
    expect(localStorageOperations).toMatchInlineSnapshot(`
      "
      time    |
      12s     | 📖 #1 ❌ tsdf._am.g (async global maintenance)
      .       | 📖 #2 ❌ tsdf-indexeddb-recovery:startup-cleanup-db
      .       | 📖 #2 ❌ tsdf-indexeddb-recovery:startup-cleanup-db
      12.007s | 📖 #3 ❌ tsdf.sess1._o_.s (entry data)
      12.012s | ✍️ #1 ❌->✅ tsdf._am.g (async global maintenance) | ❌ -> 0.14 kb
      "
    `);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      12.007s | 🗂️ scan(entries.bySession, namespacePolicies.bySession) session=* -> [["sess1","expired-doc","document"], ["sess1","fresh-doc","document"]]
      12.01s | 📖 scope-state entries+namespacePolicies scope=["sess1","expired-doc","document"] -> keys=1 exists=yes valid=yes
      12.01s | 📖 scope-state entries+namespacePolicies scope=["sess1","fresh-doc","document"] -> keys=1 exists=yes valid=yes
      12.012s | 🗑️ tx(entries, namespacePolicies).delete scope=["sess1","expired-doc","document"] keys=["d", "@scope"]
      ""
    `);
    expect(getParsedLocalStorageValue(ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY))
      .toMatchInlineSnapshot(`
      lca: 1735689612012
      s: { indexedDb:startup-cleanup-db: 1735689612012 }
    `);
  });

  test('startup cleanup deletes invalid IndexedDB rows while keeping valid scopes', async () => {
    const staleTimestamp = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const expiredDoc = mockAdapter.scope('expired-doc', 'sess1');
    const freshDoc = mockAdapter.scope('fresh-doc', 'sess1');
    const invalidOnlyStore = mockAdapter.scope(
      'invalid-only-list-query',
      'sess1',
    );
    const freshKey = freshDoc.document.storageKey();

    // Seed one expired scope to prune and one fresh sibling that must survive.
    expiredDoc.document.seed(
      { value: { name: 'old', value: 1 } },
      { timestamp: staleTimestamp },
    );
    freshDoc.document.seed({ value: { name: 'fresh', value: 2 } });
    invalidOnlyStore.listQuery.seedQuery({ tableId: 'cleanup' }, []);
    corruptEntryRow({
      key: invalidOnlyStore.listQuery.queryKey({ tableId: 'cleanup' }),
      mockAdapter,
      scope: invalidOnlyStore.listQuery.queryNamespace,
    });
    await resolveAfterIndexedDbTimers(mockAdapter.flushPendingWrites());

    createDocumentEnv({ storeName: 'fresh-doc', sessionKey: 'sess1' });
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect({
      expiredScopeRows: await listScopeEntryRows(
        mockAdapter,
        expiredDoc.document.namespace,
      ),
      freshEntryExists: await mockAdapter.has(freshKey),
      invalidOnlyPolicyRows: await listScopePolicyRows(
        mockAdapter,
        invalidOnlyStore.listQuery.queryNamespace,
      ),
      invalidOnlyScopeRows: await listScopeEntryRows(
        mockAdapter,
        invalidOnlyStore.listQuery.queryNamespace,
      ),
    }).toMatchInlineSnapshot(`
      expiredScopeRows: []
      freshEntryExists: '✅'
      invalidOnlyPolicyRows: []
      invalidOnlyScopeRows: []
    `);

    expect(operationsBreakdown).toContain(
      'scope=["sess1","invalid-only-list-query","listQuery.query"] -> keys=0 exists=yes valid=no',
    );
    expect(operationsBreakdown).toContain(
      'scope=["sess1","expired-doc","document"] -> keys=1 exists=yes valid=yes',
    );
    expect(await getIndexedDbStructureSnapshot(mockAdapter))
      .toMatchInlineSnapshot(`
        stores:
          - autoIncrement: '❌'
            indexes:
              - keyPath: ['i', 'g']
                multiEntry: '❌'
                name: 'byScopeGroup'
                unique: '❌'
              - keyPath: ['i', 'a']
                multiEntry: '❌'
                name: 'byScopeLastAccessAt'
                unique: '❌'
              - keyPath: ['i', 'o']
                multiEntry: '❌'
                name: 'byScopeOfflineProtected'
                unique: '❌'
            keyPath: null
            name: 'entries'
            rowCount: 1
            rows:
              - key: ['["sess1","fresh-doc","d"]', 'd']
                value: 'JSON object | 0.2 kb'
          - autoIncrement: '❌'
            indexes: []
            keyPath: 'k'
            name: 'meta'
            rowCount: 0
            rows: []
          - autoIncrement: '❌'
            indexes:
              - { keyPath: 's', multiEntry: '❌', name: 'bySession', unique: '❌' }
            keyPath: null
            name: 'namespacePolicies'
            rowCount: 1
            rows:
              - key: ['sess1', 'fresh-doc', 'd']
                value: 'JSON object | 0.0 kb'
        version: 1
      `);
  });

  test('startup cleanup still runs when reading offline status from localStorage throws', async () => {
    const staleTimestamp = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const expiredDoc = mockAdapter.scope('expired-doc', 'sess1');
    const freshDoc = mockAdapter.scope('fresh-doc', 'sess1');
    const expiredKey = expiredDoc.document.storageKey();
    const freshKey = freshDoc.document.storageKey();
    const offlineStatusKey = 'tsdf.sess1._o_.s';

    // Seed one expired store and one healthy sibling so the cleanup pass has to
    // keep sweeping even if the offline-status lookup is unavailable.
    expiredDoc.document.seed(
      { value: { name: 'old', value: 1 } },
      { timestamp: staleTimestamp },
    );
    freshDoc.document.seed({ value: { name: 'fresh', value: 2 } });
    createDocumentEnv({ storeName: 'fresh-doc', sessionKey: 'sess1' });

    const originalGetItem = localStorage.getItem.bind(localStorage);
    const getItemSpy = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation((key: string) => {
        if (key === offlineStatusKey) {
          throw new Error('localStorage blocked');
        }

        return originalGetItem(key);
      });

    try {
      const readCapture =
        startIndexedDbPersistentStorageOperationCapture(mockAdapter);
      await waitForScheduledCleanup();
      const operationsBreakdown = readCapture.finish().timelineString;

      expect({
        expiredEntryExists: await mockAdapter.has(expiredKey),
        freshEntryExists: await mockAdapter.has(freshKey),
      }).toMatchInlineSnapshot(`
        expiredEntryExists: '❌'
        freshEntryExists: '✅'
      `);
      expect(operationsBreakdown).toContain(
        '🗑️ tx(entries, namespacePolicies).delete scope=["sess1","expired-doc","document"]',
      );
    } finally {
      getItemSpy.mockRestore();
    }
  });

  test('startup cleanup removes malformed namespace state together with its entry rows', async () => {
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const corruptedStore = mockAdapter.scope('corrupted', 'sess1');
    const triggerDoc = mockAdapter.scope('trigger', 'sess1');
    const corruptedPayload = 'bad-user';
    const corruptedKey =
      corruptedStore.collection.itemStorageKey(corruptedPayload);
    const triggerKey = triggerDoc.document.storageKey();

    // Seed a healthy persisted row, then add malformed namespace state for the same scope.
    corruptedStore.collection.seedItem(corruptedPayload, {
      value: { id: corruptedPayload, name: 'Bad User' },
    });
    corruptedStore.collection.setStaticPolicy({ m: 1 });
    corruptNamespacePolicyRow({
      mockAdapter,
      scope: corruptedStore.collection.namespace,
    });
    await resolveAfterIndexedDbTimers(mockAdapter.flushPendingWrites());

    // Keep a healthy sibling scope in the same session so cleanup only prunes the malformed one.
    triggerDoc.document.seed({ value: { name: 'ok', value: 1 } });
    createDocumentEnv({ storeName: 'trigger', sessionKey: 'sess1' });

    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect({
      corruptedEntryRows: await listScopeEntryRows(
        mockAdapter,
        corruptedStore.collection.namespace,
      ),
      corruptedExists: await mockAdapter.has(corruptedKey),
      corruptedPolicyRows: await listScopePolicyRows(
        mockAdapter,
        corruptedStore.collection.namespace,
      ),
      triggerExists: await mockAdapter.has(triggerKey),
    }).toMatchInlineSnapshot(`
      corruptedEntryRows: []
      corruptedExists: '❌'
      corruptedPolicyRows: []
      triggerExists: '✅'
    `);
    expect(operationsBreakdown).toContain(
      'scope=["sess1","corrupted","collection.item"] -> keys=1 exists=yes valid=no',
    );
    expect(operationsBreakdown).toContain(
      '🗑️ tx(entries, namespacePolicies).delete scope=["sess1","corrupted","collection.item"] keys=["\\"bad-user", "@scope"]',
    );
  });

  test('startup cleanup checks expiration across multiple sessions', async () => {
    const staleTimestamp = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const sess1ExpiredDoc = mockAdapter.scope('expired-doc', 'sess1');
    const sess2ExpiredDoc = mockAdapter.scope('expired-doc', 'sess2');
    const sess2FreshDoc = mockAdapter.scope('fresh-doc', 'sess2');
    const sess1ExpiredKey = sess1ExpiredDoc.document.storageKey();
    const sess2ExpiredKey = sess2ExpiredDoc.document.storageKey();
    const sess2FreshKey = sess2FreshDoc.document.storageKey();

    // Seed stale entries in two sessions so startup cleanup has to sweep both namespaces.
    sess1ExpiredDoc.document.seed(
      { value: { name: 'sess1-stale', value: 1 } },
      { timestamp: staleTimestamp },
    );
    sess2ExpiredDoc.document.seed(
      { value: { name: 'sess2-stale', value: 2 } },
      { timestamp: staleTimestamp },
    );
    sess2FreshDoc.document.seed({ value: { name: 'sess2-fresh', value: 3 } });

    // A fresh store mount in a third session should still trigger the global cleanup pass.
    createDocumentEnv({ storeName: 'trigger-doc', sessionKey: 'sess-trigger' });

    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect({
      sess1ExpiredEntryExists: await mockAdapter.has(sess1ExpiredKey),
      sess2ExpiredEntryExists: await mockAdapter.has(sess2ExpiredKey),
      sess2FreshEntryExists: await mockAdapter.has(sess2FreshKey),
    }).toMatchInlineSnapshot(`
      sess1ExpiredEntryExists: '❌'
      sess2ExpiredEntryExists: '❌'
      sess2FreshEntryExists: '✅'
    `);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      12.01s | 🗂️ scan(entries.bySession, namespacePolicies.bySession) session=* -> [["sess1","expired-doc","document"], ["sess2","expired-doc","document"], ["sess2","fresh-doc","document"]]
      12.013s | 📖 scope-state entries+namespacePolicies scope=["sess1","expired-doc","document"] -> keys=1 exists=yes valid=yes
      12.013s | 📖 scope-state entries+namespacePolicies scope=["sess2","expired-doc","document"] -> keys=1 exists=yes valid=yes
      12.013s | 📖 scope-state entries+namespacePolicies scope=["sess2","fresh-doc","document"] -> keys=1 exists=yes valid=yes
      12.015s | 🗑️ tx(entries, namespacePolicies).delete scope=["sess1","expired-doc","document"] keys=["d", "@scope"]
      12.018s | 🗑️ tx(entries, namespacePolicies).delete scope=["sess2","expired-doc","document"] keys=["d", "@scope"]
      ""
    `);
  });

  test('startup cleanup delete failures do not block sibling deletions and failed scopes retry on the next pass', async () => {
    const staleTimestamp = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const failedDoc = mockAdapter.scope('failed-doc', 'sess-fail');
    const siblingDoc = mockAdapter.scope('sibling-doc', 'sess-sibling');
    const failedKey = failedDoc.document.storageKey();
    const siblingKey = siblingDoc.document.storageKey();

    failedDoc.document.seed(
      { value: { name: 'failed-stale', value: 1 } },
      { timestamp: staleTimestamp },
    );
    siblingDoc.document.seed(
      { value: { name: 'sibling-stale', value: 2 } },
      { timestamp: staleTimestamp },
    );

    mockAdapter.indexedDb.failCleanupRemoveKnownRecords(
      failedDoc.document.namespace,
    );

    createDocumentEnv({ storeName: 'trigger-doc', sessionKey: 'sess-trigger' });

    const firstCleanupCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const firstCleanupOperations = firstCleanupCapture.finish().timelineString;

    expect({
      failedEntryExistsAfterFirstCleanup: await mockAdapter.has(failedKey),
      siblingEntryExistsAfterFirstCleanup: await mockAdapter.has(siblingKey),
    }).toMatchInlineSnapshot(`
      failedEntryExistsAfterFirstCleanup: '✅'
      siblingEntryExistsAfterFirstCleanup: '❌'
    `);
    expect(firstCleanupOperations).toContain(
      'scope=["sess-fail","failed-doc","document"] -> keys=1 exists=yes valid=yes',
    );
    expect(firstCleanupOperations).toContain(
      '🗑️ tx(entries, namespacePolicies).delete scope=["sess-sibling","sibling-doc","document"] keys=["d", "@scope"]',
    );
    expect(firstCleanupOperations).not.toContain(
      '🗑️ tx(entries, namespacePolicies).delete scope=["sess-fail","failed-doc","document"] keys=["d", "@scope"]',
    );

    localStorage.removeItem(ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY);
    resetExpirationScanTracking();
    const retryAdapter = createIndexedDbPersistentStorageTestStore({
      databaseName: mockAdapter.databaseName,
    });

    createDocumentEnv({
      storeName: 'retry-trigger-doc',
      sessionKey: 'sess-retry-trigger',
    });

    const retryCleanupCapture =
      startIndexedDbPersistentStorageOperationCapture(retryAdapter);
    await waitForScheduledCleanup();
    const retryCleanupOperations = retryCleanupCapture.finish().timelineString;

    expect({
      failedEntryExistsAfterRetryCleanup: await retryAdapter.has(failedKey),
      siblingEntryExistsAfterRetryCleanup: await retryAdapter.has(siblingKey),
    }).toMatchInlineSnapshot(`
      failedEntryExistsAfterRetryCleanup: '❌'
      siblingEntryExistsAfterRetryCleanup: '❌'
    `);
    expect(retryCleanupOperations).toContain(
      '🗑️ tx(entries, namespacePolicies).delete scope=["sess-fail","failed-doc","document"] keys=["d", "@scope"]',
    );
  });

  test('cleanup removes invalid or orphaned async-managed records while preserving valid entries', async () => {
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const validDoc = mockAdapter.scope('valid-doc', 'sess1');
    const invalidEntryStore = mockAdapter.scope('invalid-entry', 'sess1');
    const orphanedPolicyStore = mockAdapter.scope('orphaned-policy', 'sess1');
    const validKey = validDoc.document.storageKey();
    const invalidPayload = 'bad-user';
    const invalidEntryRecordKey =
      invalidEntryStore.collection.itemKey(invalidPayload);
    const invalidEntryKey =
      invalidEntryStore.collection.itemStorageKey(invalidPayload);

    validDoc.document.seed({ value: { name: 'valid', value: 1 } });
    invalidEntryStore.collection.seedItem(invalidPayload, {
      value: { id: invalidPayload, name: 'Bad User' },
    });
    corruptEntryRow({
      key: invalidEntryRecordKey,
      mockAdapter,
      scope: invalidEntryStore.collection.namespace,
      value: { a: 'bad' },
    });
    orphanedPolicyStore.collection.setStaticPolicy({ m: 1 });
    corruptNamespacePolicyRow({
      mockAdapter,
      scope: orphanedPolicyStore.collection.namespace,
    });
    await resolveAfterIndexedDbTimers(mockAdapter.flushPendingWrites());
    createDocumentEnv({ storeName: 'valid-doc', sessionKey: 'sess1' });

    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect({
      invalidEntryExists: await mockAdapter.has(invalidEntryKey),
      invalidEntryRows: await listScopeEntryRows(
        mockAdapter,
        invalidEntryStore.collection.namespace,
      ),
      orphanedPolicyRows: await listScopePolicyRows(
        mockAdapter,
        orphanedPolicyStore.collection.namespace,
      ),
      validEntryExists: await mockAdapter.has(validKey),
    }).toMatchInlineSnapshot(`
      invalidEntryExists: '❌'
      invalidEntryRows: []
      orphanedPolicyRows: []
      validEntryExists: '✅'
    `);
    expect(operationsBreakdown).toContain(
      'scope=["sess1","invalid-entry","collection.item"] -> keys=0 exists=yes valid=no',
    );
    expect(operationsBreakdown).toContain(
      'scope=["sess1","orphaned-policy","collection.item"] -> keys=0 exists=yes valid=no',
    );
    expect(await getIndexedDbStructureSnapshot(mockAdapter))
      .toMatchInlineSnapshot(`
        stores:
          - autoIncrement: '❌'
            indexes:
              - keyPath: ['i', 'g']
                multiEntry: '❌'
                name: 'byScopeGroup'
                unique: '❌'
              - keyPath: ['i', 'a']
                multiEntry: '❌'
                name: 'byScopeLastAccessAt'
                unique: '❌'
              - keyPath: ['i', 'o']
                multiEntry: '❌'
                name: 'byScopeOfflineProtected'
                unique: '❌'
            keyPath: null
            name: 'entries'
            rowCount: 1
            rows:
              - key: ['["sess1","valid-doc","d"]', 'd']
                value: 'JSON object | 0.2 kb'
          - autoIncrement: '❌'
            indexes: []
            keyPath: 'k'
            name: 'meta'
            rowCount: 0
            rows: []
          - autoIncrement: '❌'
            indexes:
              - { keyPath: 's', multiEntry: '❌', name: 'bySession', unique: '❌' }
            keyPath: null
            name: 'namespacePolicies'
            rowCount: 1
            rows:
              - key: ['sess1', 'valid-doc', 'd']
                value: 'JSON object | 0.0 kb'
        version: 1
      `);
  });

  test('startup cleanup keeps mixed list-query stores on record deletion when only one discovered scope is junk', async () => {
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const mixedStore = mockAdapter.scope('mixed-list-query', 'sess1');
    const validDoc = mockAdapter.scope('valid-doc', 'sess1');
    const validItem = mixedStore.listQuery.seedItem('projects', 1, {
      id: 1,
      name: 'Project 1',
    });
    const invalidQueryKey = mixedStore.listQuery.seedQuery(
      { tableId: 'projects' },
      [{ tableId: 'projects', id: 1 }],
    );
    const validDocKey = validDoc.document.seed({
      value: { name: 'valid', value: 1 },
    });

    // Corrupt only the query row so startup cleanup has to prune the query
    // namespace while preserving the sibling item namespace in the same store.
    corruptEntryRow({
      key: mixedStore.listQuery.queryKey({ tableId: 'projects' }),
      mockAdapter,
      scope: mixedStore.listQuery.queryNamespace,
    });
    await resolveAfterIndexedDbTimers(mockAdapter.flushPendingWrites());

    createListQueryEnv({
      serverData: { projects: [{ id: 1, name: 'Project 1' }] },
      sessionKey: 'sess1',
      storeName: 'mixed-list-query',
    });
    createDocumentEnv({ storeName: 'valid-doc', sessionKey: 'sess1' });

    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect({
      itemNamespaceSnapshot: await getIndexedDbNamespaceSnapshot(
        mockAdapter,
        mixedStore.listQuery.itemNamespace,
      ),
      queryExists: await mockAdapter.has(invalidQueryKey),
      queryNamespaceSnapshot: await getIndexedDbNamespaceSnapshot(
        mockAdapter,
        mixedStore.listQuery.queryNamespace,
      ),
      validDocExists: await mockAdapter.has(validDocKey),
      validItemExists: await mockAdapter.has(validItem.storageKey),
    }).toMatchInlineSnapshot(`
      itemNamespaceSnapshot:
        entries:
          "projects||1: { a: 1735689600000, p: 'projects||1' }

      queryExists: '❌'
      queryNamespaceSnapshot: null
      validDocExists: '✅'
      validItemExists: '✅'
    `);
    expect(operationsBreakdown).toContain(
      'scope=["sess1","mixed-list-query","listQuery.query"] -> keys=0 exists=yes valid=no',
    );
    expect(operationsBreakdown).not.toContain(
      'scope=["sess1","mixed-list-query","listQuery.item"] -> keys=0 exists=yes valid=no',
    );
    expect(await getIndexedDbStructureSnapshot(mockAdapter))
      .toMatchInlineSnapshot(`
        stores:
          - autoIncrement: '❌'
            indexes:
              - keyPath: ['i', 'g']
                multiEntry: '❌'
                name: 'byScopeGroup'
                unique: '❌'
              - keyPath: ['i', 'a']
                multiEntry: '❌'
                name: 'byScopeLastAccessAt'
                unique: '❌'
              - keyPath: ['i', 'o']
                multiEntry: '❌'
                name: 'byScopeOfflineProtected'
                unique: '❌'
            keyPath: null
            name: 'entries'
            rowCount: 2
            rows:
              - key: ['["sess1","mixed-list-query","li"]', '"projects||1']
                value: 'JSON object | 0.2 kb'
              - key: ['["sess1","valid-doc","d"]', 'd']
                value: 'JSON object | 0.2 kb'
          - autoIncrement: '❌'
            indexes: []
            keyPath: 'k'
            name: 'meta'
            rowCount: 0
            rows: []
          - autoIncrement: '❌'
            indexes:
              - { keyPath: 's', multiEntry: '❌', name: 'bySession', unique: '❌' }
            keyPath: null
            name: 'namespacePolicies'
            rowCount: 2
            rows:
              - key: ['sess1', 'mixed-list-query', 'li']
                value: 'JSON object | 0.0 kb'
              - key: ['sess1', 'valid-doc', 'd']
                value: 'JSON object | 0.0 kb'
        version: 1
      `);
  });

  test('startup cleanup deletes malformed collection scopes because IndexedDB rows are the namespace state', async () => {
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope('orphan-collection', 'sess1');
    const keptItemKey = collectionScope.collection.seedItem('kept-user', {
      value: { id: 'kept-user', name: 'Kept User' },
    });
    const orphanedItemKey = collectionScope.collection.seedItem('orphan-user', {
      value: { id: 'orphan-user', name: 'Orphan User' },
    });

    // IndexedDB stores collection namespace state inline on the entry rows, so a
    // malformed stray row invalidates the whole scope instead of behaving like an
    // isolated orphaned payload.
    corruptEntryRow({
      key: collectionScope.collection.itemKey('orphan-user'),
      mockAdapter,
      scope: collectionScope.collection.namespace,
      value: { a: 'bad' },
    });
    await resolveAfterIndexedDbTimers(mockAdapter.flushPendingWrites());

    createDocumentEnv({
      storeName: 'cleanup-trigger',
      sessionKey: 'sess-trigger',
    });

    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect({
      keptPayloadExists: await mockAdapter.has(keptItemKey),
      namespaceSnapshot: await getIndexedDbNamespaceSnapshot(
        mockAdapter,
        collectionScope.collection.namespace,
      ),
      orphanedPayloadExists: await mockAdapter.has(orphanedItemKey),
    }).toMatchInlineSnapshot(`
      keptPayloadExists: '❌'
      namespaceSnapshot: null
      orphanedPayloadExists: '❌'
    `);
    expect(operationsBreakdown).toContain(
      'scope=["sess1","orphan-collection","collection.item"] -> keys=1 exists=yes valid=no',
    );
    expect(operationsBreakdown).toContain(
      '🗑️ tx(entries, namespacePolicies).delete scope=["sess1","orphan-collection","collection.item"]',
    );

    expect(await getIndexedDbStructureSnapshot(mockAdapter))
      .toMatchInlineSnapshot(`
        stores:
          - autoIncrement: '❌'
            indexes:
              - keyPath: ['i', 'g']
                multiEntry: '❌'
                name: 'byScopeGroup'
                unique: '❌'
              - keyPath: ['i', 'a']
                multiEntry: '❌'
                name: 'byScopeLastAccessAt'
                unique: '❌'
              - keyPath: ['i', 'o']
                multiEntry: '❌'
                name: 'byScopeOfflineProtected'
                unique: '❌'
            keyPath: null
            name: 'entries'
            rowCount: 0
            rows: []
          - autoIncrement: '❌'
            indexes: []
            keyPath: 'k'
            name: 'meta'
            rowCount: 0
            rows: []
          - autoIncrement: '❌'
            indexes:
              - { keyPath: 's', multiEntry: '❌', name: 'bySession', unique: '❌' }
            keyPath: null
            name: 'namespacePolicies'
            rowCount: 0
            rows: []
        version: 1
      `);
  });

  test('offline dotted-session startup cleanup keeps stale cached entries while pruning invalid stray keys', async () => {
    const staleDurationMs = 15 * 24 * 60 * 60 * 1000;
    const dottedSessionKey = 'user@example.com';
    const offlineNetwork = createOfflineNetworkMock();
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const protectedDoc = mockAdapter.scope('protected-doc', dottedSessionKey);
    const unprotectedDoc = mockAdapter.scope(
      'unprotected-doc',
      dottedSessionKey,
    );
    const invalidStrayStore = mockAdapter.scope(
      'invalid-stray',
      dottedSessionKey,
    );
    const protectedDocStorageKey = protectedDoc.document.storageKey();
    const unprotectedDocStorageKey = unprotectedDoc.document.storageKey();
    const invalidStrayStorageKey = invalidStrayStore.listQuery.queryStorageKey({
      tableId: 'invalid-stray',
    });

    // Seed two cached dotted-session entries through normal store fetch/persist flows.
    const protectedSeedEnv = createDocumentEnv({
      storeName: 'protected-doc',
      sessionKey: dottedSessionKey,
      serverData: { name: 'protected', value: 1 },
    });
    protectedSeedEnv.scheduleFetch('highPriority');
    await advanceTime(1810);

    const unprotectedSeedEnv = createDocumentEnv({
      storeName: 'unprotected-doc',
      sessionKey: dottedSessionKey,
      serverData: { name: 'unprotected', value: 2 },
    });
    unprotectedSeedEnv.scheduleFetch('highPriority');
    await advanceTime(1810);

    // Move far enough forward that both cached entries are stale before the real cleanup pass.
    await advanceTime(staleDurationMs);

    // Let a real offline-enabled store register the protected document key for this session.
    offlineNetwork.install();
    offlineNetwork.setOffline();

    const protectedDocEnv = createDocumentStoreTestEnv<
      { name: string; value: number },
      ProtectedDocumentOfflineOperations
    >(
      { name: 'protected', value: 1 },
      {
        id: 'protected-doc',
        getSessionKey: () => dottedSessionKey,
        storeManager: createStoreManager({
          errorNormalizer: normalizeError,
          getSessionKey: () => dottedSessionKey,
          offlineSession: { network: offlineNetwork.config },
        }),
        testScenario: 'loaded',
        __DANGEROUS_IGNORE_INITIAL_TIME_CHECK__: true,
        persistentStorage: {
          adapter: mockAdapter.adapter,
          schema: wrappedDocumentSchema,
          offline: {
            operations: {
              markProtected: {
                inputSchema: rc_object({ value: rc_number }),
                kind: 'update',
                execute: ({ input }) => input,
                onSuccessExecute: ({ input }) => {
                  protectedDocEnv.apiStore.updateState((draft) => {
                    draft.value.value = input.value;
                  });
                },
              },
            },
          },
        },
      },
    );

    await Promise.resolve();
    offlineNetwork.goOffline();
    await Promise.resolve();

    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.123456789);
    const protectMutationResult = await resolveAfterIndexedDbStorage(
      protectedDocEnv.apiStore.performMutation({
        mutation: () => Promise.resolve({ name: 'protected', value: 1 }),
        offline: { operation: 'markProtected', input: { value: 1 } },
      }),
      mockAdapter,
    );
    randomSpy.mockRestore();

    invalidStrayStore.listQuery.seedQuery({ tableId: 'invalid-stray' }, []);
    corruptEntryRow({
      key: invalidStrayStore.listQuery.queryKey({ tableId: 'invalid-stray' }),
      mockAdapter,
      scope: invalidStrayStore.listQuery.queryNamespace,
      value: { a: 'bad' },
    });
    await resolveAfterIndexedDbTimers(mockAdapter.flushPendingWrites());

    expect(protectMutationResult.ok).toBe(true);

    // Simulate a reload so cleanup must rely on the persisted metadata marker.
    clearSessionProtectedKeysSnapshot(dottedSessionKey);

    // Re-arm the one-off startup cleanup so this same test can trigger a fresh scan after protection is registered.
    resetExpirationScanTracking();
    const reloadedAdapter = createIndexedDbPersistentStorageTestStore({
      databaseName: mockAdapter.databaseName,
    });

    // A fresh entry in another session triggers the scheduled global cleanup pass.
    const triggerDoc = reloadedAdapter.scope('trigger-doc', 'sess-trigger');
    const triggerDocEnv = createDocumentStoreTestEnv(
      { name: 'trigger', value: 3 },
      {
        id: 'trigger-doc',
        getSessionKey: () => 'sess-trigger',
        __DANGEROUS_IGNORE_INITIAL_TIME_CHECK__: true,
        persistentStorage: {
          adapter: reloadedAdapter.adapter,
          schema: wrappedDocumentSchema,
        },
      },
    );
    triggerDocEnv.scheduleFetch('highPriority');
    await advanceTime(1810);

    // Let the trigger store finish its own async persistence before we start
    // capturing, so the timeline only shows the cleanup sweep it scheduled.
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await reloadedAdapter.has(triggerDoc.document.storageKey())) break;
      await advanceTime(10);
    }

    expect(await reloadedAdapter.has(triggerDoc.document.storageKey())).toBe(
      true,
    );
    await resolveAfterIndexedDbTimers(reloadedAdapter.flushPendingWrites());

    // Capture the full sweep so the snapshot shows offline startup preserving
    // the stale cached entries while pruning invalid junk.
    const localStorageCapture = startPersistentStorageOperationCapture();
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(reloadedAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;
    const localStorageOperations = localStorageCapture.finish().timelineString;

    // Offline startup should preserve both stale cached documents, while still
    // pruning the unrelated invalid stray store discovered during the sweep.
    expect({
      invalidStrayExists: await reloadedAdapter.has(invalidStrayStorageKey),
      invalidStrayEntries: await listScopeEntryRows(
        reloadedAdapter,
        invalidStrayStore.listQuery.queryNamespace,
      ),
      protectedEntryExists: await reloadedAdapter.has(protectedDocStorageKey),
      unprotectedEntryExists: await reloadedAdapter.has(
        unprotectedDocStorageKey,
      ),
    }).toMatchInlineSnapshot(`
      invalidStrayEntries: []
      invalidStrayExists: '❌'
      protectedEntryExists: '✅'
      unprotectedEntryExists: '✅'
    `);
    expect(localStorageOperations).toMatchInlineSnapshot(`"empty"`);
    expect(operationsBreakdown).toMatchInlineSnapshot(`"empty"`);
    const maintenanceState = getParsedLocalStorageValue<{ lca: number }>(
      ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY,
    );
    expect(Object.keys(maintenanceState ?? {})).toMatchInlineSnapshot(
      `['lca', 's']`,
    );
    expect(typeof maintenanceState?.lca).toBe('number');
    const protectedDocumentEntry = await getParsedIndexedDbRecordData<{
      a: number;
      d: { d: { value: { name: string; value: number } } };
      i: string;
      o?: number;
    }>(reloadedAdapter, {
      key: [
        'user@example.com',
        'protected-doc',
        'document',
        DOCUMENT_PERSISTED_ENTRY_KEY,
      ],
      storeName: 'entries',
    });
    expect(typeof protectedDocumentEntry?.a).toBe('number');
    expect({
      d: protectedDocumentEntry?.d,
      i: protectedDocumentEntry?.i,
      o: protectedDocumentEntry?.o,
    }).toMatchInlineSnapshot(`
      d:
        value: { name: 'protected', value: 1 }

      i: '["user@example.com","protected-doc","d"]'
      o: 1
    `);
  });

  test('pages without a session key still expire the data of past sessions', async () => {
    const fifteenDaysAgo = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    // A public page persisted under the share hash before it stopped
    // persisting: one entry is past the 14-day expiry, the other is recent.
    const expiredDoc = mockAdapter.scope('shared-doc', 'share-hash');
    const freshDoc = mockAdapter.scope('fresh-doc', 'share-hash');
    expiredDoc.document.seed(
      { value: { name: 'old', value: 1 } },
      { timestamp: fifteenDaysAgo },
    );
    freshDoc.document.seed({ value: { name: 'fresh', value: 2 } });
    await resolveAfterIndexedDbTimers(mockAdapter.flushPendingWrites());

    // The page now returns `false` as session key, so no store ever opens a
    // namespace; the sweep must still be scheduled by the store's creation.
    createDocumentEnv({ storeName: 'shared-doc', sessionKey: false });
    await waitForScheduledCleanup();

    // Only the expired entry is removed, and the run is recorded so the
    // cooldown applies to the next page loads.
    expect({
      expiredEntryExists: await mockAdapter.has(
        expiredDoc.document.storageKey(),
      ),
      freshEntryExists: await mockAdapter.has(freshDoc.document.storageKey()),
      maintenanceRecorded:
        getParsedLocalStorageValue(ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY) !==
        null,
    }).toMatchInlineSnapshot(`
      expiredEntryExists: '❌'
      freshEntryExists: '✅'
      maintenanceRecorded: '✅'
    `);
  });

  test('pages without a session key do not create the IndexedDB database to clean it', async () => {
    // First visit of a public page: TSDF never wrote to this origin
    const mockAdapter = createIndexedDbPersistentStorageTestStore();

    createDocumentEnv({ storeName: 'shared-doc', sessionKey: false });
    await waitForScheduledCleanup();

    // Creating the database would write storage on pages that must not
    // persist (and fails on iOS devices with a full disk). With nothing to
    // clean, the run isn't recorded either, so a later page load that finds
    // a database still cleans it.
    const databaseNames = (await indexedDB.databases()).map(({ name }) => name);
    expect({
      databaseCreated: databaseNames.includes(mockAdapter.databaseName),
      maintenanceRecorded:
        getParsedLocalStorageValue(ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY) !==
        null,
    }).toMatchInlineSnapshot(`
      databaseCreated: '❌'
      maintenanceRecorded: '❌'
    `);
  });

  test('a session whose IndexedDB stores are all turned off does not create the database', async () => {
    // First visit of a public share page: TSDF never wrote to this origin.
    // The page has a session key, but persists only local-sync stores, and
    // its offline session is turned off.
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const storeManager = createStoreManager({
      errorNormalizer: normalizeError,
      getSessionKey: () => 'public:share-token',
      persistentStorageEnabled: ({ adapter }) => adapter === 'local-sync',
      offlineSession: { enabled: () => false },
    });

    // A store with offline work that persists in IndexedDB on private pages
    const turnedOffEnv = createDocumentStoreTestEnv<
      { name: string; value: number },
      ProtectedDocumentOfflineOperations
    >(
      { name: 'doc', value: 1 },
      {
        id: 'indexeddb-doc',
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: {
          adapter: mockAdapter.adapter,
          schema: wrappedDocumentSchema,
          offline: {
            operations: {
              markProtected: {
                inputSchema: rc_object({ value: rc_number }),
                kind: 'update',
                execute: ({ input }) => input,
              },
            },
          },
        },
      },
    );
    // The store the page does persist
    const localSyncEnv = createDocumentStoreTestEnv(
      { name: 'org', value: 2 },
      {
        id: 'org-data',
        getSessionKey: storeManager.getSessionKey,
        storeManager,
        persistentStorage: {
          adapter: 'local-sync',
          schema: wrappedDocumentSchema,
        },
      },
    );

    // Both stores load, and the mutation of the store with offline work
    // boots the offline session
    turnedOffEnv.scheduleFetch('highPriority');
    localSyncEnv.scheduleFetch('highPriority');
    await advanceTime(1810);
    await resolveAfterIndexedDbTimers(
      turnedOffEnv.apiStore.performMutation({
        mutation: () => Promise.resolve({ name: 'doc', value: 3 }),
        offline: { operation: 'markProtected', input: { value: 3 } },
      }),
    );
    await waitForScheduledCleanup();

    // Creating the database would write storage on a page that must not use
    // IndexedDB (and fails on iOS devices with a full disk), while the
    // local-sync store still persists.
    const databaseNames = (await indexedDB.databases()).map(({ name }) => name);
    expect({
      databaseCreated: databaseNames.includes(mockAdapter.databaseName),
      localSyncPersisted: Object.keys(localStorage).some((key) =>
        key.includes('org-data'),
      ),
    }).toMatchInlineSnapshot(`
      databaseCreated: '❌'
      localSyncPersisted: '✅'
    `);

    turnedOffEnv.apiStore.dispose();
    localSyncEnv.apiStore.dispose();
  });

  test('every storage of the app expires its data when the app uses several async adapters', async () => {
    const fifteenDaysAgo = Date.now() - 15 * 24 * 60 * 60 * 1000;
    // An app persisting stores in two IndexedDB databases, each holding an
    // entry of a store no longer read that is past the 14-day expiry.
    const mainStorage = createIndexedDbPersistentStorageTestStore();
    const archiveStorage = createIndexedDbPersistentStorageTestStore();
    const mainExpiredDoc = mainStorage.scope('old-doc', 'sess1');
    const archiveExpiredDoc = archiveStorage.scope('old-doc', 'sess1');
    mainExpiredDoc.document.seed(
      { value: { name: 'old', value: 1 } },
      { timestamp: fifteenDaysAgo },
    );
    archiveExpiredDoc.document.seed(
      { value: { name: 'old', value: 2 } },
      { timestamp: fifteenDaysAgo },
    );
    await resolveAfterIndexedDbTimers(mainStorage.flushPendingWrites());
    await resolveAfterIndexedDbTimers(archiveStorage.flushPendingWrites());

    // The page starts with a store on the main storage, whose startup sweep
    // runs and starts the 12-hour cooldown.
    const mainEnv = createDocumentStoreTestEnv(
      { name: 'test', value: 42 },
      {
        id: 'main-doc',
        getSessionKey: () => 'sess1',
        persistentStorage: {
          adapter: mainStorage.adapter,
          schema: wrappedDocumentSchema,
        },
      },
    );
    await waitForScheduledCleanup();

    // A store on the archive storage is created later (e.g. in a lazily
    // loaded route), which schedules that storage's own sweep.
    createDocumentEnv({ storeName: 'archive-doc', sessionKey: 'sess1' });
    await waitForScheduledCleanup();

    // Each storage has its own cooldown: the main storage's sweep doesn't
    // keep the archive storage from sweeping. With a shared cooldown, the
    // storage that sweeps first on every page load would be the only one
    // ever swept.
    expect({
      mainExpiredEntryExists: await mainStorage.has(
        mainExpiredDoc.document.storageKey(),
      ),
      archiveExpiredEntryExists: await archiveStorage.has(
        archiveExpiredDoc.document.storageKey(),
      ),
    }).toMatchInlineSnapshot(`
      archiveExpiredEntryExists: '❌'
      mainExpiredEntryExists: '❌'
    `);

    mainEnv.apiStore.dispose();
    mainStorage.adapter.resetForTests?.();
  });
});
