import { createLoggerStore } from '@ls-stack/utils/testUtils';
import { renderHook } from '@testing-library/react';
import { act } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { estimateManagedAsyncStorageEntrySizeBytes } from '../../../src/persistentStorage/asyncStorageAdapter';
import { getDefaultMaxBytesForScope } from '../../../src/persistentStorage/persistentStorageDefaults';
import { advanceTime, range } from '../../utils/genericTestUtils';
import {
  getIndexedDbStructureSnapshot,
  getParsedIndexedDbRecordData,
  startIndexedDbPersistentStorageOperationCapture,
} from '../../utils/indexedDbPersistentStorageOptimizationTestUtils';
import { createIndexedDbPersistentStorageTestStore } from '../../utils/indexedDbPersistentStorageTestStore';
import { stripTimelineDurations } from './listQueryShared';
import {
  createCollectionEnv,
  createDocumentEnv,
  flushInvalidationPersistence,
  getAsyncCollectionEntrySizeBytes,
  resolveAfterIndexedDbStorage,
  setProtectedKeysSnapshot,
  settleIndexedDbStorage,
  settleIndexedDbStorageCapture,
  settleIndexedDbStorageWithoutTimers,
  letMountRequestItsStorageReads,
  settleStartupBackgroundScan,
  setupAsyncStorageEfficiencyTestSuite,
  sumPersistedEntryBytes,
  waitForIndexedDbCondition,
  waitForScheduledCleanup,
} from './shared';

setupAsyncStorageEfficiencyTestSuite();

async function readCollectionEntryRow(
  args:
    | {
        key: string;
        mockAdapter: ReturnType<
          typeof createIndexedDbPersistentStorageTestStore
        >;
        sessionKey: string;
        storeName: string;
      }
    | {
        mockAdapter: ReturnType<
          typeof createIndexedDbPersistentStorageTestStore
        >;
        payload: string;
        sessionKey: string;
        storeName: string;
      },
) {
  const scope = args.mockAdapter.scope(args.storeName, args.sessionKey);
  return getParsedIndexedDbRecordData(args.mockAdapter, {
    key: [
      args.sessionKey,
      args.storeName,
      'collection.item',
      'key' in args ? args.key : scope.collection.itemKey(args.payload),
    ],
    storeName: 'entries',
  });
}

async function readCollectionNamespacePolicyRow(args: {
  mockAdapter: ReturnType<typeof createIndexedDbPersistentStorageTestStore>;
  sessionKey: string;
  storeName: string;
}) {
  return getParsedIndexedDbRecordData(args.mockAdapter, {
    key: [args.sessionKey, args.storeName, 'collection.item'],
    storeName: 'namespacePolicies',
  });
}

async function deleteCollectionEntryRow(args: {
  mockAdapter: ReturnType<typeof createIndexedDbPersistentStorageTestStore>;
  payload: string;
  sessionKey: string;
  storeName: string;
}): Promise<void> {
  const scope = args.mockAdapter.scope(args.storeName, args.sessionKey);
  const entryKey = [
    args.sessionKey,
    args.storeName,
    'collection.item',
    scope.collection.itemKey(args.payload),
  ] as const;

  await args.mockAdapter.indexedDb.deleteRow('entries', entryKey);
}

describe('indexeddb async storage efficiency: collection', () => {
  test('expiration cleanup removes expired items through namespace manifests only', async () => {
    const expiredTimestamp = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const storeName = 'collection-expiration';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    // Seed one expired item and one fresh item so cleanup has a meaningful choice.
    const expiredItemKey = collectionScope.collection.seedItem(
      'expired-user',
      { value: { id: 'expired-user', name: 'Expired User' } },
      { timestamp: expiredTimestamp },
    );
    const expiredItemKey2 = collectionScope.collection.seedItem(
      'expired-user-2',
      { value: { id: 'expired-user-2', name: 'Expired User 2' } },
      { timestamp: expiredTimestamp },
    );
    const freshItemKey = collectionScope.collection.seedItem('fresh-user', {
      value: { id: 'fresh-user', name: 'Fresh User' },
    });
    // Startup should only queue the background scan.
    const startupOperationCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    createCollectionEnv({ storeName, sessionKey });
    const startupOperationBreakdown =
      startupOperationCapture.finish().timelineString;

    expect(startupOperationBreakdown).toMatchInlineSnapshot(`"empty"`);

    // Once the scan runs, capture the full metadata cleanup history.
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect({
      expiredItemExists: await mockAdapter.has(expiredItemKey),
      expiredItem2Exists: await mockAdapter.has(expiredItemKey2),
      freshItemExists: await mockAdapter.has(freshItemKey),
    }).toMatchInlineSnapshot(`
      expiredItem2Exists: '❌'
      expiredItemExists: '❌'
      freshItemExists: '✅'
    `);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      12.006s | 🗂️ scan(entries.bySession, namespacePolicies.bySession) session=* -> [["sess1","collection-expiration","collection.item"]]
      12.011s | 📖 scope-state entries+namespacePolicies scope=["sess1","collection-expiration","collection.item"] -> keys=3 exists=yes valid=yes
      12.011s | 📖 scope-state entries+namespacePolicies scope=["sess1","collection-expiration","collection.item"] -> keys=3 exists=yes valid=yes
      12.014s | 🗑️ tx(entries, namespacePolicies).delete scope=["sess1","collection-expiration","collection.item"] keys=["\\"expired-user", "\\"expired-user-2"]
      12.017s | ✍️ tx(entries, namespacePolicies).persistScopeState scope=["sess1","collection-expiration","collection.item"] keys=1
      ""
    `);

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
              - key: ['["sess1","collection-expiration","ci"]', '"fresh-user']
                value: 'JSON object | 0.3 kb'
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
              - key: ['sess1', 'collection-expiration', 'ci']
                value: 'JSON object | 0.0 kb'
        version: 1
      `);

    expect(
      await readCollectionEntryRow({
        mockAdapter,
        payload: 'fresh-user',
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689600000

      d:
        value: { id: 'fresh-user', name: 'Fresh User' }

      i: '["sess1","collection-expiration","ci"]'
      p: 'fresh-user'
      z: 85
    `);
  });

  test('startup cleanup enforces maxItems against preloaded persisted entries', async () => {
    const storeName = 'collection-startup-max-items';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const olderKeptItem = { value: { id: 'b', name: 'Older cached' } };
    const newestKeptItem = { value: { id: 'c', name: 'Newest cached' } };

    // Seed an over-limit cache so the startup maintenance pass has to trim it.
    collectionScope.collection.seedItem('a', {
      value: { id: 'a', name: 'Oldest cached' },
    });
    await advanceTime(100);
    collectionScope.collection.seedItem('b', olderKeptItem);
    await advanceTime(100);
    collectionScope.collection.seedItem('c', newestKeptItem);
    collectionScope.collection.setStaticPolicy({
      b: sumPersistedEntryBytes(
        getAsyncCollectionEntrySizeBytes('b', olderKeptItem),
        getAsyncCollectionEntrySizeBytes('c', newestKeptItem),
      ),
    });

    // Startup should only schedule the cleanup work.
    const startupOperationCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    createDocumentEnv({ storeName: 'trigger-doc', sessionKey });
    const startupOperationBreakdown =
      startupOperationCapture.finish().timelineString;

    expect(startupOperationBreakdown).toMatchInlineSnapshot(`"empty"`);

    // Once the startup pass runs, it should evict only the oldest persisted item.
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect(
      (await collectionScope.collection.listStoredPayloads()).sort(),
    ).toMatchInlineSnapshot(`['b', 'c']`);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      12.006s | 🗂️ scan(entries.bySession, namespacePolicies.bySession) session=* -> [["sess1","collection-startup-max-items","collection.item"]]
      12.011s | 📖 scope-state entries+namespacePolicies scope=["sess1","collection-startup-max-items","collection.item"] -> keys=3 exists=yes valid=yes
      12.013s | 🗑️ tx(entries, namespacePolicies).delete scope=["sess1","collection-startup-max-items","collection.item"] keys=["\\"a"]
      12.018s | ✍️ tx(entries, namespacePolicies).persistScopeState scope=["sess1","collection-startup-max-items","collection.item"] keys=2 static-policy
      ""
    `);
    expect(
      await readCollectionNamespacePolicyRow({
        mockAdapter,
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      p: { b: 139 }
      s: 'sess1'
    `);
  });

  test('cold startup enforces the default collection maxItems policy before the store mounts', async () => {
    const storeName = 'collection-cold-default-max-items';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const defaultMaxBytes = getDefaultMaxBytesForScope(
      'async',
      'collection.item',
    );
    const largeNameSuffix = 'x'.repeat(8_192);
    const getPayload = (index: number) =>
      `user-${String(index).padStart(4, '0')}`;
    const getItem = (index: number) => ({
      value: {
        id: getPayload(index),
        name: `${largeNameSuffix}-${getPayload(index)}`,
      },
    });
    const entrySizeBytes = getAsyncCollectionEntrySizeBytes(
      getPayload(0),
      getItem(0),
    );
    const keptEntryCount = Math.floor(defaultMaxBytes / entrySizeBytes);
    const totalEntries = keptEntryCount + 1;

    for (let index = 0; index < totalEntries; index++) {
      collectionScope.collection.seedItem(getPayload(index), getItem(index), {
        timestamp: Date.now() + index,
      });
    }

    createDocumentEnv({ storeName: 'trigger-doc', sessionKey });
    await waitForScheduledCleanup();

    const storedPayloads =
      await collectionScope.collection.listStoredPayloads();

    expect(storedPayloads).toHaveLength(keptEntryCount);
    expect(storedPayloads).not.toContain(getPayload(0));
    expect(storedPayloads).toContain(getPayload(totalEntries - 1));
  });

  test('startup cleanup combines expiration and maxItems trimming in one sweep', async () => {
    const expiredTimestamp = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const storeName = 'collection-startup-expiration-max-items';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const newerKeptItem = { value: { id: 'c', name: 'Newer cached' } };
    const newestKeptItem = { value: { id: 'd', name: 'Newest cached' } };

    collectionScope.collection.seedItem(
      'a',
      { value: { id: 'a', name: 'Expired oldest' } },
      { timestamp: expiredTimestamp },
    );
    await advanceTime(100);
    collectionScope.collection.seedItem('b', {
      value: { id: 'b', name: 'Older cached' },
    });
    await advanceTime(100);
    collectionScope.collection.seedItem('c', newerKeptItem);
    await advanceTime(100);
    collectionScope.collection.seedItem('d', newestKeptItem);
    collectionScope.collection.setStaticPolicy({
      b: sumPersistedEntryBytes(
        getAsyncCollectionEntrySizeBytes('c', newerKeptItem),
        getAsyncCollectionEntrySizeBytes('d', newestKeptItem),
      ),
    });

    const startupOperationCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    createDocumentEnv({ storeName: 'trigger-doc', sessionKey });
    const startupOperationBreakdown =
      startupOperationCapture.finish().timelineString;

    expect(startupOperationBreakdown).toMatchInlineSnapshot(`"empty"`);

    const cleanupCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await waitForScheduledCleanup();
    const operationsBreakdown = cleanupCapture.finish().timelineString;

    expect(
      (await collectionScope.collection.listStoredPayloads()).sort(),
    ).toMatchInlineSnapshot(`['c', 'd']`);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      12.007s | 🗂️ scan(entries.bySession, namespacePolicies.bySession) session=* -> [["sess1","collection-startup-expiration-max-items","collection.item"]]
      12.013s | 📖 scope-state entries+namespacePolicies scope=["sess1","collection-startup-expiration-max-items","collection.item"] -> keys=4 exists=yes valid=yes
      12.016s | 🗑️ tx(entries, namespacePolicies).delete scope=["sess1","collection-startup-expiration-max-items","collection.item"] keys=["\\"a", "\\"b"]
      12.021s | ✍️ tx(entries, namespacePolicies).persistScopeState scope=["sess1","collection-startup-expiration-max-items","collection.item"] keys=2 static-policy
      ""
    `);
  });

  test('maxItems cleanup snapshots the full manifest history when one flush deletes multiple items', async () => {
    const storeName = 'col-max-items-metadata';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('a', {
      value: { id: 'a', name: 'Oldest cached' },
    });
    await advanceTime(100);
    collectionScope.collection.seedItem('b', {
      value: { id: 'b', name: 'Older cached' },
    });
    await advanceTime(100);
    collectionScope.collection.seedItem('c', {
      value: { id: 'c', name: 'Newer cached' },
    });
    const olderKeptItem = { value: { id: 'b', name: 'Older cached' } };
    const newerKeptItem = { value: { id: 'c', name: 'Newer cached' } };
    const freshItem = { value: { id: 'd', name: 'Fresh' } };

    // Startup should only queue the background scan.
    const startupOperationCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const env = createCollectionEnv({
      storeName,
      sessionKey,
      maxBytes: Math.max(
        sumPersistedEntryBytes(
          getAsyncCollectionEntrySizeBytes('b', olderKeptItem),
          getAsyncCollectionEntrySizeBytes('c', newerKeptItem),
        ),
        sumPersistedEntryBytes(
          getAsyncCollectionEntrySizeBytes('c', newerKeptItem),
          getAsyncCollectionEntrySizeBytes('d', freshItem),
        ),
      ),
    });
    const startupOperationBreakdown =
      startupOperationCapture.finish().timelineString;

    expect(startupOperationBreakdown).toMatchInlineSnapshot(`"empty"`);

    // Drain the startup-scheduled cleanup before capturing the maxItems flush.
    await settleStartupBackgroundScan(mockAdapter);
    let payloadsAfterStartup = (
      await collectionScope.collection.listStoredPayloads()
    ).sort();

    // IndexedDB cleanup can finish a little later than the generic startup helper
    // because fake-indexeddb work drains through queued tasks instead of OPFS file ops.
    for (
      let attempt = 0;
      JSON.stringify(payloadsAfterStartup) !== JSON.stringify(['b', 'c']) &&
      attempt < 10;
      attempt++
    ) {
      await settleIndexedDbStorageCapture(mockAdapter);
      payloadsAfterStartup = (
        await collectionScope.collection.listStoredPayloads()
      ).sort();
    }

    // Startup cleanup should already have enforced maxItems before the later write.
    expect(payloadsAfterStartup).toMatchInlineSnapshot(`['b', 'c']`);

    // Adding a fourth item should now capture one write plus a one-item cleanup sequence.
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    env.apiStore.addItemToState('d', { value: { id: 'd', name: 'Fresh' } });
    await advanceTime(1100);
    await settleIndexedDbStorageCapture(mockAdapter);
    const operationsBreakdown = readCapture.finish().timelineString;

    expect(
      (await collectionScope.collection.listStoredPayloads()).sort(),
    ).toMatchInlineSnapshot(`['c', 'd']`);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      1s | 🔎 entries.byScopeLastAccessAt scope=["sess1","col-max-items-metadata","collection.item"] order=lru-desc -> ["\\"c", "\\"b"]
      1.04s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-max-items-metadata","collection.item"] put=["\\"d"] delete=["\\"b"] touch=[] static-policy
      ""
    `);
  });

  test('maxItems-triggered flush also prunes expired persisted items', async () => {
    const expiredTimestamp = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const storeName = 'col-expired-during-max-items';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const freshCachedItem = { value: { id: 'c', name: 'Fresh cached' } };
    const freshLiveItem = { value: { id: 'd', name: 'Fresh' } };
    const env = createCollectionEnv({
      storeName,
      sessionKey,
      maxBytes: sumPersistedEntryBytes(
        getAsyncCollectionEntrySizeBytes('c', freshCachedItem),
        getAsyncCollectionEntrySizeBytes('d', freshLiveItem),
      ),
    });

    // Drain startup cleanup first so the later expiration removal is attributable to the maxItems path.
    await settleStartupBackgroundScan(mockAdapter);

    collectionScope.collection.seedItem(
      'a',
      { value: { id: 'a', name: 'Expired oldest' } },
      { timestamp: expiredTimestamp },
    );
    await advanceTime(100);
    collectionScope.collection.seedItem(
      'b',
      { value: { id: 'b', name: 'Expired newer' } },
      { timestamp: expiredTimestamp },
    );
    await advanceTime(100);
    collectionScope.collection.seedItem('c', freshCachedItem);

    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    env.apiStore.addItemToState('d', { value: { id: 'd', name: 'Fresh' } });
    await advanceTime(1100);
    await settleIndexedDbStorageCapture(mockAdapter);
    const operationsBreakdown = readCapture.finish().timelineString;

    expect(
      (await collectionScope.collection.listStoredPayloads()).sort(),
    ).toMatchInlineSnapshot(`['c', 'd']`);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      1s | 🔎 entries.byScopeLastAccessAt scope=["sess1","col-expired-during-max-items","collection.item"] order=lru-desc -> ["\\"c", "\\"b", "\\"a"]
      1.04s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-expired-during-max-items","collection.item"] put=["\\"d"] delete=["\\"b", "\\"a"] touch=[] static-policy
      ""
    `);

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
              - key: ['["sess1","col-expired-during-max-items","ci"]', '"c']
                value: 'JSON object | 0.3 kb'
              - key: ['["sess1","col-expired-during-max-items","ci"]', '"d']
                value: 'JSON object | 0.3 kb'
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
              - key: ['sess1', 'col-expired-during-max-items', 'ci']
                value: 'JSON object | 0.1 kb'
        version: 1
      `);
  });

  test('real indexeddb commits store metadata-inclusive sizeBytes', async () => {
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const scope = {
      sessionKey: 'sess1',
      storeName: 'collection-real-z-bytes',
      kind: 'collection.item',
    } as const;
    const namespace = mockAdapter.adapter.openNamespace<
      { value: string },
      { p?: string; tag?: string }
    >(scope);
    const firstValue = { value: 'first' };
    const secondValue = { value: 'second' };

    // Cover both production call shapes: payload-only size from the higher
    // namespace helper, and a direct commit with no caller-provided size.
    await resolveAfterIndexedDbStorage(
      namespace.commit({
        upserts: [
          {
            key: 'a',
            metadata: { p: 'a' },
            sizeBytes: JSON.stringify(firstValue).length,
            value: firstValue,
            version: 1,
          },
          {
            key: 'b',
            metadata: { tag: 'second' },
            value: secondValue,
            version: 1,
          },
        ],
      }),
      mockAdapter,
    );

    const metadataEntries = await resolveAfterIndexedDbStorage(
      namespace.listMetadata({ order: 'key' }),
      mockAdapter,
    );
    expect(metadataEntries).toHaveLength(2);

    const [firstEntry, secondEntry] = metadataEntries;
    if (firstEntry === undefined || secondEntry === undefined) {
      throw new Error('Expected IndexedDB metadata entries to be available.');
    }

    expect(firstEntry.sizeBytes).toBe(
      estimateManagedAsyncStorageEntrySizeBytes(
        JSON.stringify(firstValue),
        firstEntry.lastAccessAt,
        1,
        { p: 'a' },
      ),
    );
    expect(secondEntry.sizeBytes).toBe(
      estimateManagedAsyncStorageEntrySizeBytes(
        JSON.stringify(secondValue),
        secondEntry.lastAccessAt,
        1,
        { tag: 'second' },
      ),
    );
  });

  test('repeated overflowing collection updates evict inline without scheduling background maintenance', async () => {
    const storeName = 'col-inline-overflow-cleanup';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('a', {
      value: { id: 'a', name: 'Oldest cached' },
    });
    await advanceTime(100);
    collectionScope.collection.seedItem('b', {
      value: { id: 'b', name: 'Newer cached' },
    });

    const env = createCollectionEnv({
      storeName,
      sessionKey,
      maxBytes: Math.max(
        sumPersistedEntryBytes(
          getAsyncCollectionEntrySizeBytes('a', {
            value: { id: 'a', name: 'Oldest cached' },
          }),
          getAsyncCollectionEntrySizeBytes('b', {
            value: { id: 'b', name: 'Newer cached' },
          }),
        ),
        sumPersistedEntryBytes(
          getAsyncCollectionEntrySizeBytes('c', {
            value: { id: 'c', name: 'Third' },
          }),
          getAsyncCollectionEntrySizeBytes('d', {
            value: { id: 'd', name: 'Fourth' },
          }),
        ),
      ),
    });

    // Drain the startup maintenance so the capture only covers the repeated inline overflow path.
    await settleStartupBackgroundScan(mockAdapter);

    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);

    // The first overflow should evict the oldest cached item in the same debounced commit.
    env.apiStore.addItemToState('c', { value: { id: 'c', name: 'Third' } });
    await advanceTime(1100);

    // A later overflow should do the same thing again instead of relying on idle cleanup.
    env.apiStore.addItemToState('d', { value: { id: 'd', name: 'Fourth' } });
    await advanceTime(1100);
    // Drain every pending timer; if background maintenance were scheduled, it would show up here.
    await settleIndexedDbStorageCapture(mockAdapter);
    const operationsBreakdown = readCapture.finish().timelineString;

    expect(
      (await collectionScope.collection.listStoredPayloads()).sort(),
    ).toMatchInlineSnapshot(`['c', 'd']`);
    expect(operationsBreakdown).toMatchInlineSnapshot(`
      ""
      1s | 🔎 entries.byScopeLastAccessAt scope=["sess1","col-inline-overflow-cleanup","collection.item"] order=lru-desc -> ["\\"b", "\\"a"]
      1.04s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-inline-overflow-cleanup","collection.item"] put=["\\"c"] delete=["\\"a"] touch=[] static-policy
      2.1s | 🔎 entries.byScopeLastAccessAt scope=["sess1","col-inline-overflow-cleanup","collection.item"] order=lru-desc -> ["\\"c", "\\"b"]
      2.14s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-inline-overflow-cleanup","collection.item"] put=["\\"d"] delete=["\\"b"] touch=[] static-policy
      ""
    `);
  });

  test('preloadItemFromStorage hydrates the cached collection item once and keeps later preloads and direct reads in memory', async () => {
    const storeName = 'col-direct-get-item-state';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });
    collectionScope.collection.seedItem('2', {
      value: { id: '2', name: 'Another cached user' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });

    // Drain the startup scan so the capture only measures explicit preload behavior.
    await settleStartupBackgroundScan(mockAdapter);

    // Preload should materialize the cached item into store state through the async path.
    const preloadCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const preloadPromise = env.apiStore.preloadItemFromStorage('1');
    expect(await resolveAfterIndexedDbStorage(preloadPromise, mockAdapter))
      .toMatchInlineSnapshot(`
        - { payload: '1', preloaded: '✅' }
      `);
    const preloadPromise2 = env.apiStore.preloadItemFromStorage('2');
    expect(
      await resolveAfterIndexedDbStorage(preloadPromise2, mockAdapter),
    ).toMatchInlineSnapshot(`- { payload: '2', preloaded: '✅' }`);

    expect(preloadCapture.finish().timelineString).toMatchInlineSnapshot(`
      ""
      1ms | 📖 entries.getMany scope=["sess1","col-direct-get-item-state","collection.item"] keys=["\\"1"] -> ["\\"1"]
      3ms | 📖 entries.getMany scope=["sess1","col-direct-get-item-state","collection.item"] keys=["\\"2"] -> ["\\"2"]
      ""
    `);

    // Once preloaded, repeated explicit preload calls should reuse in-memory state without new storage work.
    const repeatedPreloadCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    expect(
      await resolveAfterIndexedDbStorage(
        env.apiStore.preloadItemFromStorage('1'),
        mockAdapter,
      ),
    ).toMatchInlineSnapshot(`
      - { payload: '1', preloaded: '✅' }
    `);
    await advanceTime(100);
    expect(
      await resolveAfterIndexedDbStorage(
        env.apiStore.preloadItemFromStorage('1'),
        mockAdapter,
      ),
    ).toMatchInlineSnapshot(`
      - { payload: '1', preloaded: '✅' }
    `);
    await advanceTime(100);
    expect(
      await resolveAfterIndexedDbStorage(
        env.apiStore.preloadItemFromStorage('1'),
        mockAdapter,
      ),
    ).toMatchInlineSnapshot(`
      - { payload: '1', preloaded: '✅' }
    `);
    expect(
      repeatedPreloadCapture.finish().timelineString,
    ).toMatchInlineSnapshot(`"empty"`);

    // Repeated direct reads should also reuse in-memory state without new storage work.
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Cached user' }`,
    );
    await advanceTime(100);
    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Cached user' }`,
    );
    await advanceTime(100);
    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Cached user' }`,
    );
    await settleIndexedDbStorage();
    const operationsBreakdown = readCapture.finish().timelineString;

    expect(operationsBreakdown).toMatchInlineSnapshot(`"empty"`);
  });

  test('updating a hydrated collection item writes the mutation without rereading cached entries', async () => {
    const storeName = 'col-mutation-flow';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });

    // Hydrate the cached item through a normal mounted hook first.
    await settleStartupBackgroundScan(mockAdapter);
    const hydratedHook = renderHook(() =>
      env.apiStore.useItem('1', { disableRefetchOnMount: true }),
    );
    await flushInvalidationPersistence(0);

    // Mutating the already-hydrated item should only need writes.
    const mutationCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    act(() => {
      env.apiStore.updateItemState('1', (draft) => {
        draft.value.name = 'Edited user';
      });
    });
    await flushInvalidationPersistence();
    hydratedHook.unmount();
    const mutationOperations = mutationCapture.finish().timelineString;
    env.apiStore.dispose();
    await settleIndexedDbStorage();

    // The recreated row should reflect the delayed retry save, not the older
    // hydrated timestamp from before the external delete.
    expect(
      await readCollectionEntryRow({
        mockAdapter,
        payload: '1',
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689600000

      d:
        value: { id: '1', name: 'Edited user' }

      i: '["sess1","col-mutation-flow","ci"]'
      p: '1'
      z: 68
    `);
    expect(mutationOperations).toMatchInlineSnapshot(`
      ""
      1.045s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-mutation-flow","collection.item"] put=["\\"1"] delete=[] touch=[] static-policy
      ""
    `);
  });

  test('later collection saves skip listing the stored entries until one of them can have expired', async () => {
    const storeName = 'col-save-listing';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    // A previous visit cached two users; only user 1 is used in this visit
    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user 1' },
    });
    collectionScope.collection.seedItem('2', {
      value: { id: '2', name: 'Cached user 2' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });
    await settleStartupBackgroundScan(mockAdapter);
    const hydratedHook = renderHook(() =>
      env.apiStore.useItem('1', { disableRefetchOnMount: true }),
    );
    await flushInvalidationPersistence(0);

    // The first save listed the stored entries, which reads every one of them
    // in IndexedDB. With their sizes known, within the byte budget and none
    // close to the max age, a later save only writes the edited user
    const editCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    act(() => {
      env.apiStore.updateItemState('1', (draft) => {
        draft.value.name = 'Edited user 1';
      });
    });
    await flushInvalidationPersistence();
    expect(stripTimelineDurations(editCapture.finish().timelineString))
      .toMatchInlineSnapshot(`
      ""
      | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-save-listing","collection.item"] put=["\\"1"] delete=[] touch=[] static-policy
      ""
    `);

    // 15 days later, the unused user 2 is past the max age: the save lists
    // the stored entries again and expires it
    vi.setSystemTime(Date.now() + 15 * 24 * 60 * 60 * 1000);
    const expiryCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    act(() => {
      env.apiStore.updateItemState('1', (draft) => {
        draft.value.name = 'Edited user 1 again';
      });
    });
    await flushInvalidationPersistence();
    expect(stripTimelineDurations(expiryCapture.finish().timelineString))
      .toMatchInlineSnapshot(`
        ""
        | 🔎 entries.byScopeLastAccessAt scope=["sess1","col-save-listing","collection.item"] order=lru-desc -> ["\\"2", "\\"1"]
        | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-save-listing","collection.item"] put=["\\"1"] delete=["\\"2"] touch=[] static-policy
        ""
      `);

    hydratedHook.unmount();
    env.apiStore.dispose();
    await settleIndexedDbStorage();
  });

  test('updating a hydrated collection item recreates a persisted row deleted after hydration without rereading cached entries', async () => {
    const storeName = 'col-mutation-retry-after-delete';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });

    // Hydrate the cached item first so the later write can reuse the in-memory row state.
    await settleStartupBackgroundScan(mockAdapter);
    const hydratedHook = renderHook(() =>
      env.apiStore.useItem('1', { disableRefetchOnMount: true }),
    );
    await flushInvalidationPersistence(0);

    // Simulate another tab deleting the persisted row while this tab still holds hydrated state.
    const mutationCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    await resolveAfterIndexedDbStorage(
      deleteCollectionEntryRow({
        mockAdapter,
        payload: '1',
        sessionKey,
        storeName,
      }),
      mockAdapter,
    );

    // The next mutation should recreate the persisted row through the retry path, not reread storage.
    act(() => {
      env.apiStore.updateItemState('1', (draft) => {
        draft.value.name = 'Edited after delete';
      });
    });
    await flushInvalidationPersistence();
    hydratedHook.unmount();
    const mutationOperations = mutationCapture.finish().timelineString;
    env.apiStore.dispose();
    await settleIndexedDbStorage();

    // The retry must recreate the row after the racing delete, with the final
    // mutation data and the timestamp from the completed retry write.
    expect(
      await readCollectionEntryRow({
        mockAdapter,
        payload: '1',
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689617006

      d:
        value: { id: '1', name: 'Edited after delete' }

      i: '["sess1","col-mutation-retry-after-delete","ci"]'
      p: '1'
      z: 76
    `);
    expect(mutationOperations).toMatchInlineSnapshot(`
      ""
      1.045s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-mutation-retry-after-delete","collection.item"] put=["\\"1"] delete=[] touch=[] static-policy
      ""
    `);
  });

  test('updating a hydrated collection item recreates a persisted row deleted during the write race without rereading cached entries', async () => {
    const storeName = 'col-mutation-retry-during-write';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });

    // Hydrate the cached item first so the later write can reuse the in-memory row state.
    await settleStartupBackgroundScan(mockAdapter);
    const hydratedHook = renderHook(() =>
      env.apiStore.useItem('1', { disableRefetchOnMount: true }),
    );
    await flushInvalidationPersistence(0);

    // Start a normal mutation, then let another tab remove the row directly
    // from IndexedDB after the write has started but before it fully settles.
    const mutationCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    act(() => {
      env.apiStore.updateItemState('1', (draft) => {
        draft.value.name = 'Edited during write';
      });
    });
    await advanceTime(500);
    await resolveAfterIndexedDbStorage(
      deleteCollectionEntryRow({
        mockAdapter,
        payload: '1',
        sessionKey,
        storeName,
      }),
      mockAdapter,
    );
    await advanceTime(545);
    await flushInvalidationPersistence(0);
    await settleIndexedDbStorageCapture(mockAdapter);
    let recreatedEntry: Awaited<ReturnType<typeof readCollectionEntryRow>> =
      null;

    for (let attempt = 0; recreatedEntry === null && attempt < 10; attempt++) {
      await settleIndexedDbStorageCapture(mockAdapter);
      recreatedEntry = await readCollectionEntryRow({
        mockAdapter,
        payload: '1',
        sessionKey,
        storeName,
      });
    }
    hydratedHook.unmount();
    const mutationOperations = mutationCapture.finish().timelineString;
    env.apiStore.dispose();
    await settleIndexedDbStorage();

    expect(
      await readCollectionEntryRow({
        mockAdapter,
        payload: '1',
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689617006

      d:
        value: { id: '1', name: 'Edited during write' }

      i: '["sess1","col-mutation-retry-during-write","ci"]'
      p: '1'
      z: 76
    `);
    expect(mutationOperations).toMatchInlineSnapshot(`
      ""
      1.045s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-mutation-retry-during-write","collection.item"] put=["\\"1"] delete=[] touch=[] static-policy
      ""
    `);
  }, 5000);

  test('deleteItemState removes the persisted collection entry through the namespace manifest only', async () => {
    const storeName = 'col-delete-flow';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const deletedItemStorageKey =
      collectionScope.collection.itemStorageKey('1');

    const env = createCollectionEnv({ storeName, sessionKey });

    env.apiStore.addItemToState('1', { value: { id: '1', name: 'Alice' } });
    env.apiStore.addItemToState('2', { value: { id: '2', name: 'Bob' } });
    await advanceTime(1100);
    await settleIndexedDbStorage();

    // The delete capture should only include the debounced storage cleanup path.
    const deleteCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    env.apiStore.deleteItemState('1');
    await advanceTime(1100);
    await settleIndexedDbStorage();
    const deleteOperations = deleteCapture.finish().timelineString;

    expect(await mockAdapter.has(deletedItemStorageKey)).toBe(false);
    expect(
      (await collectionScope.collection.listStoredPayloads()).sort(),
    ).toMatchInlineSnapshot(`['2']`);
    expect(deleteOperations).toMatchInlineSnapshot(`
      ""
      1.04s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-delete-flow","collection.item"] put=[] delete=["\\"1"] touch=[] static-policy
      ""
    `);
  });

  test('useItem invalidation snapshots the full persistence timeline through the refetch save', async () => {
    const storeName = 'col-invalidation-flow';
    const sessionKey = 'sess-invalidation-flow';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({
      storeName,
      sessionKey,
      // Keep startup hydration aligned with the persisted value so the later
      // Fresh user state is produced only by the explicit invalidation below.
      serverData: { '1': { id: '1', name: 'Cached user' } },
    });

    await settleStartupBackgroundScan(mockAdapter);
    await resolveAfterIndexedDbStorage(
      env.apiStore.preloadItemFromStorage('1'),
      mockAdapter,
    );
    const mountedHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await settleIndexedDbStorage();

    const refetchCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    act(() => {
      // Change the server inside the captured phase so the snapshot covers the
      // invalidation refetch save, not an automatic hydration refetch.
      env.serverTable.setItem('1', { id: '1', name: 'Fresh user' });
      env.apiStore.invalidateItem('1', 'highPriority');
    });
    await flushInvalidationPersistence();
    await waitForIndexedDbCondition(() => {
      const data = env.apiStore.getItemState('1')?.data;
      return data != null && data.value.name === 'Fresh user';
    });
    mountedHook.unmount();
    const refetchOperations = refetchCapture.finish().timelineString;

    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Fresh user' }`,
    );
    expect(
      await readCollectionEntryRow({
        key: collectionScope.collection.itemKey('1'),
        mockAdapter,
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689600000

      d:
        value: { id: '1', name: 'Fresh user' }

      i: '["sess-invalidation-flow","col-invalidation-flow","ci"]'
      p: '1'
      z: 67
    `);
    expect(refetchOperations).toMatchInlineSnapshot(`
      ""
      1.855s | ✍️ tx(entries, namespacePolicies).commit scope=["sess-invalidation-flow","col-invalidation-flow","collection.item"] put=["\\"1"] delete=[] touch=[] static-policy
      ""
    `);
  });

  test('collection invalidation preserves an offline marker added by another tab before the manifest update', async () => {
    const storeName = 'col-offline-marker-flow';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const storageKey = collectionScope.collection.itemStorageKey('1');

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({
      storeName,
      sessionKey,
      // Startup hydration should be a no-op write-wise; the Fresh user payload
      // is introduced only during the marker-preservation invalidation.
      serverData: { '1': { id: '1', name: 'Cached user' } },
    });

    await settleStartupBackgroundScan(mockAdapter);
    await resolveAfterIndexedDbStorage(
      env.apiStore.preloadItemFromStorage('1'),
      mockAdapter,
    );
    const mountedHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await settleIndexedDbStorage();

    setProtectedKeysSnapshot(sessionKey, [storageKey]);

    act(() => {
      // The explicit high-priority invalidation should preserve the marker that
      // another tab wrote after this tab hydrated the item.
      env.serverTable.setItem('1', { id: '1', name: 'Fresh user' });
      env.apiStore.invalidateItem('1', 'highPriority');
    });
    await advanceTime(3200);
    await settleIndexedDbStorage();
    mountedHook.unmount();

    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Fresh user' }`,
    );
    expect(
      await readCollectionEntryRow({
        key: collectionScope.collection.itemKey('1'),
        mockAdapter,
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689600000

      d:
        value: { id: '1', name: 'Fresh user' }

      i: '["sess1","col-offline-marker-flow","ci"]'
      o: 1
      p: '1'
      z: 76
    `);
  });

  test('repeated invalidations within the debounce window coalesce collection persistence writes', async () => {
    const storeName = 'col-coalesced-invalidations';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({
      storeName,
      sessionKey,
      // Start with the cached value so the first Fresh user update belongs to
      // the first explicit invalidation, not to startup revalidation.
      serverData: { '1': { id: '1', name: 'Cached user' } },
    });

    await settleStartupBackgroundScan(mockAdapter);
    await resolveAfterIndexedDbStorage(
      env.apiStore.preloadItemFromStorage('1'),
      mockAdapter,
    );
    const mountedHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await settleIndexedDbStorage();

    const firstRefetchCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    act(() => {
      // This refetch updates in-memory state but stays inside the debounce
      // window, so no persistence write should be captured yet.
      env.serverTable.setItem('1', { id: '1', name: 'Fresh user 1' });
      env.apiStore.invalidateItem('1', 'highPriority');
    });
    await advanceTime(1100);
    const firstRefetchOperations = firstRefetchCapture.finish().timelineString;

    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Fresh user 1' }`,
    );
    expect(firstRefetchOperations).toMatchInlineSnapshot(`"empty"`);

    const secondRefetchCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    act(() => {
      // The second invalidation replaces the pending debounced save, so only
      // the final Fresh user 2 payload should reach IndexedDB.
      env.serverTable.setItem('1', { id: '1', name: 'Fresh user 2' });
      env.apiStore.invalidateItem('1', 'highPriority');
    });
    await advanceTime(1900);
    await settleIndexedDbStorage();
    await waitForIndexedDbCondition(() => {
      const data = env.apiStore.getItemState('1')?.data;
      return data != null && data.value.name === 'Fresh user 2';
    });
    mountedHook.unmount();
    const secondRefetchOperations =
      secondRefetchCapture.finish().timelineString;

    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Fresh user 2' }`,
    );
    expect(
      await readCollectionEntryRow({
        key: collectionScope.collection.itemKey('1'),
        mockAdapter,
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689600000

      d:
        value: { id: '1', name: 'Fresh user 2' }

      i: '["sess1","col-coalesced-invalidations","ci"]'
      p: '1'
      z: 69
    `);
    expect(secondRefetchOperations).toMatchInlineSnapshot(`
      ""
      1.85s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-coalesced-invalidations","collection.item"] put=["\\"1"] delete=[] touch=[] static-policy
      ""
    `);
  });

  test('hook remount skips the touch write when the cached collection item is still in the current recency bucket', async () => {
    const storeName = 'col-remount-flow';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });

    await settleStartupBackgroundScan(mockAdapter);

    const firstMountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const firstHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await letMountRequestItsStorageReads();
    // Advance only through IndexedDB read latency. A broader persistence flush
    // would also capture the later startup revalidation maintenance.
    await advanceTime(20);
    await settleIndexedDbStorageWithoutTimers(mockAdapter);
    const firstMountOperations = firstMountCapture.finish().timelineString;
    firstHook.unmount();

    const remountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const secondHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await letMountRequestItsStorageReads();
    // The remount should reuse the already hydrated item from memory, so the
    // same narrow settle should capture no IndexedDB operations.
    await advanceTime(20);
    await settleIndexedDbStorageWithoutTimers(mockAdapter);
    const remountOperations = remountCapture.finish().timelineString;

    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Cached user' }`,
    );
    expect(firstMountOperations).toMatchInlineSnapshot(`
      ""
      1ms | 📖 entries.getMany scope=["sess1","col-remount-flow","collection.item"] keys=["\\"1"] -> ["\\"1"]
      ""
    `);
    expect(remountOperations).toMatchInlineSnapshot(`"empty"`);
    secondHook.unmount();
  });

  test('collection hydration does not skip the touch write once the cached item falls outside the current recency bucket', async () => {
    const storeName = 'col-remount-stale-touch';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem(
      '1',
      { value: { id: '1', name: 'Cached user' } },
      { timestamp: Date.now() - 7 * 60 * 60 * 1000 },
    );

    const env = createCollectionEnv({ storeName, sessionKey });

    await settleStartupBackgroundScan(mockAdapter);

    const firstMountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const firstHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await letMountRequestItsStorageReads();
    // This item is old enough to need a recency touch, but the test still stops
    // before the later stale-while-revalidate persistence window.
    await advanceTime(250);
    await settleIndexedDbStorageWithoutTimers(mockAdapter);
    const firstMountOperations = firstMountCapture.finish().timelineString;
    firstHook.unmount();

    const remountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const secondHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    // No timer advance is needed on remount because the item should already be
    // materialized in store state.
    await settleIndexedDbStorageWithoutTimers(mockAdapter);
    const remountOperations = remountCapture.finish().timelineString;

    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Cached user' }`,
    );
    expect(firstMountOperations).toMatchInlineSnapshot(`
      ""
      1ms | 📖 entries.getMany scope=["sess1","col-remount-stale-touch","collection.item"] keys=["\\"1"] -> ["\\"1"]
      47ms | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-remount-stale-touch","collection.item"] put=[] delete=[] touch=["\\"1"]
      ""
    `);
    expect(remountOperations).toMatchInlineSnapshot(`"empty"`);
    secondHook.unmount();
  });

  test('collection hook cache miss writes the fetched item once and remount stays fully in memory', async () => {
    const storeName = 'col-remount-no-cache';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    const env = createCollectionEnv({
      storeName,
      sessionKey,
      serverData: { '1': { id: '1', name: 'Fetched user' } },
    });

    await settleStartupBackgroundScan(mockAdapter);

    const firstMountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const firstHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await letMountRequestItsStorageReads();
    await advanceTime(4300);
    await settleIndexedDbStorage();
    await waitForIndexedDbCondition(() => {
      const data = env.apiStore.getItemState('1')?.data;
      return data != null && data.value.name === 'Fetched user';
    });
    const firstMountOperations = firstMountCapture.finish().timelineString;
    firstHook.unmount();

    const remountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const secondHook = renderHook(() =>
      env.apiStore.useItem('1', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await flushInvalidationPersistence(0);
    const remountOperations = remountCapture.finish().timelineString;

    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(`
      value: { id: '1', name: 'Fetched user' }
    `);
    expect(
      await readCollectionEntryRow({
        key: collectionScope.collection.itemKey('1'),
        mockAdapter,
        sessionKey,
        storeName,
      }),
    ).toMatchInlineSnapshot(`
      a: 1735689613859

      d:
        value: { id: '1', name: 'Fetched user' }

      i: '["sess1","col-remount-no-cache","ci"]'
      p: '1'
      z: 69
    `);
    expect(firstMountOperations).toMatchInlineSnapshot(`
      ""
      1ms | 📖 entries.getMany scope=["sess1","col-remount-no-cache","collection.item"] keys=["\\"1"] -> []
      1.811s | 🔎 entries.byScopeLastAccessAt scope=["sess1","col-remount-no-cache","collection.item"] order=lru-desc -> []
      1.851s | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-remount-no-cache","collection.item"] put=["\\"1"] delete=[] touch=[] static-policy
      ""
    `);
    expect(remountOperations).toMatchInlineSnapshot(`"empty"`);
    secondHook.unmount();
  });

  test('useMultipleItems remount reuses hydrated collection items without touching localStorage again', async () => {
    const storeName = 'col-multi-remount-flow';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore({});
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user 1' },
    });
    collectionScope.collection.seedItem('2', {
      value: { id: '2', name: 'Cached user 2' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });

    await settleStartupBackgroundScan(mockAdapter);

    const firstMountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const firstHook = renderHook(() =>
      env.apiStore.useMultipleItems([{ payload: '1' }, { payload: '2' }], {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await letMountRequestItsStorageReads();
    // Let the batched IndexedDB read finish without running the delayed
    // background revalidation save.
    await advanceTime(20);
    await settleIndexedDbStorageWithoutTimers(mockAdapter);
    const firstMountOperations = firstMountCapture.finish().timelineString;
    firstHook.unmount();

    const remountCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const secondHook = renderHook(() =>
      env.apiStore.useMultipleItems([{ payload: '1' }, { payload: '2' }], {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await letMountRequestItsStorageReads();
    // The second mount should be memory-only after the first mount hydrated both
    // items.
    await advanceTime(20);
    await settleIndexedDbStorageWithoutTimers(mockAdapter);
    const remountOperations = remountCapture.finish().timelineString;

    expect(
      ['1', '2'].map(
        (payload) => env.apiStore.getItemState(payload)?.data?.value,
      ),
    ).toMatchInlineSnapshot(`
      - { id: '1', name: 'Cached user 1' }
      - { id: '2', name: 'Cached user 2' }
    `);
    expect(firstMountOperations).toMatchInlineSnapshot(`
      ""
      2ms | 📖 entries.getMany scope=["sess1","col-multi-remount-flow","collection.item"] keys=["\\"1", "\\"2"] -> ["\\"1", "\\"2"]
      ""
    `);
    expect(remountOperations).toMatchInlineSnapshot(`"empty"`);
    secondHook.unmount();
  });

  test('getItemState stays in memory after a hook has already hydrated the collection item', async () => {
    const storeName = 'col-get-item-state-flow';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore({});
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    collectionScope.collection.seedItem('1', {
      value: { id: '1', name: 'Cached user' },
    });

    const env = createCollectionEnv({ storeName, sessionKey });

    await settleStartupBackgroundScan(mockAdapter);
    const hook = renderHook(() =>
      env.apiStore.useItem('1', { disableRefetchOnMount: true }),
    );
    await settleIndexedDbStorage();
    hook.unmount();

    const getItemStateCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Cached user' }`,
    );
    expect(env.apiStore.getItemState('1')?.data).toMatchInlineSnapshot(
      `value: { id: '1', name: 'Cached user' }`,
    );
    const getItemStateOperations = getItemStateCapture.finish().timelineString;

    expect(getItemStateOperations).toMatchInlineSnapshot(`"empty"`);
  });

  test('collection preload reads only the requested item entry data', async () => {
    const storeName = 'collection-opfs-efficiency';
    const sessionKey = 'sess1';
    const hotPayload = '1';
    const coldPayload = '2';
    const mockAdapter = createIndexedDbPersistentStorageTestStore({
      initialState: {
        storeName,
        sessionKey,
        collection: [
          {
            payload: hotPayload,
            data: { value: { id: hotPayload, name: 'Hot' } },
          },
          {
            payload: coldPayload,
            data: { value: { id: coldPayload, name: 'Cold' } },
          },
        ],
      },
    });
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const hotKey = collectionScope.collection.itemStorageKey(hotPayload);
    const coldKey = collectionScope.collection.itemStorageKey(coldPayload);
    const env = createCollectionEnv({ storeName, sessionKey });

    await settleStartupBackgroundScan(mockAdapter);
    const readCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);

    const preloadPromise = env.apiStore.preloadItemFromStorage(hotPayload);
    await resolveAfterIndexedDbStorage(preloadPromise, mockAdapter);

    expect(readCapture.finish().timelineString).toMatchInlineSnapshot(`
      ""
      1ms | 📖 entries.getMany scope=["sess1","collection-opfs-efficiency","collection.item"] keys=["\\"1"] -> ["\\"1"]
      ""
    `);

    expect(mockAdapter.payloadGetRequests).toContain(hotKey);
    expect(mockAdapter.payloadGetRequests).not.toContain(coldKey);
  });

  test('useMultipleItems batches cold collection preloads through one namespace index read', async () => {
    const storeName = 'collection-opfs-batched-preload';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore({
      initialState: {
        storeName,
        sessionKey,
        collection: [
          { payload: '1', data: { value: { id: '1', name: 'One' } } },
          { payload: '2', data: { value: { id: '2', name: 'Two' } } },
        ],
      },
    });
    const env = createCollectionEnv({ storeName, sessionKey });

    await settleStartupBackgroundScan(mockAdapter);

    const preloadCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const hook = renderHook(() =>
      env.apiStore.useMultipleItems([{ payload: '1' }, { payload: '2' }], {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      }),
    );
    await letMountRequestItsStorageReads();
    // The assertion is about batched preload reads only. Stop after the read
    // latency so the snapshot does not include unrelated delayed maintenance.
    await advanceTime(20);
    await settleIndexedDbStorageWithoutTimers(mockAdapter);
    hook.unmount();

    const { timelineString } = preloadCapture.finish();
    expect(mockAdapter.payloadGetManyRequests).toMatchInlineSnapshot(`
      - - 'tsdf.sess1.collection-opfs-batched-preload.ci."1'
        - 'tsdf.sess1.collection-opfs-batched-preload.ci."2'
    `);
    expect(timelineString).toMatchInlineSnapshot(`
      ""
      2ms | 📖 entries.getMany scope=["sess1","collection-opfs-batched-preload","collection.item"] keys=["\\"1", "\\"2"] -> ["\\"1", "\\"2"]
      ""
    `);
  });

  test('protected snapshot reuse avoids rereading the async protected registry during eviction', async () => {
    const storeName = 'collection-opfs-protected-snapshot';
    const sessionKey = 'sess1';
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);
    const env = createCollectionEnv({ storeName, sessionKey, maxItems: 2 });

    await settleStartupBackgroundScan(mockAdapter);
    setProtectedKeysSnapshot(sessionKey, [
      collectionScope.collection.itemStorageKey('1'),
    ]);

    env.apiStore.addItemToState('1', { value: { id: '1', name: 'One' } });
    env.apiStore.addItemToState('2', { value: { id: '2', name: 'Two' } });
    await advanceTime(1100);
    await settleIndexedDbStorage();
    mockAdapter.clearInstrumentation();

    env.apiStore.addItemToState('3', { value: { id: '3', name: 'Three' } });
    await advanceTime(1100);
    await settleIndexedDbStorage();

    expect(mockAdapter.payloadGetRequests).toMatchInlineSnapshot(`[]`);
    expect(mockAdapter.listKeysRequests).toMatchInlineSnapshot(`[]`);
  });

  test('restoring many cached items writes them to the store in one update', async () => {
    const storeName = 'col-many-items-hydration';
    const sessionKey = 'sess1';
    // Kept to 200 items because the fake IndexedDB used in tests gets slow
    // with more entries
    const userIds = range(1, 200);
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    // A previous visit persisted many items, e.g. the users of a long list
    for (const id of userIds) {
      collectionScope.collection.seedItem(`user-${id}`, {
        value: { id: `user-${id}`, name: `User ${id}` },
      });
    }

    const env = createCollectionEnv({ storeName, sessionKey });
    await settleStartupBackgroundScan(mockAdapter);

    // Every store update copies the item records and notifies all
    // subscribers, so restoring the items one update at a time would cost
    // O(items²)
    const storeUpdates = createLoggerStore();
    const unsubscribe = env.store.subscribe(({ current }) => {
      storeUpdates.add({ items: Object.keys(current).length });
    });

    const renders = createLoggerStore();
    mockAdapter.clearInstrumentation();
    const jsonStringify = vi.spyOn(JSON, 'stringify');
    renderHook(() => {
      const results = env.apiStore.useMultipleItems(
        userIds.map((id) => ({ payload: `user-${id}` })),
        { disableRefetchOnMount: true },
      );
      renders.add({
        loaded: results.filter((result) => result.status === 'success').length,
      });
    });

    await settleIndexedDbStorage();
    unsubscribe();
    const userSerializations = jsonStringify.mock.results.filter(
      (result) =>
        typeof result.value === 'string' &&
        result.value.includes('"name":"User '),
    );
    jsonStringify.mockRestore();

    // The items are read 100 at a time, each read in its own task: reading
    // and validating many items in one go blocks the main thread for too long
    expect(
      mockAdapter.operations.flatMap((operation) =>
        operation.type === 'readManagedEntries' ? [operation.keys.length] : [],
      ),
    ).toMatchInlineSnapshot(`[100, 100]`);
    // One update restores all the items, whatever the number of reads
    expect(storeUpdates.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> items: 200
      "
    `);
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> loaded: 0
      -> loaded: 200
      "
    `);
    // Each user is serialized once, by the restore, for the snapshot a save
    // compares against. The first save, which runs here too, takes a restored
    // user as saved instead of serializing it again to compare it.
    expect(userSerializations.length).toBe(userIds.length);
  });

  test('items of a page that mount together are restored with one read and one store update', async () => {
    const storeName = 'col-page-items-hydration';
    const sessionKey = 'sess1';
    const userIds = range(1, 4);
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    // A previous visit persisted the items the page shows
    for (const id of userIds) {
      collectionScope.collection.seedItem(`user-${id}`, {
        value: { id: `user-${id}`, name: `User ${id}` },
      });
    }

    const env = createCollectionEnv({ storeName, sessionKey });
    await settleStartupBackgroundScan(mockAdapter);

    const storeUpdates = createLoggerStore();
    const unsubscribe = env.store.subscribe(({ current }) => {
      storeUpdates.add({ items: Object.keys(current).length });
    });

    // Each item is shown by its own hook, like the cards of a page
    mockAdapter.clearInstrumentation();
    const cards = renderHook(() =>
      userIds.map((id) =>
        env.apiStore.useItem(`user-${id}`, { disableRefetchOnMount: true }),
      ),
    );
    await settleIndexedDbStorage();
    unsubscribe();

    expect(
      cards.result.current.map((card) => card.data?.value.name),
    ).toMatchInlineSnapshot(`['User 1', 'User 2', 'User 3', 'User 4']`);
    // One read brings the items of all the hooks: a read per hook ends in a
    // main thread task per hook, each one followed by its own store update
    // and render
    expect(
      mockAdapter.operations.flatMap((operation) =>
        operation.type === 'readManagedEntries' ? [operation.keys.length] : [],
      ),
    ).toMatchInlineSnapshot(`[4]`);
    expect(storeUpdates.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> items: 4
      "
    `);
  });

  test('a save serializes only the items that changed since the last one', async () => {
    const storeName = 'col-save-changed-items';
    const sessionKey = 'sess1';
    const userIds = range(1, 20);
    const mockAdapter = createIndexedDbPersistentStorageTestStore();
    const collectionScope = mockAdapter.scope(storeName, sessionKey);

    for (const id of userIds) {
      collectionScope.collection.seedItem(`user-${id}`, {
        value: { id: `user-${id}`, name: `User ${id}` },
      });
    }

    const env = createCollectionEnv({ storeName, sessionKey });
    await settleStartupBackgroundScan(mockAdapter);

    // The page restores 20 cached users, and the first save runs
    renderHook(() =>
      env.apiStore.useMultipleItems(
        userIds.map((id) => ({ payload: `user-${id}` })),
        { disableRefetchOnMount: true },
      ),
    );
    await settleIndexedDbStorage();
    await advanceTime(1100);
    await settleIndexedDbStorage();

    // One of them is edited
    const saveCapture =
      startIndexedDbPersistentStorageOperationCapture(mockAdapter);
    const jsonStringify = vi.spyOn(JSON, 'stringify');
    act(() => {
      env.apiStore.updateItemState('user-1', (draft) => {
        draft.value.name = 'Edited user';
      });
    });
    await advanceTime(1100);
    await settleIndexedDbStorage();
    const userSerializations = jsonStringify.mock.results.flatMap((result) =>
      typeof result.value === 'string' && result.value.includes('"name":"')
        ? [result.value]
        : [],
    );
    jsonStringify.mockRestore();

    // The save serializes the edited user alone, once: the other 19 did not
    // change, so they are not serialized to find that out
    expect(userSerializations).toMatchInlineSnapshot(
      `['{"value":{"id":"user-1","name":"Edited user"}}']`,
    );
    expect(stripTimelineDurations(saveCapture.finish().timelineString))
      .toMatchInlineSnapshot(`
        ""
        | ✍️ tx(entries, namespacePolicies).commit scope=["sess1","col-save-changed-items","collection.item"] put=["\\"user-1"] delete=[] touch=[] static-policy
        ""
      `);
  });
});
