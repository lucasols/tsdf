import { filterAndMap } from '@ls-stack/utils/arrayUtils';
import type { ValidPayload } from '../utils/storeShared';
import type { IdleCleanupContext } from './scheduleIdleCleanup';
import type {
  AsyncStorageNamespaceCommitConditionalRemove,
  PersistentStorageStoreInfo,
  StorageAdapter,
} from './types';

const MAINTENANCE_SORT_CHUNK_SIZE = 100;
const MAINTENANCE_LOOP_CHUNK_SIZE = 25;

/**
 * Longest a restore of cached data that a fetch waits for may take: the cache
 * only spares a loading state, it must never hold back the network (e.g.
 * IndexedDB that stopped responding is only given up on after a minute).
 */
const RESTORE_DEADLINE_MS = 3_000;

/** When each shared storage read of a restore stops being waited for. */
const restoreReadDeadlines = new WeakMap<Promise<unknown>, number>();

/**
 * Starts the restore deadline of a storage read that callers share when the
 * read starts, so every caller waiting for it stops at the same time: a hook
 * whose effect runs again on each rerender waits for it once, not 3 seconds
 * more on every rerender.
 */
export function trackRestoreRead<T extends Promise<unknown>>(read: T): T {
  restoreReadDeadlines.set(read, Date.now() + RESTORE_DEADLINE_MS);
  return read;
}

/**
 * When a restore stops waiting for storage, for `withRestoreDeadline`: the
 * earliest deadline of the shared `reads` it waits for (see
 * `trackRestoreRead`), or a deadline starting now. The earliest, so a caller
 * that keeps adding entries to the reads it waits for (e.g. a list of items
 * that changes every second) still fetches the first ones on time.
 */
export function getRestoreDeadline(
  reads: Iterable<Promise<unknown>> = [],
): number {
  let deadline: number | undefined;
  for (const read of reads) {
    const readDeadline =
      restoreReadDeadlines.get(read) ?? Date.now() + RESTORE_DEADLINE_MS;
    if (deadline === undefined || readDeadline < deadline) {
      deadline = readDeadline;
    }
  }
  return deadline ?? Date.now() + RESTORE_DEADLINE_MS;
}

/**
 * Resolves with `getMiss()` when the read of cached data the store restores
 * from does not settle by `deadlineAt` (from `getRestoreDeadline`, shared by
 * the reads of one restore), so the fetch waiting for the restore starts.
 * What the read returns later is dropped: the store may already hold newer
 * data.
 *
 * `deadlineAt` `null` waits for the read. So does a read still pending at the
 * deadline while `isOffline()`: no fetch can replace the cache then, so it is
 * waited for, and checked again every few seconds, so a device back online
 * fetches. The status is checked then, not at the start, since it may only be
 * known, or change, while the read runs.
 */
export function withRestoreDeadline<T>(
  read: Promise<T>,
  getMiss: () => T,
  deadlineAt: number | null,
  isOffline: () => boolean,
): Promise<T> {
  if (deadlineAt === null) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    const check = () => {
      if (isOffline()) {
        timer = setTimeout(check, RESTORE_DEADLINE_MS);
      } else {
        resolve(getMiss());
      }
    };
    timer = setTimeout(check, Math.max(0, deadlineAt - Date.now()));
  });
  return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Waits for the results of a restore of several entries, where `true` and
 * `false` are already known (e.g. the entry is in the state) and a promise is
 * a read of storage. Unless `waitForStorage`, the reads are only waited for
 * until the restore deadline (see `withRestoreDeadline`): the entries whose
 * read has not answered by then count as misses, the others keep their
 * result. With no read, no deadline is set up at all.
 */
export function awaitRestoreResults(
  results: Array<boolean | Promise<boolean>>,
  waitForStorage: boolean,
  isOffline: () => boolean,
): Promise<boolean[]> {
  const settledResults = results.map((result) => result === true);
  const pendingReads: Promise<boolean>[] = [];
  for (const [index, result] of results.entries()) {
    if (typeof result === 'boolean') continue;
    pendingReads.push(result);
    if (!waitForStorage) {
      result.then(
        (isAvailable) => {
          settledResults[index] = isAvailable;
        },
        () => {},
      );
    }
  }
  if (pendingReads.length === 0) return Promise.resolve(settledResults);
  const reads = Promise.all(
    results.map((result) =>
      typeof result === 'boolean' ? Promise.resolve(result) : result,
    ),
  );
  if (waitForStorage) return reads;

  return withRestoreDeadline(
    reads,
    () => [...settledResults],
    getRestoreDeadline(pendingReads),
    isOffline,
  );
}

/**
 * Creates a key set that auto-clears entries after a microtask.
 * Used to deduplicate sync storage reads within the same event loop tick.
 */
export function createTimedKeySet(): {
  has: (key: string) => boolean;
  remember: (key: string) => void;
  clear: (key: string) => void;
  clearAll: () => void;
} {
  const keys = new Set<string>();
  let clearScheduled = false;

  function scheduleClear(): void {
    if (clearScheduled) return;

    clearScheduled = true;
    queueMicrotask(() => {
      clearScheduled = false;
      keys.clear();
    });
  }

  return {
    has: (key: string) => keys.has(key),
    remember: (key: string) => {
      keys.add(key);
      scheduleClear();
    },
    clear: (key: string) => {
      keys.delete(key);
    },
    clearAll: () => {
      keys.clear();
    },
  };
}

/**
 * Session key used by a store's persistence: `false`, like a session that is
 * not ready, while `enabled` (the store's `persistentStorage.enabled` or the
 * store manager's `persistentStorageEnabled`) returns `false`.
 */
export function getPersistenceSessionKeyGetter(
  getSessionKey: () => string | false,
  enabled: (() => boolean) | undefined,
): () => string | false {
  if (!enabled) return getSessionKey;

  return () => (enabled() ? getSessionKey() : false);
}

/**
 * The store manager's `persistentStorageEnabled` bound to one store, or
 * `undefined` when the manager doesn't set it.
 */
export function getStoreManagerPersistenceGate(
  persistentStorageEnabled:
    | ((store: PersistentStorageStoreInfo) => boolean)
    | undefined,
  id: string,
  adapter: StorageAdapter,
): (() => boolean) | undefined {
  if (!persistentStorageEnabled) return undefined;

  const store: PersistentStorageStoreInfo = { id, adapter };
  return () => persistentStorageEnabled(store);
}

export function createShouldIgnoreItemPredicate<
  ItemPayload extends ValidPayload,
>(
  ignoreItems: ItemPayload[] | ((payload: ItemPayload) => boolean) | undefined,
  resolveItemKey: (payload: ItemPayload) => string,
): (payload: ItemPayload) => boolean {
  if (!ignoreItems) return () => false;
  if (typeof ignoreItems === 'function') return ignoreItems;

  const ignoredItemKeys = new Set(ignoreItems.map(resolveItemKey));
  return (payload) => ignoredItemKeys.has(resolveItemKey(payload));
}

export function getSerializedStringSize(value: string): number {
  return value.length;
}

/**
 * Freezes a restored value like a store update freezes what it adds to the
 * state: its plain objects and arrays, down to what is already frozen. It
 * calls no method of the value, which is app data and can have a field of any
 * name (e.g. `hasOwnProperty`).
 */
export function deepFreezeRestoredValue<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }
  if (!Array.isArray(value)) {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
  }

  Object.freeze(value);
  const children: unknown[] = Object.values(value);
  for (const child of children) deepFreezeRestoredValue(child);
  return value;
}

/**
 * Detects browser storage quota errors thrown by `localStorage.setItem` and
 * IndexedDB writes, covering the standard `QuotaExceededError` name plus the
 * legacy Firefox name.
 */
export function isQuotaExceededError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'QuotaExceededError' ||
      error.name === 'NS_ERROR_DOM_QUOTA_REACHED')
  );
}

export function serializeJsonForStorage(value: unknown): {
  rawValue: string;
  sizeBytes: number;
} {
  const rawValue = JSON.stringify(value);
  return { rawValue, sizeBytes: getSerializedStringSize(rawValue) };
}

type AsyncMaintenanceMetadataEntry = {
  customMetadata: Record<string, unknown>;
  key: string;
  lastAccessAt: number;
  sizeBytes?: number;
  version: number;
};

/**
 * Removes planned async maintenance entries in bounded batches. Each batch is
 * a conditional remove, so entries other code or tabs changed since planning
 * are kept as stale in the same write instead of being deleted through an
 * outdated plan. The plan itself is never restarted, so every deadline makes
 * progress. `shouldContinue` is checked around every batch so a plan never
 * outlives the session it was built for; `onRemoved` only runs while it holds.
 */
export async function removeAsyncMaintenanceEntriesIfUnchanged<
  T extends AsyncMaintenanceMetadataEntry,
>(
  plannedEntries: T[],
  isOfflineProtected: (customMetadata: T['customMetadata']) => boolean,
  removeIfUnchanged: (
    entries: AsyncStorageNamespaceCommitConditionalRemove[],
  ) => Promise<ReadonlySet<string> | null>,
  onRemoved: (keys: string[]) => void,
  batchSize: number,
  shouldContinue: () => boolean,
  idleContext: IdleCleanupContext,
): Promise<{ completed: boolean; hasStaleEntries: boolean }> {
  let hasStaleEntries = false;

  for (
    let batchStart = 0;
    batchStart < plannedEntries.length;
    batchStart += batchSize
  ) {
    if (!(await idleContext.yieldIfNeeded()) || !shouldContinue()) {
      return { completed: false, hasStaleEntries };
    }

    const batch = plannedEntries
      .slice(batchStart, batchStart + batchSize)
      .map((entry) => ({
        key: entry.key,
        lastAccessAt: entry.lastAccessAt,
        sizeBytes: entry.sizeBytes,
        version: entry.version,
        offlineProtected: isOfflineProtected(entry.customMetadata),
      }));
    const staleKeys = await removeIfUnchanged(batch);
    if (staleKeys === null || idleContext.isCanceled() || !shouldContinue()) {
      return { completed: false, hasStaleEntries };
    }

    if (staleKeys.size > 0) hasStaleEntries = true;
    onRemoved(
      filterAndMap(batch, ({ key }) => (staleKeys.has(key) ? false : key)),
    );
  }

  return { completed: true, hasStaleEntries };
}

/**
 * Sizes of the entries a flush keeps when all of them are known and fit the
 * byte budget, so the budget keeps every entry. The flush then doesn't list
 * the stored metadata to choose what to evict, which reads every stored
 * entry.
 */
export function getSizesWhenAllFitByteBudget(
  keys: Iterable<string>,
  getSizeBytes: (key: string) => number | undefined,
  maxBytes: number,
): Map<string, number> | null {
  const sizes = new Map<string, number>();
  let totalBytes = 0;
  for (const key of keys) {
    const sizeBytes = getSizeBytes(key);
    if (sizeBytes === undefined) return null;
    totalBytes += sizeBytes;
    if (totalBytes > maxBytes) return null;
    sizes.set(key, sizeBytes);
  }
  return sizes;
}

export type ByteBudgetResult = {
  keptKeys: Set<string>;
  unprotectedBytes: number;
};

export function keepEntriesWithinByteBudget<T>(
  entries: T[],
  getKey: (entry: T) => string,
  getLastAccessAt: (entry: T) => number,
  getSizeBytes: (entry: T) => number,
  isPinned: (entry: T) => boolean,
  isProtected: (entry: T) => boolean,
  maxBytes: number,
): ByteBudgetResult {
  const keptKeys = new Set<string>();
  let unprotectedBytes = 0;

  for (const entry of entries) {
    if (isProtected(entry)) continue;
    unprotectedBytes += getSizeBytes(entry);
  }

  if (unprotectedBytes <= maxBytes) {
    for (const entry of entries) {
      keptKeys.add(getKey(entry));
    }
    return { keptKeys, unprotectedBytes };
  }

  // Sort entries for eviction: protected first, then pinned, then by lastAccessAt (MRU first)
  const sortedEntries = [...entries].sort((a, b) => {
    const aProtected = isProtected(a);
    const bProtected = isProtected(b);
    if (aProtected && !bProtected) return -1;
    if (!aProtected && bProtected) return 1;

    const aPinned = isPinned(a);
    const bPinned = isPinned(b);
    if (aPinned && !bPinned) return -1;
    if (!aPinned && bPinned) return 1;

    return getLastAccessAt(b) - getLastAccessAt(a);
  });
  let keptUnprotectedBytes = 0;

  for (const entry of sortedEntries) {
    const key = getKey(entry);
    if (isProtected(entry)) {
      keptKeys.add(key);
      continue;
    }

    const sizeBytes = getSizeBytes(entry);
    if (isPinned(entry)) {
      keptKeys.add(key);
      keptUnprotectedBytes += sizeBytes;
      continue;
    }

    if (keptUnprotectedBytes + sizeBytes <= maxBytes) {
      keptKeys.add(key);
      keptUnprotectedBytes += sizeBytes;
    }
  }

  return { keptKeys, unprotectedBytes };
}

/** Deadline-aware variant used by background storage maintenance. */
export async function keepEntriesWithinByteBudgetDuringIdle<T>(
  entries: T[],
  getKey: (entry: T) => string,
  getLastAccessAt: (entry: T) => number,
  getSizeBytes: (entry: T) => number,
  isPinned: (entry: T) => boolean,
  isProtected: (entry: T) => boolean,
  maxBytes: number,
  idleContext: IdleCleanupContext,
): Promise<ByteBudgetResult | null> {
  const keptKeys = new Set<string>();
  let unprotectedBytes = 0;

  for (const [entryIndex, entry] of entries.entries()) {
    if (
      entryIndex % MAINTENANCE_LOOP_CHUNK_SIZE === 0 &&
      !(await idleContext.yieldIfNeeded())
    ) {
      return null;
    }
    if (!isProtected(entry)) {
      unprotectedBytes += getSizeBytes(entry);
    }
  }

  if (unprotectedBytes <= maxBytes) {
    for (const [entryIndex, entry] of entries.entries()) {
      if (
        entryIndex % MAINTENANCE_LOOP_CHUNK_SIZE === 0 &&
        !(await idleContext.yieldIfNeeded())
      ) {
        return null;
      }
      keptKeys.add(getKey(entry));
    }
    return { keptKeys, unprotectedBytes };
  }

  const compareEntries = (left: T, right: T): number => {
    const leftProtected = isProtected(left);
    const rightProtected = isProtected(right);
    if (leftProtected && !rightProtected) return -1;
    if (!leftProtected && rightProtected) return 1;

    const leftPinned = isPinned(left);
    const rightPinned = isPinned(right);
    if (leftPinned && !rightPinned) return -1;
    if (!leftPinned && rightPinned) return 1;

    return getLastAccessAt(right) - getLastAccessAt(left);
  };
  const sortedChunks: T[][] = [];
  for (
    let chunkStart = 0;
    chunkStart < entries.length;
    chunkStart += MAINTENANCE_SORT_CHUNK_SIZE
  ) {
    if (!(await idleContext.yieldIfNeeded())) return null;
    sortedChunks.push(
      entries
        .slice(chunkStart, chunkStart + MAINTENANCE_SORT_CHUNK_SIZE)
        .sort(compareEntries),
    );
  }

  let mergeChunks = sortedChunks;
  while (mergeChunks.length > 1) {
    const nextMergeChunks: T[][] = [];
    for (let chunkIndex = 0; chunkIndex < mergeChunks.length; chunkIndex += 2) {
      if (!(await idleContext.yieldIfNeeded())) return null;

      const leftChunk = mergeChunks[chunkIndex];
      const rightChunk = mergeChunks[chunkIndex + 1];
      if (leftChunk === undefined) continue;
      if (rightChunk === undefined) {
        nextMergeChunks.push(leftChunk);
        continue;
      }

      const mergedChunk: T[] = [];
      let leftIndex = 0;
      let rightIndex = 0;
      while (leftIndex < leftChunk.length || rightIndex < rightChunk.length) {
        if (
          mergedChunk.length % MAINTENANCE_LOOP_CHUNK_SIZE === 0 &&
          !(await idleContext.yieldIfNeeded())
        ) {
          return null;
        }

        const leftEntry = leftChunk[leftIndex];
        const rightEntry = rightChunk[rightIndex];
        if (
          rightEntry === undefined ||
          (leftEntry !== undefined &&
            compareEntries(leftEntry, rightEntry) <= 0)
        ) {
          if (leftEntry !== undefined) mergedChunk.push(leftEntry);
          leftIndex++;
        } else {
          mergedChunk.push(rightEntry);
          rightIndex++;
        }
      }
      nextMergeChunks.push(mergedChunk);
    }
    mergeChunks = nextMergeChunks;
  }
  const sortedEntries = mergeChunks[0] ?? [];

  let keptUnprotectedBytes = 0;
  for (const [entryIndex, entry] of sortedEntries.entries()) {
    if (
      entryIndex % MAINTENANCE_LOOP_CHUNK_SIZE === 0 &&
      !(await idleContext.yieldIfNeeded())
    ) {
      return null;
    }

    const key = getKey(entry);
    if (isProtected(entry)) {
      keptKeys.add(key);
      continue;
    }

    const sizeBytes = getSizeBytes(entry);
    if (isPinned(entry)) {
      keptKeys.add(key);
      keptUnprotectedBytes += sizeBytes;
      continue;
    }

    if (keptUnprotectedBytes + sizeBytes <= maxBytes) {
      keptKeys.add(key);
      keptUnprotectedBytes += sizeBytes;
    }
  }

  return { keptKeys, unprotectedBytes };
}
