import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { isObject } from '@ls-stack/utils/typeGuards';
import {
  emitTSDFDebugLog,
  type TSDFDebugLogger,
  type TSDFPersistentStorageDebugOperation,
} from '../debug';
import {
  clearAllAsyncStorageReadCaches,
  scheduleAsyncStorageStartupCleanup,
} from './asyncStorageAdapter';
import {
  parsePersistedAsyncNamespaceKind,
  serializeProtectedRef,
} from './asyncStorageShared';
import {
  createCompactLocalStorageEntry,
  parseCompactLocalStorageEntry,
  type CompactLocalStorageEntryValue,
} from './compactLocalStorageEntry';
import { DOCUMENT_PERSISTED_ENTRY_KEY } from './documentEntryKey';
import { moveIndexedDbStorageToFreshDatabases } from './indexedDbRecoveryState';
import {
  getManagedLocalStorageRuntimeConfig,
  handleManagedLocalStorageBackgroundError,
  isLocalStorageQuotaWritesDisabled,
  isManagedLocalStorageEntryOfflineProtected,
  removeAllManagedLocalStorageEntries,
  resetManagedLocalStorageState,
  setManagedLocalStorageEntryOfflineProtected,
  takePendingQuotaWritesDisabledError,
  type ManagedLocalStorageNamespaceUpsert,
} from './localStorageMetadata';
import { getSessionProtectedKeysSnapshot } from './offline/sessionProtectionRegistry';
import type { OfflineSessionConfig } from './offline/types';
import { clearRegisteredOfflineUploadStorage } from './offlineUploadRegistry';
import {
  getNavigatorStorageDirectoryIfAvailable,
  OPFS_ROOT_DIR,
  OPFS_UPLOADS_ROOT_DIR,
} from './opfsHelpers';
import { getSerializedStringSize } from './persistenceUtils';
import { markPersistentStorageReset } from './persistentStorageResetState';
import {
  createIdleCleanupContext,
  INITIAL_MAINTENANCE_CLEANUP_DELAY_MS,
  scheduleIdleCleanup,
  type IdleCleanupContext,
} from './scheduleIdleCleanup';
import {
  localPersistentStorage,
  type LocalStorageMetadataOptions,
} from './storageAdapter';
import {
  COLLECTION_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX,
  OFFLINE_CONFLICT_STORAGE_ENTRY_PREFIX,
  OFFLINE_ENTITY_STORAGE_ENTRY_PREFIX,
  OFFLINE_QUEUE_STORAGE_ENTRY_PREFIX,
  OFFLINE_SESSION_STATUS_STORE_NAME,
} from './storageEntryPrefixes';
import type {
  AsyncStorageAdapter,
  AsyncStorageMetadataOrder,
  AsyncStorageNamespaceCommitArgs,
  AsyncStorageNamespaceCommitConditionalRemove,
  AsyncStorageNamespaceKind,
  AsyncStorageNamespaceScope,
  AsyncStorageNamespaceStaticPolicy,
  AsyncStorageTouchMode,
  PersistentStorageBaseConfig,
  PersistentStorageErrorHandler,
  StorageAdapter,
  StorageCacheEntry,
} from './types';
import { parseAsyncStorageNamespaceKind } from './types';

const DEBOUNCE_MS = 1000;
export const SYNC_STORAGE_TOUCH_THROTTLE_MS = 60_000;

let localStorageExpirationScanScheduled = false;
let localStorageTouchTimestamps = new Map<string, number>();
let cancelScheduledLocalStorageExpirationScan: (() => void) | null = null;
let cancelScheduledLocalStorageMaintenance: (() => void) | null = null;
let activeLocalStorageMaintenanceContext: IdleCleanupContext | null = null;
let localStorageMaintenanceRunning = false;
let localStorageMaintenanceGeneration = 0;
let localStorageGlobalMaintenanceRequested = false;
let scheduledLocalStorageMaintenanceManifestKeys = new Set<string>();
let storesWithHandledLocalStorageLeftovers = new Set<string>();
const scheduledAsyncMaintenance = new Map<
  string,
  {
    activeContext: IdleCleanupContext | null;
    cancel: (() => void) | null;
    callback: (context: IdleCleanupContext) => Promise<void>;
    running: boolean;
    rerunRequested: boolean;
  }
>();

export type PersistentStorageDebugContext = {
  adapterKind: 'async' | 'local-sync';
  debugLogger?: TSDFDebugLogger;
  entryPrefix?: string;
  key?: string;
  namespaceKind?: AsyncStorageNamespaceKind;
  storeName: string;
};

export function createPersistentStorageDebugContext(
  adapter: StorageAdapter,
  storeName: string,
  debugLogger?: TSDFDebugLogger,
  entryPrefix?: string,
  key?: string,
  namespaceKind?: AsyncStorageNamespaceKind,
): PersistentStorageDebugContext {
  return {
    adapterKind: adapter === 'local-sync' ? 'local-sync' : 'async',
    debugLogger,
    entryPrefix,
    key,
    namespaceKind,
    storeName,
  };
}

function startPersistentStorageDebugTiming(
  context: PersistentStorageDebugContext | undefined,
): number | null {
  void context;
  return null;
}

type PersistentStorageDebugStatus = 'success' | 'miss' | 'skipped' | 'error';

function logPersistentStorageOperation(
  context: PersistentStorageDebugContext | undefined,
  operation: TSDFPersistentStorageDebugOperation,
  status: PersistentStorageDebugStatus,
  startTime: number | null,
  details?: Readonly<Record<string, unknown>>,
  error?: unknown,
): void {
  if (!import.meta.env.DEV) return;
  if (!context?.debugLogger) return;

  const durationMs = startTime === null ? undefined : Date.now() - startTime;

  const logDetails: Record<string, unknown> = {
    adapter: context.adapterKind,
    storeName: context.storeName,
    status,
  };
  if (context.entryPrefix !== undefined) {
    logDetails.entryPrefix = context.entryPrefix;
  }
  if (context.key !== undefined) {
    logDetails.key = context.key;
  }
  if (context.namespaceKind !== undefined) {
    logDetails.namespaceKind = context.namespaceKind;
  }
  if (durationMs !== undefined) {
    logDetails.durationMs = durationMs;
  }
  if (error !== undefined) {
    logDetails.error = error;
  }
  if (details !== undefined) {
    Object.assign(logDetails, details);
  }

  emitTSDFDebugLog(context.debugLogger, {
    area: 'persistent-storage',
    level: status === 'error' ? 'error' : 'log',
    message: `persistent storage ${operation} ${status}`,
    operation,
    details: logDetails,
  });
}

function withPersistentStorageDebugKey(
  context: PersistentStorageDebugContext | undefined,
  key: string,
): PersistentStorageDebugContext | undefined {
  if (!import.meta.env.DEV) return undefined;
  if (context === undefined) return undefined;

  return { ...context, key };
}

export function getLocalStorageAdapter(
  adapter: StorageAdapter,
): typeof localPersistentStorage | null {
  return adapter === 'local-sync' ? localPersistentStorage : null;
}

function getStorageKey(sessionKey: string, storeName: string): string {
  return `tsdf.${sessionKey}.${storeName}`;
}

export function assertValidPersistentStoreName(storeName: string): void {
  if (import.meta.env.PROD) return;
  if (!storeName.includes('.')) return;

  throw new Error(
    `[tsdf] store id "${storeName}" must not contain "." when persistentStorage is enabled.`,
  );
}

type PersistentStorageRuntimeConfig = Omit<
  PersistentStorageBaseConfig<never>,
  'schema'
> & {
  debugLogger?: TSDFDebugLogger;
  logger?: TSDFDebugLogger;
  /**
   * The store manager's `persistentStorageEnabled` for the handle's store.
   * While it returns `false`, `getSessionKey` returns `false` too.
   */
  isAllowedByStoreManager?: () => boolean;
};

function scheduleAdapterExpirationScan(
  config: PersistentStorageRuntimeConfig,
): void {
  // A store the store manager turns off must not open its storage at all
  // (e.g. IndexedDB on a device that only allows `localStorage`): the sweep
  // runs once a store allowed to use the adapter opens a namespace.
  if (config.isAllowedByStoreManager?.() === false) return;

  const { adapter } = config;
  if (adapter === 'local-sync') {
    if (localStorageExpirationScanScheduled) return;
    localStorageExpirationScanScheduled = true;
    const timeoutId = setTimeout(() => {
      cancelScheduledLocalStorageExpirationScan = null;
      scheduleLocalStorageMaintenance();
    }, INITIAL_MAINTENANCE_CLEANUP_DELAY_MS);
    cancelScheduledLocalStorageExpirationScan = () => clearTimeout(timeoutId);
    return;
  }

  // Scheduled here, not only when a namespace opens, so handles whose session
  // key is `false` still expire data of past sessions.
  scheduleAsyncStorageStartupCleanup(adapter);
}

function ensureAsyncNamespaceKind(
  entryPrefix: string,
): AsyncStorageNamespaceKind {
  const directKind = parseAsyncStorageNamespaceKind(entryPrefix);
  if (directKind !== null) return directKind;

  const persistedKind = parsePersistedAsyncNamespaceKind(entryPrefix);
  if (persistedKind !== null) return persistedKind;

  throw new Error(`[tsdf] Unsupported async namespace kind: ${entryPrefix}`);
}

/** Namespaces holding work the user did offline that was not sent yet. */
const UNSENT_OFFLINE_WORK_ENTRY_PREFIXES = [
  OFFLINE_QUEUE_STORAGE_ENTRY_PREFIX,
  OFFLINE_CONFLICT_STORAGE_ENTRY_PREFIX,
];

/** Manifest-backed namespaces that only hold refetchable or derived data. */
const DISPOSABLE_ENTRY_PREFIXES = [
  COLLECTION_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
  OFFLINE_ENTITY_STORAGE_ENTRY_PREFIX,
];

/**
 * Removes what a store left in `localStorage` before it moved to an async
 * adapter. Nothing reads, refreshes or releases those entries anymore: without
 * this, they would only go away through the global expiry sweep, which never
 * runs once no store uses `'local-sync'` and never removes offline-protected
 * entries.
 *
 * Also removes the data of stores the app declared as removed
 * (`removedStores`), which nothing reads anymore either.
 *
 * Returns how many queued offline mutations and pending resolutions the store
 * had. With `keepUnsentOfflineWork`, a store that still has any is left
 * untouched (the cached data backs that queued work); otherwise they are
 * removed with everything else.
 *
 * Must run inside the managed `localStorage` lock, so a tab still running the
 * previous version cannot queue work between the check and the removal.
 */
export function removeStoreLeftoversFromLocalStorage(
  storageKey: string,
  keepUnsentOfflineWork: boolean,
): number {
  let unsentRecordsCount = 0;
  for (const entryPrefix of UNSENT_OFFLINE_WORK_ENTRY_PREFIXES) {
    unsentRecordsCount += localPersistentStorage.listManifestEntries(
      `${storageKey}.${entryPrefix}.`,
    ).length;
  }
  if (keepUnsentOfflineWork && unsentRecordsCount > 0) {
    return unsentRecordsCount;
  }

  const singleManifestKey =
    localPersistentStorage.getManifestKeyForSingle(storageKey);
  if (localPersistentStorage.readRaw(singleManifestKey) !== null) {
    localPersistentStorage.clearManifest(singleManifestKey);
  }

  for (const entryPrefix of [
    ...DISPOSABLE_ENTRY_PREFIXES,
    ...UNSENT_OFFLINE_WORK_ENTRY_PREFIXES,
  ]) {
    localPersistentStorage.removeByPrefix(`${storageKey}.${entryPrefix}.`);
  }

  // List-query entries are self-describing and have no manifest to clear.
  for (const queryStorageKey of localPersistentStorage.listRawKeys(
    `${storageKey}.${LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX}.`,
  )) {
    localPersistentStorage.remove(queryStorageKey);
  }

  return unsentRecordsCount;
}

/**
 * Creates the per-handle check that detects `localStorage` entries left by a
 * store that now persists through an async adapter.
 *
 * The check runs once per session key and reads one `localStorage` key: the
 * manifest this handle would own under `'local-sync'`. Stores that never used
 * `localStorage` stop there; only a hit schedules the actual cleanup.
 */
function createLocalStorageLeftoversCheck(
  storeName: string,
  getManifestKey: (storageKey: string) => string,
  onPersistentStorageError: PersistentStorageErrorHandler | null | undefined,
): (sessionKey: string) => void {
  let checkedSessionKey: string | null = null;

  return (sessionKey) => {
    if (checkedSessionKey === sessionKey) return;
    checkedSessionKey = sessionKey;

    const storageKey = getStorageKey(sessionKey, storeName);
    try {
      if (localStorage.getItem(getManifestKey(storageKey)) === null) return;
    } catch {
      // `localStorage` is unavailable (e.g. site data blocked): there is
      // nothing to clean, and the async adapter must still start.
      return;
    }

    // Every handle of the store can detect the leftovers; handle them once.
    if (storesWithHandledLocalStorageLeftovers.has(storageKey)) return;
    storesWithHandledLocalStorageLeftovers.add(storageKey);

    scheduleIdleCleanup(() => {
      runLocalStorageMutation(() =>
        removeStoreLeftoversFromLocalStorage(storageKey, true),
      )
        .then((unsentRecordsCount) => {
          if (unsentRecordsCount === 0) return;

          onPersistentStorageError?.(
            new Error(
              `[tsdf] Store "${storeName}" now uses an async persistentStorage adapter, but localStorage still holds ${unsentRecordsCount} unsent offline record(s) (queued mutations or pending resolutions) it wrote through 'local-sync'. They were kept, but they are only replayed while the store uses 'local-sync': roll the store back to 'local-sync' to replay them. This is reported on every page load until then.`,
            ),
          );
        })
        .catch(handleManagedLocalStorageBackgroundError);
    });
  };
}

/**
 * Schedules managed localStorage maintenance during idle time.
 *
 * When multiple callers enqueue maintenance before the idle callback runs,
 * forced manifest keys are coalesced and a global sweep request wins over
 * targeted maintenance because it already covers the full cleanup pass.
 */
export function scheduleLocalStorageMaintenance(
  forceManifestKeys?: Iterable<string>,
): void {
  if (forceManifestKeys === undefined) {
    localStorageGlobalMaintenanceRequested = true;
    scheduledLocalStorageMaintenanceManifestKeys.clear();
  } else if (!localStorageGlobalMaintenanceRequested) {
    for (const manifestKey of forceManifestKeys) {
      scheduledLocalStorageMaintenanceManifestKeys.add(manifestKey);
    }
  }

  scheduleQueuedLocalStorageMaintenance();
}

function scheduleQueuedLocalStorageMaintenance(): void {
  if (
    cancelScheduledLocalStorageMaintenance !== null ||
    localStorageMaintenanceRunning
  ) {
    return;
  }

  cancelScheduledLocalStorageMaintenance = scheduleIdleCleanup((deadline) => {
    cancelScheduledLocalStorageMaintenance = null;
    const generation = localStorageMaintenanceGeneration;

    const runGlobalMaintenance = localStorageGlobalMaintenanceRequested;
    const maintenanceManifestKeys = runGlobalMaintenance
      ? undefined
      : [...scheduledLocalStorageMaintenanceManifestKeys];

    localStorageGlobalMaintenanceRequested = false;
    scheduledLocalStorageMaintenanceManifestKeys.clear();

    const context = createIdleCleanupContext(deadline);
    activeLocalStorageMaintenanceContext = context;
    localStorageMaintenanceRunning = true;

    void localPersistentStorage
      .runMaintenance(maintenanceManifestKeys, context)
      .catch(handleManagedLocalStorageBackgroundError)
      .finally(() => {
        if (generation !== localStorageMaintenanceGeneration) return;

        activeLocalStorageMaintenanceContext = null;
        localStorageMaintenanceRunning = false;
        if (
          localStorageGlobalMaintenanceRequested ||
          scheduledLocalStorageMaintenanceManifestKeys.size > 0
        ) {
          scheduleQueuedLocalStorageMaintenance();
        }
      });
  });
}

function preserveOfflineProtectionFlag(
  sessionKey: string,
  storageKey: string,
  nextMeta: unknown,
  currentMeta: unknown,
): unknown {
  const currentMetaProtected =
    isManagedLocalStorageEntryOfflineProtected(currentMeta);
  const protectedKeys = getSessionProtectedKeysSnapshot(sessionKey);
  if (protectedKeys !== null) {
    return setManagedLocalStorageEntryOfflineProtected(
      nextMeta,
      protectedKeys.has(storageKey) || currentMetaProtected,
    );
  }

  return currentMetaProtected
    ? setManagedLocalStorageEntryOfflineProtected(nextMeta, true)
    : nextMeta;
}

async function runLocalStorageMutation<T>(
  callback: () => T | Promise<T>,
): Promise<T> {
  return localPersistentStorage.runLocked(callback);
}

/**
 * Delivers the terminal quota-disable error to the app when it was raised on
 * a background code path with no error handler (e.g. a deferred manifest
 * flush). Only consumes the stashed error when a handler exists, so the
 * first store with an `onPersistentStorageError` reports it exactly once.
 */
function deliverPendingQuotaWritesDisabledError(
  onPersistentStorageError: PersistentStorageErrorHandler | null | undefined,
): void {
  if (!onPersistentStorageError) return;

  const pendingError = takePendingQuotaWritesDisabledError();
  if (pendingError !== null) onPersistentStorageError(pendingError);
}

export function recordLocalStorageTouch(key: string, timestamp: number): void {
  localStorageTouchTimestamps.set(key, timestamp);
}

function shouldThrottleLocalStorageTouch(
  key: string,
  timestamp: number,
): boolean {
  const previousTimestamp = localStorageTouchTimestamps.get(key);
  return (
    previousTimestamp !== undefined &&
    timestamp - previousTimestamp < SYNC_STORAGE_TOUCH_THROTTLE_MS
  );
}

export async function touchLocalStorageKeyWithThrottle(
  key: string,
  touch: () => boolean | Promise<boolean>,
): Promise<void> {
  await localPersistentStorage.runLocked(async () => {
    const now = Date.now();
    if (shouldThrottleLocalStorageTouch(key, now)) return;

    if (await touch()) {
      recordLocalStorageTouch(key, now);
    }
  });
}

export function getLocalStorageMaxAgeMs(): number {
  return getManagedLocalStorageRuntimeConfig().maxAgeMs;
}

export function isOfflineNetworkModeActiveSync(
  sessionConfig: Pick<OfflineSessionConfig, 'enabled' | 'network'> | undefined,
): boolean {
  const networkConfig = sessionConfig?.network;
  if (!networkConfig?.enabled || sessionConfig?.enabled?.() === false) {
    return false;
  }

  try {
    const currentOffline =
      networkConfig.getIsOffline?.() ?? navigator.onLine === false;
    return currentOffline === true;
  } catch {
    return false;
  }
}

export function mergeLocalStorageOfflineProtection(
  sessionKey: string,
  storageKey: string,
  currentOfflineProtected: boolean,
): boolean {
  const protectedKeys = getSessionProtectedKeysSnapshot(sessionKey);
  return protectedKeys?.has(storageKey) === true || currentOfflineProtected;
}

export function scheduleLocalStorageRemoval(
  key: string,
  options: LocalStorageMetadataOptions | undefined,
): void {
  scheduleIdleCleanup(() => {
    runLocalStorageMutation(() => {
      localPersistentStorage.remove(key, options);
    }).catch(handleManagedLocalStorageBackgroundError);
  });
}

type LocalStorageValueCodec<T> = {
  serialize(data: T): CompactLocalStorageEntryValue;
  deserialize(data: CompactLocalStorageEntryValue): T | null;
};

const defaultLocalStorageValueCodec: LocalStorageValueCodec<unknown> = {
  serialize: (data) => ({ d: data }),
  deserialize: (data) => ('d' in data ? data.d : null),
};

type AsyncStorageValueCodec<
  T,
  TSerialized = unknown,
  TMetadata extends Record<string, unknown> = Record<string, unknown>,
> = {
  serialize(data: T): TSerialized;
  deserialize(data: TSerialized, metadata?: TMetadata): T | null;
};

function toLocalStorageValueCodec<T>(
  valueCodec: AsyncStorageValueCodec<T> | undefined,
): LocalStorageValueCodec<T> {
  if (valueCodec === undefined) {
    // WORKAROUND: The default local-storage codec is generic over unknown and simply forwards JSON-compatible values, so callers rebind it to their T when no custom codec is supplied.
    return __LEGIT_CAST__<
      LocalStorageValueCodec<T>,
      LocalStorageValueCodec<unknown>
    >(defaultLocalStorageValueCodec);
  }

  return {
    serialize(data) {
      const serialized = valueCodec.serialize(data);
      if (
        typeof serialized !== 'object' ||
        serialized === null ||
        Array.isArray(serialized)
      ) {
        throw new Error(
          '[TSDF] local-sync persistence codecs must serialize to an object.',
        );
      }

      // WORKAROUND: The object/null/array guard above guarantees the compact local-storage entry shape, but the async codec surface still returns unknown.
      return __LEGIT_CAST__<CompactLocalStorageEntryValue, unknown>(serialized);
    },
    deserialize(data) {
      // WORKAROUND: This adapter bridges async and local codec interfaces, and TypeScript cannot express that the compact stored object is the deserialize input for the provided codec.
      return valueCodec.deserialize(__LEGIT_CAST__<never, unknown>(data));
    },
  };
}

export type PersistentStorageHandle<T> = {
  /** Loads persisted data, validating version and schema. Returns null if not found or invalid. */
  load(options?: { touch?: AsyncStorageTouchMode }): Promise<T | null>;
  /** Schedules a debounced save. getData is called at save time to capture latest state. */
  scheduleSave(getData: () => T): void;
  /** Immediately saves data, canceling any pending debounce. */
  saveNow(data: T): Promise<void>;
  /** Removes the persisted entry and cancels any pending debounce. */
  clear(): Promise<void>;
  /** Cancels any pending debounce timer without saving. */
  dispose(): void;
};

/**
 * Creates a handle for reading/writing a single persisted storage entry.
 *
 * @param config - Storage configuration including the injected adapter, schema, and version.
 * @param itemValidator - Optional per-item validator for compound data structures.
 *   Called after the overall cache entry is loaded. Use this to validate individual
 *   items within collections/queries.
 */
export function createPersistentStorageHandle<T>(
  config: PersistentStorageRuntimeConfig,
  {
    asyncValueCodec,
    getManifestMeta,
    asyncNamespace,
    valueCodec,
  }: {
    asyncValueCodec?: AsyncStorageValueCodec<T>;
    getManifestMeta?: (data: T) => Record<string, unknown> | undefined;
    asyncNamespace?: {
      storeName?: string;
      kind?: AsyncStorageNamespaceKind;
      entryKey?: string;
    };
    valueCodec?: AsyncStorageValueCodec<T>;
  } = {},
): PersistentStorageHandle<T> {
  const version = config.version;
  const asyncVersion = version ?? 1;
  const { onPersistentStorageError } = config;
  const adapter = config.adapter;
  const asyncAdapter = adapter === 'local-sync' ? null : adapter;
  const asyncEntryKey =
    asyncNamespace?.entryKey ?? DOCUMENT_PERSISTED_ENTRY_KEY;
  const debugContext = import.meta.env.DEV
    ? createPersistentStorageDebugContext(
        adapter,
        config.storeName,
        config.debugLogger,
        undefined,
        asyncEntryKey,
        asyncNamespace?.kind ?? 'document',
      )
    : undefined;
  const effectiveAsyncValueCodec = asyncValueCodec ?? valueCodec;
  const localCodec = toLocalStorageValueCodec(valueCodec);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const checkLocalStorageLeftovers = createLocalStorageLeftoversCheck(
    config.storeName,
    (storageKey) => localPersistentStorage.getManifestKeyForSingle(storageKey),
    onPersistentStorageError,
  );

  scheduleAdapterExpirationScan(config);

  function getKey(): string | false {
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return false;
    return getStorageKey(sessionKey, config.storeName);
  }

  function getAsyncNamespace() {
    if (asyncAdapter === null) return null;

    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return null;

    checkLocalStorageLeftovers(sessionKey);

    asyncAdapter.debugLogger = config.debugLogger;
    asyncAdapter.logger = config.logger;

    return asyncAdapter.openNamespace<unknown, Record<string, unknown>>({
      sessionKey,
      storeName: asyncNamespace?.storeName ?? config.storeName,
      kind: asyncNamespace?.kind ?? 'document',
    });
  }

  if (asyncAdapter !== null) {
    void getAsyncNamespace();
  }

  function clearTimer() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  async function load(
    options: { touch?: AsyncStorageTouchMode } = {},
  ): Promise<T | null> {
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;
    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'load',
              'skipped',
              startTime,
              { reason: 'inactive-session', touch: options.touch },
            );
          }
          return null;
        }

        const entry = await namespace.get(asyncEntryKey, {
          touch: options.touch ?? 'coarse',
        });
        if (!entry) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'load',
              'miss',
              startTime,
              { reason: 'missing-entry', touch: options.touch },
            );
          }
          return null;
        }

        if (entry.metadata.version !== asyncVersion) {
          await namespace.commit({ removes: [asyncEntryKey] });
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'load',
              'miss',
              startTime,
              {
                expectedVersion: asyncVersion,
                reason: 'version-mismatch',
                storedVersion: entry.metadata.version,
                touch: options.touch,
              },
            );
          }
          return null;
        }

        const decoded = effectiveAsyncValueCodec
          ? effectiveAsyncValueCodec.deserialize(
              entry.value,
              entry.metadata.customMetadata,
            )
          : // WORKAROUND: Stored values cross the persistence boundary as unknown, and in the no-codec path this API intentionally exposes them as the caller's requested T.
            __LEGIT_CAST__<T, unknown>(entry.value);
        if (decoded === null) {
          await namespace.commit({ removes: [asyncEntryKey] });
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'load',
              'miss',
              startTime,
              { reason: 'decode-failed', touch: options.touch },
            );
          }
          return null;
        }

        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'load',
            'success',
            startTime,
            { touch: options.touch },
          );
        }
        return decoded;
      }

      const key = getKey();
      if (key === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'load',
            'skipped',
            startTime,
            { reason: 'inactive-session', touch: options.touch },
          );
        }
        return null;
      }

      const entry = readStorageEntryFromLocalStorageSync<T>(
        key,
        version,
        { metadata: 'single' },
        localCodec,
      );
      if (!entry) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            withPersistentStorageDebugKey(debugContext, key),
            'load',
            'miss',
            startTime,
            { touch: options.touch },
          );
        }
        return null;
      }

      refreshLocalStorageTimestamp(key, { metadata: 'single' });
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          withPersistentStorageDebugKey(debugContext, key),
          'load',
          'success',
          startTime,
          { touch: options.touch },
        );
      }
      return entry.data;
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'load',
          'error',
          startTime,
          { touch: options.touch },
          error,
        );
      }
      onPersistentStorageError?.(error);
      return null;
    }
  }

  async function writeEntry(data: T): Promise<void> {
    const key = getKey();
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;

    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'write',
              'skipped',
              startTime,
              { reason: 'inactive-session' },
            );
          }
          return;
        }

        await namespace.commit({
          upserts: [
            {
              key: asyncEntryKey,
              value: effectiveAsyncValueCodec
                ? effectiveAsyncValueCodec.serialize(data)
                : data,
              version: asyncVersion,
              metadata: getManifestMeta?.(data),
            },
          ],
        });
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'write',
            'success',
            startTime,
            { upserts: 1 },
          );
        }
        return;
      }

      if (key === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'write',
            'skipped',
            startTime,
            { reason: 'inactive-session' },
          );
        }
        return;
      }
      const sessionKey = config.getSessionKey();
      if (sessionKey === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            withPersistentStorageDebugKey(debugContext, key),
            'write',
            'skipped',
            startTime,
            { reason: 'inactive-session' },
          );
        }
        return;
      }
      if (isLocalStorageQuotaWritesDisabled()) {
        deliverPendingQuotaWritesDisabledError(onPersistentStorageError);
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            withPersistentStorageDebugKey(debugContext, key),
            'write',
            'skipped',
            startTime,
            { reason: 'quota-writes-disabled' },
          );
        }
        return;
      }
      const timestamp = Date.now();
      const entry = createCompactLocalStorageEntry(
        localCodec.serialize(data),
        version,
      );

      await runLocalStorageMutation(() => {
        localPersistentStorage.write(key, entry);
        localPersistentStorage.upsertSingleEntry({
          storageKey: key,
          lastAccessAt: timestamp,
          clearSizeBytes: true,
          mergeMeta: (currentMeta: unknown) =>
            preserveOfflineProtectionFlag(
              sessionKey,
              key,
              getManifestMeta?.(data),
              currentMeta,
            ),
        });
        recordLocalStorageTouch(key, timestamp);
      });
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          withPersistentStorageDebugKey(debugContext, key),
          'write',
          'success',
          startTime,
          { upserts: 1 },
        );
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          key === false
            ? debugContext
            : withPersistentStorageDebugKey(debugContext, key),
          'write',
          'error',
          startTime,
          undefined,
          error,
        );
      }
      onPersistentStorageError?.(error);
    }
  }

  function scheduleSave(getData: () => T): void {
    clearTimer();
    if (import.meta.env.DEV) {
      logPersistentStorageOperation(
        debugContext,
        'schedule-save',
        'success',
        null,
        { debounceMs: DEBOUNCE_MS },
      );
    }

    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      // Nothing is written without an active key (e.g. persistence turned
      // off), so the data isn't built (and converted) for storage either
      if (config.getSessionKey() === false) return;

      try {
        void writeEntry(getData());
      } catch (error) {
        onPersistentStorageError?.(error);
      }
    }, DEBOUNCE_MS);
  }

  async function saveNow(data: T): Promise<void> {
    clearTimer();
    await writeEntry(data);
  }

  async function clear(): Promise<void> {
    clearTimer();
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;

    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'clear',
              'skipped',
              startTime,
              { reason: 'inactive-session' },
            );
          }
          return;
        }
        await namespace.commit({ removes: [asyncEntryKey] });
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'clear',
            'success',
            startTime,
            { removes: 1 },
          );
        }
        return;
      }

      const key = getKey();
      if (key === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'clear',
            'skipped',
            startTime,
            { reason: 'inactive-session' },
          );
        }
        return;
      }

      await runLocalStorageMutation(() => {
        localPersistentStorage.clearManifest(
          localPersistentStorage.getManifestKeyForSingle(key),
        );
      });
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          withPersistentStorageDebugKey(debugContext, key),
          'clear',
          'success',
          startTime,
        );
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'clear',
          'error',
          startTime,
          undefined,
          error,
        );
      }
      onPersistentStorageError?.(error);
    }
  }

  function dispose(): void {
    clearTimer();
  }

  return { load, scheduleSave, saveNow, clear, dispose };
}

type PersistentStorageNamespaceMetadata<
  TMetadata extends Record<string, unknown>,
> = {
  customMetadata: TMetadata;
  key: string;
  lastAccessAt: number;
  sizeBytes?: number;
  writtenAt: number;
  version: number;
};

type PersistentStorageNamespaceCommitArgs<
  T,
  TMetadata extends Record<string, unknown> = Record<string, never>,
> = {
  removes?: string[];
  staticPolicy?: AsyncStorageNamespaceStaticPolicy | null;
  touches?: Array<{ key: string; lastAccessAt?: number }>;
  upserts?: Array<{
    data: T;
    key: string;
    metadata?: TMetadata;
    /**
     * The JSON of the value an async adapter stores for `data` (what its codec
     * serializes it to), when the caller has it already. `local-sync` ignores
     * it.
     */
    serializedValue?: string;
  }>;
};

type LocalStorageMaintenanceRemovalResult = {
  completed: boolean;
  removedKeys: Set<string>;
  staleKeys: Set<string>;
};

type PersistentStorageNamespaceHandle<
  T,
  TMetadata extends Record<string, unknown> = Record<string, never>,
> = {
  /** The async adapter backing this handle, or `null` for `local-sync`. */
  getAsyncAdapter(): AsyncStorageAdapter | null;
  /**
   * Resolves with whether the commit reached storage: `false` when it failed
   * (reported through `onPersistentStorageError`), or when its upserts were
   * skipped (no active session, `localStorage` quota writes disabled).
   */
  commit(
    args: PersistentStorageNamespaceCommitArgs<T, TMetadata>,
  ): Promise<boolean>;
  /**
   * Async adapters only: removes entries whose metadata still matches through
   * `removeEntries` and resolves with the keys kept because they changed, or
   * `null` when nothing could be verified (no active session or a storage
   * error). The remover is passed in so shared persistence code doesn't pull
   * the async adapter implementation into sync-only bundles.
   */
  removeEntriesIfUnchanged(
    entries: AsyncStorageNamespaceCommitConditionalRemove[],
    removeEntries: (
      adapter: AsyncStorageAdapter,
      scope: AsyncStorageNamespaceScope,
      entries: AsyncStorageNamespaceCommitConditionalRemove[],
    ) => Promise<ReadonlySet<string>>,
  ): Promise<ReadonlySet<string> | null>;
  readEntry(
    entryKey: string,
    options?: { touch?: AsyncStorageTouchMode },
  ): Promise<StorageCacheEntry<T> | null>;
  load(
    entryKey: string,
    options?: { touch?: AsyncStorageTouchMode },
  ): Promise<T | null>;
  loadMany(
    entryKeys: string[],
    options?: { touch?: AsyncStorageTouchMode },
  ): Promise<Array<T | null>>;
  /**
   * Like `loadMany`, with the size each entry was stored with when the adapter
   * keeps it (async adapters), so callers don't estimate it again
   */
  loadManyWithSizes(
    entryKeys: string[],
    options?: { touch?: AsyncStorageTouchMode },
  ): Promise<Array<{ data: T; sizeBytes: number | undefined } | null>>;
  /** Resolves with whether the entry was written, see `commit` */
  save(entryKey: string, data: T): Promise<boolean>;
  replaceAll(entries: Array<{ data: T; key: string }>): Promise<void>;
  /** Resolves with whether the removal reached storage, see `commit` */
  remove(entryKey: string): Promise<boolean>;
  listKeys(): Promise<string[]>;
  listMetadata(args?: {
    order?: AsyncStorageMetadataOrder;
  }): Promise<PersistentStorageNamespaceMetadata<TMetadata>[]>;
  listMetadataByFilter(args: {
    equals: unknown;
    key: string;
    order?: AsyncStorageMetadataOrder;
  }): Promise<PersistentStorageNamespaceMetadata<TMetadata>[]>;
  removeLocalEntriesIfUnchanged(
    entries: Array<{
      key: string;
      lastAccessAt: number;
      offlineProtected: boolean;
    }>,
    context: IdleCleanupContext,
    shouldContinue?: () => boolean,
  ): Promise<LocalStorageMaintenanceRemovalResult>;
  clear(): Promise<void>;
  dispose(): void;
};

export async function listAllPersistentStorageNamespaceMetadata<
  T,
  TMetadata extends Record<string, unknown> = Record<string, never>,
>(
  namespace: PersistentStorageNamespaceHandle<T, TMetadata>,
  args: { order?: AsyncStorageMetadataOrder } = {},
): Promise<PersistentStorageNamespaceMetadata<TMetadata>[]> {
  return namespace.listMetadata(args);
}

export async function listPersistentStorageNamespaceMetadataByFilter<
  T,
  TMetadata extends Record<string, unknown> = Record<string, never>,
>(
  namespace: PersistentStorageNamespaceHandle<T, TMetadata>,
  args: { equals: unknown; key: string; order?: AsyncStorageMetadataOrder },
): Promise<PersistentStorageNamespaceMetadata<TMetadata>[]> {
  return namespace.listMetadataByFilter(args);
}

export function createPersistentStorageNamespaceHandle<
  T,
  TMetadata extends Record<string, unknown> = Record<string, never>,
>(
  config: PersistentStorageRuntimeConfig & { entryPrefix: string },
  {
    asyncValueCodec,
    getManifestMeta,
    valueCodec,
  }: {
    asyncValueCodec?: AsyncStorageValueCodec<T, unknown, TMetadata>;
    getManifestMeta?: (data: T, entryKey: string) => TMetadata | undefined;
    valueCodec?: AsyncStorageValueCodec<T, unknown, TMetadata>;
  } = {},
): PersistentStorageNamespaceHandle<T, TMetadata> {
  const version = config.version;
  const asyncVersion = version ?? 1;
  const { onPersistentStorageError } = config;
  const adapter = config.adapter;
  const asyncAdapter = adapter === 'local-sync' ? null : adapter;
  const asyncNamespaceKind = ensureAsyncNamespaceKind(config.entryPrefix);
  const debugContext = import.meta.env.DEV
    ? createPersistentStorageDebugContext(
        adapter,
        config.storeName,
        config.debugLogger,
        config.entryPrefix,
        undefined,
        asyncNamespaceKind,
      )
    : undefined;
  const effectiveAsyncValueCodec = asyncValueCodec ?? valueCodec;
  const localCodec = toLocalStorageValueCodec(valueCodec);
  // Unsent offline work is kept however long the app stays closed, as the
  // generic cleanup also never expires it.
  const allowExpiredRead = UNSENT_OFFLINE_WORK_ENTRY_PREFIXES.includes(
    config.entryPrefix,
  );
  // List-query query entries have no manifest under 'local-sync', so this
  // handle has nothing to probe: the items handle detects the store's
  // leftovers, and the cleanup removes its query entries too.
  const checkLocalStorageLeftovers =
    config.entryPrefix === LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX
      ? null
      : createLocalStorageLeftoversCheck(
          config.storeName,
          (storageKey) =>
            localPersistentStorage.getManifestKeyForPrefix(
              `${storageKey}.${config.entryPrefix}.`,
            ),
          onPersistentStorageError,
        );

  scheduleAdapterExpirationScan(config);

  function getPrefix(): string | false {
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return false;

    return `${getStorageKey(sessionKey, config.storeName)}.${config.entryPrefix}.`;
  }

  function getAsyncNamespaceScope(): AsyncStorageNamespaceScope | null {
    if (asyncAdapter === null) return null;

    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return null;

    checkLocalStorageLeftovers?.(sessionKey);

    asyncAdapter.debugLogger = config.debugLogger;
    asyncAdapter.logger = config.logger;

    return {
      sessionKey,
      storeName: config.storeName,
      kind: asyncNamespaceKind,
    };
  }

  function getAsyncNamespace() {
    const scope = getAsyncNamespaceScope();
    if (asyncAdapter === null || scope === null) return null;

    return asyncAdapter.openNamespace<unknown, TMetadata>(scope);
  }

  if (asyncAdapter !== null) {
    void getAsyncNamespace();
  }

  async function commit(
    args: PersistentStorageNamespaceCommitArgs<T, TMetadata>,
  ): Promise<boolean> {
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;
    const operationDetails = import.meta.env.DEV
      ? {
          removes: args.removes?.length ?? 0,
          touches: args.touches?.length ?? 0,
          upserts: args.upserts?.length ?? 0,
        }
      : undefined;

    try {
      if (asyncAdapter !== null) {
        const scope = getAsyncNamespaceScope();
        if (scope === null) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'commit',
              'skipped',
              startTime,
              { ...operationDetails, reason: 'inactive-session' },
            );
          }
          return false;
        }

        const asyncArgs: AsyncStorageNamespaceCommitArgs<unknown, TMetadata> = {
          removes: args.removes,
          // The adapter treats a present `staticPolicy` key as a policy
          // update, so only forward it when the caller set one.
          ...('staticPolicy' in args
            ? { staticPolicy: args.staticPolicy }
            : {}),
          touches: args.touches,
          upserts: args.upserts?.map((upsert) => ({
            key: upsert.key,
            ...(() => {
              const value = effectiveAsyncValueCodec
                ? effectiveAsyncValueCodec.serialize(upsert.data)
                : // WORKAROUND: In the no-codec path, persistence stores opaque caller values as unknown and only erases the generic for transport through the adapter.
                  __LEGIT_CAST__<unknown, T>(upsert.data);
              const serializedValue =
                upsert.serializedValue ?? JSON.stringify(value);
              return {
                serializedValue,
                sizeBytes: getSerializedStringSize(serializedValue),
                value,
              };
            })(),
            version: asyncVersion,
            metadata:
              upsert.metadata ?? getManifestMeta?.(upsert.data, upsert.key),
          })),
        };
        await asyncAdapter
          .openNamespace<unknown, TMetadata>(scope)
          .commit(asyncArgs);
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'commit',
            'success',
            startTime,
            operationDetails,
          );
        }
        return true;
      }

      const prefix = getPrefix();
      if (prefix === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'commit',
            'skipped',
            startTime,
            { ...operationDetails, reason: 'inactive-session' },
          );
        }
        return false;
      }
      const sessionKey = config.getSessionKey();
      if (sessionKey === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'commit',
            'skipped',
            startTime,
            { ...operationDetails, reason: 'inactive-session' },
          );
        }
        return false;
      }
      if (isLocalStorageQuotaWritesDisabled()) {
        deliverPendingQuotaWritesDisabledError(onPersistentStorageError);

        // removals must still go through: they free space instead of
        // consuming quota, and skipping them would resurrect deleted items
        // from stale persisted entries on the next load
        const removes = args.removes ?? [];
        if (removes.length > 0) {
          await runLocalStorageMutation(() => {
            for (const entryKey of removes) {
              localPersistentStorage.remove(`${prefix}${entryKey}`, {
                metadata: 'namespace',
                namespacePrefix: prefix,
              });
            }
          });
        }

        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'commit',
            'skipped',
            startTime,
            { ...operationDetails, reason: 'quota-writes-disabled' },
          );
        }
        // Only the upserts were dropped
        return (args.upserts?.length ?? 0) === 0;
      }
      const now = Date.now();
      const touchTimestamps = new Map(
        (args.touches ?? []).map((touch) => [touch.key, touch.lastAccessAt]),
      );

      await runLocalStorageMutation(() => {
        const removes = args.removes ?? [];
        for (const entryKey of removes) {
          localPersistentStorage.remove(`${prefix}${entryKey}`);
        }

        const upsertedKeys = new Set<string>();
        const manifestUpserts: ManagedLocalStorageNamespaceUpsert[] = [];
        for (const upsert of args.upserts ?? []) {
          const key = `${prefix}${upsert.key}`;
          const timestamp = touchTimestamps.get(upsert.key) ?? now;
          const entry = createCompactLocalStorageEntry(
            localCodec.serialize(upsert.data),
            version,
          );

          const { sizeBytes } = localPersistentStorage.write(key, entry);
          upsertedKeys.add(upsert.key);
          manifestUpserts.push({
            entryKey: upsert.key,
            lastAccessAt: timestamp,
            sizeBytes,
            mergeMeta: (currentMeta: unknown) =>
              preserveOfflineProtectionFlag(
                sessionKey,
                key,
                upsert.metadata ?? getManifestMeta?.(upsert.data, upsert.key),
                currentMeta,
              ),
          });
        }

        // One manifest read and write for the whole commit: per-entry
        // updates reparse and rewrite the whole manifest for every item
        const touchedKeys = localPersistentStorage.applyNamespaceChanges(
          prefix,
          removes,
          manifestUpserts,
          (args.touches ?? [])
            .map((touch) => touch.key)
            .filter((entryKey) => !upsertedKeys.has(entryKey)),
        );

        for (const upsert of manifestUpserts) {
          recordLocalStorageTouch(
            `${prefix}${upsert.entryKey}`,
            upsert.lastAccessAt,
          );
        }
        for (const entryKey of touchedKeys) {
          recordLocalStorageTouch(
            `${prefix}${entryKey}`,
            touchTimestamps.get(entryKey) ?? now,
          );
        }
      });
      // A write dropped without throwing (writes disabled by another one while
      // this commit waited for the lock, or a deferred manifest write that hit
      // the quota) leaves the upserts unstored, or unreachable on reload
      if (
        (args.upserts?.length ?? 0) > 0 &&
        isLocalStorageQuotaWritesDisabled()
      ) {
        deliverPendingQuotaWritesDisabledError(onPersistentStorageError);
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'commit',
            'skipped',
            startTime,
            { ...operationDetails, reason: 'quota-writes-disabled' },
          );
        }
        return false;
      }
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'commit',
          'success',
          startTime,
          operationDetails,
        );
      }
      return true;
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'commit',
          'error',
          startTime,
          operationDetails,
          error,
        );
      }
      onPersistentStorageError?.(error);
      return false;
    }
  }

  async function readEntry(
    entryKey: string,
    options: { touch?: AsyncStorageTouchMode } = {},
  ): Promise<StorageCacheEntry<T> | null> {
    const context = import.meta.env.DEV
      ? withPersistentStorageDebugKey(debugContext, entryKey)
      : undefined;
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(context)
      : null;
    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              context,
              'read-entry',
              'skipped',
              startTime,
              { reason: 'inactive-session', touch: options.touch },
            );
          }
          return null;
        }

        const entry = await namespace.get(entryKey, {
          touch: options.touch ?? 'never',
        });
        if (!entry) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              context,
              'read-entry',
              'miss',
              startTime,
              { reason: 'missing-entry', touch: options.touch },
            );
          }
          return null;
        }

        if (entry.metadata.version !== asyncVersion) {
          await namespace.commit({ removes: [entryKey] });
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              context,
              'read-entry',
              'miss',
              startTime,
              {
                expectedVersion: asyncVersion,
                reason: 'version-mismatch',
                storedVersion: entry.metadata.version,
                touch: options.touch,
              },
            );
          }
          return null;
        }

        const decoded = effectiveAsyncValueCodec
          ? effectiveAsyncValueCodec.deserialize(
              entry.value,
              entry.metadata.customMetadata,
            )
          : // WORKAROUND: Stored values cross the persistence boundary as unknown, and in the no-codec path this API intentionally exposes them as the caller's requested T.
            __LEGIT_CAST__<T, unknown>(entry.value);
        if (decoded === null) {
          await namespace.commit({ removes: [entryKey] });
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              context,
              'read-entry',
              'miss',
              startTime,
              { reason: 'decode-failed', touch: options.touch },
            );
          }
          return null;
        }

        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            context,
            'read-entry',
            'success',
            startTime,
            { touch: options.touch },
          );
        }
        return {
          data: decoded,
          timestamp: entry.metadata.lastAccessAt,
          version: entry.metadata.version,
        };
      }

      const prefix = getPrefix();
      if (prefix === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            context,
            'read-entry',
            'skipped',
            startTime,
            { reason: 'inactive-session', touch: options.touch },
          );
        }
        return null;
      }
      const key = `${prefix}${entryKey}`;

      const entry = readStorageEntryFromLocalStorageSync<T>(
        key,
        version,
        { metadata: 'namespace', namespacePrefix: prefix, allowExpiredRead },
        localCodec,
      );
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          withPersistentStorageDebugKey(context, key),
          'read-entry',
          entry ? 'success' : 'miss',
          startTime,
          { touch: options.touch },
        );
      }
      return entry;
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          context,
          'read-entry',
          'error',
          startTime,
          { touch: options.touch },
          error,
        );
      }
      onPersistentStorageError?.(error);
      return null;
    }
  }

  async function load(
    entryKey: string,
    options: { touch?: AsyncStorageTouchMode } = {},
  ): Promise<T | null> {
    const context = import.meta.env.DEV
      ? withPersistentStorageDebugKey(debugContext, entryKey)
      : undefined;
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(context)
      : null;
    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              context,
              'load',
              'skipped',
              startTime,
              { reason: 'inactive-session', touch: options.touch },
            );
          }
          return null;
        }

        const entry = await namespace.get(entryKey, {
          touch: options.touch ?? 'coarse',
        });
        if (!entry) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(context, 'load', 'miss', startTime, {
              reason: 'missing-entry',
              touch: options.touch,
            });
          }
          return null;
        }

        if (entry.metadata.version !== asyncVersion) {
          await namespace.commit({ removes: [entryKey] });
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(context, 'load', 'miss', startTime, {
              expectedVersion: asyncVersion,
              reason: 'version-mismatch',
              storedVersion: entry.metadata.version,
              touch: options.touch,
            });
          }
          return null;
        }

        const decoded = effectiveAsyncValueCodec
          ? effectiveAsyncValueCodec.deserialize(
              entry.value,
              entry.metadata.customMetadata,
            )
          : // WORKAROUND: Stored values cross the persistence boundary as unknown, and in the no-codec path this API intentionally exposes them as the caller's requested T.
            __LEGIT_CAST__<T, unknown>(entry.value);
        if (decoded === null) {
          await namespace.commit({ removes: [entryKey] });
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(context, 'load', 'miss', startTime, {
              reason: 'decode-failed',
              touch: options.touch,
            });
          }
          return null;
        }

        if (import.meta.env.DEV) {
          logPersistentStorageOperation(context, 'load', 'success', startTime, {
            touch: options.touch,
          });
        }
        return decoded;
      }

      const prefix = getPrefix();
      if (prefix === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(context, 'load', 'skipped', startTime, {
            reason: 'inactive-session',
            touch: options.touch,
          });
        }
        return null;
      }

      const key = `${prefix}${entryKey}`;
      const entry = await readEntry(entryKey);
      if (!entry) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            withPersistentStorageDebugKey(context, key),
            'load',
            'miss',
            startTime,
            { touch: options.touch },
          );
        }
        return null;
      }

      refreshLocalStorageTimestamp(key, {
        metadata: 'namespace',
        namespacePrefix: prefix,
      });

      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          withPersistentStorageDebugKey(context, key),
          'load',
          'success',
          startTime,
          { touch: options.touch },
        );
      }
      return entry.data;
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          context,
          'load',
          'error',
          startTime,
          { touch: options.touch },
          error,
        );
      }
      onPersistentStorageError?.(error);
      return null;
    }
  }

  async function loadMany(
    entryKeys: string[],
    options: { touch?: AsyncStorageTouchMode } = {},
  ): Promise<Array<T | null>> {
    const entries = await loadManyWithSizes(entryKeys, options);
    return entries.map((entry) => (entry === null ? null : entry.data));
  }

  async function loadManyWithSizes(
    entryKeys: string[],
    options: { touch?: AsyncStorageTouchMode } = {},
  ): Promise<Array<{ data: T; sizeBytes: number | undefined } | null>> {
    if (entryKeys.length === 0) return [];

    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;
    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'load-many',
              'skipped',
              startTime,
              {
                keyCount: entryKeys.length,
                reason: 'inactive-session',
                touch: options.touch,
              },
            );
          }
          return entryKeys.map(() => null);
        }

        const entries = await namespace.getMany(entryKeys, {
          touch: options.touch ?? 'coarse',
        });
        const staleKeys: string[] = [];

        const values = entries.map((entry, index) => {
          if (!entry) return null;
          if (entry.metadata.version !== asyncVersion) {
            const key = entryKeys[index];
            if (key !== undefined) {
              staleKeys.push(key);
            }
            return null;
          }
          const decoded = effectiveAsyncValueCodec
            ? effectiveAsyncValueCodec.deserialize(
                entry.value,
                entry.metadata.customMetadata,
              )
            : // WORKAROUND: Stored values cross the persistence boundary as unknown, and in the no-codec path this API intentionally exposes them as the caller's requested T.
              __LEGIT_CAST__<T, unknown>(entry.value);
          if (decoded === null) {
            const key = entryKeys[index];
            if (key !== undefined) {
              staleKeys.push(key);
            }
            return null;
          }

          return { data: decoded, sizeBytes: entry.metadata.sizeBytes };
        });

        if (staleKeys.length > 0) {
          await namespace.commit({ removes: staleKeys });
        }

        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'load-many',
            'success',
            startTime,
            {
              hitCount: values.filter((value) => value !== null).length,
              keyCount: entryKeys.length,
              staleCount: staleKeys.length,
              touch: options.touch,
            },
          );
        }
        return values;
      }

      const values = await Promise.all(
        entryKeys.map((entryKey) => load(entryKey)),
      );
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'load-many',
          'success',
          startTime,
          {
            hitCount: values.filter((value) => value !== null).length,
            keyCount: entryKeys.length,
            touch: options.touch,
          },
        );
      }
      return values.map((value) =>
        value === null ? null : { data: value, sizeBytes: undefined },
      );
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'load-many',
          'error',
          startTime,
          { keyCount: entryKeys.length, touch: options.touch },
          error,
        );
      }
      onPersistentStorageError?.(error);
      return entryKeys.map(() => null);
    }
  }

  function save(entryKey: string, data: T): Promise<boolean> {
    return commit({ upserts: [{ data, key: entryKey }] });
  }

  async function replaceAll(
    entries: Array<{ data: T; key: string }>,
  ): Promise<void> {
    const replaceEntries = async (): Promise<void> => {
      const nextKeys = new Set(entries.map((entry) => entry.key));
      const currentKeys = await listKeys();
      await commit({
        removes: currentKeys.filter((key) => !nextKeys.has(key)),
        upserts: entries,
      });
    };

    if (asyncAdapter === null) {
      await runLocalStorageMutation(replaceEntries);
      return;
    }

    await replaceEntries();
  }

  function remove(entryKey: string): Promise<boolean> {
    return commit({ removes: [entryKey] });
  }

  async function removeLocalEntriesIfUnchanged(
    entries: Array<{
      key: string;
      lastAccessAt: number;
      offlineProtected: boolean;
    }>,
    context: IdleCleanupContext,
    shouldContinue?: () => boolean,
  ): Promise<LocalStorageMaintenanceRemovalResult> {
    const removedKeys = new Set<string>();
    const staleKeys = new Set<string>();
    const prefix = getPrefix();
    if (asyncAdapter !== null || prefix === false) {
      return { completed: false, removedKeys, staleKeys };
    }

    const candidates = entries.map((entry) => ({
      entryKey: entry.key,
      lastAccessAt: entry.lastAccessAt,
      offlineProtected: entry.offlineProtected,
    }));
    let entryIndex = 0;
    while (entryIndex < entries.length) {
      if (shouldContinue?.() === false) {
        return { completed: false, removedKeys, staleKeys };
      }
      if (!(await context.yieldIfNeeded())) {
        return { completed: false, removedKeys, staleKeys };
      }

      const result = await localPersistentStorage.runMaintenanceLocked(
        context,
        () => {
          if (shouldContinue?.() === false) return null;
          return localPersistentStorage.removeNamespaceEntriesIfUnchanged(
            prefix,
            candidates,
            entryIndex,
            () => context.shouldYield(),
          );
        },
      );
      if (result === null) {
        return { completed: false, removedKeys, staleKeys };
      }
      entryIndex += result.processedCount;
      for (const entryKey of result.removedEntryKeys) {
        removedKeys.add(entryKey);
      }
      for (const entryKey of result.staleEntryKeys) {
        staleKeys.add(entryKey);
      }
    }

    return { completed: true, removedKeys, staleKeys };
  }

  async function listMetadata(
    args: { order?: AsyncStorageMetadataOrder } = {},
  ): Promise<PersistentStorageNamespaceMetadata<TMetadata>[]> {
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;
    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'list-metadata',
              'skipped',
              startTime,
              { order: args.order, reason: 'inactive-session' },
            );
          }
          return [];
        }

        const entries = await namespace.listMetadata(args);
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'list-metadata',
            'success',
            startTime,
            { count: entries.length, order: args.order },
          );
        }
        return entries;
      }

      const prefix = getPrefix();
      if (prefix === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'list-metadata',
            'skipped',
            startTime,
            { order: args.order, reason: 'inactive-session' },
          );
        }
        return [];
      }

      const order = args.order ?? 'key';

      const entries = localPersistentStorage
        .listManifestEntries(prefix)
        .sort((left, right) => {
          if (order === 'key') {
            return left.entryKey.localeCompare(right.entryKey);
          }

          const direction = order === 'lru-asc' ? 1 : -1;
          if (left.lastAccessAt !== right.lastAccessAt) {
            return direction * (left.lastAccessAt - right.lastAccessAt);
          }

          return left.entryKey.localeCompare(right.entryKey);
        })
        .map((entry) => ({
          customMetadata: entry.meta
            ? // WORKAROUND: Metadata is only guaranteed to be record-shaped at runtime, and this API rebinds that validated record to the caller's metadata generic.
              __LEGIT_CAST__<TMetadata, unknown>(entry.meta)
            : // WORKAROUND: Missing metadata is represented internally as an empty record, which this API rebinds to the caller's metadata generic.
              __LEGIT_CAST__<TMetadata, Record<string, never>>({}),
          key: entry.entryKey,
          lastAccessAt: entry.lastAccessAt,
          sizeBytes: entry.sizeBytes,
          writtenAt: entry.lastAccessAt,
          version: asyncVersion,
        }));
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'list-metadata',
          'success',
          startTime,
          { count: entries.length, order },
        );
      }
      return entries;
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'list-metadata',
          'error',
          startTime,
          { order: args.order },
          error,
        );
      }
      onPersistentStorageError?.(error);
      return [];
    }
  }

  async function listMetadataByFilter(args: {
    equals: unknown;
    key: string;
    order?: AsyncStorageMetadataOrder;
  }): Promise<PersistentStorageNamespaceMetadata<TMetadata>[]> {
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;
    const operationDetails = import.meta.env.DEV
      ? { filterKey: args.key, order: args.order }
      : undefined;
    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'list-metadata-by-filter',
              'skipped',
              startTime,
              { ...operationDetails, reason: 'inactive-session' },
            );
          }
          return [];
        }

        if (typeof namespace.listMetadataByFilter === 'function') {
          const entries = await namespace.listMetadataByFilter({
            filter: { equals: args.equals, key: args.key },
            order: args.order,
          });
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'list-metadata-by-filter',
              'success',
              startTime,
              { ...operationDetails, count: entries.length },
            );
          }
          return entries;
        }

        const entries = (
          await namespace.listMetadata({ order: args.order })
        ).filter((entry) => {
          // WORKAROUND: Async metadata is normalized to a plain record before
          // reaching this fallback path.
          const metadata = __LEGIT_CAST__<Record<string, unknown>, unknown>(
            entry.customMetadata,
          );
          return metadata[args.key] === args.equals;
        });
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'list-metadata-by-filter',
            'success',
            startTime,
            { ...operationDetails, count: entries.length },
          );
        }
        return entries;
      }

      const prefix = getPrefix();
      if (prefix === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'list-metadata-by-filter',
            'skipped',
            startTime,
            { ...operationDetails, reason: 'inactive-session' },
          );
        }
        return [];
      }

      const order = args.order ?? 'key';
      const entries = localPersistentStorage
        .listManifestEntries(prefix)
        .filter((entry) => {
          const metadata = isObject(entry.meta) ? entry.meta : null;
          return metadata?.[args.key] === args.equals;
        })
        .sort((left, right) => {
          if (order === 'key') {
            return left.entryKey.localeCompare(right.entryKey);
          }

          const direction = order === 'lru-asc' ? 1 : -1;
          if (left.lastAccessAt !== right.lastAccessAt) {
            return direction * (left.lastAccessAt - right.lastAccessAt);
          }

          return left.entryKey.localeCompare(right.entryKey);
        })
        .map((entry) => ({
          customMetadata: entry.meta
            ? // WORKAROUND: Sync manifest metadata is stored as a plain record,
              // and this cast only rebinds the caller's metadata generic.
              __LEGIT_CAST__<TMetadata, unknown>(entry.meta)
            : (() => {
                // WORKAROUND: Empty metadata is represented as a shared empty
                // record, and this cast only rebinds the caller's metadata generic.
                return __LEGIT_CAST__<TMetadata, Record<string, never>>({});
              })(),
          key: entry.entryKey,
          lastAccessAt: entry.lastAccessAt,
          writtenAt: entry.lastAccessAt,
          version: asyncVersion,
        }));
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'list-metadata-by-filter',
          'success',
          startTime,
          { ...operationDetails, count: entries.length, order },
        );
      }
      return entries;
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'list-metadata-by-filter',
          'error',
          startTime,
          operationDetails,
          error,
        );
      }
      onPersistentStorageError?.(error);
      return [];
    }
  }

  async function listKeys(): Promise<string[]> {
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;
    if (asyncAdapter !== null) {
      const namespace = getAsyncNamespace();
      if (!namespace) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'list-keys',
            'skipped',
            startTime,
            { reason: 'inactive-session' },
          );
        }
        return [];
      }

      try {
        const keys = await namespace.listKeys();
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'list-keys',
            'success',
            startTime,
            { count: keys.length },
          );
        }
        return keys;
      } catch (error) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'list-keys',
            'error',
            startTime,
            undefined,
            error,
          );
        }
        onPersistentStorageError?.(error);
        return [];
      }
    }

    const entries = await listMetadata({ order: 'key' });
    const keys = entries.map((entry) => entry.key);
    if (import.meta.env.DEV) {
      logPersistentStorageOperation(
        debugContext,
        'list-keys',
        'success',
        startTime,
        { count: keys.length },
      );
    }
    return keys;
  }

  async function clear(): Promise<void> {
    const prefix = getPrefix();
    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;

    try {
      if (asyncAdapter !== null) {
        const namespace = getAsyncNamespace();
        if (!namespace) {
          if (import.meta.env.DEV) {
            logPersistentStorageOperation(
              debugContext,
              'clear',
              'skipped',
              startTime,
              { reason: 'inactive-session' },
            );
          }
          return;
        }
        await namespace.clear();
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'clear',
            'success',
            startTime,
          );
        }
        return;
      }

      if (prefix === false) {
        if (import.meta.env.DEV) {
          logPersistentStorageOperation(
            debugContext,
            'clear',
            'skipped',
            startTime,
            { reason: 'inactive-session' },
          );
        }
        return;
      }

      await runLocalStorageMutation(() => {
        localPersistentStorage.clearManifest(
          localPersistentStorage.getManifestKeyForPrefix(prefix),
        );
      });
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'clear',
          'success',
          startTime,
        );
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'clear',
          'error',
          startTime,
          undefined,
          error,
        );
      }
      onPersistentStorageError?.(error);
    }
  }

  function dispose(): void {
    // No-op for namespaced handles: debouncing lives in the store integrations.
  }

  function getAsyncAdapter(): AsyncStorageAdapter | null {
    return asyncAdapter;
  }

  async function removeEntriesIfUnchanged(
    entries: AsyncStorageNamespaceCommitConditionalRemove[],
    removeEntries: (
      adapter: AsyncStorageAdapter,
      scope: AsyncStorageNamespaceScope,
      entries: AsyncStorageNamespaceCommitConditionalRemove[],
    ) => Promise<ReadonlySet<string>>,
  ): Promise<ReadonlySet<string> | null> {
    const scope = getAsyncNamespaceScope();
    if (asyncAdapter === null || scope === null) return null;

    const startTime = import.meta.env.DEV
      ? startPersistentStorageDebugTiming(debugContext)
      : null;
    const operationDetails = import.meta.env.DEV
      ? { removes: entries.length, touches: 0, upserts: 0 }
      : undefined;
    try {
      const staleKeys = await removeEntries(asyncAdapter, scope, entries);
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'commit',
          'success',
          startTime,
          operationDetails,
        );
      }
      return staleKeys;
    } catch (error) {
      if (import.meta.env.DEV) {
        logPersistentStorageOperation(
          debugContext,
          'commit',
          'error',
          startTime,
          operationDetails,
          error,
        );
      }
      onPersistentStorageError?.(error);
      return null;
    }
  }

  return {
    getAsyncAdapter,
    commit,
    removeEntriesIfUnchanged,
    readEntry,
    load,
    loadMany,
    loadManyWithSizes,
    save,
    replaceAll,
    remove,
    listKeys,
    listMetadata,
    listMetadataByFilter,
    removeLocalEntriesIfUnchanged,
    clear,
    dispose,
  };
}

export function readStorageEntryFromLocalStorageSync<T = unknown>(
  key: string,
  version: number | undefined,
  options: LocalStorageMetadataOptions & {
    allowExpiredRead?: boolean;
    debug?: {
      context: PersistentStorageDebugContext;
      details?: Readonly<Record<string, unknown>>;
      operation: TSDFPersistentStorageDebugOperation;
    };
  },
  // WORKAROUND: The default local-storage codec is generic over unknown and simply forwards JSON-compatible values, so callers rebind it to their T when no custom codec is supplied.
  valueCodec: LocalStorageValueCodec<T> = __LEGIT_CAST__<
    LocalStorageValueCodec<T>,
    LocalStorageValueCodec<unknown>
  >(defaultLocalStorageValueCodec),
): StorageCacheEntry<T> | null {
  function logRead(
    status: PersistentStorageDebugStatus,
    reason?: string,
  ): void {
    if (!import.meta.env.DEV) return;
    if (!options.debug) return;

    const details: Record<string, unknown> = {};
    if (reason !== undefined) {
      details.reason = reason;
    }
    if (options.debug.details !== undefined) {
      Object.assign(details, options.debug.details);
    }

    logPersistentStorageOperation(
      withPersistentStorageDebugKey(options.debug.context, key),
      options.debug.operation,
      status,
      null,
      details,
    );
  }

  const metadata =
    options.metadata === 'single'
      ? localPersistentStorage.readSingleEntryMetadataByPayload(key)
      : localPersistentStorage.readNamespaceEntryMetadataByPayload(
          key,
          options.namespacePrefix,
        );

  function removeAndReturnNull(): null {
    scheduleLocalStorageRemoval(key, options);
    return null;
  }

  if (metadata === null) {
    if (import.meta.env.DEV) {
      logRead('miss', 'missing-metadata');
    }
    return null;
  }

  if (
    Date.now() - metadata.lastAccessAt >
      getManagedLocalStorageRuntimeConfig().maxAgeMs &&
    !options.allowExpiredRead
  ) {
    if (import.meta.env.DEV) {
      logRead('miss', 'expired-entry');
    }
    return removeAndReturnNull();
  }

  const raw = localPersistentStorage.readRaw(key);
  if (raw === null) {
    if (import.meta.env.DEV) {
      logRead('miss', 'missing-entry');
    }
    return removeAndReturnNull();
  }

  const entry = parseCompactLocalStorageEntry(raw);
  if (entry === null) {
    if (import.meta.env.DEV) {
      logRead('miss', 'invalid-entry');
    }
    return removeAndReturnNull();
  }

  if (!doesStorageEntryVersionMatch(entry.version, version)) {
    if (import.meta.env.DEV) {
      logRead('miss', 'version-mismatch');
    }
    return removeAndReturnNull();
  }

  const decoded = valueCodec.deserialize(entry.value);
  if (decoded === null) {
    if (import.meta.env.DEV) {
      logRead('miss', 'decode-failed');
    }
    return removeAndReturnNull();
  }

  if (import.meta.env.DEV) {
    logRead('success');
  }
  return {
    data: decoded,
    timestamp: metadata.lastAccessAt,
    ...(entry.version !== undefined ? { version: entry.version } : {}),
  };
}

function doesStorageEntryVersionMatch(
  entryVersion: number | undefined,
  expectedVersion: number | undefined,
): boolean {
  if (expectedVersion === undefined) {
    return entryVersion === undefined;
  }

  return entryVersion === expectedVersion;
}

/**
 * Gets the storage key for a given session and store name.
 * Exported for use by store persistence integrations.
 */
export function getStorageKeyForStore(
  sessionKey: string,
  storeName: string,
): string {
  return getStorageKey(sessionKey, storeName);
}

export function getStoragePrefixForStoreNamespace(
  sessionKey: string,
  storeName: string,
  entryPrefix: string,
): string {
  return `${getStorageKey(sessionKey, storeName)}.${entryPrefix}.`;
}

export function createProtectedStorageKey(
  sessionKey: string,
  storeName: string,
  kind: string,
  key: string,
  backend: 'async' | 'localStorage' = 'localStorage',
): string {
  if (backend === 'localStorage') {
    if (kind === 'document' && key === DOCUMENT_PERSISTED_ENTRY_KEY) {
      return getStorageKeyForStore(sessionKey, storeName);
    }

    return `${getStoragePrefixForStoreNamespace(
      sessionKey,
      storeName,
      kind,
    )}${key}`;
  }

  return serializeProtectedRef({
    sessionKey,
    storeName,
    kind: ensureAsyncNamespaceKind(kind),
    key,
  });
}

export function readManifestPayloadMeta(meta: unknown): unknown {
  if (typeof meta !== 'object' || meta === null || !('p' in meta)) {
    return undefined;
  }

  return meta.p;
}

/** Clears all persistent storage entries for a given session key and adapter. */
export async function clearSessionStorage(
  sessionKey: string,
  adapter: StorageAdapter,
): Promise<void> {
  try {
    if (adapter === 'local-sync') {
      localPersistentStorage.clearSession(sessionKey);
    } else {
      // The rest is cleared even when the adapter fails, e.g. an IndexedDB
      // given up on after it stopped responding
      try {
        await adapter.clearSession(sessionKey);
      } finally {
        await runLocalStorageMutation(() => {
          const sessionOfflineStatusKey = getStorageKey(
            sessionKey,
            OFFLINE_SESSION_STATUS_STORE_NAME,
          );
          localPersistentStorage.clearManifest(
            localPersistentStorage.getManifestKeyForSingle(
              sessionOfflineStatusKey,
            ),
          );
        });
      }
    }
  } finally {
    await clearRegisteredOfflineUploadStorage(sessionKey);
  }
}

/**
 * Clears all persistent storage entries for a given session key across
 * built-in adapters, including the files staged with the built-in
 * `opfsOfflineUploadAdapter`.
 */
export async function clearAllSessionStorage(
  sessionKey: string,
): Promise<void> {
  const {
    indexedDbPersistentStorage,
    opfsOfflineUploadAdapter,
    opfsPersistentStorage,
  } = await import('./asyncStorageAdapters');

  // Every cleanup runs to its end before a failure is thrown, e.g. the
  // staged files are removed when IndexedDB was given up on
  const results = await Promise.allSettled([
    clearSessionStorage(sessionKey, 'local-sync'),
    clearSessionStorage(sessionKey, opfsPersistentStorage),
    clearSessionStorage(sessionKey, indexedDbPersistentStorage),
    // `clearSessionStorage` only reaches the upload adapters of sessions
    // whose offline session was created since the page loaded
    opfsOfflineUploadAdapter.clearSession(sessionKey),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

/** How long `resetPersistentStorage` waits for OPFS to remove its files. */
const RESET_OPFS_TIMEOUT_MS = 3_000;

async function removeOpfsDirectory(name: string): Promise<void> {
  try {
    const root = await getNavigatorStorageDirectoryIfAvailable();
    await root?.removeEntry(name, { recursive: true });
  } catch {
    // Absent, or OPFS is unavailable: nothing to remove
  }
}

/**
 * Deletes everything TSDF stored on the device, in every session, for a
 * manual "reset local data" action: the cached data and the offline queues
 * of the stores using `'local-sync'`, the built-in IndexedDB adapters or
 * `opfsPersistentStorage`, and the files staged with
 * `opfsOfflineUploadAdapter`. Custom adapters (`createAsyncStorageAdapter`)
 * and custom upload adapters are not reached: their data is the app's to
 * clear.
 *
 * Works when IndexedDB stopped responding, or is only slow: nothing waits
 * for IndexedDB. The device moves to fresh IndexedDB databases, and the
 * previous ones are deleted in the background, also on later page loads
 * until it succeeds. IndexedDB disabled on the device after it stopped
 * responding is tried again. OPFS is given at most 3 seconds to remove its
 * files; what it could not remove by then stays, cached data until the
 * regular expiry and offline queues until they are sent.
 *
 * Changes that were not sent yet are lost, those queued offline included.
 * To ask the user first, check the offline work of each session, e.g.
 * `getGlobalOfflineEntities(sessionKey)` (entities with `pendingMutations`
 * or that require a resolution) and the store manager's
 * `getOfflineUploads()`. Only what this page has read is known: on an
 * IndexedDB that does not answer, the queue of an earlier page load may not
 * be readable at all.
 *
 * Reload the page right after it settles. Until then, every persistence read
 * of the page misses and every write is dropped, so nothing of before the
 * reset is written back; offline changes made meanwhile are kept in memory
 * only, which holds the store manager's `blockWindowClose`. Other tabs keep
 * the state they hold and should be reloaded too.
 *
 * Only `localStorage` keys TSDF owns are removed (those starting with
 * `tsdf.`), so the app's own keys, e.g. a login token, are kept. IndexedDB
 * databases of custom adapters (`createIndexedDbPersistentStorage({
 * databaseName })`) are covered when the adapter was created in the page, or
 * when it stopped responding on this device before.
 */
export async function resetPersistentStorage(): Promise<void> {
  // First, so no write of the page lands after the data is removed
  markPersistentStorageReset();
  clearAllAsyncStorageReadCaches();
  // Before the IndexedDB recovery state is written, so a `localStorage` full
  // of TSDF data has room for it
  removeAllManagedLocalStorageEntries();
  moveIndexedDbStorageToFreshDatabases();

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([
      removeOpfsDirectory(OPFS_ROOT_DIR),
      removeOpfsDirectory(OPFS_UPLOADS_ROOT_DIR),
    ]),
    new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, RESET_OPFS_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timeoutId);
}

/** Touches requested since the last flush, keyed by payload key. */
let pendingLocalStorageTouches = new Map<string, LocalStorageMetadataOptions>();
let cancelPendingLocalStorageTouchFlush: (() => void) | null = null;

/**
 * Refreshes the timestamp of a localStorage cache entry to track last access time.
 * Used by store persistence setup functions after successful sync reads.
 *
 * Touches are collected and written in one idle task, with one manifest write
 * per namespace: hydration reads many entries at once, and writing the
 * manifest once per entry made it quadratic.
 */
export function refreshLocalStorageTimestamp(
  key: string,
  options: LocalStorageMetadataOptions,
): void {
  pendingLocalStorageTouches.set(key, options);
  cancelPendingLocalStorageTouchFlush ??= scheduleIdleCleanup(
    flushPendingLocalStorageTouches,
  );
}

function flushPendingLocalStorageTouches(): void {
  cancelPendingLocalStorageTouchFlush = null;
  const touches = pendingLocalStorageTouches;
  pendingLocalStorageTouches = new Map();

  void localPersistentStorage
    .runLocked(() => {
      const now = Date.now();
      const namespaceTouches = new Map<string, string[]>();

      for (const [key, options] of touches) {
        if (shouldThrottleLocalStorageTouch(key, now)) continue;

        if (options.metadata === 'single') {
          if (localPersistentStorage.touchSingleEntry(key)) {
            recordLocalStorageTouch(key, now);
          }
          continue;
        }

        const keys = namespaceTouches.get(options.namespacePrefix);
        if (keys) {
          keys.push(key);
        } else {
          namespaceTouches.set(options.namespacePrefix, [key]);
        }
      }

      for (const [namespacePrefix, keys] of namespaceTouches) {
        for (const key of localPersistentStorage.touchNamespaceEntries(
          keys,
          namespacePrefix,
        )) {
          recordLocalStorageTouch(key, now);
        }
      }
    })
    .catch(handleManagedLocalStorageBackgroundError);
}

/**
 * Resets persistent-storage maintenance and expiration-tracking state.
 *
 * Exported for test cleanup, but restart-style tests should prefer
 * `resetSessionForTests()` from `tests/utils/resetSessionForTests.ts` so this
 * low-level reset stays coordinated with the other session/runtime resets.
 */
export function resetExpirationScanTracking(): void {
  localStorageMaintenanceGeneration++;
  cancelScheduledLocalStorageExpirationScan?.();
  cancelScheduledLocalStorageExpirationScan = null;
  cancelScheduledLocalStorageMaintenance?.();
  cancelScheduledLocalStorageMaintenance = null;
  activeLocalStorageMaintenanceContext?.cancel();
  activeLocalStorageMaintenanceContext = null;
  localStorageMaintenanceRunning = false;
  for (const entry of scheduledAsyncMaintenance.values()) {
    entry.cancel?.();
    entry.activeContext?.cancel();
  }
  scheduledAsyncMaintenance.clear();
  localStorageGlobalMaintenanceRequested = false;
  scheduledLocalStorageMaintenanceManifestKeys = new Set<string>();
  storesWithHandledLocalStorageLeftovers = new Set<string>();
  localStorageExpirationScanScheduled = false;
  localStorageTouchTimestamps = new Map<string, number>();
  cancelPendingLocalStorageTouchFlush?.();
  cancelPendingLocalStorageTouchFlush = null;
  pendingLocalStorageTouches = new Map();
  resetManagedLocalStorageState();
}

export async function readProtectedStorageKeys(
  adapter: StorageAdapter,
  sessionKey: string,
  debugLogger?: TSDFDebugLogger,
): Promise<Set<string>> {
  const debugContext = import.meta.env.DEV
    ? createPersistentStorageDebugContext(
        adapter,
        '_offline_',
        debugLogger,
        undefined,
        undefined,
        '__internal.protected',
      )
    : undefined;
  const startTime = import.meta.env.DEV
    ? startPersistentStorageDebugTiming(debugContext)
    : null;

  if (adapter === 'local-sync') {
    const keys = localPersistentStorage.readProtectedStorageKeys(sessionKey);
    if (import.meta.env.DEV) {
      logPersistentStorageOperation(
        debugContext,
        'read-protected-keys',
        'success',
        startTime,
        { count: keys.size, sessionKey },
      );
    }
    return keys;
  }

  try {
    const keys = await adapter.readProtectedStorageKeys(sessionKey);
    if (import.meta.env.DEV) {
      logPersistentStorageOperation(
        debugContext,
        'read-protected-keys',
        'success',
        startTime,
        { count: keys.size, sessionKey },
      );
    }
    return keys;
  } catch (error) {
    if (import.meta.env.DEV) {
      logPersistentStorageOperation(
        debugContext,
        'read-protected-keys',
        'error',
        startTime,
        { sessionKey },
        error,
      );
    }
    throw error;
  }
}

export function scheduleAsyncStorageMaintenance(
  maintenanceKey: string,
  callback: (context: IdleCleanupContext) => Promise<void>,
): void {
  const existing = scheduledAsyncMaintenance.get(maintenanceKey);
  if (existing) {
    existing.callback = callback;
    if (existing.running) {
      existing.rerunRequested = true;
      return;
    }
    if (existing.cancel !== null) return;
  }

  const entry = existing ?? {
    activeContext: null,
    cancel: null,
    callback,
    running: false,
    rerunRequested: false,
  };
  entry.callback = callback;
  scheduledAsyncMaintenance.set(maintenanceKey, entry);

  entry.cancel = scheduleIdleCleanup((deadline) => {
    entry.cancel = null;
    entry.running = true;
    const context = createIdleCleanupContext(deadline);
    entry.activeContext = context;

    void entry.callback(context).finally(() => {
      context.cancel();
      if (entry.activeContext === context) {
        entry.activeContext = null;
      }
      entry.running = false;
      if (scheduledAsyncMaintenance.get(maintenanceKey) !== entry) return;
      if (entry.rerunRequested) {
        entry.rerunRequested = false;
        scheduleAsyncStorageMaintenance(maintenanceKey, entry.callback);
        return;
      }

      scheduledAsyncMaintenance.delete(maintenanceKey);
    });
  });
}
