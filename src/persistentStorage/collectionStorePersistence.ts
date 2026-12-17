import { filterAndMap } from '@ls-stack/utils/arrayUtils';
import { type __LEGIT_ANY__ } from '@ls-stack/utils/saferTyping';
import type { Store } from 't-state';
import type {
  TSFDCollectionItem,
  TSFDCollectionState,
} from '../collectionStore/collectionStore';
import { getPayloadKey } from '../utils/getPayloadKey';
import type { ValidPayload, ValidStoreState } from '../utils/storeShared';
import {
  ASYNC_STORAGE_MAX_AGE_MS,
  buildPersistedStaticPolicy,
  estimateManagedAsyncStorageEntrySizeBytes,
  getAsyncStorageMaintenanceRemoveBatchSize,
  getProtectedKeysFromMetadata,
  isAsyncStorageMetadataOfflineProtected,
  mergeManagedAsyncStorageCustomMetadata,
  readAsyncStorageNamespaceIndexStateUsingDriver,
  registerAsyncStartupStoreCleanup,
  removeAsyncStorageNamespaceEntriesIfUnchanged,
  serializeProtectedRef,
  unregisterAsyncStartupStoreCleanup,
  type AsyncStartupCleanupScopePlan,
  type AsyncStartupCleanupStoreDeletePlan,
} from './asyncStorageAdapter';
import {
  ASYNC_NAMESPACE_INDEX_RECORD_KEY,
  getPayloadRecordKey,
} from './asyncStorageShared';
import { createCompactLocalStorageEntry } from './compactLocalStorageEntry';
import { isManagedLocalStorageEntryOfflineProtected } from './localStorageMetadata';
import { getGlobalOfflineStatus } from './offline/sessionCoordinator';
import { getSessionProtectedKeysSnapshot } from './offline/sessionProtectionRegistry';
import type {
  AnyOfflineOperationDefinition,
  CollectionOfflineEntityRef,
} from './offline/types';
import {
  convertStoreDataForPersistence,
  normalizePersistentStorageDataSchema,
  parsePersistedCollectionItemData,
  parsePersistedStoreData,
  type NormalizedPersistentStorageDataSchema,
  type ParsedPersistedCollectionItemData,
} from './parsePersistedData';
import {
  createShouldIgnoreItemPredicate,
  createTimedKeySet,
  deepFreezeRestoredValue,
  getSizesWhenAllFitByteBudget,
  keepEntriesWithinByteBudget,
  keepEntriesWithinByteBudgetDuringIdle,
  removeAsyncMaintenanceEntriesIfUnchanged,
  serializeJsonForStorage,
  awaitRestoreResults,
  trackRestoreRead,
} from './persistenceUtils';
import { getDefaultMaxBytesForScope } from './persistentStorageDefaults';
import {
  assertValidPersistentStoreName,
  createPersistentStorageDebugContext,
  createPersistentStorageNamespaceHandle,
  getLocalStorageAdapter,
  isOfflineNetworkModeActiveSync,
  getStoragePrefixForStoreNamespace,
  listAllPersistentStorageNamespaceMetadata,
  readManifestPayloadMeta,
  readStorageEntryFromLocalStorageSync,
  refreshLocalStorageTimestamp,
  scheduleAsyncStorageMaintenance,
  scheduleLocalStorageMaintenance,
  scheduleLocalStorageRemoval,
} from './persistentStorageManager';
import {
  logPersistentStorageQuotaCleanup,
  type QuotaCleanupPhase,
} from './quotaDebug';
import type { IdleCleanupContext } from './scheduleIdleCleanup';
import { COLLECTION_STORAGE_ENTRY_PREFIX } from './storageEntryPrefixes';
import type {
  AsyncStorageDriver,
  AsyncStorageNamespaceScope,
  PersistedCollectionItemData,
  ResolvedCollectionPersistentStorageConfig,
} from './types';
import { validatePayloadWithSchema } from './validatePayloadWithSchema';

const SAVE_DEBOUNCE_MS = 1000;
const MAINTENANCE_SCAN_CHUNK_SIZE = 25;
/** How many items a restore reads from async storage at a time */
const ITEM_RESTORE_CHUNK_SIZE = 100;

type CollectionPersistenceOfflineOperations<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> =
  | (Record<
      string,
      AnyOfflineOperationDefinition & {
        getEntityRefs: (ctx: {
          input: __LEGIT_ANY__;
        }) => CollectionOfflineEntityRef<ItemPayload>[];
      }
    > &
      ([ItemState | ItemPayload] extends [never] ? never : unknown))
  | null;

function toCollectionItemState<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  StorageState = unknown,
>(
  persisted: ParsedPersistedCollectionItemData<ItemPayload>,
  dataSchema: NormalizedPersistentStorageDataSchema<ItemState, StorageState>,
  shouldIgnoreItem: (payload: ItemPayload) => boolean,
): TSFDCollectionItem<ItemState, ItemPayload> | null {
  const validated = parsePersistedStoreData(persisted.data, dataSchema);
  if (validated === null) return null;

  if (shouldIgnoreItem(persisted.payload)) return null;

  return {
    data: validated,
    error: null,
    payload: persisted.payload,
    refetchOnMount: 'lowPriority',
    status: 'success',
    wasLoaded: true,
  };
}

type CollectionPersistenceSetup<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> = {
  createInitialState(
    baseState: TSFDCollectionState<ItemState, ItemPayload>,
  ): TSFDCollectionState<ItemState, ItemPayload>;
  attach(store: Store<TSFDCollectionState<ItemState, ItemPayload>>): void;
  maybeHydrateItems(itemKeys: string[]): Promise<boolean[]>;
  /**
   * Resolves after a few seconds at most, as a cache miss, for a fetch that
   * waits for the cache: the read goes on, and restores what is still missing
   * from the state when it answers. `waitForStorage` waits for the read
   * however slow storage is, for callers that need what it holds (offline
   * replay, pending offline items).
   */
  preloadItems(
    itemKeys: string[],
    waitForStorage?: boolean,
  ): Promise<boolean[]>;
  getHydratedItemKeys(this: void): string[];
  readHydratedItem(
    this: void,
    itemKey: string,
  ): TSFDCollectionItem<ItemState, ItemPayload> | undefined;
  hasAsyncPreload: boolean;
  /**
   * Keys of the items in state restored from storage that were not
   * refreshed with server data since. The store removes the keys it fetches.
   */
  restoredItemKeys: Set<string>;
  dispose(): void;
  clear(): Promise<void>;
};

export function setupCollectionPersistence<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  TOfflineOperations extends CollectionPersistenceOfflineOperations<
    ItemState,
    ItemPayload
  > = null,
  StorageState = unknown,
>(
  config: ResolvedCollectionPersistentStorageConfig<
    ItemState,
    ItemPayload,
    StorageState,
    TOfflineOperations
  >,
  options: { getItemKey?: (payload: ItemPayload) => string } = {},
): CollectionPersistenceSetup<ItemState, ItemPayload> {
  assertValidPersistentStoreName(config.storeName);

  const version = config.version;
  const defaultMaxBytes = getDefaultMaxBytesForScope(
    config.adapter,
    'collection.item',
  );
  const maxBytes = config.maxBytes ?? defaultMaxBytes;
  const resolveItemKey =
    options.getItemKey ?? ((payload: ItemPayload) => getPayloadKey(payload));
  const pinnedItemKeys = new Set(
    (config.pinnedItems ?? []).map((payload) => resolveItemKey(payload)),
  );
  const shouldIgnoreItem = createShouldIgnoreItemPredicate(
    config.ignoreItems,
    resolveItemKey,
  );
  const hasIgnoreItemFilter = config.ignoreItems !== undefined;
  const storageAdapter = config.adapter;
  const localStorageAdapter = getLocalStorageAdapter(storageAdapter);
  const asyncStorageAdapter =
    storageAdapter === 'local-sync' ? null : storageAdapter;
  const persistedStaticPolicy =
    localStorageAdapter === null
      ? buildPersistedStaticPolicy(
          config.maxBytes,
          defaultMaxBytes,
          pinnedItemKeys,
        )
      : null;
  const persistentConfig = config;
  const dataSchema = normalizePersistentStorageDataSchema(config.schema);
  const itemStorageValueCodec = {
    serialize: (
      data: PersistedCollectionItemData<ItemState | StorageState>,
    ) => ({ d: data.data, p: data.payload }),
    deserialize: (value: unknown, metadata?: { p?: unknown }) =>
      typeof value === 'object' &&
      value !== null &&
      'd' in value &&
      ('p' in value || metadata?.p !== undefined)
        ? parsePersistedCollectionItemData(
            { data: value.d, payload: 'p' in value ? value.p : metadata?.p },
            config.payloadSchema,
            dataSchema,
          )
        : null,
  };
  const asyncItemStorageValueCodec = {
    // A save writes the JSON `serializeStateItem` made of this value
    // (`serializedValue`) instead of serializing it again: a change here has
    // to change what it serializes too
    serialize: (data: PersistedCollectionItemData<ItemState | StorageState>) =>
      data.data,
    deserialize: (value: unknown, metadata?: { p?: unknown }) =>
      metadata?.p !== undefined
        ? parsePersistedCollectionItemData(
            { data: value, payload: metadata.p },
            config.payloadSchema,
            dataSchema,
          )
        : null,
  };

  const namespace = createPersistentStorageNamespaceHandle<
    PersistedCollectionItemData<ItemState | StorageState>,
    { p?: unknown }
  >(
    { ...persistentConfig, entryPrefix: COLLECTION_STORAGE_ENTRY_PREFIX },
    {
      asyncValueCodec: asyncItemStorageValueCodec,
      getManifestMeta: (data) => ({ p: data.payload }),
      valueCodec: itemStorageValueCodec,
    },
  );

  const quotaCleanupAdapter: 'async' | 'local-sync' =
    localStorageAdapter === null ? 'async' : 'local-sync';

  function logByteBudgetCleanup(
    phase: QuotaCleanupPhase,
    totalEntries: number,
    keptKeys: Set<string>,
    unprotectedBytes: number,
  ): void {
    const logger = config.logger;
    if (!logger) return;
    const evictedEntries = totalEntries - keptKeys.size;
    if (evictedEntries === 0) return;

    logPersistentStorageQuotaCleanup({
      adapter: quotaCleanupAdapter,
      logger,
      evictedEntries,
      keptEntries: keptKeys.size,
      maxBytes,
      namespaceKind: 'collection.item',
      phase,
      quota: 'maxBytes',
      storeName: config.storeName,
      totalEntries,
      unprotectedBytes,
    });
  }

  function getAsyncNamespaceScope():
    | (AsyncStorageNamespaceScope & { kind: 'collection.item' })
    | null {
    if (asyncStorageAdapter === null) return null;
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return null;

    return { kind: 'collection.item', sessionKey, storeName: config.storeName };
  }

  function estimateAsyncEntrySizeBytes(args: {
    itemKey: string;
    lastAccessAt: number;
    protectedKeysSnapshotSet?: Set<string> | null;
    value: PersistedCollectionItemData<unknown>;
    currentCustomMetadata?: Record<string, unknown>;
    /** The JSON of `value.data`, when the caller already has it */
    serializedData?: string;
  }): number {
    const asyncNamespaceScope = getAsyncNamespaceScope();
    if (asyncNamespaceScope === null) {
      return JSON.stringify(args.value).length;
    }

    const serializedData =
      args.serializedData ?? JSON.stringify(args.value.data);
    const customMetadata = mergeManagedAsyncStorageCustomMetadata(
      args.currentCustomMetadata,
      { p: args.value.payload },
      args.protectedKeysSnapshotSet,
      asyncNamespaceScope,
      args.itemKey,
    );

    return estimateManagedAsyncStorageEntrySizeBytes(
      serializedData,
      args.lastAccessAt,
      version ?? 1,
      customMetadata,
    );
  }

  let storeRef: Store<TSFDCollectionState<ItemState, ItemPayload>> | null =
    null;
  let unsubscribe: (() => void) | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let suppressedPersistedStateFlushes = 0;
  const pendingPreloads = new Map<string, Promise<boolean>>();
  // The async storage preloads asked for in the current tick, read together
  let preloadBatch: {
    itemKeys: string[];
    promise: Promise<Map<string, boolean>>;
  } | null = null;
  const persistedSnapshotByKey = new Map<string, string>();
  // What each item of the state was last serialized as: a save only
  // serializes the items that changed since then, instead of all of them
  const serializedStateItemByKey = new Map<
    string,
    {
      data: ItemState;
      payload: ItemPayload;
      snapshot: string;
      value: PersistedCollectionItemData<ItemState | StorageState>;
    }
  >();
  // The item parsed from each kept snapshot, until the item is restored into
  // the state: a restore reads it once for the persisted fallback shown on the
  // first render and again when it restores the item, and each read would
  // otherwise parse and validate the snapshot again
  const parsedItemBySnapshotKey = new Map<
    string,
    { item: TSFDCollectionItem<ItemState, ItemPayload>; snapshot: string }
  >();
  const persistedSizeBytesByKey = new Map<string, number>();
  const hydratedPersistedKeys = new Set<string>();
  const restoredItemKeys = new Set<string>();
  const syncHydrationMissCache = createTimedKeySet();
  let knownPersistedKeys: Set<string> | null = null;
  // The oldest last access among the entries the last save's metadata listing
  // kept, in the session it listed. Entries only get newer after it (writes
  // and touches), so none can reach the max age before this one does.
  let oldestListedLastAccess: {
    lastAccessAt: number;
    sessionKey: string;
  } | null = null;
  let maintenanceManifestKey: string | null = null;

  function isOfflineNetworkActive(): boolean {
    return isOfflineNetworkModeActiveSync(config.offline?.session.getConfig());
  }

  /**
   * Whether the session is offline, for a restore still waiting for storage
   * at its deadline: the status it already has, without running the app's
   * network detection again.
   */
  function isOfflineAtRestoreDeadline(): boolean {
    const sessionKey = config.offline?.session.getSessionKey() ?? false;
    return (
      sessionKey !== false && getGlobalOfflineStatus(sessionKey).isOfflineMode
    );
  }

  function clearSaveTimer(): void {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function getCollectionPrefix(): string | false {
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return false;

    return getStoragePrefixForStoreNamespace(
      sessionKey,
      config.storeName,
      COLLECTION_STORAGE_ENTRY_PREFIX,
    );
  }

  function syncMaintenanceRegistration(): void {
    if (localStorageAdapter === null) return;

    const prefix = getCollectionPrefix();
    if (prefix === false) return;

    const nextManifestKey = localStorageAdapter.getManifestKeyForPrefix(prefix);
    if (maintenanceManifestKey === nextManifestKey) return;

    if (maintenanceManifestKey !== null) {
      localStorageAdapter.unregisterMaintenanceCallback(maintenanceManifestKey);
    }

    maintenanceManifestKey = nextManifestKey;
    localStorageAdapter.registerMaintenanceCallback(
      maintenanceManifestKey,
      evictStoredItems,
    );
  }

  async function planAsyncStartupCleanup(args: {
    discoveredScopes: Array<{
      knownRecordKeys: string[] | null;
      scope: AsyncStorageNamespaceScope;
    }>;
    driver: AsyncStorageDriver;
    now: number;
  }): Promise<{
    scopePlans: AsyncStartupCleanupScopePlan[];
    storeDeletePlans: AsyncStartupCleanupStoreDeletePlan[];
  }> {
    const discoveredScope = args.discoveredScopes.find(
      ({ scope }) => scope.kind === 'collection.item',
    );
    if (discoveredScope === undefined) {
      return { scopePlans: [], storeDeletePlans: [] };
    }

    const { scope } = discoveredScope;
    const indexState = await readAsyncStorageNamespaceIndexStateUsingDriver(
      args.driver,
      scope,
      discoveredScope.knownRecordKeys,
    );

    if (!indexState.valid || indexState.entries === null) {
      return { scopePlans: [], storeDeletePlans: [] };
    }

    const deleteKeys = new Set<string>();
    const nextEntries = new Map(indexState.entries);
    let indexChanged = false;
    const staticPolicyChanged =
      JSON.stringify(indexState.staticPolicy) !==
      JSON.stringify(persistedStaticPolicy);

    for (const [key, metadata] of indexState.entries) {
      const payload = validatePayloadWithSchema(
        config.payloadSchema,
        readManifestPayloadMeta(metadata.customMetadata),
      );
      if (payload === null || shouldIgnoreItem(payload)) {
        deleteKeys.add(getPayloadRecordKey(key));
        nextEntries.delete(key);
        indexChanged = true;
      }
    }

    const effectiveStaticPolicy =
      persistedStaticPolicy ?? indexState.staticPolicy;
    if (effectiveStaticPolicy?.maxBytes !== undefined) {
      const protectedItemKeys = getProtectedKeysFromMetadata(
        [...nextEntries.entries()].map(([key, metadata]) => ({
          customMetadata: metadata.customMetadata,
          key,
        })),
      );
      const candidateEntries = [...nextEntries.entries()].map(
        ([itemKey, metadata]) => ({
          itemKey,
          lastAccessAt: metadata.lastAccessAt,
          protected: protectedItemKeys.has(itemKey),
          sizeBytes: rememberPersistedMetadataSize(itemKey, metadata.sizeBytes),
        }),
      );
      const { keptKeys, unprotectedBytes } = keepEntriesWithinByteBudget(
        candidateEntries,
        (entry) => entry.itemKey,
        (entry) => entry.lastAccessAt,
        (entry) => entry.sizeBytes,
        (entry) => pinnedItemKeys.has(entry.itemKey),
        (entry) => entry.protected,
        effectiveStaticPolicy.maxBytes,
      );
      logByteBudgetCleanup(
        'startup-cleanup',
        candidateEntries.length,
        keptKeys,
        unprotectedBytes,
      );

      for (const { itemKey } of candidateEntries) {
        if (keptKeys.has(itemKey)) continue;
        deleteKeys.add(getPayloadRecordKey(itemKey));
        nextEntries.delete(itemKey);
        indexChanged = true;
      }
    }

    if (!indexChanged && !staticPolicyChanged) {
      return { scopePlans: [], storeDeletePlans: [] };
    }

    if (nextEntries.size === 0) {
      deleteKeys.add(ASYNC_NAMESPACE_INDEX_RECORD_KEY);
    }

    return {
      scopePlans: [
        {
          deleteKeys: [...deleteKeys],
          persistEntries: nextEntries.size > 0 ? nextEntries : null,
          persistStaticPolicy:
            nextEntries.size > 0 ? persistedStaticPolicy : undefined,
          scope,
        } satisfies AsyncStartupCleanupScopePlan,
      ],
      storeDeletePlans: [],
    };
  }

  async function ensureKnownPersistedKeys(): Promise<Set<string>> {
    if (knownPersistedKeys !== null) return knownPersistedKeys;

    knownPersistedKeys = new Set(await namespace.listKeys());
    return knownPersistedKeys;
  }

  function rememberPersistedMetadataSize(
    itemKey: string,
    sizeBytes: number | undefined,
  ): number {
    const resolvedSizeBytes = sizeBytes ?? persistedSizeBytesByKey.get(itemKey);
    if (resolvedSizeBytes !== undefined) {
      persistedSizeBytesByKey.set(itemKey, resolvedSizeBytes);
      return resolvedSizeBytes;
    }

    return 0;
  }

  function getLocalStorageEntrySizeBytes(
    value: PersistedCollectionItemData<unknown>,
  ): number {
    return serializeJsonForStorage(
      createCompactLocalStorageEntry(
        { d: value.data, p: value.payload },
        version,
      ),
    ).sizeBytes;
  }

  function getKnownPersistedBytes(
    itemKeys: ReadonlySet<string> | null,
  ): number | null {
    if (itemKeys === null) return null;

    let totalBytes = 0;
    for (const itemKey of itemKeys) {
      const sizeBytes = persistedSizeBytesByKey.get(itemKey);
      if (sizeBytes === undefined) return null;
      totalBytes += sizeBytes;
    }

    return totalBytes;
  }

  /**
   * The value an item is saved as, and its snapshot. An item of the state is
   * only serialized when it changed since it was last serialized: `dataJson`
   * (the JSON of the data alone) is set in that case.
   *
   * An item that a save read back from storage (`isStateItem` false) is
   * parsed again by every save, so what it is serialized as is not kept:
   * that would only hold in memory what was evicted from it.
   */
  function serializeStateItem(
    itemKey: string,
    data: ItemState,
    payload: ItemPayload,
    isStateItem: boolean,
  ): {
    dataJson?: string;
    snapshot: string;
    value: PersistedCollectionItemData<ItemState | StorageState>;
  } | null {
    const cached = isStateItem
      ? serializedStateItemByKey.get(itemKey)
      : undefined;
    if (
      cached !== undefined &&
      cached.data === data &&
      cached.payload === payload
    ) {
      return cached;
    }

    const converted = convertStoreDataForPersistence(data, dataSchema);
    if (!converted.ok) {
      config.onPersistentStorageError?.(converted.error);
      return null;
    }

    const value = { data: converted.value, payload };
    const dataJson = JSON.stringify(converted.value);
    // Same as `JSON.stringify(value)`, without serializing the data again
    let snapshot = `{"data":${dataJson},"payload":${JSON.stringify(payload)}}`;
    // An unchanged item keeps the snapshot it is stored with, so the same
    // content is not kept twice in memory
    const storedSnapshot = persistedSnapshotByKey.get(itemKey);
    if (storedSnapshot === snapshot) snapshot = storedSnapshot;

    if (isStateItem) {
      serializedStateItemByKey.set(itemKey, { data, payload, snapshot, value });
    }
    return { dataJson, snapshot, value };
  }

  function rememberHydratedItem(
    itemKey: string,
    persisted: PersistedCollectionItemData<unknown>,
    // The size the entry was stored with, when the adapter keeps it
    storedSizeBytes?: number,
  ): void {
    hydratedPersistedKeys.add(itemKey);
    syncHydrationMissCache.clear(itemKey);
    const snapshot = JSON.stringify(persisted);
    persistedSnapshotByKey.set(itemKey, snapshot);
    if (localStorageAdapter !== null) {
      persistedSizeBytesByKey.set(
        itemKey,
        getLocalStorageEntrySizeBytes(persisted),
      );
    } else {
      persistedSizeBytesByKey.set(
        itemKey,
        storedSizeBytes ??
          estimateAsyncEntrySizeBytes({
            itemKey,
            lastAccessAt: Date.now(),
            value: persisted,
          }),
      );
    }
    knownPersistedKeys?.add(itemKey);
  }

  function forgetPersistedItem(itemKey: string): void {
    hydratedPersistedKeys.delete(itemKey);
    persistedSnapshotByKey.delete(itemKey);
    parsedItemBySnapshotKey.delete(itemKey);
    persistedSizeBytesByKey.delete(itemKey);
    knownPersistedKeys?.delete(itemKey);
  }

  /**
   * Writes hydrated items to the store in a single update, so restoring a
   * large batch copies the state and notifies subscribers once instead of
   * once per item.
   */
  function materializeHydratedItems(
    entries: [
      itemKey: string,
      item: TSFDCollectionItem<ItemState, ItemPayload>,
    ][],
  ): void {
    if (!storeRef || entries.length === 0) return;

    for (const [itemKey] of entries) {
      restoredItemKeys.add(itemKey);
      parsedItemBySnapshotKey.delete(itemKey);
    }
    // A plain copy of the state instead of a draft of it, which also copies it
    // and then looks for changes in every item. The items are frozen like a
    // store update freezes what it adds to the state: an item left unfrozen is
    // frozen by the next update of the store, which then walks every restored
    // item in a single task.
    const nextState = { ...storeRef.state };
    for (const [itemKey, item] of entries) {
      nextState[itemKey] = deepFreezeRestoredValue(item);
    }
    suppressedPersistedStateFlushes++;
    storeRef.setState(nextState);
  }

  function parseHydratedItemSnapshot(
    snapshot: string,
  ): TSFDCollectionItem<ItemState, ItemPayload> | undefined {
    try {
      const persisted = parsePersistedCollectionItemData(
        JSON.parse(snapshot),
        config.payloadSchema,
        dataSchema,
      );
      return persisted
        ? (toCollectionItemState(persisted, dataSchema, shouldIgnoreItem) ??
            undefined)
        : undefined;
    } catch {
      return undefined;
    }
  }

  function readRememberedHydratedItem(
    itemKey: string,
  ): TSFDCollectionItem<ItemState, ItemPayload> | undefined {
    const snapshot = persistedSnapshotByKey.get(itemKey);
    if (!snapshot) return undefined;

    const parsed = parsedItemBySnapshotKey.get(itemKey);
    if (parsed?.snapshot === snapshot) return parsed.item;

    const item = parseHydratedItemSnapshot(snapshot);
    if (!item) {
      forgetPersistedItem(itemKey);
      return undefined;
    }

    parsedItemBySnapshotKey.set(itemKey, { item, snapshot });
    return item;
  }

  function readHydratedLocalStorageItem(
    itemKey: string,
  ): TSFDCollectionItem<ItemState, ItemPayload> | undefined {
    if (localStorageAdapter === null) return undefined;
    if (syncHydrationMissCache.has(itemKey)) return undefined;

    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return undefined;

    const prefix = getCollectionPrefix();
    if (prefix === false) return undefined;

    const storageKey = `${prefix}${itemKey}`;
    const cacheEntry = readStorageEntryFromLocalStorageSync<
      PersistedCollectionItemData<unknown>
    >(
      storageKey,
      version,
      {
        allowExpiredRead: isOfflineNetworkActive(),
        debug: import.meta.env.DEV
          ? {
              context: createPersistentStorageDebugContext(
                'local-sync',
                config.storeName,
                config.debugLogger,
                COLLECTION_STORAGE_ENTRY_PREFIX,
                storageKey,
                'collection.item',
              ),
              details: { allowExpiredRead: isOfflineNetworkActive(), itemKey },
              operation: 'sync-load',
            }
          : undefined,
        metadata: 'namespace',
        namespacePrefix: prefix,
      },
      itemStorageValueCodec,
    );

    if (!cacheEntry) {
      syncHydrationMissCache.remember(itemKey);
      forgetPersistedItem(itemKey);
      return undefined;
    }

    const persisted = parsePersistedCollectionItemData(
      cacheEntry.data,
      config.payloadSchema,
      dataSchema,
    );
    if (!persisted) {
      syncHydrationMissCache.remember(itemKey);
      scheduleLocalStorageRemoval(storageKey, {
        metadata: 'namespace',
        namespacePrefix: prefix,
      });
      forgetPersistedItem(itemKey);
      return undefined;
    }

    const item = toCollectionItemState(persisted, dataSchema, shouldIgnoreItem);
    if (!item) {
      syncHydrationMissCache.remember(itemKey);
      scheduleLocalStorageRemoval(storageKey, {
        metadata: 'namespace',
        namespacePrefix: prefix,
      });
      forgetPersistedItem(itemKey);
      return undefined;
    }

    refreshLocalStorageTimestamp(storageKey, {
      metadata: 'namespace',
      namespacePrefix: prefix,
    });
    rememberHydratedItem(itemKey, cacheEntry.data);
    const snapshot = persistedSnapshotByKey.get(itemKey);
    if (snapshot !== undefined) {
      parsedItemBySnapshotKey.set(itemKey, { item, snapshot });
    }
    return item;
  }

  function createInitialState(
    baseState: TSFDCollectionState<ItemState, ItemPayload>,
  ): TSFDCollectionState<ItemState, ItemPayload> {
    syncMaintenanceRegistration();
    return baseState;
  }

  function readHydratedItem(
    this: void,
    itemKey: string,
  ): TSFDCollectionItem<ItemState, ItemPayload> | undefined {
    if (localStorageAdapter !== null) {
      return (
        readRememberedHydratedItem(itemKey) ??
        readHydratedLocalStorageItem(itemKey)
      );
    }

    const snapshot = persistedSnapshotByKey.get(itemKey);
    return snapshot ? parseHydratedItemSnapshot(snapshot) : undefined;
  }

  /**
   * Validates an item loaded from async storage. Items that must be written to
   * the store are pushed to `toMaterialize`, so callers can restore a whole
   * batch in one store update.
   */
  function resolveAsyncPreloadedItem(
    itemKey: string,
    cached: PersistedCollectionItemData<ItemState | StorageState> | null,
    currentGeneration: number,
    toMaterialize: Parameters<typeof materializeHydratedItems>[0],
    storedSizeBytes?: number,
  ): boolean {
    if (currentGeneration !== generation || !storeRef) {
      return false;
    }
    if (!cached) {
      forgetPersistedItem(itemKey);
      return false;
    }

    const persisted = parsePersistedCollectionItemData(
      cached,
      config.payloadSchema,
      dataSchema,
    );
    if (!persisted) {
      forgetPersistedItem(itemKey);
      void namespace.remove(itemKey).catch(() => {});
      return false;
    }

    const validated = toCollectionItemState(
      persisted,
      dataSchema,
      shouldIgnoreItem,
    );

    if (!validated) {
      forgetPersistedItem(itemKey);
      void namespace.remove(itemKey).catch(() => {});
      return false;
    }

    // An item a fetch already put in the state (the restore's deadline
    // passed) is not counted as restored: a save would otherwise remove its
    // stored entry while the fetch has not loaded it, e.g. when the server is
    // unreachable
    const existingItem = storeRef.state[itemKey];
    if (existingItem) return true;

    rememberHydratedItem(itemKey, cached, storedSizeBytes);
    // A restored item is stored as what it was restored from: the next save
    // doesn't have to serialize every restored item to find that out
    const storedSnapshot = persistedSnapshotByKey.get(itemKey);
    if (
      dataSchema.mode === 'direct' &&
      storedSnapshot !== undefined &&
      validated.data !== null
    ) {
      serializedStateItemByKey.set(itemKey, {
        data: validated.data,
        payload: validated.payload,
        snapshot: storedSnapshot,
        value: { data: validated.data, payload: validated.payload },
      });
    }

    if (existingItem === null) return false;

    // Frozen here, with the chunk the item was read in, instead of with all
    // the items of the restore when they are written to the store
    toMaterialize.push([itemKey, deepFreezeRestoredValue(validated)]);

    return true;
  }

  /**
   * Restores items from local storage synchronously, writing all of them to
   * the store in a single update.
   */
  function preloadLocalStorageItems(itemKeys: string[]): boolean[] {
    const store = storeRef;
    if (!store) return itemKeys.map(() => false);

    const toMaterialize: Parameters<typeof materializeHydratedItems>[0] = [];
    const resultByKey = new Map<string, boolean>();

    const results = itemKeys.map((itemKey) => {
      const existingItem = store.state[itemKey];
      if (existingItem !== undefined) {
        return existingItem !== null;
      }

      const knownResult = resultByKey.get(itemKey);
      if (knownResult !== undefined) return knownResult;

      const validated = readHydratedItem(itemKey);
      resultByKey.set(itemKey, validated !== undefined);
      if (!validated) return false;

      toMaterialize.push([itemKey, validated]);
      return true;
    });

    materializeHydratedItems(toMaterialize);
    return results;
  }

  /**
   * Reads items from async storage and restores the valid ones in a single
   * store update. Resolves with whether each one is available.
   *
   * A large restore is read in chunks, each one in its own task: reading and
   * validating thousands of items in one go blocks the main thread for
   * hundreds of milliseconds, while the user is trying to use the page.
   *
   * Only the items still missing from the state are restored: a fetch that
   * stopped waiting for a slow read (`preloadItems`' deadline) may already
   * have got newer data.
   */
  async function restorePersistedItems(
    itemKeys: string[],
    currentGeneration: number,
  ): Promise<Map<string, boolean>> {
    const resolved = new Map<string, boolean>();
    let toMaterialize: Parameters<typeof materializeHydratedItems>[0] = [];
    const isChunked = itemKeys.length > ITEM_RESTORE_CHUNK_SIZE;

    for (
      let start = 0;
      start < itemKeys.length;
      start += ITEM_RESTORE_CHUNK_SIZE
    ) {
      const chunkKeys = isChunked
        ? itemKeys.slice(start, start + ITEM_RESTORE_CHUNK_SIZE)
        : itemKeys;
      const cachedEntries = await namespace.loadManyWithSizes(chunkKeys, {
        touch: 'coarse',
      });
      // Nothing of a restore that a reset interrupted is available
      if (currentGeneration !== generation || !storeRef) return new Map();

      for (const [index, itemKey] of chunkKeys.entries()) {
        const cachedEntry = cachedEntries[index] ?? null;
        resolved.set(
          itemKey,
          resolveAsyncPreloadedItem(
            itemKey,
            cachedEntry?.data ?? null,
            currentGeneration,
            toMaterialize,
            cachedEntry?.sizeBytes,
          ),
        );
      }
    }

    if (isChunked) {
      // The state may have got some of the items (e.g. from a fetch) while
      // the other chunks were read: it has the newer data
      const state = storeRef?.state;
      toMaterialize = toMaterialize.filter(
        ([itemKey]) => state?.[itemKey] === undefined,
      );
    }
    materializeHydratedItems(toMaterialize);
    return resolved;
  }

  /**
   * Restores an item from async storage. The items asked for in the same tick
   * (e.g. by the hooks of a page that mount together) are read in one storage
   * read and restored in one store update, instead of one of each per caller:
   * every update copies the state and runs the selectors of all hooks.
   */
  function preloadAsyncItem(itemKey: string): Promise<boolean> {
    const existingPromise = pendingPreloads.get(itemKey);
    if (existingPromise) return existingPromise;

    const currentGeneration = generation;
    let batch = preloadBatch;
    if (batch === null) {
      const newBatch: NonNullable<typeof preloadBatch> = {
        itemKeys: [],
        promise: Promise.resolve().then(() => {
          if (preloadBatch === newBatch) preloadBatch = null;
          return restorePersistedItems(newBatch.itemKeys, currentGeneration);
        }),
      };
      batch = newBatch;
      preloadBatch = batch;
    }
    batch.itemKeys.push(itemKey);

    const promise = batch.promise
      .then((resolved) => resolved.get(itemKey) ?? false)
      .finally(() => {
        if (currentGeneration === generation) {
          pendingPreloads.delete(itemKey);
        }
      });
    pendingPreloads.set(itemKey, trackRestoreRead(promise));
    return promise;
  }

  async function preloadItems(
    itemKeys: string[],
    waitForStorage = false,
  ): Promise<boolean[]> {
    if (localStorageAdapter !== null) {
      return preloadLocalStorageItems(itemKeys);
    }
    const store = storeRef;
    if (!store) return itemKeys.map(() => false);

    const results = itemKeys.map((itemKey) => {
      const existingItem = store.state[itemKey];
      if (existingItem !== undefined) return existingItem !== null;

      return preloadAsyncItem(itemKey);
    });
    return awaitRestoreResults(
      results,
      waitForStorage,
      isOfflineAtRestoreDeadline,
    );
  }

  async function maybeHydrateItems(itemKeys: string[]): Promise<boolean[]> {
    return preloadItems(itemKeys);
  }

  async function evictStoredItems(
    idleContext?: IdleCleanupContext,
  ): Promise<void> {
    syncMaintenanceRegistration();
    const sessionKey = config.getSessionKey();
    const prefix = getCollectionPrefix();
    if (sessionKey === false || prefix === false) return;

    if (localStorageAdapter !== null) {
      const metadataEntries = await (idleContext === undefined
        ? localStorageAdapter.runLocked(() =>
            localStorageAdapter.listManifestEntries(prefix),
          )
        : localStorageAdapter.runMaintenanceLocked(idleContext, () =>
            localStorageAdapter.listManifestEntries(prefix),
          ));
      if (metadataEntries.length === 0) return;
      const protectedItemKeys = new Set<string>();
      const metadataEntriesWithPayload: Array<{
        itemKey: string;
        lastAccessAt: number;
        payload: ItemPayload | null;
        sizeBytes: number;
      }> = [];

      for (const [entryIndex, entry] of metadataEntries.entries()) {
        if (
          idleContext !== undefined &&
          entryIndex % MAINTENANCE_SCAN_CHUNK_SIZE === 0 &&
          !(await idleContext.yieldIfNeeded())
        ) {
          return;
        }

        if (isManagedLocalStorageEntryOfflineProtected(entry.meta)) {
          protectedItemKeys.add(entry.entryKey);
        }
        metadataEntriesWithPayload.push({
          itemKey: entry.entryKey,
          lastAccessAt: entry.lastAccessAt,
          sizeBytes: rememberPersistedMetadataSize(
            entry.entryKey,
            entry.sizeBytes,
          ),
          payload: validatePayloadWithSchema(
            config.payloadSchema,
            readManifestPayloadMeta(entry.meta),
          ),
        });
      }

      const invalidEntries = filterAndMap(
        metadataEntriesWithPayload,
        ({ itemKey, payload }) => (payload === null ? { itemKey } : false),
      );

      const persistedEntries = filterAndMap(
        metadataEntriesWithPayload,
        ({ itemKey, lastAccessAt, payload, sizeBytes }) =>
          payload === null
            ? false
            : { itemKey, lastAccessAt, payload, sizeBytes },
      );

      const filteredEntries = persistedEntries.filter(
        ({ payload }) => !shouldIgnoreItem(payload),
      );

      const ignoredEntries = persistedEntries.filter(({ payload }) =>
        shouldIgnoreItem(payload),
      );

      const byteBudgetResult =
        idleContext === undefined
          ? keepEntriesWithinByteBudget(
              filteredEntries,
              (entry) => entry.itemKey,
              (entry) => entry.lastAccessAt,
              (entry) => entry.sizeBytes,
              (entry) => pinnedItemKeys.has(entry.itemKey),
              (entry) => protectedItemKeys.has(entry.itemKey),
              maxBytes,
            )
          : await keepEntriesWithinByteBudgetDuringIdle(
              filteredEntries,
              (entry) => entry.itemKey,
              (entry) => entry.lastAccessAt,
              (entry) => entry.sizeBytes,
              (entry) => pinnedItemKeys.has(entry.itemKey),
              (entry) => protectedItemKeys.has(entry.itemKey),
              maxBytes,
              idleContext,
            );
      if (byteBudgetResult === null) return;
      const { keptKeys, unprotectedBytes } = byteBudgetResult;

      const ignoredItemKeys = new Set(
        ignoredEntries.map(({ itemKey }) => itemKey),
      );
      const budgetEvictedItemKeys = new Set(
        filteredEntries.flatMap(({ itemKey }) =>
          keptKeys.has(itemKey) ? [] : [itemKey],
        ),
      );
      const removalItemKeys = new Set([
        ...invalidEntries.map(({ itemKey }) => itemKey),
        ...ignoredItemKeys,
        ...budgetEvictedItemKeys,
      ]);
      const removalEntries = metadataEntriesWithPayload.flatMap((entry) =>
        removalItemKeys.has(entry.itemKey)
          ? [
              {
                key: entry.itemKey,
                lastAccessAt: entry.lastAccessAt,
                offlineProtected: protectedItemKeys.has(entry.itemKey),
              },
            ]
          : [],
      );

      const removalResult =
        idleContext === undefined
          ? await (async () => {
              await namespace.commit({
                removes: removalEntries.map(({ key }) => key),
              });
              return {
                completed: true,
                removedKeys: removalItemKeys,
                staleKeys: new Set<string>(),
              };
            })()
          : await namespace.removeLocalEntriesIfUnchanged(
              removalEntries,
              idleContext,
            );

      for (const itemKey of removalResult.removedKeys) {
        if (
          ignoredItemKeys.has(itemKey) ||
          budgetEvictedItemKeys.has(itemKey)
        ) {
          forgetPersistedItem(itemKey);
        }
      }

      if (!removalResult.completed) {
        knownPersistedKeys = null;
        return;
      }
      if (removalResult.staleKeys.size > 0) {
        knownPersistedKeys = null;
        if (maintenanceManifestKey !== null) {
          scheduleLocalStorageMaintenance([maintenanceManifestKey]);
        }
        return;
      }

      knownPersistedKeys = new Set(
        filteredEntries
          .filter(({ itemKey }) => !removalResult.removedKeys.has(itemKey))
          .map(({ itemKey }) => itemKey),
      );
      logByteBudgetCleanup(
        'maintenance',
        filteredEntries.length,
        knownPersistedKeys,
        unprotectedBytes,
      );
      return;
    }

    // Async maintenance always runs through `scheduleAsyncStorageMaintenance`.
    if (idleContext === undefined) return;

    // The namespace resolves the active session on every call, so the run
    // stops once it no longer matches the session it planned for.
    const isSessionCurrent = () => config.getSessionKey() === sessionKey;
    const metadataEntries = await listAllPersistentStorageNamespaceMetadata(
      namespace,
      { order: 'lru-desc' },
    );
    if (!isSessionCurrent()) {
      knownPersistedKeys = null;
      return;
    }
    if (idleContext.isCanceled() || metadataEntries.length === 0) return;

    // The plan is built from this snapshot even if scanning spans several
    // idle callbacks; removals keep entries that changed after it was read.
    const protectedItemKeys = new Set<string>();
    const removalEntries: typeof metadataEntries = [];
    const ignoredItemKeys = new Set<string>();
    const filteredEntries: Array<{
      entry: (typeof metadataEntries)[number];
      sizeBytes: number;
    }> = [];

    for (const [entryIndex, entry] of metadataEntries.entries()) {
      if (
        entryIndex % MAINTENANCE_SCAN_CHUNK_SIZE === 0 &&
        !(await idleContext.yieldIfNeeded())
      ) {
        return;
      }

      if (isAsyncStorageMetadataOfflineProtected(entry.customMetadata)) {
        protectedItemKeys.add(entry.key);
      }
      const payload = validatePayloadWithSchema(
        config.payloadSchema,
        readManifestPayloadMeta(entry.customMetadata),
      );
      if (payload === null) {
        removalEntries.push(entry);
        continue;
      }
      if (shouldIgnoreItem(payload)) {
        ignoredItemKeys.add(entry.key);
        removalEntries.push(entry);
        continue;
      }
      filteredEntries.push({
        entry,
        sizeBytes: rememberPersistedMetadataSize(entry.key, entry.sizeBytes),
      });
    }

    const byteBudgetResult = await keepEntriesWithinByteBudgetDuringIdle(
      filteredEntries,
      ({ entry }) => entry.key,
      ({ entry }) => entry.lastAccessAt,
      ({ sizeBytes }) => sizeBytes,
      ({ entry }) => pinnedItemKeys.has(entry.key),
      ({ entry }) => protectedItemKeys.has(entry.key),
      maxBytes,
      idleContext,
    );
    if (byteBudgetResult === null) return;

    const { keptKeys, unprotectedBytes } = byteBudgetResult;
    const budgetEvictedItemKeys = new Set<string>();
    for (const { entry } of filteredEntries) {
      if (keptKeys.has(entry.key)) continue;
      budgetEvictedItemKeys.add(entry.key);
      removalEntries.push(entry);
    }

    const removalResult = await removeAsyncMaintenanceEntriesIfUnchanged(
      removalEntries,
      isAsyncStorageMetadataOfflineProtected,
      (entries) =>
        namespace.removeEntriesIfUnchanged(
          entries,
          removeAsyncStorageNamespaceEntriesIfUnchanged,
        ),
      (removedKeys) => {
        for (const itemKey of removedKeys) {
          if (
            ignoredItemKeys.has(itemKey) ||
            budgetEvictedItemKeys.has(itemKey)
          ) {
            forgetPersistedItem(itemKey);
          }
        }
      },
      getAsyncStorageMaintenanceRemoveBatchSize(namespace.getAsyncAdapter()),
      isSessionCurrent,
      idleContext,
    );
    if (!removalResult.completed) {
      if (!isSessionCurrent()) knownPersistedKeys = null;
      return;
    }

    if (removalResult.hasStaleEntries) {
      // Entries changed during the run were kept; re-plan with fresh metadata.
      knownPersistedKeys = null;
      scheduleAsyncStorageMaintenance(
        `collection:${sessionKey}:${config.storeName}`,
        evictStoredItems,
      );
      return;
    }

    knownPersistedKeys = keptKeys;
    logByteBudgetCleanup(
      'maintenance',
      filteredEntries.length,
      keptKeys,
      unprotectedBytes,
    );
  }

  /**
   * Whether an async save can skip listing the stored metadata, which reads
   * every stored entry. The listing only serves to expire entries past the max
   * age and to evict entries over the byte budget, so it is skipped while no
   * entry can have reached the max age since the last listing and the known
   * sizes of the entries kept fit the budget. Only the entries this tab knows
   * are counted: entries other tabs write meanwhile are budgeted by the next
   * listing or by the startup cleanup, as list query saves already did.
   */
  function canSkipMetadataListing(
    previousPersistedKeys: ReadonlySet<string>,
    hasListedMetadata: boolean,
    pendingRemoves: ReadonlySet<string>,
    pendingUpserts: ReadonlyMap<string, { sizeBytes: number }>,
  ): boolean {
    if (hasListedMetadata) return false;

    const sessionKey = config.getSessionKey();
    if (
      sessionKey === false ||
      oldestListedLastAccess?.sessionKey !== sessionKey ||
      Date.now() - oldestListedLastAccess.lastAccessAt >
        ASYNC_STORAGE_MAX_AGE_MS
    ) {
      return false;
    }

    const keptKeys = new Set(pendingUpserts.keys());
    for (const itemKey of previousPersistedKeys) {
      if (!pendingRemoves.has(itemKey)) keptKeys.add(itemKey);
    }

    return (
      getSizesWhenAllFitByteBudget(
        keptKeys,
        (itemKey) =>
          pendingUpserts.get(itemKey)?.sizeBytes ??
          persistedSizeBytesByKey.get(itemKey),
        maxBytes,
      ) !== null
    );
  }

  async function flushPersistedState(): Promise<void> {
    if (!storeRef) return;
    // Without a session (or while persistence is disabled) nothing is written,
    // so what is known to be persisted must not be updated either: entries
    // skipped now would be taken as saved once storage is written again
    if (config.getSessionKey() === false) return;

    async function flushState(): Promise<void> {
      const state = storeRef?.state;
      if (!state) return;

      if (
        localStorageAdapter !== null &&
        hydratedPersistedKeys.size === 0 &&
        !Object.values(state).some(
          (item) =>
            item?.data !== null &&
            item?.data !== undefined &&
            !shouldIgnoreItem(item.payload),
        )
      ) {
        return;
      }

      const nextPersistedKeys = new Set<string>();
      const pendingRemoves = new Set<string>();
      const pendingUpserts = new Map<
        string,
        {
          /** The JSON of the data, when this save serialized it */
          dataJson?: string;
          snapshot: string;
          sizeBytes: number;
          value: PersistedCollectionItemData<ItemState | StorageState>;
        }
      >();
      syncMaintenanceRegistration();
      const stateEntries: Array<
        [string, TSFDCollectionItem<ItemState, ItemPayload> | null]
      > = [];
      for (const itemKey of Object.keys(state)) {
        const item = state[itemKey];
        if (item === undefined) continue;
        stateEntries.push([itemKey, item]);
      }
      const knownStateKeys = new Set(stateEntries.map(([itemKey]) => itemKey));
      for (const itemKey of hydratedPersistedKeys) {
        if (knownStateKeys.has(itemKey)) continue;
        const hydratedItem = readHydratedItem(itemKey);
        if (hydratedItem === undefined) continue;
        stateEntries.push([itemKey, hydratedItem]);
      }
      // Items that left the state (evicted from memory or deleted) are no
      // longer serialized as state items by the saves. The ones of a restore
      // in progress are about to enter it.
      for (const itemKey of serializedStateItemByKey.keys()) {
        if (state[itemKey] == null && !pendingPreloads.has(itemKey)) {
          serializedStateItemByKey.delete(itemKey);
        }
      }
      const knownPersistedBytes = getKnownPersistedBytes(knownPersistedKeys);
      const shouldTrackAsyncOverflow =
        localStorageAdapter === null &&
        (knownPersistedBytes === null || knownPersistedBytes > maxBytes);
      const previousOverflowMetadataEntries =
        knownPersistedKeys === null && shouldTrackAsyncOverflow
          ? await listAllPersistentStorageNamespaceMetadata(namespace, {
              order: 'lru-desc',
            })
          : null;
      const previousPersistedKeys =
        knownPersistedKeys !== null
          ? new Set(knownPersistedKeys)
          : previousOverflowMetadataEntries !== null
            ? new Set(previousOverflowMetadataEntries.map((entry) => entry.key))
            : localStorageAdapter !== null ||
                shouldTrackAsyncOverflow ||
                stateEntries.some(([itemKey, item]) => {
                  if (hydratedPersistedKeys.has(itemKey)) return false;
                  return !item?.data || shouldIgnoreItem(item.payload);
                })
              ? new Set(await ensureKnownPersistedKeys())
              : null;
      const previousKnownLocalPersistedKeys =
        previousPersistedKeys ?? new Set(hydratedPersistedKeys);

      for (const [itemKey, item] of stateEntries) {
        if (!item?.data) {
          if (
            previousKnownLocalPersistedKeys.has(itemKey) &&
            hydratedPersistedKeys.has(itemKey)
          ) {
            pendingRemoves.add(itemKey);
          }
          continue;
        }

        if (shouldIgnoreItem(item.payload)) {
          if (previousKnownLocalPersistedKeys.has(itemKey)) {
            pendingRemoves.add(itemKey);
          }
          continue;
        }

        nextPersistedKeys.add(itemKey);
        const serialized = serializeStateItem(
          itemKey,
          item.data,
          item.payload,
          state[itemKey] === item,
        );
        if (serialized === null) continue;

        const nextValue = serialized.value;
        const nextSnapshot = serialized.snapshot;

        if (
          persistedSnapshotByKey.get(itemKey) === nextSnapshot &&
          previousKnownLocalPersistedKeys.has(itemKey)
        ) {
          continue;
        }

        pendingUpserts.set(itemKey, {
          dataJson: serialized.dataJson,
          snapshot: nextSnapshot,
          sizeBytes:
            localStorageAdapter === null
              ? estimateAsyncEntrySizeBytes({
                  itemKey,
                  lastAccessAt: Date.now(),
                  serializedData: serialized.dataJson,
                  value: nextValue,
                })
              : getLocalStorageEntrySizeBytes(nextValue),
          value: nextValue,
        });
      }

      for (const itemKey of previousKnownLocalPersistedKeys) {
        if (nextPersistedKeys.has(itemKey)) continue;
        if (!hydratedPersistedKeys.has(itemKey)) continue;

        pendingRemoves.add(itemKey);
      }

      let optimizedOverflow = false;
      let nextOldestListedLastAccess: typeof oldestListedLastAccess = null;
      if (
        localStorageAdapter === null &&
        !hasIgnoreItemFilter &&
        previousPersistedKeys !== null &&
        !canSkipMetadataListing(
          previousPersistedKeys,
          previousOverflowMetadataEntries !== null,
          pendingRemoves,
          pendingUpserts,
        )
      ) {
        const sessionKey = config.getSessionKey();
        if (sessionKey !== false) {
          const commitTimestamp = Date.now();
          const metadataEntries =
            previousOverflowMetadataEntries ??
            (await listAllPersistentStorageNamespaceMetadata(namespace, {
              order: 'lru-desc',
            }));
          const metadataByKey = new Map(
            metadataEntries.map((entry) => [entry.key, entry] as const),
          );
          const protectedItemKeys =
            getProtectedKeysFromMetadata(metadataEntries);
          const protectedRefs = getSessionProtectedKeysSnapshot(sessionKey);
          const candidateEntries: Array<{
            itemKey: string;
            lastAccessAt: number;
            protected: boolean;
            sizeBytes: number;
          }> = [];

          for (const entry of metadataEntries) {
            if (
              pendingRemoves.has(entry.key) ||
              pendingUpserts.has(entry.key)
            ) {
              continue;
            }

            const payload = validatePayloadWithSchema(
              config.payloadSchema,
              readManifestPayloadMeta(entry.customMetadata),
            );
            if (payload === null) {
              pendingRemoves.add(entry.key);
              nextPersistedKeys.delete(entry.key);
              continue;
            }

            candidateEntries.push({
              itemKey: entry.key,
              lastAccessAt: entry.lastAccessAt,
              protected: protectedItemKeys.has(entry.key),
              sizeBytes: rememberPersistedMetadataSize(
                entry.key,
                entry.sizeBytes,
              ),
            });
          }

          for (const [itemKey, pendingUpsert] of pendingUpserts.entries()) {
            pendingUpsert.sizeBytes = estimateAsyncEntrySizeBytes({
              itemKey,
              lastAccessAt: commitTimestamp,
              protectedKeysSnapshotSet: protectedRefs,
              value: pendingUpsert.value,
              currentCustomMetadata: metadataByKey.get(itemKey)?.customMetadata,
            });
            candidateEntries.push({
              itemKey,
              lastAccessAt: commitTimestamp,
              protected:
                protectedItemKeys.has(itemKey) ||
                protectedRefs?.has(
                  serializeProtectedRef({
                    key: itemKey,
                    kind: 'collection.item',
                    sessionKey,
                    storeName: config.storeName,
                  }),
                ) === true,
              sizeBytes: pendingUpsert.sizeBytes,
            });
          }

          for (const entry of candidateEntries) {
            if (entry.protected) continue;
            if (
              commitTimestamp - entry.lastAccessAt <=
              ASYNC_STORAGE_MAX_AGE_MS
            ) {
              continue;
            }

            pendingUpserts.delete(entry.itemKey);
            if (metadataByKey.has(entry.itemKey)) {
              pendingRemoves.add(entry.itemKey);
            }
          }

          const remainingCandidates = candidateEntries.filter(
            ({ itemKey }) => !pendingRemoves.has(itemKey),
          );

          const { keptKeys, unprotectedBytes } = keepEntriesWithinByteBudget(
            remainingCandidates,
            (entry) => entry.itemKey,
            (entry) => entry.lastAccessAt,
            (entry) => entry.sizeBytes,
            (entry) => pinnedItemKeys.has(entry.itemKey),
            (entry) => entry.protected,
            maxBytes,
          );
          logByteBudgetCleanup(
            'flush',
            remainingCandidates.length,
            keptKeys,
            unprotectedBytes,
          );
          let oldestKeptLastAccessAt = commitTimestamp;
          for (const entry of remainingCandidates) {
            if (keptKeys.has(entry.itemKey)) {
              oldestKeptLastAccessAt = Math.min(
                oldestKeptLastAccessAt,
                entry.lastAccessAt,
              );
            }
          }
          nextOldestListedLastAccess = {
            lastAccessAt: oldestKeptLastAccessAt,
            sessionKey,
          };
          if (keptKeys.size !== remainingCandidates.length) {
            for (const { itemKey } of remainingCandidates) {
              if (keptKeys.has(itemKey)) continue;

              pendingUpserts.delete(itemKey);
              if (metadataByKey.has(itemKey)) {
                pendingRemoves.add(itemKey);
              }
            }

            optimizedOverflow = true;
          }
        }
      }

      // Persistence can be disabled while the metadata reads above are
      // pending: the commit would then be skipped, so what is persisted must
      // not be updated as if it was written
      if (config.getSessionKey() === false) return;

      await namespace.commit({
        removes: [...pendingRemoves],
        staticPolicy: persistedStaticPolicy,
        upserts: [...pendingUpserts.entries()].map(([key, entry]) => ({
          data: entry.value,
          key,
          serializedValue: entry.dataJson,
        })),
      });
      if (nextOldestListedLastAccess !== null) {
        oldestListedLastAccess = nextOldestListedLastAccess;
      }

      for (const itemKey of pendingRemoves) {
        forgetPersistedItem(itemKey);
      }
      for (const [itemKey, entry] of pendingUpserts.entries()) {
        persistedSnapshotByKey.set(itemKey, entry.snapshot);
        persistedSizeBytesByKey.set(itemKey, entry.sizeBytes);
        hydratedPersistedKeys.add(itemKey);
        syncHydrationMissCache.clear(itemKey);
      }
      if (previousPersistedKeys !== null) {
        knownPersistedKeys = new Set(previousPersistedKeys);
        for (const itemKey of pendingRemoves) {
          knownPersistedKeys.delete(itemKey);
        }
        for (const itemKey of pendingUpserts.keys()) {
          knownPersistedKeys.add(itemKey);
        }
      } else {
        knownPersistedKeys = null;
      }

      if (localStorageAdapter !== null && maintenanceManifestKey !== null) {
        const nextKnownPersistedBytes =
          getKnownPersistedBytes(knownPersistedKeys);
        if (
          hasIgnoreItemFilter ||
          nextKnownPersistedBytes === null ||
          nextKnownPersistedBytes > maxBytes
        ) {
          scheduleLocalStorageMaintenance([maintenanceManifestKey]);
        }
        return;
      }

      const sessionKey = config.getSessionKey();
      if (sessionKey !== false && localStorageAdapter === null) {
        const nextKnownPersistedBytes =
          getKnownPersistedBytes(knownPersistedKeys);
        if (
          hasIgnoreItemFilter ||
          (!optimizedOverflow &&
            (nextKnownPersistedBytes === null ||
              nextKnownPersistedBytes > maxBytes))
        ) {
          scheduleAsyncStorageMaintenance(
            `collection:${sessionKey}:${config.storeName}`,
            evictStoredItems,
          );
        }
      }
    }

    if (localStorageAdapter !== null) {
      await localStorageAdapter.runLocked(flushState);
      return;
    }

    await flushState();
  }

  function schedulePersistedStateFlush(): void {
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flushPersistedState();
    }, SAVE_DEBOUNCE_MS);
  }

  /** Session key the store's async startup cleanup is registered under. */
  let startupCleanupSessionKey: string | null = null;

  function attach(
    store: Store<TSFDCollectionState<ItemState, ItemPayload>>,
  ): void {
    syncMaintenanceRegistration();
    if (localStorageAdapter === null && asyncStorageAdapter !== null) {
      const sessionKey = config.getSessionKey();
      if (sessionKey !== false) {
        registerAsyncStartupStoreCleanup(
          asyncStorageAdapter,
          sessionKey,
          config.storeName,
          planAsyncStartupCleanup,
        );
        startupCleanupSessionKey = sessionKey;
      }
    }
    storeRef = store;
    unsubscribe = store.subscribe(() => {
      if (suppressedPersistedStateFlushes > 0) {
        suppressedPersistedStateFlushes--;
        return;
      }

      schedulePersistedStateFlush();
    });
  }

  function dispose(): void {
    parsedItemBySnapshotKey.clear();
    generation++;
    pendingPreloads.clear();
    preloadBatch = null;
    serializedStateItemByKey.clear();
    hydratedPersistedKeys.clear();
    restoredItemKeys.clear();
    syncHydrationMissCache.clearAll();
    knownPersistedKeys = null;
    oldestListedLastAccess = null;
    persistedSizeBytesByKey.clear();
    suppressedPersistedStateFlushes = 0;
    clearSaveTimer();
    unsubscribe?.();
    unsubscribe = null;
    storeRef = null;
    // The key it was registered under: the current one may differ, or be
    // `false` once persistence is turned off
    if (asyncStorageAdapter !== null && startupCleanupSessionKey !== null) {
      unregisterAsyncStartupStoreCleanup(
        asyncStorageAdapter,
        startupCleanupSessionKey,
        config.storeName,
      );
      startupCleanupSessionKey = null;
    }
    if (localStorageAdapter !== null && maintenanceManifestKey !== null) {
      localStorageAdapter.unregisterMaintenanceCallback(maintenanceManifestKey);
      maintenanceManifestKey = null;
    }
    namespace.dispose();
  }

  async function clear(): Promise<void> {
    clearSaveTimer();
    knownPersistedKeys = null;
    oldestListedLastAccess = null;
    suppressedPersistedStateFlushes = 0;
    persistedSnapshotByKey.clear();
    parsedItemBySnapshotKey.clear();
    persistedSizeBytesByKey.clear();
    hydratedPersistedKeys.clear();
    syncHydrationMissCache.clearAll();
    await namespace.clear();
  }

  return {
    createInitialState,
    attach,
    maybeHydrateItems,
    preloadItems,
    getHydratedItemKeys: () => [...hydratedPersistedKeys],
    readHydratedItem,
    hasAsyncPreload: localStorageAdapter === null,
    restoredItemKeys,
    dispose,
    clear,
  };
}
