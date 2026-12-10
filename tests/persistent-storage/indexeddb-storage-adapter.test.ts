import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  removeAsyncStorageNamespaceEntriesIfUnchanged,
  serializeProtectedRef,
} from '../../src/persistentStorage/asyncStorageAdapter';
import { DOCUMENT_PERSISTED_ENTRY_KEY } from '../../src/persistentStorage/documentEntryKey';
import {
  createIndexedDbPersistentStorageForTests,
  type IndexedDbPersistentStorageOperation,
} from '../../src/persistentStorage/indexedDbAsyncStorageAdapter';
import type { AsyncStorageNamespaceCommitConditionalRemove } from '../../src/persistentStorage/types';
import { pick, range } from '../utils/genericTestUtils';
import { getParsedIndexedDbRecordData } from '../utils/indexedDbPersistentStorageOptimizationTestUtils';
import { createIndexedDbPersistentStorageTestStore } from '../utils/indexedDbPersistentStorageTestStore';

beforeEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

function getLastOperation<
  TType extends IndexedDbPersistentStorageOperation['type'],
>(
  operations: IndexedDbPersistentStorageOperation[],
  type: TType,
): Extract<IndexedDbPersistentStorageOperation, { type: TType }> | null {
  for (const operation of [...operations].reverse()) {
    if (operation.type === type) {
      return __LEGIT_CAST__<
        Extract<IndexedDbPersistentStorageOperation, { type: TType }>,
        IndexedDbPersistentStorageOperation
      >(operation);
    }
  }

  return null;
}

describe('indexeddb persistent storage adapter', () => {
  test('metadata filtering uses the native group index', async () => {
    const operations: IndexedDbPersistentStorageOperation[] = [];
    const { adapter, driver } = createIndexedDbPersistentStorageForTests({
      databaseName: `tsdf-idb-filter-${Math.random().toString(36).slice(2, 10)}`,
      instrumentation: {
        operations,
        record(operation) {
          operations.push(operation);
        },
        reset() {
          operations.length = 0;
        },
      },
    });
    const scope = {
      kind: 'listQuery.item',
      sessionKey: 'sess1',
      storeName: 'grouped-items',
    } as const;
    const namespace = adapter.openNamespace<
      { id: number },
      { g?: string; p?: string }
    >(scope);

    const seedPromise = namespace.commit({
      upserts: [
        {
          key: 'a',
          metadata: { g: 'users', p: 'users||1' },
          value: { id: 1 },
          version: 1,
        },
        {
          key: 'b',
          metadata: { g: 'users', p: 'users||2' },
          value: { id: 2 },
          version: 1,
        },
        {
          key: 'c',
          metadata: { g: 'admins', p: 'admins||3' },
          value: { id: 3 },
          version: 1,
        },
      ],
    });
    await seedPromise;

    operations.length = 0;

    const filtered = await driver.__tsdfManagedStorage.listManagedMetadata(
      scope,
      { filter: { equals: 'users', key: 'g' }, order: 'key' },
    );

    expect(filtered.map((entry) => entry.key)).toMatchInlineSnapshot(
      `['a', 'b']`,
    );
    const filterOperation = getLastOperation(operations, 'listManagedMetadata');
    expect(
      filterOperation === null
        ? null
        : {
            ...pick(filterOperation, ['order', 'resultKeys', 'scope', 'type']),
            usedIndex: filterOperation.usedIndex,
          },
    ).toMatchInlineSnapshot(`
      order: 'key'
      resultKeys: ['a', 'b']
      scope: { kind: 'listQuery.item', sessionKey: 'sess1', storeName: 'grouped-items' }
      type: 'listManagedMetadata'
      usedIndex: 'group'
    `);

    adapter.resetForTests?.();
  });

  test('lru metadata listing uses the native last-access index', async () => {
    const operations: IndexedDbPersistentStorageOperation[] = [];
    const { adapter, driver } = createIndexedDbPersistentStorageForTests({
      databaseName: `tsdf-idb-lru-${Math.random().toString(36).slice(2, 10)}`,
      instrumentation: {
        operations,
        record(operation) {
          operations.push(operation);
        },
        reset() {
          operations.length = 0;
        },
      },
    });
    const scope = {
      kind: 'collection.item',
      sessionKey: 'sess1',
      storeName: 'lru-items',
    } as const;
    const namespace = adapter.openNamespace<{ id: number }>(scope);

    const seedPromise = namespace.commit({
      upserts: [
        { key: 'old', value: { id: 1 }, version: 1 },
        { key: 'new', value: { id: 2 }, version: 1 },
      ],
    });
    await seedPromise;

    const touchPromise = namespace.commit({
      touches: [
        { key: 'old', lastAccessAt: Date.now() + 10 },
        { key: 'new', lastAccessAt: Date.now() + 20 },
      ],
    });
    await touchPromise;

    operations.length = 0;
    const listed = await driver.__tsdfManagedStorage.listManagedMetadata(
      scope,
      { order: 'lru-desc' },
    );

    expect(listed.map((entry) => entry.key)).toMatchInlineSnapshot(
      `['new', 'old']`,
    );
    const lruOperation = getLastOperation(operations, 'listManagedMetadata');
    expect(
      lruOperation === null
        ? null
        : {
            ...pick(lruOperation, ['order', 'resultKeys', 'scope', 'type']),
            usedIndex: lruOperation.usedIndex,
          },
    ).toMatchInlineSnapshot(`
      order: 'lru-desc'
      resultKeys: ['new', 'old']
      scope: { kind: 'collection.item', sessionKey: 'sess1', storeName: 'lru-items' }
      type: 'listManagedMetadata'
      usedIndex: 'lru'
    `);

    adapter.resetForTests?.();
  });

  test('protected-key reads and syncs use the indexeddb fast path', async () => {
    const operations: IndexedDbPersistentStorageOperation[] = [];
    const { adapter } = createIndexedDbPersistentStorageForTests({
      databaseName: `tsdf-idb-protected-${Math.random().toString(36).slice(2, 10)}`,
      instrumentation: {
        operations,
        record(operation) {
          operations.push(operation);
        },
        reset() {
          operations.length = 0;
        },
      },
    });
    const scope = {
      kind: 'document',
      sessionKey: 'sess1',
      storeName: 'protected-doc',
    } as const;
    const namespace = adapter.openNamespace<{ value: number }, { o?: true }>(
      scope,
    );

    const seedPromise = namespace.commit({
      upserts: [
        {
          key: 'document',
          metadata: { o: true },
          value: { value: 1 },
          version: 1,
        },
      ],
    });
    await seedPromise;

    operations.length = 0;
    const protectedKeys = await adapter.readProtectedStorageKeys('sess1');

    expect([...protectedKeys]).toMatchInlineSnapshot(
      `['["sess1","protected-doc","d","document"]']`,
    );
    expect(
      getLastOperation(operations, 'readProtectedStorageKeys') === null
        ? null
        : pick(getLastOperation(operations, 'readProtectedStorageKeys'), [
            'sessionKey',
            'type',
            'values',
          ]),
    ).toMatchInlineSnapshot(`
      sessionKey: 'sess1'
      type: 'readProtectedStorageKeys'
      values: ['["sess1","protected-doc","d","document"]']
    `);

    operations.length = 0;
    const nextProtectedRef = serializeProtectedRef({
      key: 'document',
      kind: 'document',
      sessionKey: 'sess1',
      storeName: 'protected-doc',
    });
    await adapter.syncSessionProtectedKeys('sess1', [nextProtectedRef], []);

    expect(
      getLastOperation(operations, 'syncSessionProtectedKeys') === null
        ? null
        : pick(getLastOperation(operations, 'syncSessionProtectedKeys'), [
            'sessionKey',
            'type',
            'values',
          ]),
    ).toMatchInlineSnapshot(`
      sessionKey: 'sess1'
      type: 'syncSessionProtectedKeys'
      values: ['["sess1","protected-doc","d","document"]']
    `);

    adapter.resetForTests?.();
  });

  test('syncing the protected keys reads only the entries whose protection changes, not every cached entry', async () => {
    const { adapter } = createIndexedDbPersistentStorageForTests({
      databaseName: `tsdf-idb-protected-sync-${Math.random().toString(36).slice(2, 10)}`,
    });
    const scope = {
      kind: 'listQuery.item',
      sessionKey: 'sess1',
      storeName: 'many-items',
    } as const;
    const namespace = adapter.openNamespace<{ value: number }, { o?: true }>(
      scope,
    );
    const ref = (key: string) => serializeProtectedRef({ ...scope, key });

    // 200 cached entries, of which `item-1` and `item-2` hold offline work
    await namespace.commit({
      upserts: range(1, 200).map((id) => ({
        key: `item-${id}`,
        value: { value: id },
        version: 1,
        ...(id <= 2 ? { metadata: { o: true as const } } : {}),
      })),
    });

    // The sync runs on every load with pending offline work. Reading every
    // cached entry (and deserializing its value) to compare keys made it one of
    // the most expensive startup steps for large caches. Counts the entry
    // values read: steps of value cursors plus direct reads.
    async function countEntryValueReads(
      protectedKeys: string[],
      previousProtectedKeys: string[],
    ) {
      const valueCursorSteps = vi.spyOn(
        IDBCursorWithValue.prototype,
        'continue',
      );
      const directReads = vi.spyOn(IDBObjectStore.prototype, 'get');
      await adapter.syncSessionProtectedKeys(
        'sess1',
        protectedKeys,
        previousProtectedKeys,
      );
      const count =
        valueCursorSteps.mock.calls.length + directReads.mock.calls.length;
      valueCursorSteps.mockRestore();
      directReads.mockRestore();
      return count;
    }

    // A new page load: the previous set is empty, but the stored protection
    // already matches, so no entry value is read
    const sameProtectedSet = await countEntryValueReads(
      [ref('item-1'), ref('item-2')],
      [],
    );

    // `item-1` is no longer protected, `item-2` stays, `item-3` becomes
    // protected: only `item-1` and `item-3` are read, to rewrite them
    const changedProtectedSet = await countEntryValueReads(
      [ref('item-2'), ref('item-3')],
      [ref('item-1'), ref('item-2')],
    );

    expect({ changedProtectedSet, sameProtectedSet }).toMatchInlineSnapshot(`
      changedProtectedSet: 2
      sameProtectedSet: 0
    `);
    expect(
      [...(await adapter.readProtectedStorageKeys('sess1'))].sort(),
    ).toMatchInlineSnapshot(
      `['["sess1","many-items","li","item-2"]', '["sess1","many-items","li","item-3"]']`,
    );

    adapter.resetForTests?.();
  });

  test('conditional removes keep entries changed after they were read inside the commit transaction', async () => {
    const { adapter } = createIndexedDbPersistentStorageForTests({
      databaseName: `tsdf-idb-conditional-${Math.random().toString(36).slice(2, 10)}`,
    });
    const scope = {
      kind: 'collection.item',
      sessionKey: 'sess1',
      storeName: 'conditional-removes',
    } as const;
    const namespace = adapter.openNamespace<{ value: string }, { o?: true }>(
      scope,
    );

    await namespace.commit({
      upserts: ['a', 'b', 'c'].map((key) => ({
        key,
        value: { value: key },
        version: 1,
      })),
    });

    // Cleanup plans its removals from this metadata snapshot.
    const plannedRemoves = (await namespace.listMetadata()).map(
      (entry): AsyncStorageNamespaceCommitConditionalRemove => ({
        key: entry.key,
        lastAccessAt: entry.lastAccessAt,
        sizeBytes: entry.sizeBytes,
        version: entry.version,
        offlineProtected: entry.customMetadata.o === true,
      }),
    );

    // After planning, `b` is read again and `c` becomes offline-protected.
    await namespace.commit({
      touches: [{ key: 'b', lastAccessAt: Date.now() + 60_000 }],
    });
    await adapter.syncSessionProtectedKeys(
      'sess1',
      [serializeProtectedRef({ ...scope, key: 'c' })],
      [],
    );

    const staleKeys = await removeAsyncStorageNamespaceEntriesIfUnchanged(
      adapter,
      scope,
      plannedRemoves,
    );

    // Only the unchanged `a` is removed; the changed entries are reported
    // back as stale so cleanup can re-plan them.
    expect({
      staleKeys: [...staleKeys].sort(),
      storedKeys: await namespace.listKeys(),
    }).toMatchInlineSnapshot(`
      staleKeys: ['b', 'c']
      storedKeys: ['b', 'c']
    `);

    adapter.resetForTests?.();
  });

  test('clearSession only removes records from the targeted session', async () => {
    const { adapter } = createIndexedDbPersistentStorageForTests({
      databaseName: `tsdf-idb-clear-${Math.random().toString(36).slice(2, 10)}`,
    });
    const session1Scope = {
      kind: 'document',
      sessionKey: 'sess1',
      storeName: 'docs',
    } as const;
    const session2Scope = {
      kind: 'document',
      sessionKey: 'sess2',
      storeName: 'docs',
    } as const;
    const session1Namespace = adapter.openNamespace<{ value: number }>(
      session1Scope,
    );
    const session2Namespace = adapter.openNamespace<{ value: number }>(
      session2Scope,
    );

    const seedPromise = Promise.all([
      session1Namespace.commit({
        upserts: [{ key: 'document', value: { value: 1 }, version: 1 }],
      }),
      session2Namespace.commit({
        upserts: [{ key: 'document', value: { value: 2 }, version: 1 }],
      }),
    ]);
    await seedPromise;

    await adapter.clearSession('sess1');

    expect(await session1Namespace.get('document')).toBeNull();
    const persistedSession2 = await session2Namespace.get('document');
    expect(
      persistedSession2 === null
        ? null
        : {
            metadata: pick(persistedSession2.metadata, [
              'customMetadata',
              'key',
              'payloadRef',
              'version',
            ]),
            value: persistedSession2.value,
          },
    ).toMatchInlineSnapshot(`
      metadata:
        customMetadata: {}
        key: 'document'
        payloadRef: '__tsdf_payload__:document'
        version: 1

      value: { value: 2 }
    `);

    adapter.resetForTests?.();
  });

  test('getParsedIndexedDbRecordData reads raw indexeddb rows without tsdf path parsing', async () => {
    const mockAdapter = createIndexedDbPersistentStorageTestStore({
      databaseName: 'tsdf-idb-generic-row-reader',
    });
    const documentScope = mockAdapter.scope('generic-reader', 'sess1');

    documentScope.document.seed(
      { value: { name: 'Cached document', value: 7 } },
      { timestamp: 1735689600000 },
    );

    const entry = await getParsedIndexedDbRecordData<Record<string, unknown>>(
      mockAdapter,
      {
        key: [
          'sess1',
          'generic-reader',
          'document',
          DOCUMENT_PERSISTED_ENTRY_KEY,
        ],
        storeName: 'entries',
      },
    );

    expect(entry === null ? null : pick(entry, ['a', 'd', 'i']))
      .toMatchInlineSnapshot(`
        a: 1735689600000

        d:
          value: { name: 'Cached document', value: 7 }

        i: '["sess1","generic-reader","d"]'
      `);
  });

  test('listManagedKeys and readProtectedStorageKeys avoid reading entry values, and persistNamespaceIndexState skips rewriting unchanged entries', async () => {
    const { adapter, driver } = createIndexedDbPersistentStorageForTests({
      databaseName: `tsdf-idb-key-only-${Math.random().toString(36).slice(2, 10)}`,
    });
    const scope = {
      kind: 'listQuery.item',
      sessionKey: 'sess1',
      storeName: 'key-only-items',
    } as const;
    const namespace = adapter.openNamespace<{ id: number }, { o?: true }>(
      scope,
    );

    // Seed entries with a mix of protected and unprotected rows.
    await namespace.commit({
      upserts: range(1, 20).map((id) => ({
        key: `item-${id}`,
        value: { id },
        version: 1,
        ...(id <= 3 ? { metadata: { o: true as const } } : {}),
      })),
    });

    const valueCursorSteps = vi.spyOn(IDBCursorWithValue.prototype, 'continue');
    const directGets = vi.spyOn(IDBObjectStore.prototype, 'get');
    const getAllCalls = vi.spyOn(IDBObjectStore.prototype, 'getAll');

    const keys = await driver.__tsdfManagedStorage.listManagedKeys(scope);
    const protectedKeys = await adapter.readProtectedStorageKeys('sess1');

    const valueReadsForKeyQueries =
      valueCursorSteps.mock.calls.length +
      directGets.mock.calls.length +
      getAllCalls.mock.calls.length;

    valueCursorSteps.mockRestore();
    directGets.mockRestore();
    getAllCalls.mockRestore();

    // Neither key listing nor reading protected keys should deserialize any
    // entry payloads.
    expect({
      keyCount: keys.length,
      protectedCount: protectedKeys.size,
      valueReadsForKeyQueries,
    }).toMatchInlineSnapshot(`
      keyCount: 20
      protectedCount: 3
      valueReadsForKeyQueries: 0
    `);

    // Re-persisting an unchanged namespace index state should not rewrite any
    // of the 20 entry rows in IndexedDB.
    const indexState =
      await driver.__tsdfManagedStorage.readNamespaceIndexState(scope);
    if (!indexState.entries) {
      throw new Error('Expected namespace index entries to be present');
    }
    const puts = vi.spyOn(IDBObjectStore.prototype, 'put');
    await driver.__tsdfManagedStorage.persistNamespaceIndexState(scope, {
      entries: indexState.entries,
      staticPolicy: indexState.staticPolicy,
    });
    const entryPutsOnUnchangedState = puts.mock.contexts.filter(
      (store) => store instanceof IDBObjectStore && store.name === 'entries',
    ).length;
    puts.mockRestore();

    expect(entryPutsOnUnchangedState).toBe(0);
    adapter.resetForTests?.();
  });
});
