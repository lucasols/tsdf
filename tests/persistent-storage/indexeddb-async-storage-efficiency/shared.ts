import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { act, cleanup, renderHook } from '@testing-library/react';
import { rc_number, rc_object, rc_string } from 'runcheck';
import { afterEach, beforeAll, beforeEach, vi } from 'vitest';
import type {
  OffsetPaginationConfig,
  PartialResourcesConfig,
} from '../../../src/listQueryStore/types';
import { serializeProtectedRef } from '../../../src/persistentStorage/asyncStorageAdapter';
import { DOCUMENT_PERSISTED_ENTRY_KEY } from '../../../src/persistentStorage/documentEntryKey';
import { __resetSessionOfflineCoordinatorRegistryForTests } from '../../../src/persistentStorage/offline/sessionCoordinator';
import {
  clearSessionProtectedKeysSnapshot,
  setSessionProtectedKeysSnapshot,
} from '../../../src/persistentStorage/offline/sessionProtectionRegistry';
import { resetExpirationScanTracking } from '../../../src/persistentStorage/persistentStorageManager';
import type { PersistentStorageSchema } from '../../../src/persistentStorage/types';
import { getPayloadKey } from '../../../src/utils/getPayloadKey';
import { createCollectionStoreTestEnv } from '../../mocks/collectionStoreTestEnv';
import {
  createDocumentStoreTestEnv,
  type DocumentStoreTestScenario,
} from '../../mocks/documentStoreTestEnv';
import {
  createListQueryStoreTestEnv,
  type Row,
  type Tables,
} from '../../mocks/listQueryStoreTestEnv';
import { TEST_INITIAL_TIME } from '../../mocks/testEnvUtils';
import { advanceTime, flushAllTimers } from '../../utils/genericTestUtils';
import { startIndexedDbPersistentStorageOperationCapture } from '../../utils/indexedDbPersistentStorageOptimizationTestUtils';
import {
  createIndexedDbPersistentStorageTestStore,
  getCurrentIndexedDbPersistentStorageTestStore,
  hasIndexedDbTestStoreCallsWaitingForFlushWrites,
  resetCurrentIndexedDbPersistentStorageTestStore,
} from '../../utils/indexedDbPersistentStorageTestStore';
import * as byteBudgetTestUtils from '../persistentStorageByteBudgetTestUtils';

export function sumPersistedEntryBytes(...sizes: number[]): number {
  return byteBudgetTestUtils.sumPersistedEntryBytes(...sizes);
}

export function getAsyncCollectionEntrySizeBytes<T>(
  payload: string,
  data: T,
): number {
  return byteBudgetTestUtils.getAsyncCollectionEntrySizeBytes(payload, data);
}

export function getAsyncListItemEntrySizeBytes<T>(
  payload: string,
  data: T,
  options: { loadedFields?: string[] } = {},
): number {
  return byteBudgetTestUtils.getAsyncListItemEntrySizeBytes(
    payload,
    data,
    options,
  );
}

export function getAsyncListQueryEntrySizeBytes(
  payload: unknown,
  items: string[],
  options: { hasMore?: boolean } = {},
): number {
  return byteBudgetTestUtils.getAsyncListQueryEntrySizeBytes(
    payload,
    items,
    options,
  );
}

export const wrappedDocumentSchema = rc_object({
  value: rc_object({ name: rc_string, value: rc_number }),
});

const wrappedCollectionItemSchema = rc_object({
  value: rc_object({ id: rc_string, name: rc_string }),
});

const rowSchema = __LEGIT_CAST__<PersistentStorageSchema<Row>, unknown>(
  rc_object({
    age: rc_number.optional(),
    email: rc_string.optional(),
    id: rc_number,
    name: rc_string,
  }),
);

const listQueryParamsSchema = rc_object({ tableId: rc_string });
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const INDEXED_DB_REAL_TASK_SETTLE_PASSES = 3;
const pendingTestEnvDisposers: Array<() => void> = [];

async function waitForRealTaskTick(): Promise<void> {
  await new Promise<void>((resolve) => {
    realSetTimeout(resolve, 0);
  });
}

async function flushIndexedDbTimers(): Promise<void> {
  await flushAllTimers();
}

type MockIndexedDbAdapter = ReturnType<
  typeof createIndexedDbPersistentStorageTestStore
>;

async function settleIndexedDbAsyncPhase(
  mockAdapter?: MockIndexedDbAdapter,
): Promise<void> {
  const activeAdapter =
    mockAdapter ??
    (() => {
      try {
        return getCurrentIndexedDbPersistentStorageTestStore();
      } catch {
        return null;
      }
    })();

  for (let pass = 0; pass < INDEXED_DB_REAL_TASK_SETTLE_PASSES; pass++) {
    await activeAdapter?.flushPendingWrites();
    await Promise.resolve();
    await waitForRealTaskTick();
  }
}

async function waitForCapturedOperationsToSettle(
  mockAdapter: MockIndexedDbAdapter,
): Promise<void> {
  let previousOperationCount = -1;
  let stablePasses = 0;

  for (let pass = 0; pass < 80; pass++) {
    await Promise.resolve();
    await waitForRealTaskTick();

    const operationCount = mockAdapter.operations.length;
    stablePasses =
      operationCount === previousOperationCount ? stablePasses + 1 : 0;
    previousOperationCount = operationCount;

    if (operationCount > 0 && stablePasses >= 2) {
      return;
    }

    if (pass >= 8 && operationCount === 0 && stablePasses >= 2) {
      return;
    }
  }
}

/**
 * The test store holds every namespace call back in `flushWrites()`, behind
 * real task ticks, before it reaches the adapter. A call still held back when
 * a test ends resumes during the next test: the previous test's store then
 * writes through its own adapter there, and the timers of that write move the
 * next test's fake clock. So a test is only over once no call is held back
 * and the work it released has run.
 */
async function settleTestStoreCallsBeforeTeardown(): Promise<void> {
  for (let pass = 0; pass < 100; pass++) {
    await flushAllTimers();

    if (
      !hasIndexedDbTestStoreCallsWaitingForFlushWrites() &&
      vi.getTimerCount() === 0
    ) {
      return;
    }

    await waitForRealTaskTick();
  }

  throw new Error(
    'IndexedDB test store calls were still running when the test ended.',
  );
}

function setupIndexedDbAsyncStorageEfficiencyTestSuite(): void {
  beforeAll(() => {
    vi.useFakeTimers();
  });

  beforeEach(async () => {
    for (const dispose of pendingTestEnvDisposers.splice(0)) {
      dispose();
    }
    cleanup();
    vi.clearAllTimers();
    vi.setSystemTime(TEST_INITIAL_TIME);
    __resetSessionOfflineCoordinatorRegistryForTests();
    resetExpirationScanTracking();
    await resetCurrentIndexedDbPersistentStorageTestStore();
  });

  afterEach(async () => {
    for (const dispose of pendingTestEnvDisposers.splice(0)) {
      dispose();
    }
    cleanup();
    if (vi.isFakeTimers()) {
      await settleTestStoreCallsBeforeTeardown();
    }
    localStorage.clear();
    __resetSessionOfflineCoordinatorRegistryForTests();
    resetExpirationScanTracking();
    await resetCurrentIndexedDbPersistentStorageTestStore();
    clearSessionProtectedKeysSnapshot('sess1');
    clearSessionProtectedKeysSnapshot('session1');
    clearSessionProtectedKeysSnapshot('user@example.com');
    clearSessionProtectedKeysSnapshot('sess-trigger');
  });
}

export const setupAsyncStorageEfficiencyTestSuite =
  setupIndexedDbAsyncStorageEfficiencyTestSuite;

export async function waitForScheduledCleanup(delayMs = 3000): Promise<void> {
  await advanceTime(delayMs);
  await settleIndexedDbStorage();
  await settleIndexedDbStorage();
}

export async function settleStartupBackgroundScan(
  mockAdapter: MockIndexedDbAdapter,
): Promise<void> {
  await waitForScheduledCleanup();
  await settleIndexedDbAsyncPhase(mockAdapter);
  mockAdapter.clearInstrumentation();
}

export async function flushInvalidationPersistence(
  delayMs = 1100,
): Promise<void> {
  await settleIndexedDbStorage();
  await advanceTime(delayMs);
  await settleIndexedDbStorage();
  await advanceTime(2100);
  await settleIndexedDbStorage();
}

export async function settleIndexedDbStorage(): Promise<void> {
  await advanceTime(0);
  await flushIndexedDbTimers();
  await settleIndexedDbAsyncPhase();
  await advanceTime(0);
  await flushIndexedDbTimers();
  await settleIndexedDbAsyncPhase();
  await act(async () => {
    await Promise.resolve();
  });
}

export async function settleIndexedDbStorageWithoutTimers(
  mockAdapter: MockIndexedDbAdapter,
): Promise<void> {
  await settleIndexedDbAsyncPhase(mockAdapter);
}

export async function settleIndexedDbStorageCapture(
  mockAdapter: MockIndexedDbAdapter,
): Promise<void> {
  await settleIndexedDbStorage();
  await waitForCapturedOperationsToSettle(mockAdapter);
  await settleIndexedDbStorage();
  await waitForCapturedOperationsToSettle(mockAdapter);
}

export async function resolveAfterIndexedDbStorage<T>(
  promise: Promise<T>,
  mockAdapter: MockIndexedDbAdapter,
): Promise<T> {
  const pendingResult = Symbol('pendingResult');

  const settledResultPromise = promise.then(
    (value) => ({ status: 'resolved' as const, value }),
    (error) => ({ status: 'rejected' as const, error }),
  );

  for (let pass = 0; pass < 10; pass++) {
    await settleIndexedDbStorageCapture(mockAdapter);

    const settledResult = await Promise.race([
      settledResultPromise,
      Promise.resolve(pendingResult),
    ]);
    if (settledResult !== pendingResult) {
      if (settledResult.status === 'rejected') {
        throw settledResult.error;
      }

      return settledResult.value;
    }
  }

  const settledResult = await Promise.race([
    settledResultPromise,
    Promise.resolve(pendingResult),
  ]);

  if (settledResult === pendingResult) {
    throw new Error(
      'IndexedDB promise did not settle while draining storage work.',
    );
  }

  if (settledResult.status === 'rejected') {
    throw settledResult.error;
  }

  return settledResult.value;
}

/**
 * A hook asks for its storage reads in a microtask after it mounts (the reads
 * of the hooks that mount together are sent as one). The test store has to see
 * them before the fake timers advance, or the read only starts after the
 * advance and the capture misses it.
 */
export async function letMountRequestItsStorageReads(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

export async function captureHookRemount<Result>(args: {
  isReady?: (result: Result) => boolean;
  mockAdapter: MockIndexedDbAdapter;
  postReadySettleTimeMs?: number;
  render: () => Result;
  settleStorageWithoutTimers?: boolean;
  settleTimeMs?: number;
}) {
  const defaultIsReady = (result: Result) => result !== null;
  const waitUntilReady = async (hook: { result: { current: Result } }) => {
    const current = hook.result.current;

    if (args.settleStorageWithoutTimers) {
      const isReady = args.isReady ?? defaultIsReady;

      for (let pass = 0; pass < 80; pass++) {
        if (isReady(hook.result.current)) return;

        await advanceTime(20);
        await settleIndexedDbStorageWithoutTimers(args.mockAdapter);
      }

      throw new Error('IndexedDB hook did not settle without flushing timers.');
    }

    if (args.isReady !== undefined) {
      await waitForHookValue(() => hook.result.current, args.isReady);
      return;
    }

    if (current === null) {
      await waitForHookValue(() => hook.result.current, defaultIsReady);
    }
  };

  const firstMountCapture = startIndexedDbPersistentStorageOperationCapture(
    args.mockAdapter,
  );
  const firstHook = renderHook(args.render);
  await letMountRequestItsStorageReads();
  await advanceTime(args.settleTimeMs ?? 250);
  if (args.settleStorageWithoutTimers) {
    await settleIndexedDbStorageWithoutTimers(args.mockAdapter);
  } else {
    await settleIndexedDbStorageCapture(args.mockAdapter);
  }
  await waitUntilReady(firstHook);
  if (args.postReadySettleTimeMs !== undefined) {
    await advanceTime(args.postReadySettleTimeMs);
    if (args.settleStorageWithoutTimers) {
      await settleIndexedDbStorageWithoutTimers(args.mockAdapter);
    } else {
      await settleIndexedDbStorageCapture(args.mockAdapter);
    }
  }
  const firstMountOperations = firstMountCapture.finish().timelineString;

  firstHook.unmount();

  const remountCapture = startIndexedDbPersistentStorageOperationCapture(
    args.mockAdapter,
  );
  const secondHook = renderHook(args.render);
  await letMountRequestItsStorageReads();
  await advanceTime(args.settleTimeMs ?? 250);
  if (args.settleStorageWithoutTimers) {
    await settleIndexedDbStorageWithoutTimers(args.mockAdapter);
  } else {
    await settleIndexedDbStorageCapture(args.mockAdapter);
  }
  await waitUntilReady(secondHook);
  const remountOperations = remountCapture.finish().timelineString;

  return { firstMountOperations, remountOperations, secondHook };
}

export async function waitForHookValue<Result>(
  read: () => Result,
  isReady: (result: Result) => boolean,
): Promise<Result> {
  let current = read();

  for (let pass = 0; pass < 80; pass++) {
    if (isReady(current)) return current;
    await flushIndexedDbTimers();
    await settleIndexedDbAsyncPhase();
    await Promise.resolve();
    await waitForRealTaskTick();
    await act(async () => {
      await Promise.resolve();
    });
    current = read();
  }

  throw new Error(
    `Hook state did not settle while draining IndexedDB storage work. Last value: ${JSON.stringify(
      current,
    )}`,
  );
}

export async function waitForIndexedDbCondition(
  isReady: () => boolean,
): Promise<void> {
  for (let pass = 0; pass < 80; pass++) {
    if (isReady()) return;
    await flushIndexedDbTimers();
    await settleIndexedDbAsyncPhase();
    await Promise.resolve();
    await waitForRealTaskTick();
    await act(async () => {
      await Promise.resolve();
    });
  }

  throw new Error('IndexedDB state did not settle to the expected condition.');
}

type DocumentState = { name: string; value: number };

export function createDocumentEnv(options: {
  serverData?: DocumentState;
  /** `false` for pages that don't persist, like public share links. */
  sessionKey?: string | false;
  storeName: string;
  testScenario?: DocumentStoreTestScenario<DocumentState>;
}) {
  const mockAdapter = getCurrentIndexedDbPersistentStorageTestStore();
  const env = createDocumentStoreTestEnv(
    options.serverData ?? { name: 'test', value: 42 },
    {
      id: options.storeName,
      getSessionKey: () => options.sessionKey ?? 'session1',
      persistentStorage: {
        adapter: mockAdapter.adapter,
        schema: wrappedDocumentSchema,
      },
      testScenario: options.testScenario,
    },
  );
  pendingTestEnvDisposers.push(() => env.apiStore.dispose());
  return env;
}

type CollectionItemState = { id: string; name: string };

export function createCollectionEnv(options: {
  maxBytes?: number;
  maxItems?: number;
  pinnedItems?: string[];
  serverData?: Record<string, CollectionItemState>;
  sessionKey?: string;
  storeName: string;
}) {
  const mockAdapter = getCurrentIndexedDbPersistentStorageTestStore();
  void mockAdapter;
  const env = createCollectionStoreTestEnv(options.serverData ?? {}, {
    id: options.storeName,
    getSessionKey: () => options.sessionKey ?? 'session1',
    persistentStorage: {
      adapter: mockAdapter.adapter,
      maxBytes: options.maxBytes ?? options.maxItems,
      payloadSchema: rc_string,
      pinnedItems: options.pinnedItems,
      schema: wrappedCollectionItemSchema,
    },
  });
  pendingTestEnvDisposers.push(() => env.apiStore.dispose());
  return env;
}

export function rawItemPayload(tableId: string, id: number): string {
  return `${tableId}||${id}`;
}

export function storeItemKey(tableId: string, id: number): string {
  return getPayloadKey(rawItemPayload(tableId, id));
}

export const partialResourcesConfig: PartialResourcesConfig<Row> = {
  mergeItems: (prev, fetched) => {
    if (!prev) return fetched;
    return { ...prev, ...fetched };
  },
  selectFields: (fields, item) => {
    const result: Record<string, unknown> = {};
    for (const field of fields) {
      if (field in item) {
        result[field] = item[field];
      }
    }
    return __LEGIT_CAST__<Row, Record<string, unknown>>(result);
  },
  inferFields: (item) =>
    Object.entries(item)
      .filter(([, value]) => value !== undefined)
      .map(([field]) => field),
};

export function createListQueryEnv(options: {
  defaultQuerySize?: number;
  ignoreItems?: string[];
  maxItemBytes?: number;
  maxQueryBytes?: number;
  maxItems?: number;
  maxQueries?: number;
  maxQuerySize?: number;
  offsetPagination?: OffsetPaginationConfig;
  partialResources?: PartialResourcesConfig<Row>;
  pinnedItems?: string[];
  pinnedQueries?: Array<{ tableId: string }>;
  serverData?: Tables<Row>;
  sessionKey?: string;
  storeName: string;
}) {
  const mockAdapter = getCurrentIndexedDbPersistentStorageTestStore();
  void mockAdapter;
  const env = createListQueryStoreTestEnv(options.serverData ?? {}, {
    defaultQuerySize: options.defaultQuerySize,
    getSessionKey: () => options.sessionKey ?? 'session1',
    id: options.storeName,
    offsetPagination: options.offsetPagination,
    partialResources: options.partialResources,
    persistentStorage: {
      adapter: mockAdapter.adapter,
      ignoreItems: options.ignoreItems,
      itemPayloadSchema: rc_string,
      maxItemBytes: options.maxItemBytes ?? options.maxItems,
      maxQueryBytes: options.maxQueryBytes ?? options.maxQueries,
      maxQuerySize: options.maxQuerySize,
      pinnedItems: options.pinnedItems,
      pinnedQueries: options.pinnedQueries,
      queryPayloadSchema: listQueryParamsSchema,
      schema: rowSchema,
    },
  });
  pendingTestEnvDisposers.push(() => env.apiStore.dispose());
  return env;
}

export function setProtectedKeysSnapshot(
  sessionKey: string,
  keys: string[],
): void {
  setSessionProtectedKeysSnapshot(
    sessionKey,
    keys.map((key) => serializeProtectedStorageKey(key)),
  );
}

function serializeProtectedStorageKey(storageKey: string): string {
  if (storageKey.includes('.ci.')) {
    return serializeProtectedNamespaceEntry(
      storageKey,
      '.ci.',
      'collection.item',
    );
  }

  if (storageKey.includes('.li.')) {
    return serializeProtectedNamespaceEntry(
      storageKey,
      '.li.',
      'listQuery.item',
    );
  }

  if (storageKey.includes('.lq.')) {
    return serializeProtectedNamespaceEntry(
      storageKey,
      '.lq.',
      'listQuery.query',
    );
  }

  return serializeProtectedRef({
    key: DOCUMENT_PERSISTED_ENTRY_KEY,
    kind: 'document',
    sessionKey: storageKey.split('.').slice(1, -1).join('.'),
    storeName: storageKey.split('.').at(-1) ?? '',
  });
}

function serializeProtectedNamespaceEntry(
  storageKey: string,
  marker: '.ci.' | '.li.' | '.lq.',
  kind: 'collection.item' | 'listQuery.item' | 'listQuery.query',
): string {
  const markerIndex = storageKey.indexOf(marker);
  if (markerIndex < 0) {
    throw new Error(`Missing "${marker}" in ${storageKey}.`);
  }

  const prefix = storageKey.slice('tsdf.'.length, markerIndex);
  const entryKey = storageKey.slice(markerIndex + marker.length);
  const lastSeparatorIndex = prefix.lastIndexOf('.');
  if (lastSeparatorIndex < 0) {
    throw new Error(`Invalid storage key: ${storageKey}.`);
  }

  return serializeProtectedRef({
    key: entryKey,
    kind,
    sessionKey: prefix.slice(0, lastSeparatorIndex),
    storeName: prefix.slice(lastSeparatorIndex + 1),
  });
}
