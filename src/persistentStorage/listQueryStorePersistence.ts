import { filterAndMap } from '@ls-stack/utils/arrayUtils';
import { type __LEGIT_ANY__ } from '@ls-stack/utils/saferTyping';
import type { Store } from 't-state';
import type {
  ItemLoadedFields,
  TSDFItemQuery,
  TSFDListQuery,
  TSFDListQueryState,
} from '../listQueryStore/types';
import { getPayloadKey } from '../utils/getPayloadKey';
import {
  isStrictItemKeyPrefix,
  type ValidPayload,
  type ValidStoreState,
} from '../utils/storeShared';
import {
  buildPersistedStaticPolicy,
  estimateManagedAsyncStorageEntrySizeBytes,
  getAsyncStorageMaintenanceRemoveBatchSize,
  getProtectedKeysFromMetadata,
  isAsyncStorageMetadataOfflineProtected,
  mergeManagedAsyncStorageCustomMetadata,
  readAsyncStorageNamespaceIndexStateUsingDriver,
  registerAsyncStartupStoreCleanup,
  removeAsyncStorageNamespaceEntriesIfUnchanged,
  unregisterAsyncStartupStoreCleanup,
  type AsyncStartupCleanupScopePlan,
  type AsyncStartupCleanupStoreDeletePlan,
} from './asyncStorageAdapter';
import {
  ASYNC_NAMESPACE_INDEX_RECORD_KEY,
  getPayloadRecordKey,
  parseProtectedRef,
} from './asyncStorageShared';
import {
  createCompactListQueryLocalStorageEntry,
  parseCompactListQueryLocalStorageEntry,
} from './compactListQueryLocalStorageEntry';
import { createCompactLocalStorageEntry } from './compactLocalStorageEntry';
import { isManagedLocalStorageEntryOfflineProtected } from './localStorageMetadata';
import { getGlobalOfflineStatus } from './offline/sessionCoordinator';
import { getSessionProtectedKeysSnapshot } from './offline/sessionProtectionRegistry';
import type {
  AnyOfflineOperationDefinition,
  ListQueryOfflineEntityRef,
} from './offline/types';
import {
  convertStoreDataForPersistence,
  normalizePersistentStorageDataSchema,
  parsePersistedListQueryData,
  parsePersistedListQueryItemData,
  parsePersistedStoreData,
  type NormalizedPersistentStorageDataSchema,
  type ParsedPersistedListQueryData,
  type ParsedPersistedListQueryItemData,
} from './parsePersistedData';
import {
  createShouldIgnoreItemPredicate,
  createTimedKeySet,
  deepFreezeRestoredValue,
  getSerializedStringSize,
  getSizesWhenAllFitByteBudget,
  keepEntriesWithinByteBudget,
  keepEntriesWithinByteBudgetDuringIdle,
  removeAsyncMaintenanceEntriesIfUnchanged,
  serializeJsonForStorage,
  awaitRestoreResults,
  trackRestoreRead,
  getRestoreDeadline,
  withRestoreDeadline,
} from './persistenceUtils';
import { getDefaultMaxBytesForScope } from './persistentStorageDefaults';
import {
  assertValidPersistentStoreName,
  createPersistentStorageDebugContext,
  createPersistentStorageNamespaceHandle,
  getLocalStorageAdapter,
  getLocalStorageMaxAgeMs,
  isOfflineNetworkModeActiveSync,
  getStoragePrefixForStoreNamespace,
  listAllPersistentStorageNamespaceMetadata,
  listPersistentStorageNamespaceMetadataByFilter,
  mergeLocalStorageOfflineProtection,
  readManifestPayloadMeta,
  readStorageEntryFromLocalStorageSync,
  recordLocalStorageTouch,
  refreshLocalStorageTimestamp,
  scheduleAsyncStorageMaintenance,
  scheduleLocalStorageMaintenance,
  scheduleLocalStorageRemoval,
  touchLocalStorageKeyWithThrottle,
} from './persistentStorageManager';
import {
  logPersistentStorageQuotaCleanup,
  type QuotaCleanupPhase,
} from './quotaDebug';
import {
  scheduleIdleCleanup,
  type IdleCleanupContext,
} from './scheduleIdleCleanup';
import {
  LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX,
} from './storageEntryPrefixes';
import type {
  AsyncStorageDriver,
  AsyncStorageNamespaceScope,
  PersistedListQueryData,
  PersistedListQueryItemData,
  ResolvedListQueryPersistentStorageConfig,
} from './types';
import { validatePayloadWithSchema } from './validatePayloadWithSchema';

const DEFAULT_MAX_QUERY_SIZE = 100;
const SAVE_DEBOUNCE_MS = 1000;
const MAINTENANCE_SCAN_CHUNK_SIZE = 25;
/** How many items a restore reads from async storage at a time */
const ITEM_RESTORE_CHUNK_SIZE = 100;

type ListQueryPersistenceOfflineOperations<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> =
  | (Record<
      string,
      AnyOfflineOperationDefinition & {
        getEntityRefs: (ctx: {
          input: __LEGIT_ANY__;
        }) => ListQueryOfflineEntityRef<ItemPayload>[];
      }
    > &
      ([ItemState | QueryPayload | ItemPayload] extends [never]
        ? never
        : unknown))
  | null;

type LocalStorageMaintenanceScope = {
  itemPrefix: string;
  queryPrefix: string;
  sessionKey: string;
};

type ManagedQueryEntry = {
  hasMore: boolean;
  items: string[];
  lastAccessAt: number;
  missingItems: boolean;
  offlineProtected: boolean;
  payload: unknown;
  queryKey: string;
  rawValue: string;
  sizeBytes: number;
};

type ManagedQueryEntriesByKey = Map<string, ManagedQueryEntry>;

type StoredQueryEvictionResult = {
  completed: boolean;
  keptQueryKeys: Set<string>;
  managedQueryEntriesByKey: ManagedQueryEntriesByKey | null;
};

type EntryNamespaceMetadata = {
  h?: true;
  /** Async storage flag of `PersistedListQueryData.missingItems`. */
  m?: true;
  p?: unknown;
};
type ItemEntryNamespaceMetadata = EntryNamespaceMetadata & {
  f?: ItemLoadedFields;
  g?: unknown;
};

function areLoadedFieldsEqual(
  left: ItemLoadedFields | undefined,
  right: ItemLoadedFields | undefined,
): boolean {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;

  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function toItemState<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  StorageState = unknown,
>(
  persisted: ParsedPersistedListQueryItemData<ItemPayload>,
  dataSchema: NormalizedPersistentStorageDataSchema<ItemState, StorageState>,
  shouldIgnoreItem: (payload: ItemPayload) => boolean,
): {
  item: ItemState;
  itemQuery: TSDFItemQuery<ItemPayload>;
  loadedFields: ItemLoadedFields | undefined;
} | null {
  const validated = parsePersistedStoreData(persisted.data, dataSchema);
  if (validated === null) return null;

  if (shouldIgnoreItem(persisted.payload)) return null;

  // Entries persisted without loaded-field metadata (e.g. client-created items)
  // keep it absent — `inferFields` governs such snapshots; field metadata is
  // never fabricated from the snapshot's object keys.
  const loadedFields =
    persisted.loadedFields === '*'
      ? '*'
      : Array.isArray(persisted.loadedFields)
        ? Array.from(new Set(persisted.loadedFields)).sort()
        : undefined;

  return {
    item: validated,
    itemQuery: {
      error: null,
      payload: persisted.payload,
      refetchOnMount: 'lowPriority',
      status: 'success',
      wasLoaded: true,
    },
    loadedFields,
  };
}

/**
 * Whether the rows left of a persisted list are its first rows, so only its
 * end is missing (e.g. cut by the byte budget). Like `maxQuerySize`
 * truncation, such a list is still a loaded list that has more pages.
 */
function isOnlyTailMissing(
  remainingItemKeys: readonly string[],
  persistedItemKeys: readonly string[],
): boolean {
  return (
    remainingItemKeys.length > 0 &&
    isStrictItemKeyPrefix(remainingItemKeys, persistedItemKeys)
  );
}

function limitPersistedQueryItems(
  itemKeys: string[],
  hasMore: boolean,
  maxQuerySize: number,
): { itemKeys: string[]; hasMore: boolean } {
  const limitedItemKeys = itemKeys.slice(0, maxQuerySize);

  return {
    itemKeys: limitedItemKeys,
    hasMore: hasMore || limitedItemKeys.length < itemKeys.length,
  };
}

function readManifestGroupMeta(meta: unknown): string | undefined {
  if (typeof meta !== 'object' || meta === null || !('g' in meta)) {
    return undefined;
  }

  return typeof meta.g === 'string' ? meta.g : undefined;
}

type ListQueryPersistenceSetup<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> = {
  createInitialState(
    baseState: TSFDListQueryState<ItemState, QueryPayload, ItemPayload>,
  ): TSFDListQueryState<ItemState, QueryPayload, ItemPayload>;
  attach(
    store: Store<TSFDListQueryState<ItemState, QueryPayload, ItemPayload>>,
  ): void;
  maybeHydrateItems(itemKeys: string[]): Promise<boolean[]>;
  maybeHydrateQueries(queryKeys: string[]): Promise<boolean[]>;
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
  /** Waits for storage like `preloadItems`, with its queries' items. */
  preloadQueries(
    queryKeys: string[],
    waitForStorage?: boolean,
  ): Promise<boolean[]>;
  preloadItemsByDerivedQueryGroup(groupKeys: string[]): Promise<boolean[]>;
  getHydratedItemKeys(this: void): string[];
  getHydratedQueryKeys(this: void): string[];
  /**
   * Keys of every query saved in persistent storage for the session, read
   * synchronously when they are already known.
   */
  getPersistedQueryKeys(
    this: void,
  ): ReadonlySet<string> | Promise<ReadonlySet<string>>;
  /**
   * Reads saved queries without loading them into the store or counting them
   * as used. Synchronous for local storage.
   */
  peekPersistedQueries(
    this: void,
    queryKeys: string[],
  ):
    | (ParsedPersistedListQueryData<QueryPayload> | undefined)[]
    | Promise<(ParsedPersistedListQueryData<QueryPayload> | undefined)[]>;
  readHydratedItem(
    this: void,
    itemKey: string,
  ):
    | {
        item: ItemState;
        itemQuery: TSDFItemQuery<ItemPayload>;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined;
  readHydratedQuery(
    this: void,
    queryKey: string,
  ): TSFDListQuery<QueryPayload> | undefined;
  hasAsyncPreload: boolean;
  /**
   * Keys of the items in state restored from storage that were not
   * refreshed with server data since. The store removes the keys it fetches.
   */
  restoredItemKeys: Set<string>;
  /** Same as `restoredItemKeys`, for the queries in state. */
  restoredQueryKeys: Set<string>;
  dispose(): void;
  clear(): Promise<void>;
};

export function setupListQueryPersistence<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TOfflineOperations extends ListQueryPersistenceOfflineOperations<
    ItemState,
    QueryPayload,
    ItemPayload
  > = null,
  StorageState = unknown,
>(
  config: ResolvedListQueryPersistentStorageConfig<
    ItemState,
    QueryPayload,
    ItemPayload,
    StorageState,
    TOfflineOperations
  >,
  options: {
    getItemKey?: (payload: ItemPayload) => string;
    getQueryKey?: (payload: QueryPayload) => string;
    getItemDerivedGroup?: (item: ItemState, itemPayload: ItemPayload) => string;
    /**
     * Maps the state's loaded fields of an in-state item to the ones to
     * persist (the store restores fields stripped by pending invalidations).
     */
    getItemLoadedFieldsToPersist?: (
      itemKey: string,
      loadedFields: ItemLoadedFields | undefined,
    ) => ItemLoadedFields | undefined;
  } = {},
): ListQueryPersistenceSetup<ItemState, QueryPayload, ItemPayload> {
  type State = TSFDListQueryState<ItemState, QueryPayload, ItemPayload>;

  assertValidPersistentStoreName(config.storeName);

  const version = config.version;
  const defaultMaxItemBytes = getDefaultMaxBytesForScope(
    config.adapter,
    'listQuery.item',
  );
  const defaultMaxQueryBytes = getDefaultMaxBytesForScope(
    config.adapter,
    'listQuery.query',
  );
  const maxItemBytes = config.maxItemBytes ?? defaultMaxItemBytes;
  const maxQueryBytes = config.maxQueryBytes ?? defaultMaxQueryBytes;
  const maxQuerySize = config.maxQuerySize ?? DEFAULT_MAX_QUERY_SIZE;
  const resolveItemKey =
    options.getItemKey ?? ((payload: ItemPayload) => getPayloadKey(payload));
  const resolveQueryKey =
    options.getQueryKey ?? ((payload: QueryPayload) => getPayloadKey(payload));
  const getItemDerivedGroup = options.getItemDerivedGroup;
  const getItemLoadedFieldsToPersist = options.getItemLoadedFieldsToPersist;
  const pinnedItemKeys = new Set(
    (config.pinnedItems ?? []).map((payload) => resolveItemKey(payload)),
  );
  const pinnedQueryKeys = new Set(
    (config.pinnedQueries ?? []).map((payload) => resolveQueryKey(payload)),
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
  const persistedItemStaticPolicy =
    localStorageAdapter === null
      ? buildPersistedStaticPolicy(
          config.maxItemBytes,
          defaultMaxItemBytes,
          pinnedItemKeys,
        )
      : null;
  const persistedQueryStaticPolicy =
    localStorageAdapter === null
      ? buildPersistedStaticPolicy(
          config.maxQueryBytes,
          defaultMaxQueryBytes,
          pinnedQueryKeys,
        )
      : null;
  const persistentConfig = config;
  const dataSchema = normalizePersistentStorageDataSchema(config.schema);
  const itemStorageValueCodec = {
    serialize: (
      data: PersistedListQueryItemData<ItemState | StorageState>,
    ) => ({
      d: data.data,
      p: data.payload,
      ...(data.loadedFields !== undefined ? { lf: data.loadedFields } : {}),
    }),
    deserialize: (value: unknown, metadata?: EntryNamespaceMetadata) =>
      typeof value === 'object' &&
      value !== null &&
      'd' in value &&
      ('p' in value || metadata?.p !== undefined)
        ? parsePersistedListQueryItemData(
            {
              data: value.d,
              payload: 'p' in value ? value.p : metadata?.p,
              ...('lf' in value && (Array.isArray(value.lf) || value.lf === '*')
                ? { loadedFields: value.lf }
                : {}),
            },
            config.itemPayloadSchema,
            dataSchema,
          )
        : null,
  };
  const asyncItemStorageValueCodec = {
    // A save writes the JSON `serializeStateItem` made of this value
    // (`serializedValue`) instead of serializing it again: a change here has
    // to change what it serializes too
    serialize: (data: PersistedListQueryItemData<ItemState | StorageState>) =>
      data.data,
    deserialize: (value: unknown, metadata?: ItemEntryNamespaceMetadata) =>
      metadata?.p !== undefined
        ? parsePersistedListQueryItemData(
            {
              data: value,
              payload: metadata.p,
              ...(metadata.f !== undefined ? { loadedFields: metadata.f } : {}),
            },
            config.itemPayloadSchema,
            dataSchema,
          )
        : null,
  };
  const queryStorageValueCodec = {
    serialize: (data: PersistedListQueryData) => ({
      i: data.items,
      ...(data.hasMore ? { h: true } : {}),
    }),
    deserialize: (value: unknown, metadata?: EntryNamespaceMetadata) =>
      typeof value === 'object' &&
      value !== null &&
      'i' in value &&
      Array.isArray(value.i)
        ? parsePersistedListQueryData(
            {
              payload: metadata?.p,
              items: value.i,
              hasMore: 'h' in value && value.h === true,
            },
            config.queryPayloadSchema,
          )
        : null,
  };
  const asyncQueryStorageValueCodec = {
    serialize: (data: PersistedListQueryData) => data.items,
    deserialize: (value: unknown, metadata?: EntryNamespaceMetadata) =>
      Array.isArray(value)
        ? parsePersistedListQueryData(
            {
              payload: metadata?.p,
              items: value,
              hasMore: metadata?.h === true,
              missingItems: metadata?.m === true,
            },
            config.queryPayloadSchema,
          )
        : null,
  };

  const itemNamespace = createPersistentStorageNamespaceHandle<
    PersistedListQueryItemData<ItemState | StorageState>,
    ItemEntryNamespaceMetadata
  >(
    { ...persistentConfig, entryPrefix: LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX },
    {
      asyncValueCodec: asyncItemStorageValueCodec,
      getManifestMeta: (data) => ({
        // Set even when undefined, so a save clears the stored value
        f: data.loadedFields,
        p: data.payload,
      }),
      valueCodec: itemStorageValueCodec,
    },
  );
  const queryNamespace = createPersistentStorageNamespaceHandle<
    PersistedListQueryData,
    EntryNamespaceMetadata
  >(
    { ...persistentConfig, entryPrefix: LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX },
    {
      asyncValueCodec: asyncQueryStorageValueCodec,
      valueCodec: queryStorageValueCodec,
      // `h` and `m` are set even when false, so a save clears stored flags
      getManifestMeta: (data) => ({
        h: data.hasMore ? true : undefined,
        m: data.missingItems ? true : undefined,
        p: data.payload,
      }),
    },
  );

  const quotaCleanupAdapter: 'async' | 'local-sync' =
    localStorageAdapter === null ? 'async' : 'local-sync';

  function logQueryByteBudgetCleanup(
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
      maxBytes: maxQueryBytes,
      namespaceKind: 'listQuery.query',
      phase,
      quota: 'maxQueryBytes',
      storeName: config.storeName,
      totalEntries,
      unprotectedBytes,
    });
  }

  function logItemByteBudgetCleanup(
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
      maxBytes: maxItemBytes,
      namespaceKind: 'listQuery.item',
      phase,
      quota: 'maxItemBytes',
      storeName: config.storeName,
      totalEntries,
      unprotectedBytes,
    });
  }

  function getAsyncItemNamespaceScope():
    | (AsyncStorageNamespaceScope & { kind: 'listQuery.item' })
    | null {
    if (asyncStorageAdapter === null) return null;
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return null;

    return { kind: 'listQuery.item', sessionKey, storeName: config.storeName };
  }

  function getAsyncQueryNamespaceScope():
    | (AsyncStorageNamespaceScope & { kind: 'listQuery.query' })
    | null {
    if (asyncStorageAdapter === null) return null;
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return null;

    return { kind: 'listQuery.query', sessionKey, storeName: config.storeName };
  }

  function estimateAsyncItemEntrySizeBytes(args: {
    currentCustomMetadata?: Record<string, unknown>;
    itemKey: string;
    lastAccessAt: number;
    nextCustomMetadata: ItemEntryNamespaceMetadata;
    protectedKeysSnapshotSet?: Set<string> | null;
    /** The JSON of `value.data`, when the caller has it already */
    serializedData?: string;
    value: PersistedListQueryItemData<unknown>;
  }): number {
    const asyncItemNamespaceScope = getAsyncItemNamespaceScope();
    if (asyncItemNamespaceScope === null) {
      return JSON.stringify(args.value).length;
    }

    const serializedData =
      args.serializedData ?? JSON.stringify(args.value.data);
    const customMetadata = mergeManagedAsyncStorageCustomMetadata(
      args.currentCustomMetadata,
      args.nextCustomMetadata,
      args.protectedKeysSnapshotSet,
      asyncItemNamespaceScope,
      args.itemKey,
    );

    return estimateManagedAsyncStorageEntrySizeBytes(
      serializedData,
      args.lastAccessAt,
      version ?? 1,
      customMetadata,
    );
  }

  function estimateAsyncQueryEntrySizeBytes(args: {
    currentCustomMetadata?: Record<string, unknown>;
    lastAccessAt: number;
    protectedKeysSnapshotSet?: Set<string> | null;
    queryKey: string;
    value: PersistedListQueryData;
  }): number {
    const asyncQueryNamespaceScope = getAsyncQueryNamespaceScope();
    if (asyncQueryNamespaceScope === null) {
      return JSON.stringify(args.value).length;
    }

    const serializedValue = serializeJsonForStorage(args.value.items);
    const customMetadata = mergeManagedAsyncStorageCustomMetadata(
      args.currentCustomMetadata,
      // `h` and `m` are set even when false, like the saved metadata, so a
      // flag the save clears doesn't count toward the size
      {
        h: args.value.hasMore ? true : undefined,
        m: args.value.missingItems ? true : undefined,
        p: args.value.payload,
      },
      args.protectedKeysSnapshotSet,
      asyncQueryNamespaceScope,
      args.queryKey,
    );

    return estimateManagedAsyncStorageEntrySizeBytes(
      serializedValue.rawValue,
      args.lastAccessAt,
      version ?? 1,
      customMetadata,
    );
  }

  let storeRef: Store<State> | null = null;
  let unsubscribe: (() => void) | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let suppressedPersistedStateFlushes = 0;
  const pendingItemPreloads = new Map<string, Promise<boolean>>();
  const pendingQueryPreloads = new Map<string, Promise<boolean>>();
  // The async storage preloads asked for in the current tick, read together
  let itemPreloadBatch: {
    itemKeys: string[];
    promise: Promise<Map<string, boolean>>;
  } | null = null;
  let queryPreloadBatch: {
    promise: Promise<Set<string>>;
    queryKeys: string[];
  } | null = null;
  const itemSnapshotByKey = new Map<string, string>();
  // The item parsed from each kept snapshot, until the item is restored into
  // the state: a restore reads it once for the persisted fallback shown on the
  // first render and again when it restores the item, and each read would
  // otherwise parse and validate the snapshot again
  const parsedItemBySnapshotKey = new Map<
    string,
    {
      itemState: {
        item: ItemState;
        itemQuery: TSDFItemQuery<ItemPayload>;
        loadedFields: ItemLoadedFields | undefined;
      };
      snapshot: string;
    }
  >();
  // What each item of the state is saved as, kept while the item, its payload
  // and its loaded fields don't change: a flush then serializes only the items
  // that changed since the previous one, instead of every loaded item
  const serializedStateItemByKey = new Map<
    string,
    {
      item: ItemState;
      loadedFields: ItemLoadedFields | undefined;
      payload: ItemPayload;
      snapshot: string;
      value: PersistedListQueryItemData<ItemState | StorageState>;
    }
  >();
  const querySnapshotByKey = new Map<string, string>();
  const itemSizeBytesByKey = new Map<string, number>();
  const querySizeBytesByKey = new Map<string, number>();
  const hydratedPersistedItemKeys = new Set<string>();
  const hydratedPersistedQueryKeys = new Set<string>();
  const storageRestoredItemKeys = new Set<string>();
  const storageRestoredQueryKeys = new Set<string>();
  // Persisted queries restored without some of the rows they list (see
  // `createRestoredQueryState`). Their stored entry is the only record that
  // rows are missing, so flushes keep it as is until the query is loaded again.
  const incompleteRestoredQueryKeys = new Set<string>();
  // Remembers in-state entries that lost their persistence slot to the byte
  // budget, keyed by entry key. Without this memory a budget-evicted entry
  // would re-enter the next flush as if it were freshly accessed (it has no
  // persisted metadata anymore) and knock out a different survivor, making
  // every flush churn remove/re-add writes while the state stays over budget.
  // The snapshot lets a genuinely refetched entry (changed content) count as
  // fresh again.
  const budgetEvictedItemRecency = new Map<
    string,
    { lastAccessAt: number; snapshot: string }
  >();
  const budgetEvictedQueryRecency = new Map<
    string,
    { lastAccessAt: number; snapshot: string }
  >();
  const syncHydrationItemMissCache = createTimedKeySet();
  const syncHydrationQueryMissCache = createTimedKeySet();
  let knownPersistedItemKeys: Set<string> | null = null;
  let knownPersistedQueryKeys: Set<string> | null = null;
  let maintenanceCallbackKey: string | null = null;
  const pendingLocalQueryReconciliationSessions = new Set<string>();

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

  function getItemPrefix(): string | false {
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return false;

    return getStoragePrefixForStoreNamespace(
      sessionKey,
      config.storeName,
      LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
    );
  }

  function getQueryPrefix(): string | false {
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return false;

    return getStoragePrefixForStoreNamespace(
      sessionKey,
      config.storeName,
      LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX,
    );
  }

  function getLocalStorageQueryStorageKey(queryKey: string): string | false {
    const prefix = getQueryPrefix();
    if (prefix === false) return false;

    return `${prefix}${queryKey}`;
  }

  function getLocalStorageMaintenanceScope(): LocalStorageMaintenanceScope | null {
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return null;

    return {
      sessionKey,
      itemPrefix: getStoragePrefixForStoreNamespace(
        sessionKey,
        config.storeName,
        LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
      ),
      queryPrefix: getStoragePrefixForStoreNamespace(
        sessionKey,
        config.storeName,
        LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX,
      ),
    };
  }

  function isLocalStorageMaintenanceScopeCurrent(
    scope: LocalStorageMaintenanceScope,
  ): boolean {
    return config.getSessionKey() === scope.sessionKey;
  }

  function getLocalStorageItemEntrySizeBytes(
    value: PersistedListQueryItemData<unknown>,
  ): number {
    return serializeJsonForStorage(
      createCompactLocalStorageEntry(
        {
          d: value.data,
          p: value.payload,
          ...(value.loadedFields !== undefined
            ? { lf: value.loadedFields }
            : {}),
        },
        version,
      ),
    ).sizeBytes;
  }

  function readLocalStorageQueryEntry(
    queryKey: string,
    knownStorageKey?: string,
  ): ManagedQueryEntry | undefined {
    if (localStorageAdapter === null) return undefined;

    const storageKey =
      knownStorageKey ?? getLocalStorageQueryStorageKey(queryKey);
    if (storageKey === false) return undefined;

    const rawEntry = localStorageAdapter.readRaw(storageKey);
    if (rawEntry === null) return undefined;
    const entry = parseCompactListQueryLocalStorageEntry(rawEntry);
    if (entry === null || entry.version !== version) {
      return undefined;
    }

    const sizeBytes = rememberQueryMetadataSize(
      queryKey,
      getSerializedStringSize(rawEntry),
    );

    return {
      queryKey,
      payload: entry.payload,
      items: entry.items,
      hasMore: entry.hasMore,
      lastAccessAt: entry.lastAccessAt,
      missingItems: entry.missingItems === true,
      offlineProtected: entry.offlineProtected,
      rawValue: rawEntry,
      sizeBytes,
    };
  }

  function scanLocalStorageQueryEntries(): {
    entriesByKey: ManagedQueryEntriesByKey;
    invalidQueryEntries: Array<{ queryKey: string; rawValue: string | null }>;
  } | null {
    if (localStorageAdapter === null) return null;

    const queryPrefix = getQueryPrefix();
    if (queryPrefix === false) return null;

    const entriesByKey: ManagedQueryEntriesByKey = new Map();
    const invalidQueryEntries: Array<{
      queryKey: string;
      rawValue: string | null;
    }> = [];

    for (const storageKey of localStorageAdapter.listRawKeys(queryPrefix)) {
      const queryKey = storageKey.slice(queryPrefix.length);
      const entry = readLocalStorageQueryEntry(queryKey);
      if (!entry) {
        invalidQueryEntries.push({
          queryKey,
          rawValue: localStorageAdapter.readRaw(storageKey),
        });
        continue;
      }

      entriesByKey.set(queryKey, entry);
    }

    return { entriesByKey, invalidQueryEntries };
  }

  async function scanLocalStorageQueryEntriesDuringMaintenance(
    idleContext: IdleCleanupContext,
    scope: LocalStorageMaintenanceScope,
  ): Promise<ReturnType<typeof scanLocalStorageQueryEntries>> {
    if (localStorageAdapter === null) return null;
    if (!isLocalStorageMaintenanceScopeCurrent(scope)) return null;

    const storageKeys = await localStorageAdapter.runMaintenanceLocked(
      idleContext,
      () => localStorageAdapter.listRawKeys(scope.queryPrefix),
    );
    const entriesByKey: ManagedQueryEntriesByKey = new Map();
    const invalidQueryEntries: Array<{
      queryKey: string;
      rawValue: string | null;
    }> = [];
    let storageKeyIndex = 0;

    while (storageKeyIndex < storageKeys.length) {
      if (!(await idleContext.yieldIfNeeded())) return null;
      if (!isLocalStorageMaintenanceScopeCurrent(scope)) return null;

      await localStorageAdapter.runMaintenanceLocked(idleContext, () => {
        let processedCount = 0;
        while (storageKeyIndex < storageKeys.length) {
          if (processedCount > 0 && idleContext.shouldYield()) break;

          const storageKey = storageKeys[storageKeyIndex];
          storageKeyIndex++;
          processedCount++;
          if (storageKey === undefined) continue;

          const queryKey = storageKey.slice(scope.queryPrefix.length);
          const entry = readLocalStorageQueryEntry(queryKey, storageKey);
          if (entry === undefined) {
            invalidQueryEntries.push({
              queryKey,
              rawValue: localStorageAdapter.readRaw(storageKey),
            });
          } else {
            entriesByKey.set(queryKey, entry);
          }
        }
      });
    }

    return { entriesByKey, invalidQueryEntries };
  }

  async function saveLocalStorageQueryEntry(
    queryKey: string,
    data: PersistedListQueryData,
    idleContext?: IdleCleanupContext,
  ): Promise<void> {
    // Async adapters save their queries in one commit, with the byte limits
    if (localStorageAdapter === null) return;

    const sessionKey = config.getSessionKey();
    const storageKey = getLocalStorageQueryStorageKey(queryKey);
    if (sessionKey === false || storageKey === false) return;

    const timestamp = Date.now();

    try {
      const saveEntry = () =>
        writeLocalStorageQueryEntry(
          sessionKey,
          storageKey,
          queryKey,
          data,
          timestamp,
        );
      await (idleContext === undefined
        ? localStorageAdapter.runLocked(saveEntry)
        : localStorageAdapter.runMaintenanceLocked(idleContext, saveEntry));
    } catch (error) {
      config.onPersistentStorageError?.(error);
    }
  }

  function writeLocalStorageQueryEntry(
    sessionKey: string,
    storageKey: string,
    queryKey: string,
    data: PersistedListQueryData,
    timestamp: number,
  ): void {
    if (localStorageAdapter === null) return;

    const existingOfflineProtected =
      parseCompactListQueryLocalStorageEntry(
        localStorageAdapter.readRaw(storageKey),
      )?.offlineProtected === true;
    const offlineProtected = mergeLocalStorageOfflineProtection(
      sessionKey,
      storageKey,
      existingOfflineProtected,
    );

    const { sizeBytes } = localStorageAdapter.write(
      storageKey,
      createCompactListQueryLocalStorageEntry({
        lastAccessAt: timestamp,
        offlineProtected,
        payload: data.payload,
        items: data.items,
        hasMore: data.hasMore,
        missingItems: data.missingItems,
        version,
      }),
    );
    rememberQueryMetadataSize(queryKey, sizeBytes);
    recordLocalStorageTouch(storageKey, timestamp);
  }

  async function saveLocalStorageQueryEntryIfUnchanged(
    queryData: ManagedQueryEntry,
    data: PersistedListQueryData,
    idleContext: IdleCleanupContext,
    scope: LocalStorageMaintenanceScope,
  ): Promise<boolean> {
    if (
      localStorageAdapter === null ||
      !isLocalStorageMaintenanceScopeCurrent(scope)
    ) {
      return false;
    }
    const storageKey = `${scope.queryPrefix}${queryData.queryKey}`;

    try {
      return await localStorageAdapter.runMaintenanceLocked(idleContext, () => {
        if (!isLocalStorageMaintenanceScopeCurrent(scope)) return false;
        const currentRawValue = localStorageAdapter.readRaw(storageKey);
        if (currentRawValue !== queryData.rawValue) return false;

        writeLocalStorageQueryEntry(
          scope.sessionKey,
          storageKey,
          queryData.queryKey,
          data,
          Date.now(),
        );
        return true;
      });
    } catch (error) {
      config.onPersistentStorageError?.(error);
      return false;
    }
  }

  async function removeLocalStorageQueryEntry(
    queryKey: string,
    idleContext?: IdleCleanupContext,
  ): Promise<void> {
    if (localStorageAdapter === null) return;

    const storageKey = getLocalStorageQueryStorageKey(queryKey);
    if (storageKey === false) return;

    try {
      const removeEntry = () => localStorageAdapter.remove(storageKey);
      await (idleContext === undefined
        ? localStorageAdapter.runLocked(removeEntry)
        : localStorageAdapter.runMaintenanceLocked(idleContext, removeEntry));
    } catch (error) {
      config.onPersistentStorageError?.(error);
    }
  }

  async function removeLocalStorageQueriesIfUnchanged(
    candidates: Array<{ queryKey: string; rawValue: string | null }>,
    idleContext: IdleCleanupContext,
    scope: LocalStorageMaintenanceScope,
  ): Promise<{
    completed: boolean;
    removedQueryKeys: Set<string>;
    staleQueryKeys: Set<string>;
  }> {
    const removedQueryKeys = new Set<string>();
    const staleQueryKeys = new Set<string>();
    if (localStorageAdapter === null) {
      return { completed: false, removedQueryKeys, staleQueryKeys };
    }

    let candidateIndex = 0;
    while (candidateIndex < candidates.length) {
      if (!(await idleContext.yieldIfNeeded())) {
        return { completed: false, removedQueryKeys, staleQueryKeys };
      }
      if (!isLocalStorageMaintenanceScopeCurrent(scope)) {
        return { completed: false, removedQueryKeys, staleQueryKeys };
      }

      await localStorageAdapter.runMaintenanceLocked(idleContext, () => {
        let processedCount = 0;
        while (candidateIndex < candidates.length) {
          if (processedCount > 0 && idleContext.shouldYield()) break;

          const candidate = candidates[candidateIndex];
          candidateIndex++;
          processedCount++;
          if (candidate === undefined) continue;

          if (!isLocalStorageMaintenanceScopeCurrent(scope)) break;
          const storageKey = `${scope.queryPrefix}${candidate.queryKey}`;

          if (localStorageAdapter.readRaw(storageKey) !== candidate.rawValue) {
            staleQueryKeys.add(candidate.queryKey);
            continue;
          }

          localStorageAdapter.remove(storageKey);
          removedQueryKeys.add(candidate.queryKey);
        }
      });
    }

    return { completed: true, removedQueryKeys, staleQueryKeys };
  }

  async function clearLocalStorageQueries(): Promise<void> {
    if (localStorageAdapter === null) {
      await queryNamespace.clear();
      return;
    }

    const queryPrefix = getQueryPrefix();
    if (queryPrefix === false) return;

    try {
      await localStorageAdapter.runLocked(() => {
        for (const storageKey of localStorageAdapter.listRawKeys(queryPrefix)) {
          localStorageAdapter.remove(storageKey);
        }
      });
    } catch (error) {
      config.onPersistentStorageError?.(error);
    }
  }

  async function touchLocalStorageQueryEntry(queryKey: string): Promise<void> {
    if (localStorageAdapter === null) return;

    const storageKey = getLocalStorageQueryStorageKey(queryKey);
    if (storageKey === false) return;

    await touchLocalStorageKeyWithThrottle(storageKey, () => {
      const entry = readLocalStorageQueryEntry(queryKey);
      if (!entry) return false;

      const { sizeBytes } = localStorageAdapter.write(
        storageKey,
        createCompactListQueryLocalStorageEntry({
          lastAccessAt: Date.now(),
          offlineProtected: entry.offlineProtected,
          payload: entry.payload,
          items: entry.items,
          hasMore: entry.hasMore,
          missingItems: entry.missingItems,
          version,
        }),
      );
      rememberQueryMetadataSize(queryKey, sizeBytes);

      return true;
    });
  }

  async function runMaintenance(
    idleContext?: IdleCleanupContext,
  ): Promise<void> {
    const localMaintenanceScope =
      localStorageAdapter !== null && idleContext !== undefined
        ? getLocalStorageMaintenanceScope()
        : undefined;
    if (localMaintenanceScope === null) return;

    const { completed, keptQueryKeys, managedQueryEntriesByKey } =
      await evictStoredQueries(idleContext, localMaintenanceScope);
    if (!completed || idleContext?.isCanceled()) return;
    if (
      localMaintenanceScope !== undefined &&
      !isLocalStorageMaintenanceScopeCurrent(localMaintenanceScope)
    ) {
      knownPersistedItemKeys = null;
      knownPersistedQueryKeys = null;
      return;
    }
    await evictStoredItems(
      keptQueryKeys,
      managedQueryEntriesByKey,
      idleContext,
      localMaintenanceScope,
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
    const discoveredItemScope = args.discoveredScopes.find(
      ({ scope }) => scope.kind === 'listQuery.item',
    );
    const discoveredQueryScope = args.discoveredScopes.find(
      ({ scope }) => scope.kind === 'listQuery.query',
    );
    const [queryIndexState, itemIndexState] = await Promise.all([
      discoveredQueryScope === undefined
        ? Promise.resolve(null)
        : readAsyncStorageNamespaceIndexStateUsingDriver(
            args.driver,
            discoveredQueryScope.scope,
            discoveredQueryScope.knownRecordKeys,
          ),
      discoveredItemScope === undefined
        ? Promise.resolve(null)
        : readAsyncStorageNamespaceIndexStateUsingDriver(
            args.driver,
            discoveredItemScope.scope,
            discoveredItemScope.knownRecordKeys,
          ),
    ]);
    let queryScopePlan: AsyncStartupCleanupScopePlan | null = null;

    if (discoveredQueryScope !== undefined && queryIndexState !== null) {
      const { scope } = discoveredQueryScope;
      const indexState = queryIndexState;

      if (indexState.valid && indexState.entries !== null) {
        const nextEntries = new Map(indexState.entries);
        const deleteKeys = new Set<string>();
        let indexChanged = false;

        for (const [key, metadata] of indexState.entries) {
          const payload = validatePayloadWithSchema(
            config.queryPayloadSchema,
            readManifestPayloadMeta(metadata.customMetadata),
          );
          if (payload === null) {
            deleteKeys.add(getPayloadRecordKey(key));
            nextEntries.delete(key);
            indexChanged = true;
          }
        }

        if (indexChanged) {
          if (nextEntries.size === 0) {
            deleteKeys.add(ASYNC_NAMESPACE_INDEX_RECORD_KEY);
          }

          queryScopePlan = {
            deleteKeys: [...deleteKeys],
            persistEntries: nextEntries.size > 0 ? nextEntries : null,
            persistStaticPolicy:
              nextEntries.size > 0 ? indexState.staticPolicy : undefined,
            scope,
          };
        }
      }
    }

    let itemScopePlan: AsyncStartupCleanupScopePlan | null = null;
    if (discoveredItemScope !== undefined && itemIndexState !== null) {
      const { scope } = discoveredItemScope;
      const indexState = itemIndexState;

      if (indexState.valid && indexState.entries !== null) {
        const nextEntries = new Map(indexState.entries);
        const deleteKeys = new Set<string>();
        let indexChanged = false;

        for (const [key, metadata] of indexState.entries) {
          const payload = validatePayloadWithSchema(
            config.itemPayloadSchema,
            readManifestPayloadMeta(metadata.customMetadata),
          );
          if (payload === null || shouldIgnoreItem(payload)) {
            deleteKeys.add(getPayloadRecordKey(key));
            nextEntries.delete(key);
            indexChanged = true;
          }
        }

        if (indexChanged) {
          if (nextEntries.size === 0) {
            deleteKeys.add(ASYNC_NAMESPACE_INDEX_RECORD_KEY);
          }

          itemScopePlan = {
            deleteKeys: [...deleteKeys],
            persistEntries: nextEntries.size > 0 ? nextEntries : null,
            persistStaticPolicy:
              nextEntries.size > 0 ? indexState.staticPolicy : undefined,
            scope,
          };
        }
      }
    }

    const scopePlans = filterAndMap(
      [queryScopePlan, itemScopePlan],
      (plan) => plan ?? false,
    );

    return { scopePlans, storeDeletePlans: [] };
  }

  function syncMaintenanceRegistration(): void {
    if (localStorageAdapter === null) return;

    const itemPrefix = getItemPrefix();
    if (itemPrefix === false) return;

    const nextCallbackKey =
      localStorageAdapter.getManifestKeyForPrefix(itemPrefix);
    if (maintenanceCallbackKey === nextCallbackKey) return;

    if (maintenanceCallbackKey !== null) {
      localStorageAdapter.unregisterMaintenanceCallback(maintenanceCallbackKey);
    }

    maintenanceCallbackKey = nextCallbackKey;
    localStorageAdapter.registerMaintenanceCallback(
      maintenanceCallbackKey,
      runMaintenance,
    );
  }

  async function ensureKnownPersistedItemKeys(): Promise<Set<string>> {
    if (knownPersistedItemKeys !== null) return knownPersistedItemKeys;

    const listedKeys = new Set(await itemNamespace.listKeys());
    // A flush that finished while the keys were listed knows newer keys
    knownPersistedItemKeys ??= listedKeys;
    return knownPersistedItemKeys;
  }

  async function ensureKnownPersistedQueryKeys(): Promise<Set<string>> {
    if (knownPersistedQueryKeys !== null) return knownPersistedQueryKeys;

    const listedKeys = new Set(
      localStorageAdapter !== null
        ? [...(scanLocalStorageQueryEntries()?.entriesByKey.keys() ?? [])]
        : await queryNamespace.listKeys(),
    );
    // A flush that finished while the keys were listed knows newer keys
    knownPersistedQueryKeys ??= listedKeys;
    return knownPersistedQueryKeys;
  }

  function rememberItemMetadataSize(
    itemKey: string,
    sizeBytes: number | undefined,
  ): number {
    const resolvedSizeBytes = sizeBytes ?? itemSizeBytesByKey.get(itemKey);
    if (resolvedSizeBytes !== undefined) {
      itemSizeBytesByKey.set(itemKey, resolvedSizeBytes);
      return resolvedSizeBytes;
    }

    return 0;
  }

  function rememberQueryMetadataSize(
    queryKey: string,
    sizeBytes: number | undefined,
  ): number {
    const resolvedSizeBytes = sizeBytes ?? querySizeBytesByKey.get(queryKey);
    if (resolvedSizeBytes !== undefined) {
      querySizeBytesByKey.set(queryKey, resolvedSizeBytes);
      return resolvedSizeBytes;
    }

    return 0;
  }

  function getKnownPersistedItemBytes(
    itemKeys: ReadonlySet<string> | null,
  ): number | null {
    if (itemKeys === null) return null;

    let totalBytes = 0;
    for (const itemKey of itemKeys) {
      const sizeBytes = itemSizeBytesByKey.get(itemKey);
      if (sizeBytes === undefined) return null;
      totalBytes += sizeBytes;
    }

    return totalBytes;
  }

  function getKnownPersistedQueryBytes(
    queryKeys: ReadonlySet<string> | null,
  ): number | null {
    if (queryKeys === null) return null;

    let totalBytes = 0;
    for (const queryKey of queryKeys) {
      const sizeBytes = querySizeBytesByKey.get(queryKey);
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
    item: ItemState,
    payload: ItemPayload,
    loadedFields: ItemLoadedFields | undefined,
    isStateItem: boolean,
  ): {
    dataJson?: string;
    snapshot: string;
    value: PersistedListQueryItemData<ItemState | StorageState>;
  } | null {
    const cached = isStateItem
      ? serializedStateItemByKey.get(itemKey)
      : undefined;
    if (
      cached !== undefined &&
      cached.item === item &&
      cached.payload === payload &&
      areLoadedFieldsEqual(cached.loadedFields, loadedFields)
    ) {
      return cached;
    }

    const converted = convertStoreDataForPersistence(item, dataSchema);
    if (!converted.ok) {
      config.onPersistentStorageError?.(converted.error);
      return null;
    }

    const value = { data: converted.value, payload, loadedFields };
    const dataJson = JSON.stringify(converted.value);
    // Same as `JSON.stringify(value)`, without serializing the data again
    let snapshot = `{"data":${dataJson},"payload":${JSON.stringify(payload)}${
      loadedFields !== undefined
        ? `,"loadedFields":${JSON.stringify(loadedFields)}`
        : ''
    }}`;
    // An unchanged item keeps the snapshot it is stored with, so the same
    // content is not kept twice in memory
    const storedSnapshot = itemSnapshotByKey.get(itemKey);
    if (storedSnapshot === snapshot) snapshot = storedSnapshot;

    if (isStateItem) {
      serializedStateItemByKey.set(itemKey, {
        item,
        loadedFields,
        payload,
        snapshot,
        value,
      });
    }
    return { dataJson, snapshot, value };
  }

  function rememberHydratedItem(
    itemKey: string,
    persisted: PersistedListQueryItemData<unknown>,
    // The item state already parsed from `persisted`, if any
    parsedItemState?: {
      item: ItemState;
      itemQuery: TSDFItemQuery<ItemPayload>;
    },
    // The size the entry was stored with, when the adapter keeps it
    storedSizeBytes?: number,
  ): void {
    hydratedPersistedItemKeys.add(itemKey);
    syncHydrationItemMissCache.clear(itemKey);
    const snapshot = JSON.stringify(persisted);
    itemSnapshotByKey.set(itemKey, snapshot);
    if (localStorageAdapter !== null) {
      itemSizeBytesByKey.set(
        itemKey,
        getLocalStorageItemEntrySizeBytes(persisted),
      );
    } else if (storedSizeBytes !== undefined) {
      itemSizeBytesByKey.set(itemKey, storedSizeBytes);
    } else {
      // The metadata a save stores for the item, so that its remembered size
      // matches the size it is stored with
      const nextCustomMetadata: ItemEntryNamespaceMetadata = {
        ...(persisted.loadedFields !== undefined
          ? { f: persisted.loadedFields }
          : {}),
        p: persisted.payload,
      };
      if (getItemDerivedGroup) {
        const parsedPersisted =
          parsedItemState === undefined
            ? parsePersistedListQueryItemData(
                persisted,
                config.itemPayloadSchema,
                dataSchema,
              )
            : null;
        const itemState =
          parsedItemState ??
          (parsedPersisted === null
            ? null
            : toItemState(parsedPersisted, dataSchema, shouldIgnoreItem));
        if (itemState !== null) {
          nextCustomMetadata.g = getItemDerivedGroup(
            itemState.item,
            itemState.itemQuery.payload,
          );
        }
      }
      itemSizeBytesByKey.set(
        itemKey,
        estimateAsyncItemEntrySizeBytes({
          itemKey,
          lastAccessAt: Date.now(),
          nextCustomMetadata,
          value: persisted,
        }),
      );
    }
    knownPersistedItemKeys?.add(itemKey);
  }

  function rememberHydratedQuery(
    queryKey: string,
    persisted: PersistedListQueryData,
    localSizeBytes?: number,
  ): void {
    hydratedPersistedQueryKeys.add(queryKey);
    syncHydrationQueryMissCache.clear(queryKey);
    const snapshot = JSON.stringify(persisted);
    querySnapshotByKey.set(queryKey, snapshot);
    if (localStorageAdapter !== null) {
      querySizeBytesByKey.set(
        queryKey,
        localSizeBytes ?? getSerializedStringSize(snapshot),
      );
    } else {
      querySizeBytesByKey.set(
        queryKey,
        estimateAsyncQueryEntrySizeBytes({
          lastAccessAt: Date.now(),
          queryKey,
          value: persisted,
        }),
      );
    }
    knownPersistedQueryKeys?.add(queryKey);
  }

  function forgetPersistedItem(itemKey: string): void {
    hydratedPersistedItemKeys.delete(itemKey);
    itemSnapshotByKey.delete(itemKey);
    parsedItemBySnapshotKey.delete(itemKey);
    itemSizeBytesByKey.delete(itemKey);
    knownPersistedItemKeys?.delete(itemKey);
  }

  function forgetPersistedQuery(queryKey: string): void {
    hydratedPersistedQueryKeys.delete(queryKey);
    incompleteRestoredQueryKeys.delete(queryKey);
    querySnapshotByKey.delete(queryKey);
    querySizeBytesByKey.delete(queryKey);
    knownPersistedQueryKeys?.delete(queryKey);
  }

  /**
   * Resolves the recency an in-state entry without persisted metadata should
   * compete with in the byte budget. Previously budget-evicted entries keep
   * their remembered (stale) recency while their content is unchanged, so they
   * deterministically lose again instead of churning back into storage; a
   * changed snapshot means the entry was genuinely refetched and counts as
   * freshly accessed.
   */
  function getBudgetEvictedLastAccessAt(
    memory: Map<string, { lastAccessAt: number; snapshot: string }>,
    key: string,
    snapshot: string,
    fallback: number,
  ): number {
    const remembered = memory.get(key);
    if (remembered === undefined) return fallback;
    if (remembered.snapshot !== snapshot) {
      memory.delete(key);
      return fallback;
    }
    return remembered.lastAccessAt;
  }

  /** The keys of this store's entries of `kind` that hold offline work */
  function getProtectedRefKeys(
    protectedRefs: ReadonlySet<string> | null,
    sessionKey: string,
    kind: 'listQuery.item' | 'listQuery.query',
  ): Set<string> {
    const keys = new Set<string>();
    if (protectedRefs === null) return keys;

    for (const ref of protectedRefs) {
      const parsedRef = parseProtectedRef(ref);
      if (
        parsedRef !== null &&
        parsedRef.sessionKey === sessionKey &&
        parsedRef.storeName === config.storeName &&
        parsedRef.kind === kind
      ) {
        keys.add(parsedRef.key);
      }
    }
    return keys;
  }

  /**
   * Remembers an entry evicted by the byte budget while it is still in state,
   * so later flushes don't re-persist it as if it were freshly accessed (see
   * budgetEvictedQueryRecency / budgetEvictedItemRecency).
   */
  function rememberBudgetEvictedEntry(
    memory: Map<string, { lastAccessAt: number; snapshot: string }>,
    key: string,
    lastAccessAt: number,
    snapshot: string | undefined,
    isInState: boolean,
  ): void {
    if (!isInState || snapshot === undefined) return;
    memory.set(key, { lastAccessAt, snapshot });
  }

  /**
   * Freezes a restored item like a store update freezes what it adds to the
   * state. An item left unfrozen is frozen by the next update of the store,
   * which then walks every restored item in a single task.
   */
  function freezeRestoredItemState(itemState: {
    item: ItemState;
    itemQuery: TSDFItemQuery<ItemPayload>;
    loadedFields: ItemLoadedFields | undefined;
  }): void {
    deepFreezeRestoredValue(itemState.item);
    deepFreezeRestoredValue(itemState.itemQuery);
    deepFreezeRestoredValue(itemState.loadedFields);
  }

  /**
   * Writes hydrated items to the store in a single update, so restoring a
   * large batch copies the item maps and notifies subscribers once instead of
   * once per item.
   */
  function materializeHydratedItemStates(
    entries: [
      itemKey: string,
      itemState: {
        item: ItemState;
        itemQuery: TSDFItemQuery<ItemPayload>;
        loadedFields: ItemLoadedFields | undefined;
      },
    ][],
  ): void {
    if (!storeRef || entries.length === 0) return;

    // Plain copies of the item maps instead of a draft of the state, which
    // also copies them and then looks for changes in every item
    const state = storeRef.state;
    const items = { ...state.items };
    const itemQueries = { ...state.itemQueries };
    let itemLoadedFields = state.itemLoadedFields;

    for (const [itemKey, itemState] of entries) {
      storageRestoredItemKeys.add(itemKey);
      parsedItemBySnapshotKey.delete(itemKey);
      freezeRestoredItemState(itemState);
      items[itemKey] = itemState.item;
      itemQueries[itemKey] = itemState.itemQuery;
      if (itemState.loadedFields !== undefined) {
        if (itemLoadedFields === state.itemLoadedFields) {
          itemLoadedFields = { ...state.itemLoadedFields };
        }
        itemLoadedFields[itemKey] = itemState.loadedFields;
      }
    }
    suppressedPersistedStateFlushes++;
    storeRef.setState({ ...state, items, itemQueries, itemLoadedFields });
  }

  function materializeHydratedQueryState(
    queryKey: string,
    query: TSFDListQuery<QueryPayload>,
  ): void {
    if (!storeRef) return;

    storageRestoredQueryKeys.add(queryKey);
    suppressedPersistedStateFlushes++;
    storeRef.produceState((draft) => {
      draft.queries[queryKey] = query;
    });
  }

  function parseHydratedItemSnapshot(
    snapshot: string,
  ):
    | {
        item: ItemState;
        itemQuery: TSDFItemQuery<ItemPayload>;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined {
    try {
      const persisted = parsePersistedListQueryItemData(
        JSON.parse(snapshot),
        config.itemPayloadSchema,
        dataSchema,
      );
      return persisted
        ? (toItemState(persisted, dataSchema, shouldIgnoreItem) ?? undefined)
        : undefined;
    } catch {
      return undefined;
    }
  }

  function readRememberedHydratedItem(
    itemKey: string,
  ):
    | {
        item: ItemState;
        itemQuery: TSDFItemQuery<ItemPayload>;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined {
    const snapshot = itemSnapshotByKey.get(itemKey);
    if (!snapshot) return undefined;

    const parsed = parsedItemBySnapshotKey.get(itemKey);
    if (parsed?.snapshot === snapshot) return parsed.itemState;

    const itemState = parseHydratedItemSnapshot(snapshot);
    if (!itemState) {
      forgetPersistedItem(itemKey);
      return undefined;
    }

    parsedItemBySnapshotKey.set(itemKey, { itemState, snapshot });
    return itemState;
  }

  function readHydratedLocalStorageItem(
    itemKey: string,
  ):
    | {
        item: ItemState;
        itemQuery: TSDFItemQuery<ItemPayload>;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined {
    if (localStorageAdapter === null) return undefined;
    if (syncHydrationItemMissCache.has(itemKey)) return undefined;

    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return undefined;

    const prefix = getItemPrefix();
    if (prefix === false) return undefined;

    const storageKey = `${prefix}${itemKey}`;
    const cacheEntry = readStorageEntryFromLocalStorageSync<
      PersistedListQueryItemData<unknown>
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
                LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
                storageKey,
                'listQuery.item',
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
      syncHydrationItemMissCache.remember(itemKey);
      forgetPersistedItem(itemKey);
      return undefined;
    }

    const persisted = parsePersistedListQueryItemData(
      cacheEntry.data,
      config.itemPayloadSchema,
      dataSchema,
    );
    if (!persisted) {
      syncHydrationItemMissCache.remember(itemKey);
      scheduleLocalStorageRemoval(storageKey, {
        metadata: 'namespace',
        namespacePrefix: prefix,
      });
      forgetPersistedItem(itemKey);
      return undefined;
    }

    const itemState = toItemState(persisted, dataSchema, shouldIgnoreItem);
    if (!itemState) {
      syncHydrationItemMissCache.remember(itemKey);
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
    const snapshot = itemSnapshotByKey.get(itemKey);
    if (snapshot !== undefined) {
      parsedItemBySnapshotKey.set(itemKey, { itemState, snapshot });
    }
    return itemState;
  }

  function parseHydratedQuerySnapshot(
    snapshot: string,
  ): ParsedPersistedListQueryData<QueryPayload> | undefined {
    try {
      return (
        parsePersistedListQueryData(
          JSON.parse(snapshot),
          config.queryPayloadSchema,
        ) ?? undefined
      );
    } catch {
      return undefined;
    }
  }

  function readRememberedPersistedQueryData(
    queryKey: string,
  ): ParsedPersistedListQueryData<QueryPayload> | undefined {
    const snapshot = querySnapshotByKey.get(queryKey);
    if (!snapshot) return undefined;

    const persistedQuery = parseHydratedQuerySnapshot(snapshot);
    if (!persistedQuery) {
      forgetPersistedQuery(queryKey);
    }

    return persistedQuery;
  }

  function readPersistedQueryData(
    queryKey: string,
  ): ParsedPersistedListQueryData<QueryPayload> | undefined {
    if (localStorageAdapter !== null) {
      return (
        readRememberedPersistedQueryData(queryKey) ??
        readHydratedLocalStorageQuery(queryKey)
      );
    }

    const snapshot = querySnapshotByKey.get(queryKey);
    return snapshot ? parseHydratedQuerySnapshot(snapshot) : undefined;
  }

  /**
   * Returns the cached rows that can follow a refreshed first page. Stops at
   * the first row that can't be restored: keeping the rows after it would
   * save a list with a hole that is later restored as a complete one. The
   * query still has more pages, so the rows left out are loaded again.
   */
  function getRetainableHydratedSuffix(
    previousPersistedQuery: ParsedPersistedListQueryData<QueryPayload>,
    suffixItemKeys: readonly string[],
  ): string[] {
    // Rows were already dropped from this list: where they were is unknown.
    if (previousPersistedQuery.missingItems) return [];

    const retainable: string[] = [];
    for (const itemKey of suffixItemKeys) {
      const hydratedItem = readHydratedItem(itemKey);
      if (
        hydratedItem?.item == null ||
        shouldIgnoreItem(hydratedItem.itemQuery.payload)
      ) {
        break;
      }
      retainable.push(itemKey);
    }
    return retainable;
  }

  async function hydrateMissingAsyncItems(itemKeys: readonly string[]) {
    if (localStorageAdapter !== null) return;

    const itemKeysToLoad = itemKeys.filter(
      (itemKey) => readHydratedItem(itemKey) === undefined,
    );
    if (itemKeysToLoad.length === 0) return;

    const cachedItems = await itemNamespace.loadManyWithSizes(itemKeysToLoad, {
      touch: 'never',
    });

    for (const [index, itemKey] of itemKeysToLoad.entries()) {
      const cachedItem = cachedItems[index];
      if (cachedItem) {
        rememberHydratedItem(
          itemKey,
          cachedItem.data,
          undefined,
          cachedItem.sizeBytes,
        );
      }
    }
  }

  async function readPreviousPersistedQueryForSuffix(
    queryKey: string,
    previousKnownLocalQueryKeys: Set<string>,
  ): Promise<ParsedPersistedListQueryData<QueryPayload> | undefined> {
    let previousPersistedQuery = readPersistedQueryData(queryKey);

    if (
      !previousPersistedQuery &&
      localStorageAdapter === null &&
      previousKnownLocalQueryKeys.has(queryKey)
    ) {
      const cached = await queryNamespace.load(queryKey, { touch: 'never' });
      previousPersistedQuery = cached
        ? (parsePersistedListQueryData(cached, config.queryPayloadSchema) ??
          undefined)
        : undefined;

      if (previousPersistedQuery) {
        rememberHydratedQuery(queryKey, previousPersistedQuery);
      }
    }

    return previousPersistedQuery;
  }

  function peekPersistedQueries(
    queryKeys: string[],
  ):
    | (ParsedPersistedListQueryData<QueryPayload> | undefined)[]
    | Promise<(ParsedPersistedListQueryData<QueryPayload> | undefined)[]> {
    const parse = (value: unknown) =>
      parsePersistedListQueryData(value, config.queryPayloadSchema) ??
      undefined;

    // A query loaded before (e.g. dropped from memory since, or still
    // loading) is read from its snapshot, which is newer than storage until
    // the next flush
    const savedQueries: (
      | ParsedPersistedListQueryData<QueryPayload>
      | undefined
    )[] = [];
    const unread: { index: number; queryKey: string }[] = [];
    for (const [index, queryKey] of queryKeys.entries()) {
      const snapshot = querySnapshotByKey.get(queryKey);
      if (snapshot === undefined) {
        savedQueries.push(undefined);
        unread.push({ index, queryKey });
      } else {
        savedQueries.push(parseHydratedQuerySnapshot(snapshot));
      }
    }
    if (unread.length === 0) return savedQueries;

    if (localStorageAdapter === null) {
      return queryNamespace
        .loadMany(
          unread.map(({ queryKey }) => queryKey),
          { touch: 'never' },
        )
        .then((entries) => {
          for (const [position, { index }] of unread.entries()) {
            const entry = entries[position];
            if (entry) savedQueries[index] = parse(entry);
          }
          return savedQueries;
        })
        .catch(() => savedQueries);
    }

    const adapter = localStorageAdapter;
    for (const { index, queryKey } of unread) {
      const storageKey = getLocalStorageQueryStorageKey(queryKey);
      const rawEntry =
        storageKey === false ? null : adapter.readRaw(storageKey);
      const entry =
        rawEntry === null
          ? null
          : parseCompactListQueryLocalStorageEntry(rawEntry);
      if (entry === null || entry.version !== version) continue;
      savedQueries[index] = parse({
        payload: entry.payload,
        items: entry.items,
        hasMore: entry.hasMore,
        missingItems: entry.missingItems,
      });
    }
    return savedQueries;
  }

  function readHydratedLocalStorageQuery(
    queryKey: string,
  ): ParsedPersistedListQueryData<QueryPayload> | undefined {
    if (syncHydrationQueryMissCache.has(queryKey)) return undefined;

    const storageKey = getLocalStorageQueryStorageKey(queryKey);
    if (storageKey === false || localStorageAdapter === null) {
      forgetPersistedQuery(queryKey);
      return undefined;
    }

    const rawEntry = localStorageAdapter.readRaw(storageKey);
    if (rawEntry === null) {
      syncHydrationQueryMissCache.remember(queryKey);
      forgetPersistedQuery(queryKey);
      return undefined;
    }

    const entry = parseCompactListQueryLocalStorageEntry(rawEntry);
    if (entry === null || entry.version !== version) {
      syncHydrationQueryMissCache.remember(queryKey);
      // If the raw key exists but didn't parse or match the expected version,
      // clean it up and let later reads check storage again if needed.
      scheduleLocalStorageRemoval(storageKey, undefined);
      forgetPersistedQuery(queryKey);
      return undefined;
    }

    const persistedQuery = parsePersistedListQueryData(
      {
        payload: entry.payload,
        items: entry.items,
        hasMore: entry.hasMore,
        missingItems: entry.missingItems,
      },
      config.queryPayloadSchema,
    );
    if (!persistedQuery) {
      syncHydrationQueryMissCache.remember(queryKey);
      const invalidStorageKey = getLocalStorageQueryStorageKey(queryKey);
      if (invalidStorageKey !== false) {
        scheduleLocalStorageRemoval(invalidStorageKey, undefined);
      }
      forgetPersistedQuery(queryKey);
      return undefined;
    }

    scheduleIdleCleanup(() => {
      void touchLocalStorageQueryEntry(queryKey);
    });
    rememberHydratedQuery(
      queryKey,
      {
        payload: persistedQuery.payload,
        items: persistedQuery.items,
        hasMore: persistedQuery.hasMore,
        ...(persistedQuery.missingItems ? { missingItems: true } : {}),
      },
      getSerializedStringSize(rawEntry),
    );
    return persistedQuery;
  }

  /**
   * Builds the state of a query restored from storage. A persisted query
   * lists the rows it had when it was saved. When some of them can no longer
   * be restored (evicted by the byte budget, discarded on read, ...), the rows
   * that are left are still restored. If only the end of the list is missing,
   * it is restored as loaded with more pages, like `maxQuerySize` truncation.
   * Otherwise (a gap before a row that is left, or no row left) the query is
   * not restored as loaded: it would be reported as a complete `success` with
   * a list missing rows. A query that was not loaded is reported as `loading`
   * and always fetched, and fails with the offline error while offline.
   */
  function createRestoredQueryState(
    queryKey: string,
    persistedQuery: ParsedPersistedListQueryData<QueryPayload>,
    restoredItemKeys: string[],
  ): TSFDListQuery<QueryPayload> {
    const hasAllRows =
      !persistedQuery.missingItems &&
      restoredItemKeys.length === persistedQuery.items.length;
    const isTailMissing =
      !hasAllRows &&
      !persistedQuery.missingItems &&
      isOnlyTailMissing(restoredItemKeys, persistedQuery.items);
    const wasLoaded = hasAllRows || isTailMissing;
    const limitedQuery = limitPersistedQueryItems(
      restoredItemKeys,
      persistedQuery.hasMore || isTailMissing,
      maxQuerySize,
    );

    // Only a load of the query (or forgetting it) clears the record: storage
    // can be re-read with every row back (e.g. the hook fallback after a
    // missing row is saved by another query) while the query in state is
    // still not loaded, and its stored entry must survive until it loads.
    // A query restored with every row it lists has nothing to keep: it is
    // saved again like any query that was not loaded (`flushPersistedState`).
    if (!wasLoaded && restoredItemKeys.length < persistedQuery.items.length) {
      incompleteRestoredQueryKeys.add(queryKey);
    }

    return {
      error: null,
      hasMore: limitedQuery.hasMore,
      items: limitedQuery.itemKeys,
      payload: persistedQuery.payload,
      refetchOnMount: 'lowPriority',
      status: wasLoaded ? 'success' : 'loading',
      wasLoaded,
    };
  }

  function buildHydratedQueryState(
    queryKey: string,
    persistedQuery: ParsedPersistedListQueryData<QueryPayload>,
  ): TSFDListQuery<QueryPayload> {
    return createRestoredQueryState(
      queryKey,
      persistedQuery,
      persistedQuery.items.filter((itemKey) => {
        return readHydratedItem(itemKey) !== undefined;
      }),
    );
  }

  function createInitialState(baseState: State): State {
    syncMaintenanceRegistration();
    return baseState;
  }

  function readHydratedItem(
    this: void,
    itemKey: string,
  ):
    | {
        item: ItemState;
        itemQuery: TSDFItemQuery<ItemPayload>;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined {
    if (localStorageAdapter !== null) {
      return (
        readRememberedHydratedItem(itemKey) ??
        readHydratedLocalStorageItem(itemKey)
      );
    }

    const snapshot = itemSnapshotByKey.get(itemKey);
    return snapshot ? parseHydratedItemSnapshot(snapshot) : undefined;
  }

  function readHydratedQuery(
    this: void,
    queryKey: string,
  ): TSFDListQuery<QueryPayload> | undefined {
    const persistedQuery = readPersistedQueryData(queryKey);
    return persistedQuery
      ? buildHydratedQueryState(queryKey, persistedQuery)
      : undefined;
  }

  /**
   * Validates an item loaded from async storage. Items that must be written to
   * the store are pushed to `toMaterialize`, so callers can restore a whole
   * batch in one store update.
   */
  function resolveAsyncPreloadedItem(
    itemKey: string,
    cached: PersistedListQueryItemData<ItemState | StorageState> | null,
    currentGeneration: number,
    toMaterialize: Parameters<typeof materializeHydratedItemStates>[0],
    storedSizeBytes?: number,
  ): boolean {
    if (currentGeneration !== generation || !storeRef) {
      return false;
    }
    if (!cached) {
      forgetPersistedItem(itemKey);
      return false;
    }

    const persisted = parsePersistedListQueryItemData(
      cached,
      config.itemPayloadSchema,
      dataSchema,
    );
    if (!persisted) {
      forgetPersistedItem(itemKey);
      void itemNamespace.remove(itemKey).catch(() => {});
      return false;
    }

    const itemState = toItemState(persisted, dataSchema, shouldIgnoreItem);
    if (!itemState) {
      forgetPersistedItem(itemKey);
      void itemNamespace.remove(itemKey).catch(() => {});
      return false;
    }

    // An item a fetch already put in the state (the restore's deadline
    // passed) is not counted as restored: a save would otherwise remove its
    // stored entry while the fetch has not loaded it, e.g. when the server is
    // unreachable
    const existingItemQuery = storeRef.state.itemQueries[itemKey];
    if (existingItemQuery) {
      return storeRef.state.items[itemKey] !== undefined;
    }

    rememberHydratedItem(itemKey, cached, itemState, storedSizeBytes);
    // A restored item is stored as what it was restored from: the next save
    // doesn't have to serialize every restored item to find that out
    const storedSnapshot = itemSnapshotByKey.get(itemKey);
    if (
      dataSchema.mode === 'direct' &&
      storedSnapshot !== undefined &&
      areLoadedFieldsEqual(itemState.loadedFields, cached.loadedFields)
    ) {
      serializedStateItemByKey.set(itemKey, {
        item: itemState.item,
        loadedFields: itemState.loadedFields,
        payload: itemState.itemQuery.payload,
        snapshot: storedSnapshot,
        value: {
          data: itemState.item,
          payload: itemState.itemQuery.payload,
          loadedFields: itemState.loadedFields,
        },
      });
    }

    if (existingItemQuery === null) return false;

    // Frozen here, with the chunk the item was read in, instead of with all
    // the items of the restore when they are written to the store
    freezeRestoredItemState(itemState);
    toMaterialize.push([itemKey, itemState]);

    return true;
  }

  /**
   * Restores items from local storage synchronously, writing all of them to
   * the store in a single update.
   */
  function preloadLocalStorageItems(itemKeys: string[]): boolean[] {
    const store = storeRef;
    if (!store) return itemKeys.map(() => false);

    const toMaterialize: Parameters<typeof materializeHydratedItemStates>[0] =
      [];
    const resultByKey = new Map<string, boolean>();

    const results = itemKeys.map((itemKey) => {
      const existingItemQuery = store.state.itemQueries[itemKey];
      const existingItem = store.state.items[itemKey];
      // `itemLoadedFields` is optional metadata (absent for items persisted
      // without it, where `inferFields` governs), so state presence is judged
      // by the item and its query alone.
      if (existingItemQuery !== undefined && existingItem !== undefined) {
        return existingItemQuery !== null;
      }
      if (existingItemQuery === null) return false;

      const knownResult = resultByKey.get(itemKey);
      if (knownResult !== undefined) return knownResult;

      const itemState = readHydratedItem(itemKey);
      resultByKey.set(itemKey, itemState !== undefined);
      if (!itemState) return false;

      toMaterialize.push([itemKey, itemState]);
      return true;
    });

    materializeHydratedItemStates(toMaterialize);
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
    let toMaterialize: Parameters<typeof materializeHydratedItemStates>[0] = [];
    const isChunked = itemKeys.length > ITEM_RESTORE_CHUNK_SIZE;

    for (
      let start = 0;
      start < itemKeys.length;
      start += ITEM_RESTORE_CHUNK_SIZE
    ) {
      const chunkKeys = isChunked
        ? itemKeys.slice(start, start + ITEM_RESTORE_CHUNK_SIZE)
        : itemKeys;
      const cachedEntries = await itemNamespace.loadManyWithSizes(chunkKeys, {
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
        ([itemKey]) => state?.itemQueries[itemKey] === undefined,
      );
    }
    materializeHydratedItemStates(toMaterialize);
    return resolved;
  }

  /**
   * Restores an item from async storage. The items asked for in the same tick
   * (e.g. by the hooks of a page that mount together) are read in one storage
   * read and restored in one store update, instead of one of each per caller:
   * every update copies the item maps and runs the selectors of all hooks.
   */
  function preloadAsyncItem(itemKey: string): Promise<boolean> {
    const existingPromise = pendingItemPreloads.get(itemKey);
    if (existingPromise) return existingPromise;

    const currentGeneration = generation;
    let batch = itemPreloadBatch;
    if (batch === null) {
      const newBatch: NonNullable<typeof itemPreloadBatch> = {
        itemKeys: [],
        promise: Promise.resolve().then(() => {
          if (itemPreloadBatch === newBatch) itemPreloadBatch = null;
          return restorePersistedItems(newBatch.itemKeys, currentGeneration);
        }),
      };
      batch = newBatch;
      itemPreloadBatch = batch;
    }
    batch.itemKeys.push(itemKey);

    const promise = batch.promise
      .then((resolved) => resolved.get(itemKey) ?? false)
      .finally(() => {
        if (currentGeneration === generation) {
          pendingItemPreloads.delete(itemKey);
        }
      });
    pendingItemPreloads.set(itemKey, trackRestoreRead(promise));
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
      const existingItemQuery = store.state.itemQueries[itemKey];
      // `itemLoadedFields` is optional metadata (absent for items persisted
      // without it, where `inferFields` governs), so state presence is
      // judged by the item and its query alone.
      if (
        existingItemQuery !== undefined &&
        store.state.items[itemKey] !== undefined
      ) {
        return existingItemQuery !== null;
      }
      if (existingItemQuery === null) return false;

      return preloadAsyncItem(itemKey);
    });
    return awaitRestoreResults(
      results,
      waitForStorage,
      isOfflineAtRestoreDeadline,
    );
  }

  /**
   * Reads queries from async storage and restores the valid ones with their
   * items: one read for the queries, one for the items of all of them, and
   * one store update for each. Resolves with the keys of the available ones.
   *
   * Only the queries still missing from the state are restored, like their
   * items: a fetch that stopped waiting for a slow read (`preloadQueries`'
   * deadline) may already have got newer data.
   */
  async function restorePersistedQueries(
    queryKeys: string[],
    currentGeneration: number,
  ): Promise<Set<string>> {
    const availableQueryKeys = new Set<string>();
    const cachedQueries = await queryNamespace.loadMany(queryKeys, {
      touch: 'coarse',
    });
    if (currentGeneration !== generation || !storeRef) {
      return availableQueryKeys;
    }
    const activeStore = storeRef;
    const persistedQueries: Array<
      [
        string,
        ParsedPersistedListQueryData<QueryPayload>,
        PersistedListQueryData,
      ]
    > = [];
    const itemKeys = new Set<string>();

    for (const [index, queryKey] of queryKeys.entries()) {
      const cached = cachedQueries[index];
      if (!cached) continue;

      const persistedQuery = parsePersistedListQueryData(
        cached,
        config.queryPayloadSchema,
      );
      if (!persistedQuery) {
        void queryNamespace.remove(queryKey).catch(() => {});
        continue;
      }

      persistedQueries.push([queryKey, persistedQuery, cached]);
      for (const itemKey of persistedQuery.items) itemKeys.add(itemKey);
    }
    if (persistedQueries.length === 0) return availableQueryKeys;

    // The deadline of a fetch waiting for the queries covers their items too
    await preloadItems([...itemKeys], true);
    if (currentGeneration !== generation || activeStore !== storeRef) {
      return availableQueryKeys;
    }

    const state = activeStore.state;
    let queries = state.queries;
    for (const [queryKey, persistedQuery, cached] of persistedQueries) {
      availableQueryKeys.add(queryKey);
      // A query a fetch already put in the state (its deadline passed) is not
      // counted as restored: a save would otherwise remove its stored entry
      // while the fetch has not loaded it, e.g. when the server is unreachable
      if (state.queries[queryKey] !== undefined) continue;

      rememberHydratedQuery(queryKey, cached);
      const filteredItemKeys = persistedQuery.items.filter(
        (itemKey) =>
          state.items[itemKey] !== undefined &&
          state.itemQueries[itemKey] !== undefined,
      );
      storageRestoredQueryKeys.add(queryKey);
      if (queries === state.queries) queries = { ...state.queries };
      queries[queryKey] = createRestoredQueryState(
        queryKey,
        persistedQuery,
        filteredItemKeys,
      );
    }
    if (queries !== state.queries) {
      suppressedPersistedStateFlushes++;
      activeStore.setState({ ...state, queries });
    }

    return availableQueryKeys;
  }

  async function preloadQuery(queryKey: string): Promise<boolean> {
    if (!storeRef) return false;
    if (storeRef.state.queries[queryKey] !== undefined) return true;

    if (localStorageAdapter !== null) {
      const persistedQuery = readPersistedQueryData(queryKey);
      if (!persistedQuery) return false;

      const activeStore = storeRef;

      preloadLocalStorageItems(persistedQuery.items);

      const filteredItemKeys = persistedQuery.items.filter((itemKey) => {
        return (
          activeStore.state.items[itemKey] !== undefined &&
          activeStore.state.itemQueries[itemKey] !== undefined
        );
      });
      materializeHydratedQueryState(
        queryKey,
        createRestoredQueryState(queryKey, persistedQuery, filteredItemKeys),
      );

      return true;
    }

    const existingPromise = pendingQueryPreloads.get(queryKey);
    if (existingPromise) return existingPromise;

    // The queries asked for in the same tick (e.g. by the blocks of a page
    // that mount or change their filters together) are restored together
    const currentGeneration = generation;
    let batch = queryPreloadBatch;
    if (batch === null) {
      const batchKeys: string[] = [];
      batch = {
        promise: Promise.resolve().then(() => {
          if (queryPreloadBatch?.queryKeys === batchKeys) {
            queryPreloadBatch = null;
          }
          return restorePersistedQueries(batchKeys, currentGeneration);
        }),
        queryKeys: batchKeys,
      };
      queryPreloadBatch = batch;
    }
    batch.queryKeys.push(queryKey);

    const promise = batch.promise
      .then((availableQueryKeys) => availableQueryKeys.has(queryKey))
      .finally(() => {
        if (currentGeneration === generation) {
          pendingQueryPreloads.delete(queryKey);
        }
      });

    pendingQueryPreloads.set(queryKey, trackRestoreRead(promise));
    return promise;
  }

  async function preloadQueries(
    queryKeys: string[],
    waitForStorage = false,
  ): Promise<boolean[]> {
    if (localStorageAdapter !== null) {
      return Promise.all(queryKeys.map((queryKey) => preloadQuery(queryKey)));
    }

    return awaitRestoreResults(
      queryKeys.map((queryKey) => {
        if (storeRef?.state.queries[queryKey] !== undefined) return true;
        const result = preloadQuery(queryKey);
        const sharedRead = pendingQueryPreloads.get(queryKey);
        if (sharedRead === undefined) return result;
        // The shared read itself, whose deadline started with it, rather than
        // the promise of this call, which fails with it: the caller is told
        // through the shared read
        result.catch(() => {});
        return sharedRead;
      }),
      waitForStorage,
      isOfflineAtRestoreDeadline,
    );
  }

  async function preloadItemsByDerivedQueryGroup(
    groupKeys: string[],
  ): Promise<boolean[]> {
    if (!getItemDerivedGroup) {
      return groupKeys.map(() => false);
    }

    const resultsByGroupKey = new Map<string, Promise<boolean>>();

    for (const groupKey of [...new Set(groupKeys)]) {
      resultsByGroupKey.set(
        groupKey,
        (async () => {
          const sessionKey = config.getSessionKey();
          if (sessionKey === false) return false;

          let itemKeys: string[];

          if (localStorageAdapter !== null) {
            const itemPrefix = getStoragePrefixForStoreNamespace(
              sessionKey,
              config.storeName,
              LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
            );
            itemKeys = localStorageAdapter
              .listManifestEntries(itemPrefix)
              .flatMap((entry) => {
                const payload = validatePayloadWithSchema(
                  config.itemPayloadSchema,
                  readManifestPayloadMeta(entry.meta),
                );
                if (payload === null || shouldIgnoreItem(payload)) {
                  return [];
                }

                return readManifestGroupMeta(entry.meta) === groupKey
                  ? [entry.entryKey]
                  : [];
              });
          } else {
            const metadataEntries =
              await listPersistentStorageNamespaceMetadataByFilter(
                itemNamespace,
                { equals: groupKey, key: 'g', order: 'key' },
              );
            itemKeys = metadataEntries.flatMap((entry) => {
              const payload = validatePayloadWithSchema(
                config.itemPayloadSchema,
                readManifestPayloadMeta(entry.customMetadata),
              );
              if (payload === null || shouldIgnoreItem(payload)) {
                return [];
              }

              return [entry.key];
            });
          }

          if (itemKeys.length === 0) return false;

          // The deadline below covers the listing and the items
          const results = await preloadItems(itemKeys, true);
          return results.some(Boolean);
        })(),
      );
    }

    return withRestoreDeadline(
      Promise.all(
        groupKeys.map(
          (groupKey) =>
            resultsByGroupKey.get(groupKey) ?? Promise.resolve(false),
        ),
      ),
      () => groupKeys.map(() => false),
      localStorageAdapter === null ? getRestoreDeadline() : null,
      isOfflineAtRestoreDeadline,
    );
  }

  async function maybeHydrateItems(itemKeys: string[]): Promise<boolean[]> {
    return preloadItems(itemKeys);
  }

  async function maybeHydrateQueries(queryKeys: string[]): Promise<boolean[]> {
    return preloadQueries(queryKeys);
  }

  async function evictStoredQueries(
    idleContext?: IdleCleanupContext,
    localMaintenanceScope?: LocalStorageMaintenanceScope,
  ): Promise<StoredQueryEvictionResult> {
    syncMaintenanceRegistration();
    const scannedQueryEntries =
      localStorageAdapter === null
        ? null
        : idleContext === undefined
          ? await localStorageAdapter.runLocked(scanLocalStorageQueryEntries)
          : localMaintenanceScope === undefined
            ? null
            : await scanLocalStorageQueryEntriesDuringMaintenance(
                idleContext,
                localMaintenanceScope,
              );
    const managedQueryEntriesByKey = scannedQueryEntries?.entriesByKey ?? null;

    if (
      localStorageAdapter !== null &&
      idleContext !== undefined &&
      scannedQueryEntries === null
    ) {
      knownPersistedQueryKeys = null;
      return {
        completed: false,
        keptQueryKeys: new Set(),
        managedQueryEntriesByKey,
      };
    }

    if (localStorageAdapter !== null && scannedQueryEntries !== null) {
      const managedQueryEntries = scannedQueryEntries.entriesByKey;
      const skipOfflineExpirationMaintenance = isOfflineNetworkActive();
      const expiredQueryKeys = new Set(
        filterAndMap(
          [...managedQueryEntries.values()],
          ({ queryKey, lastAccessAt, offlineProtected }) => {
            if (skipOfflineExpirationMaintenance) return false;
            if (offlineProtected) return false;

            return Date.now() - lastAccessAt > getLocalStorageMaxAgeMs()
              ? queryKey
              : false;
          },
        ),
      );

      const invalidPayloadQueryKeys = new Set<string>();
      const filteredEntries: Array<{
        hasMore: boolean;
        items: string[];
        lastAccessAt: number;
        offlineProtected: boolean;
        payload: QueryPayload;
        queryKey: string;
        sizeBytes: number;
      }> = [];
      for (const [entryIndex, entry] of [
        ...managedQueryEntries.values(),
      ].entries()) {
        if (
          idleContext !== undefined &&
          entryIndex % MAINTENANCE_SCAN_CHUNK_SIZE === 0 &&
          !(await idleContext.yieldIfNeeded())
        ) {
          return {
            completed: false,
            keptQueryKeys: new Set(),
            managedQueryEntriesByKey,
          };
        }
        if (expiredQueryKeys.has(entry.queryKey)) continue;

        const payload = validatePayloadWithSchema(
          config.queryPayloadSchema,
          entry.payload,
        );
        if (payload === null) {
          invalidPayloadQueryKeys.add(entry.queryKey);
        } else {
          filteredEntries.push({
            queryKey: entry.queryKey,
            payload,
            items: entry.items,
            hasMore: entry.hasMore,
            lastAccessAt: entry.lastAccessAt,
            offlineProtected: entry.offlineProtected,
            sizeBytes: entry.sizeBytes,
          });
        }
      }

      const queryByteBudgetResult =
        idleContext === undefined
          ? keepEntriesWithinByteBudget(
              filteredEntries,
              (entry) => entry.queryKey,
              (entry) => entry.lastAccessAt,
              (entry) => entry.sizeBytes,
              (entry) => pinnedQueryKeys.has(entry.queryKey),
              (entry) => entry.offlineProtected,
              maxQueryBytes,
            )
          : await keepEntriesWithinByteBudgetDuringIdle(
              filteredEntries,
              (entry) => entry.queryKey,
              (entry) => entry.lastAccessAt,
              (entry) => entry.sizeBytes,
              (entry) => pinnedQueryKeys.has(entry.queryKey),
              (entry) => entry.offlineProtected,
              maxQueryBytes,
              idleContext,
            );
      if (queryByteBudgetResult === null) {
        return {
          completed: false,
          keptQueryKeys: new Set(),
          managedQueryEntriesByKey,
        };
      }
      const { keptKeys: plannedKeptQueryKeys, unprotectedBytes } =
        queryByteBudgetResult;
      const plannedBudgetEvictedQueryKeys = new Set(
        filteredEntries.flatMap(({ queryKey }) =>
          plannedKeptQueryKeys.has(queryKey) ? [] : [queryKey],
        ),
      );
      const plannedRemovalQueryKeys = new Set([
        ...expiredQueryKeys,
        ...invalidPayloadQueryKeys,
        ...plannedBudgetEvictedQueryKeys,
      ]);
      const removalCandidates = [
        ...scannedQueryEntries.invalidQueryEntries,
        ...[...managedQueryEntries.values()].flatMap((entry) =>
          plannedRemovalQueryKeys.has(entry.queryKey)
            ? [{ queryKey: entry.queryKey, rawValue: entry.rawValue }]
            : [],
        ),
      ];
      const removalResult =
        idleContext === undefined
          ? await (async () => {
              await Promise.all(
                removalCandidates.map(({ queryKey }) =>
                  removeLocalStorageQueryEntry(queryKey),
                ),
              );
              return {
                completed: true,
                removedQueryKeys: new Set(
                  removalCandidates.map(({ queryKey }) => queryKey),
                ),
                staleQueryKeys: new Set<string>(),
              };
            })()
          : localMaintenanceScope === undefined
            ? {
                completed: false,
                removedQueryKeys: new Set<string>(),
                staleQueryKeys: new Set<string>(),
              }
            : await removeLocalStorageQueriesIfUnchanged(
                removalCandidates,
                idleContext,
                localMaintenanceScope,
              );

      for (const { queryKey, lastAccessAt } of filteredEntries) {
        if (
          removalResult.removedQueryKeys.has(queryKey) &&
          plannedBudgetEvictedQueryKeys.has(queryKey)
        ) {
          rememberBudgetEvictedEntry(
            budgetEvictedQueryRecency,
            queryKey,
            lastAccessAt,
            querySnapshotByKey.get(queryKey),
            storeRef !== null &&
              Object.hasOwn(storeRef.state.queries, queryKey),
          );
          forgetPersistedQuery(queryKey);
        }
      }
      for (const queryKey of removalResult.removedQueryKeys) {
        managedQueryEntries.delete(queryKey);
      }

      if (!removalResult.completed) {
        knownPersistedQueryKeys = null;
        return {
          completed: false,
          keptQueryKeys: new Set(),
          managedQueryEntriesByKey,
        };
      }

      const keptQueryKeys = new Set(
        filteredEntries.flatMap(({ queryKey }) =>
          removalResult.removedQueryKeys.has(queryKey) ? [] : [queryKey],
        ),
      );

      knownPersistedQueryKeys =
        removalResult.staleQueryKeys.size > 0 ? null : keptQueryKeys;
      if (
        removalResult.staleQueryKeys.size > 0 &&
        maintenanceCallbackKey !== null
      ) {
        scheduleLocalStorageMaintenance([maintenanceCallbackKey]);
      }
      if (removalResult.staleQueryKeys.size > 0) {
        return { completed: false, keptQueryKeys, managedQueryEntriesByKey };
      }
      if (removalResult.staleQueryKeys.size === 0) {
        logQueryByteBudgetCleanup(
          'maintenance',
          filteredEntries.length,
          keptQueryKeys,
          unprotectedBytes,
        );
      }

      return { completed: true, keptQueryKeys, managedQueryEntriesByKey };
    }

    const incompleteResult: StoredQueryEvictionResult = {
      completed: false,
      keptQueryKeys: new Set(),
      managedQueryEntriesByKey: null,
    };
    // Async maintenance always runs through `scheduleAsyncStorageMaintenance`.
    if (idleContext === undefined) return incompleteResult;
    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return incompleteResult;

    // The namespace resolves the active session on every call, so the run
    // stops once it no longer matches the session it planned for.
    const isSessionCurrent = () => config.getSessionKey() === sessionKey;
    const metadataEntries = await listAllPersistentStorageNamespaceMetadata(
      queryNamespace,
      { order: 'lru-desc' },
    );
    if (!isSessionCurrent()) {
      knownPersistedQueryKeys = null;
      return incompleteResult;
    }
    if (idleContext.isCanceled()) return incompleteResult;

    // The plan is built from this snapshot even if scanning spans several
    // idle callbacks; removals keep entries that changed after it was read.
    const protectedQueryKeys = new Set<string>();
    const removalEntries: typeof metadataEntries = [];
    const validEntries: Array<{
      entry: (typeof metadataEntries)[number];
      sizeBytes: number;
    }> = [];

    for (const [entryIndex, entry] of metadataEntries.entries()) {
      if (
        entryIndex % MAINTENANCE_SCAN_CHUNK_SIZE === 0 &&
        !(await idleContext.yieldIfNeeded())
      ) {
        return incompleteResult;
      }

      if (isAsyncStorageMetadataOfflineProtected(entry.customMetadata)) {
        protectedQueryKeys.add(entry.key);
      }
      const payload = validatePayloadWithSchema(
        config.queryPayloadSchema,
        readManifestPayloadMeta(entry.customMetadata),
      );
      if (payload === null) {
        removalEntries.push(entry);
        continue;
      }
      validEntries.push({
        entry,
        sizeBytes: rememberQueryMetadataSize(entry.key, entry.sizeBytes),
      });
    }

    const byteBudgetResult = await keepEntriesWithinByteBudgetDuringIdle(
      validEntries,
      ({ entry }) => entry.key,
      ({ entry }) => entry.lastAccessAt,
      ({ sizeBytes }) => sizeBytes,
      ({ entry }) => pinnedQueryKeys.has(entry.key),
      ({ entry }) => protectedQueryKeys.has(entry.key),
      maxQueryBytes,
      idleContext,
    );
    if (byteBudgetResult === null) return incompleteResult;

    const { keptKeys: keptQueryKeys, unprotectedBytes } = byteBudgetResult;
    const budgetEvictedEntries = new Map<
      string,
      (typeof metadataEntries)[number]
    >();
    for (const { entry } of validEntries) {
      if (keptQueryKeys.has(entry.key)) continue;
      budgetEvictedEntries.set(entry.key, entry);
      removalEntries.push(entry);
    }

    const removalResult = await removeAsyncMaintenanceEntriesIfUnchanged(
      removalEntries,
      isAsyncStorageMetadataOfflineProtected,
      (entries) =>
        queryNamespace.removeEntriesIfUnchanged(
          entries,
          removeAsyncStorageNamespaceEntriesIfUnchanged,
        ),
      (removedKeys) => {
        for (const queryKey of removedKeys) {
          const entry = budgetEvictedEntries.get(queryKey);
          if (entry === undefined) continue;
          rememberBudgetEvictedEntry(
            budgetEvictedQueryRecency,
            queryKey,
            entry.lastAccessAt,
            querySnapshotByKey.get(queryKey),
            storeRef !== null &&
              Object.hasOwn(storeRef.state.queries, queryKey),
          );
          forgetPersistedQuery(queryKey);
        }
      },
      getAsyncStorageMaintenanceRemoveBatchSize(
        queryNamespace.getAsyncAdapter(),
      ),
      isSessionCurrent,
      idleContext,
    );
    if (!removalResult.completed) {
      if (!isSessionCurrent()) knownPersistedQueryKeys = null;
      return incompleteResult;
    }

    if (removalResult.hasStaleEntries) {
      // Queries changed during the run were kept; re-plan with fresh metadata
      // before evicting items against an outdated query set.
      knownPersistedQueryKeys = null;
      scheduleAsyncStorageMaintenance(
        `list-query:${sessionKey}:${config.storeName}`,
        runMaintenance,
      );
      return incompleteResult;
    }

    // An empty listing may be a reported storage error, so the next flush
    // re-lists the keys instead of trusting an empty set.
    knownPersistedQueryKeys =
      metadataEntries.length === 0 ? null : keptQueryKeys;
    logQueryByteBudgetCleanup(
      'maintenance',
      validEntries.length,
      keptQueryKeys,
      unprotectedBytes,
    );
    return { completed: true, keptQueryKeys, managedQueryEntriesByKey: null };
  }

  async function evictStoredItems(
    keptQueryKeys: Set<string>,
    managedQueryEntriesByKey: ManagedQueryEntriesByKey | null,
    idleContext?: IdleCleanupContext,
    localMaintenanceScope?: LocalStorageMaintenanceScope,
  ): Promise<void> {
    syncMaintenanceRegistration();
    if (
      localMaintenanceScope !== undefined &&
      !isLocalStorageMaintenanceScopeCurrent(localMaintenanceScope)
    ) {
      knownPersistedItemKeys = null;
      knownPersistedQueryKeys = null;
      return;
    }
    const sessionKey =
      localMaintenanceScope?.sessionKey ?? config.getSessionKey();
    const itemPrefix =
      localMaintenanceScope?.itemPrefix ??
      (sessionKey === false
        ? null
        : getStoragePrefixForStoreNamespace(
            sessionKey,
            config.storeName,
            LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
          ));

    if (localStorageAdapter !== null && itemPrefix !== null) {
      const metadataEntries = await (idleContext === undefined
        ? localStorageAdapter.runLocked(() =>
            localStorageAdapter.listManifestEntries(itemPrefix),
          )
        : localStorageAdapter.runMaintenanceLocked(idleContext, () =>
            localStorageAdapter.listManifestEntries(itemPrefix),
          ));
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
        if (
          localMaintenanceScope !== undefined &&
          !isLocalStorageMaintenanceScopeCurrent(localMaintenanceScope)
        ) {
          knownPersistedItemKeys = null;
          knownPersistedQueryKeys = null;
          return;
        }

        if (isManagedLocalStorageEntryOfflineProtected(entry.meta)) {
          protectedItemKeys.add(entry.entryKey);
        }
        metadataEntriesWithPayload.push({
          itemKey: entry.entryKey,
          lastAccessAt: entry.lastAccessAt,
          sizeBytes: rememberItemMetadataSize(entry.entryKey, entry.sizeBytes),
          payload: validatePayloadWithSchema(
            config.itemPayloadSchema,
            readManifestPayloadMeta(entry.meta),
          ),
        });
      }

      const invalidItemEntries = filterAndMap(
        metadataEntriesWithPayload,
        ({ itemKey, payload }) => (payload === null ? { itemKey } : false),
      );

      const hydratedItemEntries = filterAndMap(
        metadataEntriesWithPayload,
        ({ itemKey, lastAccessAt, payload, sizeBytes }) =>
          payload === null
            ? false
            : { itemKey, lastAccessAt, payload, sizeBytes },
      );

      const ignoredItemEntries = hydratedItemEntries.filter(({ payload }) =>
        shouldIgnoreItem(payload),
      );

      const persistedItemEntries = hydratedItemEntries.filter(
        ({ payload }) => !shouldIgnoreItem(payload),
      );

      const itemByteBudgetResult =
        idleContext === undefined
          ? keepEntriesWithinByteBudget(
              persistedItemEntries,
              (entry) => entry.itemKey,
              (entry) => entry.lastAccessAt,
              (entry) => entry.sizeBytes,
              (entry) => pinnedItemKeys.has(entry.itemKey),
              (entry) => protectedItemKeys.has(entry.itemKey),
              maxItemBytes,
            )
          : await keepEntriesWithinByteBudgetDuringIdle(
              persistedItemEntries,
              (entry) => entry.itemKey,
              (entry) => entry.lastAccessAt,
              (entry) => entry.sizeBytes,
              (entry) => pinnedItemKeys.has(entry.itemKey),
              (entry) => protectedItemKeys.has(entry.itemKey),
              maxItemBytes,
              idleContext,
            );
      if (itemByteBudgetResult === null) return;
      if (
        localMaintenanceScope !== undefined &&
        !isLocalStorageMaintenanceScopeCurrent(localMaintenanceScope)
      ) {
        knownPersistedItemKeys = null;
        knownPersistedQueryKeys = null;
        return;
      }
      const { keptKeys: plannedKeptItemKeys, unprotectedBytes } =
        itemByteBudgetResult;
      const ignoredItemKeys = new Set(
        ignoredItemEntries.map(({ itemKey }) => itemKey),
      );
      const plannedBudgetEvictedItemKeys = new Set(
        persistedItemEntries.flatMap(({ itemKey }) =>
          plannedKeptItemKeys.has(itemKey) ? [] : [itemKey],
        ),
      );
      const removalItemKeys = new Set([
        ...invalidItemEntries.map(({ itemKey }) => itemKey),
        ...ignoredItemKeys,
        ...plannedBudgetEvictedItemKeys,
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
              await itemNamespace.commit({
                removes: removalEntries.map(({ key }) => key),
              });
              return {
                completed: true,
                removedKeys: removalItemKeys,
                staleKeys: new Set<string>(),
              };
            })()
          : await itemNamespace.removeLocalEntriesIfUnchanged(
              removalEntries,
              idleContext,
              localMaintenanceScope === undefined
                ? undefined
                : () =>
                    isLocalStorageMaintenanceScopeCurrent(
                      localMaintenanceScope,
                    ),
            );

      for (const { itemKey, lastAccessAt } of persistedItemEntries) {
        if (
          removalResult.removedKeys.has(itemKey) &&
          plannedBudgetEvictedItemKeys.has(itemKey)
        ) {
          rememberBudgetEvictedEntry(
            budgetEvictedItemRecency,
            itemKey,
            lastAccessAt,
            itemSnapshotByKey.get(itemKey),
            storeRef !== null && storeRef.state.items[itemKey] != null,
          );
          forgetPersistedItem(itemKey);
        }
      }
      for (const itemKey of ignoredItemKeys) {
        if (removalResult.removedKeys.has(itemKey)) {
          forgetPersistedItem(itemKey);
        }
      }

      const evictedItemKeys = new Set(
        [...plannedBudgetEvictedItemKeys].filter((itemKey) =>
          removalResult.removedKeys.has(itemKey),
        ),
      );
      if (localMaintenanceScope !== undefined && evictedItemKeys.size > 0) {
        // A partial removal or session switch can happen before query repair.
        // Retain this obligation so the next maintenance pass still removes
        // references to items that have already disappeared.
        pendingLocalQueryReconciliationSessions.add(
          localMaintenanceScope.sessionKey,
        );
      }

      if (!removalResult.completed) {
        knownPersistedItemKeys = null;
        return;
      }
      if (
        localMaintenanceScope !== undefined &&
        !isLocalStorageMaintenanceScopeCurrent(localMaintenanceScope)
      ) {
        knownPersistedItemKeys = null;
        knownPersistedQueryKeys = null;
        return;
      }

      const keptItemKeys = new Set(
        persistedItemEntries.flatMap(({ itemKey }) =>
          removalResult.removedKeys.has(itemKey) ? [] : [itemKey],
        ),
      );

      knownPersistedItemKeys =
        removalResult.staleKeys.size > 0 ? null : keptItemKeys;
      if (removalResult.staleKeys.size > 0 && maintenanceCallbackKey !== null) {
        scheduleLocalStorageMaintenance([maintenanceCallbackKey]);
      }
      if (removalResult.staleKeys.size === 0) {
        logItemByteBudgetCleanup(
          'maintenance',
          persistedItemEntries.length,
          keptItemKeys,
          unprotectedBytes,
        );
      }

      const queryReconciliationPending =
        localMaintenanceScope === undefined
          ? evictedItemKeys.size > 0
          : pendingLocalQueryReconciliationSessions.has(
              localMaintenanceScope.sessionKey,
            );
      if (!queryReconciliationPending || keptQueryKeys.size === 0) {
        if (keptQueryKeys.size === 0 && localMaintenanceScope !== undefined) {
          pendingLocalQueryReconciliationSessions.delete(
            localMaintenanceScope.sessionKey,
          );
        }
        return;
      }

      const queryEntries: ManagedQueryEntry[] = managedQueryEntriesByKey
        ? [...managedQueryEntriesByKey.values()].filter(({ queryKey }) =>
            keptQueryKeys.has(queryKey),
          )
        : filterAndMap([...keptQueryKeys], (queryKey) => {
            const entry = readLocalStorageQueryEntry(
              queryKey,
              localMaintenanceScope === undefined
                ? undefined
                : `${localMaintenanceScope.queryPrefix}${queryKey}`,
            );
            if (!entry) {
              forgetPersistedQuery(queryKey);
              keptQueryKeys.delete(queryKey);
              return false;
            }

            return entry;
          });

      let staleQueryFound = false;
      for (const queryData of queryEntries) {
        if (idleContext !== undefined && !(await idleContext.yieldIfNeeded())) {
          return;
        }
        if (
          localMaintenanceScope !== undefined &&
          !isLocalStorageMaintenanceScopeCurrent(localMaintenanceScope)
        ) {
          knownPersistedQueryKeys = null;
          return;
        }

        const filteredItems = queryData.items.filter((itemKey) =>
          keptItemKeys.has(itemKey),
        );
        const hasMissingRows = filteredItems.length < queryData.items.length;
        // Only the end of the list was cut: it stays a loaded list with more
        // pages, like `maxQuerySize` truncation.
        const isTailMissing =
          hasMissingRows &&
          !queryData.missingItems &&
          isOnlyTailMissing(filteredItems, queryData.items);
        const limitedQuery = limitPersistedQueryItems(
          filteredItems,
          queryData.hasMore || isTailMissing,
          maxQuerySize,
        );

        if (
          limitedQuery.itemKeys.length === queryData.items.length &&
          limitedQuery.hasMore === queryData.hasMore
        ) {
          continue;
        }

        const nextQueryData = {
          payload: queryData.payload,
          items: limitedQuery.itemKeys,
          hasMore: limitedQuery.hasMore,
          // A row before the rows that are left is gone: the entry records
          // it, so the query is not restored as a loaded one.
          ...(queryData.missingItems || (hasMissingRows && !isTailMissing)
            ? { missingItems: true }
            : {}),
        };
        let saved = true;
        if (idleContext === undefined) {
          await saveLocalStorageQueryEntry(queryData.queryKey, nextQueryData);
        } else if (localMaintenanceScope !== undefined) {
          saved = await saveLocalStorageQueryEntryIfUnchanged(
            queryData,
            nextQueryData,
            idleContext,
            localMaintenanceScope,
          );
        } else {
          saved = false;
        }
        if (!saved) {
          staleQueryFound = true;
        } else if (querySnapshotByKey.has(queryData.queryKey)) {
          // Keep the remembered entry in sync with the rewrite: a later save
          // of the same rows as before the eviction must not be skipped as
          // unchanged.
          querySnapshotByKey.set(
            queryData.queryKey,
            JSON.stringify(nextQueryData),
          );
        }
      }

      if (staleQueryFound) {
        knownPersistedQueryKeys = null;
        if (maintenanceCallbackKey !== null) {
          scheduleLocalStorageMaintenance([maintenanceCallbackKey]);
        }
      } else if (localMaintenanceScope !== undefined) {
        pendingLocalQueryReconciliationSessions.delete(
          localMaintenanceScope.sessionKey,
        );
      }
      return;
    }

    // Async maintenance always runs through `scheduleAsyncStorageMaintenance`.
    if (idleContext === undefined || sessionKey === false) return;

    // The namespace resolves the active session on every call, so the run
    // stops once it no longer matches the session it planned for.
    const isSessionCurrent = () => config.getSessionKey() === sessionKey;
    const itemMetadataEntries = await listAllPersistentStorageNamespaceMetadata(
      itemNamespace,
      { order: 'lru-desc' },
    );
    if (!isSessionCurrent()) {
      knownPersistedItemKeys = null;
      return;
    }
    if (idleContext.isCanceled()) return;

    // The plan is built from this snapshot even if scanning spans several
    // idle callbacks; removals keep entries that changed after it was read.
    const protectedItemKeys = new Set<string>();
    const removalEntries: typeof itemMetadataEntries = [];
    const ignoredItemKeys = new Set<string>();
    const persistedItemEntries: Array<{
      entry: (typeof itemMetadataEntries)[number];
      sizeBytes: number;
    }> = [];

    for (const [entryIndex, entry] of itemMetadataEntries.entries()) {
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
        config.itemPayloadSchema,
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
      persistedItemEntries.push({
        entry,
        sizeBytes: rememberItemMetadataSize(entry.key, entry.sizeBytes),
      });
    }

    const byteBudgetResult = await keepEntriesWithinByteBudgetDuringIdle(
      persistedItemEntries,
      ({ entry }) => entry.key,
      ({ entry }) => entry.lastAccessAt,
      ({ sizeBytes }) => sizeBytes,
      ({ entry }) => pinnedItemKeys.has(entry.key),
      ({ entry }) => protectedItemKeys.has(entry.key),
      maxItemBytes,
      idleContext,
    );
    if (byteBudgetResult === null) return;

    const { keptKeys: keptItemKeys, unprotectedBytes } = byteBudgetResult;
    const budgetEvictedEntries = new Map<
      string,
      (typeof itemMetadataEntries)[number]
    >();
    for (const { entry } of persistedItemEntries) {
      if (keptItemKeys.has(entry.key)) continue;
      budgetEvictedEntries.set(entry.key, entry);
      removalEntries.push(entry);
    }

    const removalResult = await removeAsyncMaintenanceEntriesIfUnchanged(
      removalEntries,
      isAsyncStorageMetadataOfflineProtected,
      (entries) =>
        itemNamespace.removeEntriesIfUnchanged(
          entries,
          removeAsyncStorageNamespaceEntriesIfUnchanged,
        ),
      (removedKeys) => {
        for (const itemKey of removedKeys) {
          const entry = budgetEvictedEntries.get(itemKey);
          if (entry !== undefined) {
            rememberBudgetEvictedEntry(
              budgetEvictedItemRecency,
              itemKey,
              entry.lastAccessAt,
              itemSnapshotByKey.get(itemKey),
              storeRef !== null && storeRef.state.items[itemKey] != null,
            );
          }
          if (entry !== undefined || ignoredItemKeys.has(itemKey)) {
            forgetPersistedItem(itemKey);
          }
        }
      },
      getAsyncStorageMaintenanceRemoveBatchSize(
        itemNamespace.getAsyncAdapter(),
      ),
      isSessionCurrent,
      idleContext,
    );
    if (!removalResult.completed) {
      if (!isSessionCurrent()) knownPersistedItemKeys = null;
      return;
    }

    if (removalResult.hasStaleEntries) {
      // Items changed during the run were kept; re-plan with fresh metadata.
      knownPersistedItemKeys = null;
      scheduleAsyncStorageMaintenance(
        `list-query:${sessionKey}:${config.storeName}`,
        runMaintenance,
      );
      return;
    }

    // An empty listing may be a reported storage error, so the next flush
    // re-lists the keys instead of trusting an empty set.
    knownPersistedItemKeys =
      itemMetadataEntries.length === 0 ? null : keptItemKeys;
    logItemByteBudgetCleanup(
      'maintenance',
      persistedItemEntries.length,
      keptItemKeys,
      unprotectedBytes,
    );
  }

  async function flushPersistedState(): Promise<void> {
    if (!storeRef) return;
    // Without a session (or while persistence is disabled) nothing is written,
    // so what is known to be persisted must not be updated either: entries
    // skipped now would be taken as saved once storage is written again
    if (config.getSessionKey() === false) return;

    const state = storeRef.state;
    syncMaintenanceRegistration();
    // Several steps below read the hydrated items missing from the state:
    // parse each stored snapshot once per flush
    const hydratedItemReads = new Map<
      string,
      { result: ReturnType<typeof readHydratedItem>; snapshot?: string }
    >();
    function readHydratedItemOnce(itemKey: string) {
      const previousRead = hydratedItemReads.get(itemKey);
      if (
        previousRead !== undefined &&
        previousRead.snapshot === itemSnapshotByKey.get(itemKey)
      ) {
        return previousRead.result;
      }

      const result = readHydratedItem(itemKey);
      hydratedItemReads.set(itemKey, {
        result,
        snapshot: itemSnapshotByKey.get(itemKey),
      });
      return result;
    }
    const queryEntries = Object.entries(state.queries);
    const knownQueryKeys = new Set(queryEntries.map(([queryKey]) => queryKey));
    for (const queryKey of hydratedPersistedQueryKeys) {
      if (knownQueryKeys.has(queryKey)) continue;
      const query = readHydratedQuery(queryKey);
      if (!query) continue;
      queryEntries.push([queryKey, query]);
    }

    const itemEntries: Array<[string, ItemState | null]> = [];
    for (const itemKey of Object.keys(state.items)) {
      const item = state.items[itemKey];
      if (item === undefined) continue;
      itemEntries.push([itemKey, item]);
    }
    const knownItemKeys = new Set(itemEntries.map(([itemKey]) => itemKey));
    for (const itemKey of hydratedPersistedItemKeys) {
      if (knownItemKeys.has(itemKey)) continue;
      const hydratedItem = readHydratedItemOnce(itemKey);
      if (hydratedItem === undefined) continue;
      itemEntries.push([itemKey, hydratedItem.item]);
    }
    // Items that left the state (evicted from memory or deleted) are no
    // longer serialized as state items by the flushes. The ones of a restore
    // in progress are about to enter it.
    for (const itemKey of serializedStateItemByKey.keys()) {
      if (state.items[itemKey] == null && !pendingItemPreloads.has(itemKey)) {
        serializedStateItemByKey.delete(itemKey);
      }
    }
    const knownPersistedItemBytes = getKnownPersistedItemBytes(
      knownPersistedItemKeys,
    );
    const knownPersistedQueryBytes = getKnownPersistedQueryBytes(
      knownPersistedQueryKeys,
    );
    const shouldTrackAsyncItemOverflow =
      localStorageAdapter === null &&
      (knownPersistedItemBytes === null ||
        knownPersistedItemBytes > maxItemBytes);
    const shouldTrackAsyncQueryOverflow =
      localStorageAdapter === null &&
      (knownPersistedQueryBytes === null ||
        knownPersistedQueryBytes > maxQueryBytes);
    const previousItemOverflowMetadataEntries =
      knownPersistedItemKeys === null && shouldTrackAsyncItemOverflow
        ? await listAllPersistentStorageNamespaceMetadata(itemNamespace, {
            order: 'lru-desc',
          })
        : null;
    const previousQueryOverflowMetadataEntries =
      knownPersistedQueryKeys === null && shouldTrackAsyncQueryOverflow
        ? await listAllPersistentStorageNamespaceMetadata(queryNamespace, {
            order: 'lru-desc',
          })
        : null;
    const previousItemKeys =
      knownPersistedItemKeys !== null
        ? new Set(knownPersistedItemKeys)
        : previousItemOverflowMetadataEntries !== null
          ? new Set(
              previousItemOverflowMetadataEntries.map((entry) => entry.key),
            )
          : new Set(await ensureKnownPersistedItemKeys());
    const previousQueryKeys =
      knownPersistedQueryKeys !== null
        ? new Set(knownPersistedQueryKeys)
        : previousQueryOverflowMetadataEntries !== null
          ? new Set(
              previousQueryOverflowMetadataEntries.map((entry) => entry.key),
            )
          : new Set(await ensureKnownPersistedQueryKeys());
    const previousKnownLocalItemKeys = previousItemKeys;
    const previousKnownLocalQueryKeys = previousQueryKeys;

    if (localStorageAdapter !== null || hasIgnoreItemFilter) {
      const tasks: Promise<unknown>[] = [];
      // The query changes of an async adapter, saved in one commit
      const queryRemoves: string[] = [];
      const queryUpserts: Array<{ data: PersistedListQueryData; key: string }> =
        [];
      // Item changes go to storage in one commit: saving them one by one
      // reads and rewrites the whole items manifest once per item
      const itemRemoves: string[] = [];
      const itemUpserts: Array<{
        data: PersistedListQueryItemData<ItemState | StorageState>;
        key: string;
        serializedValue: string | undefined;
      }> = [];
      const nextItemKeys = new Set<string>();
      const nextQueryKeys = new Set<string>();
      const removedItemKeys = new Set<string>();
      const removedQueryKeys = new Set<string>();
      const queryReferencedItemKeys = new Set<string>();
      const persistedQueryItemKeys = new Set<string>();

      for (const [, query] of queryEntries) {
        for (const itemKey of query.items) {
          queryReferencedItemKeys.add(itemKey);
        }
      }

      for (const [queryKey, query] of queryEntries) {
        const isLoaded = query.status === 'success' || query.wasLoaded;
        if (!isLoaded && incompleteRestoredQueryKeys.has(queryKey)) {
          // Keep the stored entry (and the rows it still has) untouched
          // until the query is loaded again.
          nextQueryKeys.add(queryKey);
          for (const itemKey of query.items) {
            persistedQueryItemKeys.add(itemKey);
          }
          continue;
        }
        // A query that was never loaded is saved only when it has rows, added
        // by changes made meanwhile (e.g. a message sent offline in a chat
        // whose fetch failed offline). It is saved as `missingItems`, so it
        // is restored with these rows but not as loaded, and fetched when used.
        if (!isLoaded && query.items.length === 0) continue;
        // A loaded query is complete again and is persisted as usual.
        if (isLoaded && incompleteRestoredQueryKeys.size > 0) {
          incompleteRestoredQueryKeys.delete(queryKey);
        }

        const filteredItems = query.items.filter((itemKey) => {
          const hasItemInState = Object.hasOwn(state.items, itemKey);
          const hasItemQueryInState = Object.hasOwn(state.itemQueries, itemKey);
          const hydratedItem =
            hasItemInState && hasItemQueryInState
              ? undefined
              : readHydratedItemOnce(itemKey);
          const item = hasItemInState
            ? state.items[itemKey]
            : hydratedItem?.item;
          const itemQuery = hasItemQueryInState
            ? state.itemQueries[itemKey]
            : hydratedItem?.itemQuery;

          return (
            item != null &&
            itemQuery != null &&
            !shouldIgnoreItem(itemQuery.payload)
          );
        });
        let queryItemsToPersist = filteredItems;
        if (query.hasMore) {
          const previousPersistedQuery =
            await readPreviousPersistedQueryForSuffix(
              queryKey,
              previousKnownLocalQueryKeys,
            );
          if (
            previousPersistedQuery &&
            isStrictItemKeyPrefix(filteredItems, previousPersistedQuery.items)
          ) {
            const suffixItemKeys = previousPersistedQuery.items.slice(
              filteredItems.length,
            );
            await hydrateMissingAsyncItems(suffixItemKeys);
            const cachedSuffix = getRetainableHydratedSuffix(
              previousPersistedQuery,
              suffixItemKeys,
            );
            queryItemsToPersist = [...filteredItems, ...cachedSuffix];
          }
        }

        const limitedQuery = limitPersistedQueryItems(
          queryItemsToPersist,
          query.hasMore,
          maxQuerySize,
        );

        for (const itemKey of limitedQuery.itemKeys) {
          persistedQueryItemKeys.add(itemKey);
        }

        const nextValue = {
          payload: query.payload,
          items: limitedQuery.itemKeys,
          hasMore: limitedQuery.hasMore,
          ...(isLoaded ? {} : { missingItems: true }),
        };
        const nextSnapshot = JSON.stringify(nextValue);

        if (!previousKnownLocalQueryKeys.has(queryKey)) {
          const evictedRecency = budgetEvictedQueryRecency.get(queryKey);
          if (evictedRecency !== undefined) {
            if (evictedRecency.snapshot === nextSnapshot) {
              // This query lost its storage slot to the byte budget and its
              // content hasn't changed since: keep it out of storage instead
              // of churning it back in (a re-save would look freshly accessed
              // and knock out a fresher survivor in the next maintenance).
              continue;
            }
            // Content changed since the eviction: treat it as fresh again.
            budgetEvictedQueryRecency.delete(queryKey);
          }
        }

        nextQueryKeys.add(queryKey);
        if (
          querySnapshotByKey.get(queryKey) === nextSnapshot &&
          previousKnownLocalQueryKeys.has(queryKey)
        ) {
          continue;
        }

        querySnapshotByKey.set(queryKey, nextSnapshot);
        if (localStorageAdapter === null) {
          querySizeBytesByKey.set(
            queryKey,
            estimateAsyncQueryEntrySizeBytes({
              lastAccessAt: Date.now(),
              queryKey,
              value: nextValue,
            }),
          );
        }
        hydratedPersistedQueryKeys.add(queryKey);
        if (localStorageAdapter === null) {
          queryUpserts.push({ data: nextValue, key: queryKey });
        } else {
          tasks.push(saveLocalStorageQueryEntry(queryKey, nextValue));
        }
      }

      for (const queryKey of previousKnownLocalQueryKeys) {
        if (nextQueryKeys.has(queryKey)) continue;
        if (!hydratedPersistedQueryKeys.has(queryKey)) {
          continue;
        }

        if (localStorageAdapter === null) {
          queryRemoves.push(queryKey);
        } else {
          tasks.push(removeLocalStorageQueryEntry(queryKey));
        }
        forgetPersistedQuery(queryKey);
        removedQueryKeys.add(queryKey);
      }

      for (const [itemKey, item] of itemEntries) {
        const hasItemInState = Object.hasOwn(state.items, itemKey);
        const hasItemQueryInState = Object.hasOwn(state.itemQueries, itemKey);
        const hasLoadedFieldsInState = Object.hasOwn(
          state.itemLoadedFields,
          itemKey,
        );
        // loadedFields of an item in the state never come from storage
        const hydratedItem =
          hasItemQueryInState && (hasItemInState || hasLoadedFieldsInState)
            ? undefined
            : readHydratedItemOnce(itemKey);
        const itemQuery = hasItemQueryInState
          ? state.itemQueries[itemKey]
          : hydratedItem?.itemQuery;
        // For in-state items loadedFields must come exclusively from state: a
        // missing state entry is a deliberate "no metadata, inferFields
        // governs" marker (e.g. after a mutation rollback) and must not be
        // resurrected from the previously persisted snapshot. The hydrated
        // fallback only applies to items that are not in state at all.
        const stateLoadedFields = state.itemLoadedFields[itemKey];
        const loadedFields = hasItemInState
          ? getItemLoadedFieldsToPersist
            ? getItemLoadedFieldsToPersist(itemKey, stateLoadedFields)
            : stateLoadedFields
          : hydratedItem?.loadedFields;

        if (item === null || itemQuery == null) {
          if (previousKnownLocalItemKeys.has(itemKey)) {
            itemRemoves.push(itemKey);
            forgetPersistedItem(itemKey);
            removedItemKeys.add(itemKey);
          }
          continue;
        }

        if (shouldIgnoreItem(itemQuery.payload)) {
          if (previousKnownLocalItemKeys.has(itemKey)) {
            itemRemoves.push(itemKey);
            forgetPersistedItem(itemKey);
            removedItemKeys.add(itemKey);
          }
          continue;
        }

        const isQueryReferenced = queryReferencedItemKeys.has(itemKey);
        if (isQueryReferenced && !persistedQueryItemKeys.has(itemKey)) {
          if (previousKnownLocalItemKeys.has(itemKey)) {
            itemRemoves.push(itemKey);
            forgetPersistedItem(itemKey);
            removedItemKeys.add(itemKey);
          }
          continue;
        }

        nextItemKeys.add(itemKey);
        const serialized = serializeStateItem(
          itemKey,
          item,
          itemQuery.payload,
          loadedFields,
          hasItemInState && hasItemQueryInState,
        );
        if (serialized === null) continue;

        const nextValue = serialized.value;
        const nextSnapshot = serialized.snapshot;

        if (!previousKnownLocalItemKeys.has(itemKey)) {
          const evictedRecency = budgetEvictedItemRecency.get(itemKey);
          if (evictedRecency !== undefined) {
            if (evictedRecency.snapshot === nextSnapshot) {
              // This item lost its storage slot to the byte budget and its
              // content hasn't changed since: keep it out of storage instead
              // of churning it back in (a re-save would look freshly accessed
              // and knock out a fresher survivor in the next maintenance).
              nextItemKeys.delete(itemKey);
              continue;
            }
            // Content changed since the eviction: treat it as fresh again.
            budgetEvictedItemRecency.delete(itemKey);
          }
        }

        if (
          itemSnapshotByKey.get(itemKey) === nextSnapshot &&
          previousKnownLocalItemKeys.has(itemKey)
        ) {
          continue;
        }

        itemSnapshotByKey.set(itemKey, nextSnapshot);
        if (localStorageAdapter === null) {
          itemSizeBytesByKey.set(
            itemKey,
            estimateAsyncItemEntrySizeBytes({
              itemKey,
              lastAccessAt: Date.now(),
              nextCustomMetadata: {
                f: loadedFields,
                p: itemQuery.payload,
                ...(getItemDerivedGroup
                  ? { g: getItemDerivedGroup(item, itemQuery.payload) }
                  : {}),
              },
              serializedData: serialized.dataJson,
              value: nextValue,
            }),
          );
        } else {
          itemSizeBytesByKey.set(
            itemKey,
            getLocalStorageItemEntrySizeBytes(nextValue),
          );
        }
        hydratedPersistedItemKeys.add(itemKey);
        itemUpserts.push({
          data: nextValue,
          key: itemKey,
          serializedValue: serialized.dataJson,
        });
      }

      for (const itemKey of previousKnownLocalItemKeys) {
        if (nextItemKeys.has(itemKey)) continue;
        if (persistedQueryItemKeys.has(itemKey)) continue;
        if (!hydratedPersistedItemKeys.has(itemKey)) continue;

        itemRemoves.push(itemKey);
        forgetPersistedItem(itemKey);
        removedItemKeys.add(itemKey);
      }

      // Removing persisted entries may have freed budget room, so let
      // previously budget-evicted entries compete for a slot again on the
      // next flush + maintenance pass.
      if (removedQueryKeys.size > 0) budgetEvictedQueryRecency.clear();
      if (removedItemKeys.size > 0) budgetEvictedItemRecency.clear();

      // Drop eviction memory for entries that left the state entirely; they
      // are no longer candidates for persistence.
      for (const queryKey of budgetEvictedQueryRecency.keys()) {
        if (!Object.hasOwn(state.queries, queryKey)) {
          budgetEvictedQueryRecency.delete(queryKey);
        }
      }
      for (const itemKey of budgetEvictedItemRecency.keys()) {
        if (state.items[itemKey] == null) {
          budgetEvictedItemRecency.delete(itemKey);
        }
      }

      // The byte limits are saved with the entries of an async adapter: the
      // cleanup of the next app start runs before the stores are created, so
      // without them it trims the entries down to the default limits
      if (queryRemoves.length > 0 || queryUpserts.length > 0) {
        tasks.push(
          queryNamespace.commit({
            removes: queryRemoves,
            staticPolicy: persistedQueryStaticPolicy,
            upserts: queryUpserts,
          }),
        );
      }
      if (itemRemoves.length > 0 || itemUpserts.length > 0) {
        tasks.push(
          itemNamespace.commit({
            removes: itemRemoves,
            ...(localStorageAdapter === null
              ? { staticPolicy: persistedItemStaticPolicy }
              : {}),
            upserts: itemUpserts,
          }),
        );
      }

      await Promise.all(tasks);

      knownPersistedItemKeys = new Set(previousItemKeys);
      for (const itemKey of removedItemKeys) {
        knownPersistedItemKeys.delete(itemKey);
      }
      for (const itemKey of nextItemKeys) {
        knownPersistedItemKeys.add(itemKey);
      }
      knownPersistedQueryKeys = new Set(previousQueryKeys);
      for (const queryKey of removedQueryKeys) {
        knownPersistedQueryKeys.delete(queryKey);
      }
      for (const queryKey of nextQueryKeys) {
        knownPersistedQueryKeys.add(queryKey);
      }

      if (localStorageAdapter !== null) {
        const nextKnownPersistedItemBytes = getKnownPersistedItemBytes(
          knownPersistedItemKeys,
        );
        const nextKnownPersistedQueryBytes = getKnownPersistedQueryBytes(
          knownPersistedQueryKeys,
        );
        if (
          maintenanceCallbackKey !== null &&
          (hasIgnoreItemFilter ||
            nextKnownPersistedItemBytes === null ||
            nextKnownPersistedQueryBytes === null ||
            nextKnownPersistedItemBytes > maxItemBytes ||
            nextKnownPersistedQueryBytes > maxQueryBytes)
        ) {
          scheduleLocalStorageMaintenance([maintenanceCallbackKey]);
        }
        return;
      }

      const sessionKey = config.getSessionKey();
      if (sessionKey !== false) {
        const nextKnownPersistedItemBytes = getKnownPersistedItemBytes(
          knownPersistedItemKeys,
        );
        const nextKnownPersistedQueryBytes = getKnownPersistedQueryBytes(
          knownPersistedQueryKeys,
        );
        if (
          hasIgnoreItemFilter ||
          nextKnownPersistedItemBytes === null ||
          nextKnownPersistedQueryBytes === null ||
          nextKnownPersistedItemBytes > maxItemBytes ||
          nextKnownPersistedQueryBytes > maxQueryBytes
        ) {
          scheduleAsyncStorageMaintenance(
            `list-query:${sessionKey}:${config.storeName}`,
            runMaintenance,
          );
        }
      }
      return;
    }

    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return;

    const protectedRefs = getSessionProtectedKeysSnapshot(sessionKey);
    const finalQuerySizeBytesByKey = new Map<string, number>();
    const finalItemSizeBytesByKey = new Map<string, number>();
    const finalQueryDataByKey = new Map<string, PersistedListQueryData>();
    const queryReferencedItemKeys = new Set<string>();
    const finalPersistedQueryKeys = new Set(previousKnownLocalQueryKeys);

    for (const [queryKey, query] of queryEntries) {
      const isLoaded = query.status === 'success' || query.wasLoaded;
      // A query that was never loaded is saved only when it has rows, as in
      // the flush above. The stored entry of a query restored without some of
      // its rows is kept below.
      if (
        !isLoaded &&
        (query.items.length === 0 || incompleteRestoredQueryKeys.has(queryKey))
      ) {
        continue;
      }
      // A loaded query is complete again and is persisted as usual.
      if (isLoaded && incompleteRestoredQueryKeys.size > 0) {
        incompleteRestoredQueryKeys.delete(queryKey);
      }

      const filteredItems = query.items.filter((itemKey) => {
        const hasItemInState = Object.hasOwn(state.items, itemKey);
        const hasItemQueryInState = Object.hasOwn(state.itemQueries, itemKey);
        const hydratedItem =
          hasItemInState && hasItemQueryInState
            ? undefined
            : readHydratedItemOnce(itemKey);
        const item = hasItemInState ? state.items[itemKey] : hydratedItem?.item;
        const itemQuery = hasItemQueryInState
          ? state.itemQueries[itemKey]
          : hydratedItem?.itemQuery;

        return item != null && itemQuery != null;
      });

      let queryItemsToPersist = filteredItems;
      if (query.hasMore) {
        const previousPersistedQuery =
          await readPreviousPersistedQueryForSuffix(
            queryKey,
            previousKnownLocalQueryKeys,
          );

        if (
          previousPersistedQuery &&
          isStrictItemKeyPrefix(filteredItems, previousPersistedQuery.items)
        ) {
          const suffixItemKeys = previousPersistedQuery.items.slice(
            filteredItems.length,
          );
          await hydrateMissingAsyncItems(suffixItemKeys);
          const cachedSuffix = getRetainableHydratedSuffix(
            previousPersistedQuery,
            suffixItemKeys,
          );
          queryItemsToPersist = [...filteredItems, ...cachedSuffix];
        }
      }

      const limitedQuery = limitPersistedQueryItems(
        queryItemsToPersist,
        query.hasMore,
        maxQuerySize,
      );
      const nextValue = {
        payload: query.payload,
        items: limitedQuery.itemKeys,
        hasMore: limitedQuery.hasMore,
        ...(isLoaded ? {} : { missingItems: true }),
      };

      finalQueryDataByKey.set(queryKey, nextValue);
      for (const itemKey of filteredItems) {
        queryReferencedItemKeys.add(itemKey);
      }
      finalPersistedQueryKeys.add(queryKey);
    }

    for (const queryKey of previousKnownLocalQueryKeys) {
      if (finalQueryDataByKey.has(queryKey)) continue;
      if (!hydratedPersistedQueryKeys.has(queryKey)) continue;
      // Keep the stored entry of a query restored without some of its rows
      // untouched until the query is loaded again.
      if (incompleteRestoredQueryKeys.has(queryKey)) continue;
      finalPersistedQueryKeys.delete(queryKey);
    }

    const commitTimestamp = Date.now();
    const querySnapshots = new Map<string, string>();
    for (const [queryKey, queryData] of finalQueryDataByKey) {
      querySnapshots.set(queryKey, JSON.stringify(queryData));
    }
    // An unchanged query keeps the size it was stored with
    const getUnchangedQuerySizeBytes = (queryKey: string) =>
      querySnapshotByKey.get(queryKey) === querySnapshots.get(queryKey) &&
      previousKnownLocalQueryKeys.has(queryKey)
        ? querySizeBytesByKey.get(queryKey)
        : undefined;
    const querySizesWhenAllFit =
      previousQueryOverflowMetadataEntries === null
        ? getSizesWhenAllFitByteBudget(
            finalPersistedQueryKeys,
            (queryKey) => {
              const queryData = finalQueryDataByKey.get(queryKey);
              if (queryData === undefined) {
                return querySizeBytesByKey.get(queryKey);
              }
              return (
                getUnchangedQuerySizeBytes(queryKey) ??
                estimateAsyncQueryEntrySizeBytes({
                  lastAccessAt: commitTimestamp,
                  protectedKeysSnapshotSet: protectedRefs,
                  queryKey,
                  value: queryData,
                })
              );
            },
            maxQueryBytes,
          )
        : null;
    const metadataEntries =
      querySizesWhenAllFit !== null
        ? []
        : (previousQueryOverflowMetadataEntries ??
          (await listAllPersistentStorageNamespaceMetadata(queryNamespace, {
            order: 'lru-desc',
          })));
    const metadataByKey = new Map(
      metadataEntries.map((entry) => [entry.key, entry] as const),
    );
    const protectedQueryKeys = getProtectedKeysFromMetadata(metadataEntries);
    // Protection only matters when entries can be evicted
    const protectedRefQueryKeys =
      querySizesWhenAllFit === null
        ? getProtectedRefKeys(protectedRefs, sessionKey, 'listQuery.query')
        : new Set<string>();
    const candidateEntries: Array<{
      lastAccessAt: number;
      offlineProtected: boolean;
      queryKey: string;
      sizeBytes: number;
    }> = [];

    if (querySizesWhenAllFit !== null) {
      // Every entry is kept, so recency and protection don't matter
      for (const [queryKey, sizeBytes] of querySizesWhenAllFit) {
        if (finalQueryDataByKey.has(queryKey)) continue;
        candidateEntries.push({
          lastAccessAt: 0,
          offlineProtected: false,
          queryKey,
          sizeBytes,
        });
      }
    }

    for (const entry of metadataEntries) {
      if (!finalPersistedQueryKeys.has(entry.key)) continue;
      if (finalQueryDataByKey.has(entry.key)) continue;

      const payload = validatePayloadWithSchema(
        config.queryPayloadSchema,
        readManifestPayloadMeta(entry.customMetadata),
      );
      if (payload === null) {
        finalPersistedQueryKeys.delete(entry.key);
        continue;
      }

      candidateEntries.push({
        lastAccessAt: entry.lastAccessAt,
        offlineProtected: protectedQueryKeys.has(entry.key),
        queryKey: entry.key,
        sizeBytes: rememberQueryMetadataSize(entry.key, entry.sizeBytes),
      });
    }

    const inStateQueryLastAccessAt = new Map<string, number>();
    for (const [queryKey, queryData] of finalQueryDataByKey) {
      const existingMetadata = metadataByKey.get(queryKey);
      // In-state queries compete for the byte budget with their real persisted
      // recency (like items do); only genuinely new queries count as accessed
      // now. Otherwise every in-state query would tie at commitTimestamp and a
      // freshly fetched query could lose its slot to stale ones. Previously
      // budget-evicted queries keep their remembered recency so they don't
      // churn back in as if they were fresh.
      const querySnapshot =
        querySnapshots.get(queryKey) ?? JSON.stringify(queryData);
      const lastAccessAt =
        existingMetadata?.lastAccessAt ??
        getBudgetEvictedLastAccessAt(
          budgetEvictedQueryRecency,
          queryKey,
          querySnapshot,
          commitTimestamp,
        );
      inStateQueryLastAccessAt.set(queryKey, lastAccessAt);
      const sizeBytes =
        querySizesWhenAllFit?.get(queryKey) ??
        getUnchangedQuerySizeBytes(queryKey) ??
        estimateAsyncQueryEntrySizeBytes({
          currentCustomMetadata: existingMetadata?.customMetadata,
          lastAccessAt,
          protectedKeysSnapshotSet: protectedRefs,
          queryKey,
          value: queryData,
        });
      finalQuerySizeBytesByKey.set(queryKey, sizeBytes);
      candidateEntries.push({
        lastAccessAt,
        offlineProtected:
          protectedQueryKeys.has(queryKey) ||
          protectedRefQueryKeys.has(queryKey),
        queryKey,
        sizeBytes,
      });
    }

    const { keptKeys: keptQueryKeys, unprotectedBytes: queryUnprotectedBytes } =
      keepEntriesWithinByteBudget(
        candidateEntries,
        (entry) => entry.queryKey,
        (entry) => entry.lastAccessAt,
        (entry) => entry.sizeBytes,
        (entry) => pinnedQueryKeys.has(entry.queryKey),
        (entry) => entry.offlineProtected,
        maxQueryBytes,
      );
    logQueryByteBudgetCleanup(
      'flush',
      candidateEntries.length,
      keptQueryKeys,
      queryUnprotectedBytes,
    );

    finalPersistedQueryKeys.clear();
    for (const queryKey of keptQueryKeys) {
      finalPersistedQueryKeys.add(queryKey);
      budgetEvictedQueryRecency.delete(queryKey);
    }

    // Drop eviction memory for queries that are no longer in state — they no
    // longer compete for the budget (evicted-this-flush keys are still in
    // finalQueryDataByKey here, so their memory is preserved).
    for (const queryKey of budgetEvictedQueryRecency.keys()) {
      if (!finalQueryDataByKey.has(queryKey)) {
        budgetEvictedQueryRecency.delete(queryKey);
      }
    }

    const evictedQueryKeys: string[] = [];
    for (const queryKey of finalQueryDataByKey.keys()) {
      if (!finalPersistedQueryKeys.has(queryKey)) {
        evictedQueryKeys.push(queryKey);
      }
    }
    for (const queryKey of evictedQueryKeys) {
      const queryData = finalQueryDataByKey.get(queryKey);
      if (queryData !== undefined) {
        // Remember the recency this in-state query competed (and lost) with,
        // so later flushes don't treat it as freshly accessed.
        budgetEvictedQueryRecency.set(queryKey, {
          lastAccessAt:
            inStateQueryLastAccessAt.get(queryKey) ?? commitTimestamp,
          snapshot: querySnapshots.get(queryKey) ?? JSON.stringify(queryData),
        });
      }
      finalQueryDataByKey.delete(queryKey);
    }

    const persistedQueryItemKeys = new Set<string>();
    for (const queryData of finalQueryDataByKey.values()) {
      for (const itemKey of queryData.items) {
        persistedQueryItemKeys.add(itemKey);
      }
    }

    const finalItemDataByKey = new Map<
      string,
      {
        /** The JSON of the data, set for the items serialized by this flush */
        dataJson: string | undefined;
        metadata: ItemEntryNamespaceMetadata;
        snapshot: string;
        value: PersistedListQueryItemData<ItemState | StorageState>;
      }
    >();
    const finalPersistedItemKeys = new Set(previousKnownLocalItemKeys);

    for (const [itemKey, item] of itemEntries) {
      const hasItemInState = Object.hasOwn(state.items, itemKey);
      const hasItemQueryInState = Object.hasOwn(state.itemQueries, itemKey);
      const hasLoadedFieldsInState = Object.hasOwn(
        state.itemLoadedFields,
        itemKey,
      );
      // loadedFields of an item in the state never come from storage
      const hydratedItem =
        hasItemQueryInState && (hasItemInState || hasLoadedFieldsInState)
          ? undefined
          : readHydratedItemOnce(itemKey);
      const itemQuery = hasItemQueryInState
        ? state.itemQueries[itemKey]
        : hydratedItem?.itemQuery;
      // For in-state items loadedFields must come exclusively from state: a
      // missing state entry is a deliberate "no metadata, inferFields
      // governs" marker (e.g. after a mutation rollback) and must not be
      // resurrected from the previously persisted snapshot. The hydrated
      // fallback only applies to items that are not in state at all.
      const stateLoadedFields = state.itemLoadedFields[itemKey];
      const loadedFields = hasItemInState
        ? getItemLoadedFieldsToPersist
          ? getItemLoadedFieldsToPersist(itemKey, stateLoadedFields)
          : stateLoadedFields
        : hydratedItem?.loadedFields;

      if (item === null || itemQuery == null) {
        if (previousKnownLocalItemKeys.has(itemKey)) {
          finalPersistedItemKeys.delete(itemKey);
        }
        continue;
      }

      const isQueryReferenced = queryReferencedItemKeys.has(itemKey);
      if (isQueryReferenced && !persistedQueryItemKeys.has(itemKey)) {
        if (previousKnownLocalItemKeys.has(itemKey)) {
          finalPersistedItemKeys.delete(itemKey);
        }
        continue;
      }

      const serialized = serializeStateItem(
        itemKey,
        item,
        itemQuery.payload,
        loadedFields,
        hasItemInState && hasItemQueryInState,
      );
      if (serialized === null) continue;

      finalItemDataByKey.set(itemKey, {
        dataJson: serialized.dataJson,
        metadata: {
          // Set even when undefined, so a save clears the stored value
          f: loadedFields,
          p: itemQuery.payload,
          ...(getItemDerivedGroup
            ? { g: getItemDerivedGroup(item, itemQuery.payload) }
            : {}),
        },
        snapshot: serialized.snapshot,
        value: serialized.value,
      });
      finalPersistedItemKeys.add(itemKey);
    }

    for (const itemKey of previousKnownLocalItemKeys) {
      if (finalItemDataByKey.has(itemKey)) continue;
      if (persistedQueryItemKeys.has(itemKey)) continue;
      if (!hydratedPersistedItemKeys.has(itemKey)) continue;
      finalPersistedItemKeys.delete(itemKey);
    }

    const itemCommitTimestamp = Date.now();
    // An unchanged item keeps the size it was stored with
    const getUnchangedItemSizeBytes = (itemKey: string, snapshot: string) =>
      itemSnapshotByKey.get(itemKey) === snapshot &&
      previousKnownLocalItemKeys.has(itemKey)
        ? itemSizeBytesByKey.get(itemKey)
        : undefined;
    const itemSizesWhenAllFit =
      previousItemOverflowMetadataEntries === null
        ? getSizesWhenAllFitByteBudget(
            finalPersistedItemKeys,
            (itemKey) => {
              const entry = finalItemDataByKey.get(itemKey);
              if (entry === undefined) return itemSizeBytesByKey.get(itemKey);
              return (
                getUnchangedItemSizeBytes(itemKey, entry.snapshot) ??
                estimateAsyncItemEntrySizeBytes({
                  itemKey,
                  lastAccessAt: itemCommitTimestamp,
                  nextCustomMetadata: entry.metadata,
                  protectedKeysSnapshotSet: protectedRefs,
                  serializedData: entry.dataJson,
                  value: entry.value,
                })
              );
            },
            maxItemBytes,
          )
        : null;
    const itemMetadataEntries =
      itemSizesWhenAllFit !== null
        ? []
        : (previousItemOverflowMetadataEntries ??
          (await listAllPersistentStorageNamespaceMetadata(itemNamespace, {
            order: 'lru-desc',
          })));
    const itemMetadataByKey = new Map(
      itemMetadataEntries.map((entry) => [entry.key, entry] as const),
    );
    const protectedItemKeys = getProtectedKeysFromMetadata(itemMetadataEntries);
    // Protection only matters when entries can be evicted
    const protectedRefItemKeys =
      itemSizesWhenAllFit === null
        ? getProtectedRefKeys(protectedRefs, sessionKey, 'listQuery.item')
        : new Set<string>();
    const itemCandidateEntries: Array<{
      itemKey: string;
      lastAccessAt: number;
      offlineProtected: boolean;
      sizeBytes: number;
    }> = [];

    if (itemSizesWhenAllFit !== null) {
      // Every entry is kept, so recency and protection don't matter
      for (const [itemKey, sizeBytes] of itemSizesWhenAllFit) {
        if (finalItemDataByKey.has(itemKey)) continue;
        itemCandidateEntries.push({
          itemKey,
          lastAccessAt: 0,
          offlineProtected: false,
          sizeBytes,
        });
      }
    }

    for (const entry of itemMetadataEntries) {
      if (!finalPersistedItemKeys.has(entry.key)) continue;
      if (finalItemDataByKey.has(entry.key)) continue;

      const payload = validatePayloadWithSchema(
        config.itemPayloadSchema,
        readManifestPayloadMeta(entry.customMetadata),
      );
      if (payload === null) {
        finalPersistedItemKeys.delete(entry.key);
        continue;
      }

      itemCandidateEntries.push({
        itemKey: entry.key,
        lastAccessAt: entry.lastAccessAt,
        offlineProtected: protectedItemKeys.has(entry.key),
        sizeBytes: rememberItemMetadataSize(entry.key, entry.sizeBytes),
      });
    }

    const inStateItemLastAccessAt = new Map<string, number>();
    for (const [itemKey, entry] of finalItemDataByKey) {
      const existingMetadata = itemMetadataByKey.get(itemKey);
      // Same recency rules as queries: previously budget-evicted in-state
      // items keep their remembered recency instead of counting as freshly
      // accessed, so they don't churn back into storage on every flush.
      const lastAccessAt =
        existingMetadata?.lastAccessAt ??
        getBudgetEvictedLastAccessAt(
          budgetEvictedItemRecency,
          itemKey,
          entry.snapshot,
          itemCommitTimestamp,
        );
      inStateItemLastAccessAt.set(itemKey, lastAccessAt);
      const sizeBytes =
        itemSizesWhenAllFit?.get(itemKey) ??
        getUnchangedItemSizeBytes(itemKey, entry.snapshot) ??
        estimateAsyncItemEntrySizeBytes({
          currentCustomMetadata: existingMetadata?.customMetadata,
          itemKey,
          lastAccessAt,
          nextCustomMetadata: entry.metadata,
          protectedKeysSnapshotSet: protectedRefs,
          serializedData: entry.dataJson,
          value: entry.value,
        });
      finalItemSizeBytesByKey.set(itemKey, sizeBytes);
      itemCandidateEntries.push({
        itemKey,
        lastAccessAt,
        offlineProtected:
          protectedItemKeys.has(itemKey) || protectedRefItemKeys.has(itemKey),
        sizeBytes,
      });
    }

    const { keptKeys: keptItemKeys, unprotectedBytes: itemUnprotectedBytes } =
      keepEntriesWithinByteBudget(
        itemCandidateEntries,
        (entry) => entry.itemKey,
        (entry) => entry.lastAccessAt,
        (entry) => entry.sizeBytes,
        (entry) => pinnedItemKeys.has(entry.itemKey),
        (entry) => entry.offlineProtected,
        maxItemBytes,
      );
    logItemByteBudgetCleanup(
      'flush',
      itemCandidateEntries.length,
      keptItemKeys,
      itemUnprotectedBytes,
    );

    finalPersistedItemKeys.clear();
    for (const itemKey of keptItemKeys) {
      finalPersistedItemKeys.add(itemKey);
      budgetEvictedItemRecency.delete(itemKey);
    }

    // Drop eviction memory for items that are no longer in state (see the
    // matching query sweep above).
    for (const itemKey of budgetEvictedItemRecency.keys()) {
      if (!finalItemDataByKey.has(itemKey)) {
        budgetEvictedItemRecency.delete(itemKey);
      }
    }

    const evictedItemKeys: string[] = [];
    for (const itemKey of finalItemDataByKey.keys()) {
      if (!finalPersistedItemKeys.has(itemKey)) {
        evictedItemKeys.push(itemKey);
      }
    }
    for (const itemKey of evictedItemKeys) {
      const entry = finalItemDataByKey.get(itemKey);
      if (entry !== undefined) {
        budgetEvictedItemRecency.set(itemKey, {
          lastAccessAt:
            inStateItemLastAccessAt.get(itemKey) ?? itemCommitTimestamp,
          snapshot: entry.snapshot,
        });
      }
      finalItemDataByKey.delete(itemKey);
    }

    const removedQueryKeys = [...previousKnownLocalQueryKeys].filter(
      (queryKey) => !finalPersistedQueryKeys.has(queryKey),
    );
    const removedItemKeys = [...previousKnownLocalItemKeys].filter(
      (itemKey) => !finalPersistedItemKeys.has(itemKey),
    );
    const queryUpserts = new Map<
      string,
      { sizeBytes: number; snapshot: string; value: PersistedListQueryData }
    >();
    const itemUpserts = new Map<
      string,
      {
        dataJson: string | undefined;
        metadata: ItemEntryNamespaceMetadata;
        sizeBytes: number;
        snapshot: string;
        value: PersistedListQueryItemData<ItemState | StorageState>;
      }
    >();

    for (const [queryKey, value] of finalQueryDataByKey) {
      if (!finalPersistedQueryKeys.has(queryKey)) continue;

      const snapshot = querySnapshots.get(queryKey) ?? JSON.stringify(value);
      const existingSnapshot = querySnapshotByKey.get(queryKey);
      if (
        existingSnapshot === snapshot &&
        previousKnownLocalQueryKeys.has(queryKey)
      ) {
        continue;
      }

      queryUpserts.set(queryKey, {
        sizeBytes:
          finalQuerySizeBytesByKey.get(queryKey) ??
          estimateAsyncQueryEntrySizeBytes({
            lastAccessAt: Date.now(),
            queryKey,
            value,
          }),
        snapshot,
        value,
      });
    }

    for (const [itemKey, entry] of finalItemDataByKey) {
      if (!finalPersistedItemKeys.has(itemKey)) continue;

      const snapshot = entry.snapshot;
      const existingSnapshot = itemSnapshotByKey.get(itemKey);
      if (
        existingSnapshot === snapshot &&
        previousKnownLocalItemKeys.has(itemKey)
      ) {
        continue;
      }

      itemUpserts.set(itemKey, {
        dataJson: entry.dataJson,
        metadata: entry.metadata,
        sizeBytes:
          finalItemSizeBytesByKey.get(itemKey) ??
          estimateAsyncItemEntrySizeBytes({
            itemKey,
            lastAccessAt: Date.now(),
            nextCustomMetadata: entry.metadata,
            serializedData: entry.dataJson,
            value: entry.value,
          }),
        snapshot,
        value: entry.value,
      });
    }

    // Persistence can be disabled while the metadata reads above are pending:
    // the commits would then be skipped, so what is persisted must not be
    // updated as if they were written
    if (config.getSessionKey() === false) return;

    const commitTasks: Promise<unknown>[] = [];
    if (removedQueryKeys.length > 0 || queryUpserts.size > 0) {
      commitTasks.push(
        queryNamespace.commit({
          removes: removedQueryKeys,
          staticPolicy: persistedQueryStaticPolicy,
          upserts: Array.from(queryUpserts, ([key, entry]) => ({
            data: entry.value,
            key,
          })),
        }),
      );
    }
    if (removedItemKeys.length > 0 || itemUpserts.size > 0) {
      commitTasks.push(
        itemNamespace.commit({
          removes: removedItemKeys,
          staticPolicy: persistedItemStaticPolicy,
          upserts: Array.from(itemUpserts, ([key, entry]) => ({
            data: entry.value,
            key,
            metadata: entry.metadata,
            serializedValue: entry.dataJson,
          })),
        }),
      );
    }
    await Promise.all(commitTasks);

    for (const queryKey of removedQueryKeys) {
      forgetPersistedQuery(queryKey);
    }
    for (const [queryKey, entry] of queryUpserts) {
      querySnapshotByKey.set(queryKey, entry.snapshot);
      querySizeBytesByKey.set(queryKey, entry.sizeBytes);
      hydratedPersistedQueryKeys.add(queryKey);
      syncHydrationQueryMissCache.clear(queryKey);
    }
    for (const itemKey of removedItemKeys) {
      forgetPersistedItem(itemKey);
    }
    for (const [itemKey, entry] of itemUpserts) {
      itemSnapshotByKey.set(itemKey, entry.snapshot);
      itemSizeBytesByKey.set(itemKey, entry.sizeBytes);
      hydratedPersistedItemKeys.add(itemKey);
      syncHydrationItemMissCache.clear(itemKey);
    }

    knownPersistedQueryKeys = new Set(finalPersistedQueryKeys);
    knownPersistedItemKeys = new Set(finalPersistedItemKeys);

    const nextKnownPersistedItemBytes = getKnownPersistedItemBytes(
      knownPersistedItemKeys,
    );
    const nextKnownPersistedQueryBytes = getKnownPersistedQueryBytes(
      knownPersistedQueryKeys,
    );
    if (
      nextKnownPersistedItemBytes === null ||
      nextKnownPersistedQueryBytes === null ||
      nextKnownPersistedItemBytes > maxItemBytes ||
      nextKnownPersistedQueryBytes > maxQueryBytes
    ) {
      scheduleAsyncStorageMaintenance(
        `list-query:${sessionKey}:${config.storeName}`,
        runMaintenance,
      );
    }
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

  function attach(store: Store<State>): void {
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
    generation++;
    pendingItemPreloads.clear();
    pendingQueryPreloads.clear();
    itemPreloadBatch = null;
    queryPreloadBatch = null;
    hydratedPersistedItemKeys.clear();
    hydratedPersistedQueryKeys.clear();
    storageRestoredItemKeys.clear();
    storageRestoredQueryKeys.clear();
    incompleteRestoredQueryKeys.clear();
    syncHydrationItemMissCache.clearAll();
    syncHydrationQueryMissCache.clearAll();
    knownPersistedItemKeys = null;
    knownPersistedQueryKeys = null;
    itemSizeBytesByKey.clear();
    querySizeBytesByKey.clear();
    parsedItemBySnapshotKey.clear();
    serializedStateItemByKey.clear();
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
    if (localStorageAdapter !== null && maintenanceCallbackKey !== null) {
      localStorageAdapter.unregisterMaintenanceCallback(maintenanceCallbackKey);
      maintenanceCallbackKey = null;
    }
    itemNamespace.dispose();
    queryNamespace.dispose();
  }

  async function clear(): Promise<void> {
    clearSaveTimer();
    knownPersistedItemKeys = null;
    knownPersistedQueryKeys = null;
    suppressedPersistedStateFlushes = 0;
    itemSnapshotByKey.clear();
    parsedItemBySnapshotKey.clear();
    querySnapshotByKey.clear();
    itemSizeBytesByKey.clear();
    querySizeBytesByKey.clear();
    budgetEvictedItemRecency.clear();
    budgetEvictedQueryRecency.clear();
    hydratedPersistedItemKeys.clear();
    hydratedPersistedQueryKeys.clear();
    incompleteRestoredQueryKeys.clear();
    syncHydrationItemMissCache.clearAll();
    syncHydrationQueryMissCache.clearAll();
    await Promise.all([itemNamespace.clear(), clearLocalStorageQueries()]);
  }

  return {
    createInitialState,
    attach,
    maybeHydrateItems,
    maybeHydrateQueries,
    preloadItems,
    preloadQueries,
    preloadItemsByDerivedQueryGroup,
    getHydratedItemKeys: () => [...hydratedPersistedItemKeys],
    getHydratedQueryKeys: () => [...hydratedPersistedQueryKeys],
    getPersistedQueryKeys: () =>
      knownPersistedQueryKeys ?? ensureKnownPersistedQueryKeys(),
    peekPersistedQueries,
    readHydratedItem,
    readHydratedQuery,
    hasAsyncPreload: localStorageAdapter === null,
    restoredItemKeys: storageRestoredItemKeys,
    restoredQueryKeys: storageRestoredQueryKeys,
    dispose,
    clear,
  };
}
