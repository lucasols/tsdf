import { useOnEvtmitterEvent } from '@evtmitter/react';
import { useConst } from '@ls-stack/react-utils/useConst';
import { deepEqual } from '@ls-stack/utils/deepEqual';
import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { type Emitter } from 'evtmitter';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { Store } from 't-state';
import { useRegisterActiveKeys } from '../cacheLimits/useRegisterActiveKeys';
import { IsOffScreenContext } from '../isOffScreenContext';
import {
  createOfflineEntityLookup,
  filterActiveOfflineOverlays,
  hasPendingOfflineSync,
} from '../persistentStorage/offline/entityMetadata';
import { offlineConnectivityError } from '../persistentStorage/offline/fetchRuntime';
import type { GlobalOfflineEntity } from '../persistentStorage/offline/types';
import { FetchType, ScheduleFetchResults } from '../requestScheduler';
import {
  createFieldsResourceSignature,
  observeAutomaticFetchStatus,
  shouldScheduleAutomaticFetch,
  tryClaimAutomaticFetchSlot,
  type AutomaticFetchRetryState,
} from '../utils/automaticFetchPolicy';
import { useDebouncedFetchQueries } from '../utils/payloadDebounce';
import {
  fetchTypePriority,
  higherFetchType,
  isStrictItemKeyPrefix,
  type PayloadDebounce,
  ValidPayload,
  ValidStoreState,
} from '../utils/storeShared';
import {
  excludeLoadedFields,
  noFields,
  fallbackItemHasRequestedFields,
  getGenuinelyMissingRequestedFields,
  getPendingInvalidationPriorityOfFields,
  getStaleOrMissingRequestedFields,
  hasFullyLoadedFields,
  selectFieldsMemoized,
  snapshotIsFullyLoaded,
} from './itemFieldUtils';
import type { ListQueryStoreEvents } from './listQueryStore';
import {
  type DerivedQueryContext,
  type DerivedQueriesConfig,
  type FieldsInput,
  type ItemLoadedFields,
  type ListQueryOfflineOverlay,
  type ListQueryUseMultipleListQueriesQuery,
  type PartialResourcesConfig,
  type TSDFItemQuery,
  type TSFDListQuery,
  type TSFDListQueryState,
  type TSFDUseListQueryReturn,
} from './types';

/**
 * Whether the cached query has rows after `items` that offline `loadMore` can
 * append. A cached list missing some of its rows can't: its next rows may come
 * after a missing row.
 */
function canLoadMoreFromCachedQuery(
  items: readonly string[],
  cachedQuery: { items: readonly string[]; wasLoaded: boolean } | undefined,
): boolean {
  return (
    cachedQuery?.wasLoaded === true &&
    isStrictItemKeyPrefix(items, cachedQuery.items)
  );
}

export type UseMultipleListQueriesOptions<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  SelectedItem,
> = {
  /** Maps each query item before it is returned from the hook. */
  itemSelector?: (
    data: ItemState,
    itemPayload: ItemPayload,
    itemKey: string,
  ) => SelectedItem;
  /** Returns `idle` instead of `loading` while queries have not been fetched. */
  returnIdleStatus?: boolean;
  /** Returns `refetching` instead of keeping `loaded` status during refetches. */
  returnRefetchingStatus?: boolean;
  /**
   * When requested fields are missing but cached partial data exists, return
   * `refetching` instead of `loading`.
   */
  showPartialAsRefetching?: boolean;
  /** Omits `payload` from each query result unless overridden per query. */
  omitPayload?: boolean;
  /**
   * Only fetches when a query is missing from state, skipping stale-state and
   * invalidation refetches.
   */
  disableRefetches?: boolean;
  /** Prevents automatic mount refetches for stale loaded data. */
  disableRefetchOnMount?: boolean;
  /** Marks these subscriptions as off-screen, lowering automatic fetch priority. */
  isOffScreen?: boolean;
  /** Number of items to request when fetching each query page. */
  loadSize?: number;
  /**
   * Debounces automatic fetches caused by payload changes, while selection
   * still reads from the latest payload. Supports trailing debounce via `ms`,
   * optional `leading`, and optional `maxWait`.
   */
  debouncePayload?: PayloadDebounce;
};

/**
 * Items selected for a query without an `itemSelector`, shared by every hook
 * reading the same query. Keyed first by the store `items` record, so entries
 * are released once an item update replaces it (queries no component reads
 * anymore don't keep old records alive), then by the query's item keys array.
 * An entry is valid while `itemQueries` and the requested fields are the same.
 */
export type SharedQueryItemsCache<ItemState extends ValidStoreState> = WeakMap<
  Record<string, ItemState | null>,
  WeakMap<
    readonly string[],
    {
      itemQueries: Record<string, unknown>;
      fields: FieldsInput | undefined;
      result: ItemState[];
    }
  >
>;

const emptyDeletedOverlayItemKeys: ReadonlySet<string> = new Set();
const emptyOverlayItemsByQueryKey: ReadonlyMap<
  string,
  { itemKey: string; index: number }[]
> = new Map();
const emptyAutoFetchSignals: readonly never[] = [];
const emptyItemKeysArray: readonly string[] = [];

function isSameFields(
  left: FieldsInput | undefined,
  right: FieldsInput | undefined,
): boolean {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;

  return left.every((field, index) => field === right[index]);
}

export function useMultipleListQueries<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  SelectedItem = ItemState,
  QueryMetadata extends undefined | Record<string, unknown> = undefined,
>(
  queries: ListQueryUseMultipleListQueriesQuery<QueryPayload, QueryMetadata>[],
  {
    itemSelector,
    returnIdleStatus: allItemsReturnIdleStatus,
    returnRefetchingStatus: allItemsReturnRefetchingStatus,
    showPartialAsRefetching: allItemsShowPartialAsRefetching,
    omitPayload: allItemsOmitPayload,
    disableRefetches: allItemsDisableRefetches,
    disableRefetchOnMount: allItemsDisableRefetchOnMount,
    isOffScreen: allItemsIsOffScreen,
    loadSize: allItemsLoadSize,
    debouncePayload,
  }: UseMultipleListQueriesOptions<ItemState, ItemPayload, SelectedItem>,
  store: Store<TSFDListQueryState<ItemState, QueryPayload, ItemPayload>>,
  events: Emitter<ListQueryStoreEvents>,
  getQueryKey: (params: QueryPayload) => string,
  registerActiveQueries: (queryKeys: string[]) => () => void,
  touchQueries: (queryKeys: string[]) => void,
  readFallbackQueryState:
    | ((queryKey: string) => TSFDListQuery<QueryPayload> | undefined)
    | undefined,
  preloadQueries: ((queryKeys: string[]) => Promise<boolean[]>) | undefined,
  preloadQueriesBeforePaint: boolean,
  preloadDerivedQueryItems:
    | ((payloads: QueryPayload[]) => Promise<boolean[]>)
    | undefined,
  readFallbackItemState:
    | ((
        itemKey: string,
      ) =>
        | {
            item: ItemState | null | undefined;
            itemQuery: TSDFItemQuery<ItemPayload> | null | undefined;
            loadedFields: ItemLoadedFields | undefined;
          }
        | undefined)
    | undefined,
  scheduleAutomaticListQueryFetch: (
    fetchType: FetchType,
    payload: QueryPayload,
    size?: number,
    options?: { fields?: FieldsInput },
  ) => ScheduleFetchResults,
  queryInvalidationWasTriggered: Set<string>,
  itemPendingInvalidationFields: Map<string, Map<string, FetchType | null>>,
  itemsPendingFullInvalidation: Map<string, FetchType>,
  globalDisableRefetchOnMount: boolean | undefined,
  partialResources: PartialResourcesConfig<ItemState> | undefined,
  derivedQueries:
    | DerivedQueriesConfig<ItemState, QueryPayload, ItemPayload>
    | undefined,
  isOfflineMode: boolean,
  offlineEntities: readonly GlobalOfflineEntity[],
  offlineOverlays: Readonly<
    Record<string, ListQueryOfflineOverlay<ItemState, ItemPayload>>
  >,
  sharedQueryItemsCache: SharedQueryItemsCache<ItemState>,
): readonly TSFDUseListQueryReturn<
  SelectedItem,
  QueryPayload,
  QueryMetadata
>[] {
  const isOffScreenFromContext = useContext(IsOffScreenContext);

  type State = TSFDListQueryState<ItemState, QueryPayload, ItemPayload>;

  type QueryWithId = {
    key: string;
    payload: QueryPayload;
    fields: FieldsInput | undefined;
    retrySignature: string;
    disableRefetches: boolean;
    disableRefetchOnMount: boolean;
    returnIdleStatus: boolean;
    returnRefetchingStatus: boolean;
    showPartialAsRefetching: boolean;
    omitPayload: boolean;
    isOffScreen: boolean;
    loadSize: number | undefined;
    queryMetadata: QueryMetadata | undefined;
  };

  type ResolvedEffectiveQuery = {
    query: TSFDListQuery<QueryPayload>;
    isDerived: boolean;
  } | null;

  const queriesWithId = useMemo((): QueryWithId[] => {
    return queries.map((queryProps) => {
      const key = getQueryKey(queryProps.payload);
      const loadSize = queryProps.loadSize ?? allItemsLoadSize;
      return {
        key,
        payload: queryProps.payload,
        fields: queryProps.fields,
        retrySignature: `${key}|${createFieldsResourceSignature(queryProps.fields)}|${loadSize ?? ''}`,
        disableRefetches:
          queryProps.disableRefetches ?? allItemsDisableRefetches ?? false,
        disableRefetchOnMount:
          queryProps.disableRefetchOnMount ??
          allItemsDisableRefetchOnMount ??
          globalDisableRefetchOnMount ??
          false,
        returnIdleStatus:
          queryProps.returnIdleStatus ?? allItemsReturnIdleStatus ?? false,
        returnRefetchingStatus:
          queryProps.returnRefetchingStatus ??
          allItemsReturnRefetchingStatus ??
          false,
        showPartialAsRefetching:
          queryProps.showPartialAsRefetching ??
          allItemsShowPartialAsRefetching ??
          false,
        omitPayload: queryProps.omitPayload ?? allItemsOmitPayload ?? false,
        isOffScreen:
          queryProps.isOffScreen ??
          allItemsIsOffScreen ??
          isOffScreenFromContext,
        loadSize,
        queryMetadata: queryProps.queryMetadata,
      };
    });
  }, [
    queries,
    getQueryKey,
    allItemsDisableRefetches,
    allItemsDisableRefetchOnMount,
    allItemsIsOffScreen,
    allItemsLoadSize,
    allItemsOmitPayload,
    allItemsReturnIdleStatus,
    allItemsReturnRefetchingStatus,
    allItemsShowPartialAsRefetching,
    globalDisableRefetchOnMount,
    isOffScreenFromContext,
  ]);

  const activeQueryKeys = useMemo(() => {
    return queriesWithId.map(({ key }) => key);
  }, [queriesWithId]);

  const fetchQueriesWithId = useDebouncedFetchQueries(
    queriesWithId,
    debouncePayload,
  );
  const getDerivedPreloadPayloads = useCallback(
    (queryConfigs: QueryWithId[]): QueryPayload[] => {
      if (!derivedQueries || !isOfflineMode || !preloadDerivedQueryItems) {
        return [];
      }

      const payloads: QueryPayload[] = [];
      for (const queryConfig of queryConfigs) {
        if (store.state.queries[queryConfig.key] !== undefined) {
          continue;
        }
        if (readFallbackQueryState?.(queryConfig.key) === undefined) {
          payloads.push(queryConfig.payload);
        }
      }
      return payloads;
    },
    [
      derivedQueries,
      isOfflineMode,
      preloadDerivedQueryItems,
      readFallbackQueryState,
      store,
    ],
  );

  const offlineEntitiesByKey = useMemo(
    () => createOfflineEntityLookup(offlineEntities),
    [offlineEntities],
  );
  const activeOfflineOverlays = useMemo(
    () => filterActiveOfflineOverlays(offlineEntitiesByKey, offlineOverlays),
    [offlineEntitiesByKey, offlineOverlays],
  );
  const hasActiveOfflineOverlays = useMemo(() => {
    for (const _ in activeOfflineOverlays) return true;
    return false;
  }, [activeOfflineOverlays]);
  const { deletedOverlayItemKeys, overlayItemsByQueryKey } = useMemo(() => {
    if (!hasActiveOfflineOverlays) {
      return {
        deletedOverlayItemKeys: emptyDeletedOverlayItemKeys,
        overlayItemsByQueryKey: emptyOverlayItemsByQueryKey,
      };
    }

    const deleted = new Set<string>();
    const byQueryKey = new Map<string, { itemKey: string; index: number }[]>();

    for (const [itemKey, overlay] of Object.entries(activeOfflineOverlays)) {
      if (overlay.item === null) {
        deleted.add(itemKey);
        continue;
      }

      for (const [queryKey, index] of Object.entries(
        overlay.queryMemberships,
      )) {
        let queryItems = byQueryKey.get(queryKey);

        if (!queryItems) {
          queryItems = [];
          byQueryKey.set(queryKey, queryItems);
        }

        queryItems.push({ itemKey, index });
      }
    }

    for (const queryItems of byQueryKey.values()) {
      queryItems.sort((left, right) => {
        if (left.index !== right.index) {
          return left.index - right.index;
        }

        return left.itemKey.localeCompare(right.itemKey);
      });
    }

    return {
      deletedOverlayItemKeys: deleted,
      overlayItemsByQueryKey: byQueryKey,
    };
  }, [activeOfflineOverlays, hasActiveOfflineOverlays]);

  const stickyDerivedQueryKeys = useConst(() => new Set<string>());

  const selectVisibleItemsFromFallback = useCallback(
    (
      itemKeys: readonly string[],
      fields: FieldsInput | undefined,
      fallbackItemStatesByKey: Map<
        string,
        | {
            item: ItemState | null | undefined;
            itemQuery: TSDFItemQuery<ItemPayload> | null | undefined;
            loadedFields: ItemLoadedFields | undefined;
          }
        | undefined
      >,
    ): SelectedItem[] => {
      const result: SelectedItem[] = [];
      const shouldSelectFields =
        !!partialResources && Array.isArray(fields) && fields.length > 0;

      for (const itemKey of itemKeys) {
        const overlay = activeOfflineOverlays[itemKey];
        if (overlay?.item === null) continue;
        let item = overlay?.item;
        let itemPayload = overlay?.itemPayload;

        if (item === undefined || itemPayload === undefined) {
          const fallbackItemState = fallbackItemStatesByKey.get(itemKey);
          if (item === undefined) {
            item = fallbackItemState?.item ?? undefined;
          }
          if (itemPayload === undefined) {
            itemPayload = fallbackItemState?.itemQuery?.payload;
          }
        }

        if (!item || itemPayload === undefined) continue;

        if (shouldSelectFields) {
          item = selectFieldsMemoized(
            partialResources.selectFields,
            fields,
            item,
          );
        }

        if (itemSelector) {
          result.push(itemSelector(item, itemPayload, itemKey));
        } else {
          // WORKAROUND: Runtime itemSelector presence does not narrow
          // SelectedItem, so the default branch must forward ItemState through
          // the caller's generic.
          result.push(__LEGIT_CAST__<SelectedItem, ItemState>(item));
        }
      }

      return result;
    },
    [activeOfflineOverlays, itemSelector, partialResources],
  );

  // Per-hook cache of the last selected items per queryKey. Allows unrelated
  // `state.items` replacements (Immer copying the root record when another
  // item updates) to preserve the exact `items` array reference with zero
  // allocations and O(1) equality, without retaining old snapshots for unread
  // queries (released on unmount).
  const lastSelectedQueryItemsRef = useRef<
    Map<
      string,
      {
        visibleItemKeys: readonly string[];
        fields: FieldsInput | undefined;
        sourceItems: (ItemState | null | undefined)[];
        sourcePayloads: (ItemPayload | undefined)[];
        result: ItemState[];
      }
    >
  >(new Map());

  /**
   * Selects the items of a query from the store state. Hooks without an
   * `itemSelector` or offline overlays share the selected array, so many
   * components reading the same large query don't each rebuild it, and the
   * result keeps its identity while the query's items are unchanged.
   */
  const selectQueryItemsFromState = useCallback(
    (
      state: State,
      queryKey: string,
      visibleItemKeys: readonly string[],
      fields: FieldsInput | undefined,
    ): SelectedItem[] => {
      const shouldSelectFields =
        !!partialResources && Array.isArray(fields) && fields.length > 0;

      if (itemSelector || hasActiveOfflineOverlays) {
        const result: SelectedItem[] = [];
        for (const itemKey of visibleItemKeys) {
          const overlay = hasActiveOfflineOverlays
            ? activeOfflineOverlays[itemKey]
            : undefined;
          if (overlay?.item === null) continue;
          let item =
            overlay?.item !== undefined
              ? overlay.item
              : (state.items[itemKey] ?? undefined);
          const itemPayload =
            overlay?.itemPayload ?? state.itemQueries[itemKey]?.payload;

          if (!item || itemPayload === undefined) continue;

          if (shouldSelectFields) {
            item = selectFieldsMemoized(
              partialResources.selectFields,
              fields,
              item,
            );
          }

          if (itemSelector) {
            result.push(itemSelector(item, itemPayload, itemKey));
          } else {
            // WORKAROUND: Runtime itemSelector presence does not narrow
            // SelectedItem, so the default branch must forward ItemState through
            // the caller's generic.
            result.push(__LEGIT_CAST__<SelectedItem, ItemState>(item));
          }
        }
        return result;
      }

      let cacheByItemKeys = sharedQueryItemsCache.get(state.items);
      const cached = cacheByItemKeys?.get(visibleItemKeys);
      if (
        cached &&
        cached.itemQueries === state.itemQueries &&
        isSameFields(cached.fields, fields)
      ) {
        // WORKAROUND: without an itemSelector SelectedItem is ItemState, but
        // the runtime check does not narrow the caller's generic.
        return __LEGIT_CAST__<SelectedItem[], ItemState[]>(cached.result);
      }

      const prevSelected = lastSelectedQueryItemsRef.current.get(queryKey);
      if (
        prevSelected &&
        prevSelected.visibleItemKeys === visibleItemKeys &&
        isSameFields(prevSelected.fields, fields)
      ) {
        let allUnchanged = true;
        for (let i = 0; i < visibleItemKeys.length; i++) {
          const itemKey = visibleItemKeys[i];
          if (itemKey === undefined) continue;
          if (
            state.items[itemKey] !== prevSelected.sourceItems[i] ||
            state.itemQueries[itemKey]?.payload !==
              prevSelected.sourcePayloads[i]
          ) {
            allUnchanged = false;
            break;
          }
        }
        if (allUnchanged) {
          if (!cacheByItemKeys) {
            cacheByItemKeys = new WeakMap();
            sharedQueryItemsCache.set(state.items, cacheByItemKeys);
          }
          cacheByItemKeys.set(visibleItemKeys, {
            itemQueries: state.itemQueries,
            fields,
            result: prevSelected.result,
          });
          // WORKAROUND: without an itemSelector SelectedItem is ItemState.
          return __LEGIT_CAST__<SelectedItem[], ItemState[]>(
            prevSelected.result,
          );
        }
      }

      const result: ItemState[] = [];
      const sourceItems: (ItemState | null | undefined)[] = new Array(
        visibleItemKeys.length,
      );
      const sourcePayloads: (ItemPayload | undefined)[] = new Array(
        visibleItemKeys.length,
      );

      for (let i = 0; i < visibleItemKeys.length; i++) {
        const itemKey = visibleItemKeys[i];
        if (itemKey === undefined) continue;
        const rawItem = state.items[itemKey];
        const itemPayload = state.itemQueries[itemKey]?.payload;
        sourceItems[i] = rawItem;
        sourcePayloads[i] = itemPayload;

        if (!rawItem || itemPayload === undefined) continue;

        result.push(
          shouldSelectFields
            ? selectFieldsMemoized(
                partialResources.selectFields,
                fields,
                rawItem,
              )
            : rawItem,
        );
      }

      // The array is shared between hooks, so mutating it in one component
      // would change the items other components see.
      if (import.meta.env.DEV) Object.freeze(result);
      if (!cacheByItemKeys) {
        cacheByItemKeys = new WeakMap();
        sharedQueryItemsCache.set(state.items, cacheByItemKeys);
      }
      cacheByItemKeys.set(visibleItemKeys, {
        itemQueries: state.itemQueries,
        fields,
        result,
      });
      lastSelectedQueryItemsRef.current.set(queryKey, {
        visibleItemKeys,
        fields,
        sourceItems,
        sourcePayloads,
        result,
      });
      // WORKAROUND: without an itemSelector SelectedItem is ItemState.
      return __LEGIT_CAST__<SelectedItem[], ItemState[]>(result);
    },
    [
      activeOfflineOverlays,
      hasActiveOfflineOverlays,
      itemSelector,
      partialResources,
      sharedQueryItemsCache,
    ],
  );

  const getUnresolvedPendingInvalidationFields = useCallback(
    (itemKey: string, state?: State): readonly string[] => {
      const itemFieldInvalidationFields = state
        ? state.itemFieldInvalidationFields
        : store.state.itemFieldInvalidationFields;
      const stateInvalidationFields = itemFieldInvalidationFields[itemKey];
      if (stateInvalidationFields && stateInvalidationFields.length > 0) {
        return stateInvalidationFields;
      }

      if (itemPendingInvalidationFields.size === 0) return noFields;

      // The selectors call this for every item of every query on each store
      // change, and most items have no pending invalidation.
      const pendingFields = itemPendingInvalidationFields.get(itemKey);
      if (!pendingFields) return noFields;

      const itemLoadedFields = state
        ? state.itemLoadedFields
        : store.state.itemLoadedFields;
      return excludeLoadedFields(
        itemLoadedFields[itemKey],
        Array.from(pendingFields.keys()),
      );
    },
    [itemPendingInvalidationFields, store],
  );

  const getHighestPendingInvalidationPriority = useCallback(
    (
      itemKeys: string[],
      requestedFields: string[] | undefined,
    ): FetchType | undefined => {
      if (
        itemPendingInvalidationFields.size === 0 &&
        itemsPendingFullInvalidation.size === 0
      ) {
        return undefined;
      }

      let highestPriority: FetchType | undefined;

      for (const itemKey of itemKeys) {
        const pendingFieldPriorities =
          itemPendingInvalidationFields.get(itemKey);
        const fullInvalidationPriority =
          itemsPendingFullInvalidation.get(itemKey);
        // Only the tracked priorities below can contribute; most items have
        // none.
        if (!pendingFieldPriorities && fullInvalidationPriority === undefined) {
          continue;
        }

        const loadedFields = store.state.itemLoadedFields[itemKey];
        // Adopt only the priorities owed to the fields this hook actually
        // requests — a leftover obligation on an undisplayed field must not
        // escalate this hook's refetch. Fields without a tracked priority
        // (e.g. adopted from another tab) contribute nothing; callers treat
        // an undefined result as an immediate refetch. A fully invalidated
        // ('*'-loaded) item has no field list to enumerate — the pending-full
        // marker alone proves every not-yet-reloaded field (requested ones
        // included) is awaiting the re-fetch.
        const itemPriority = getPendingInvalidationPriorityOfFields(
          requestedFields,
          loadedFields,
          getUnresolvedPendingInvalidationFields(itemKey),
          pendingFieldPriorities,
          loadedFields === '*' ? undefined : fullInvalidationPriority,
        );
        if (itemPriority) {
          highestPriority = higherFetchType(highestPriority, itemPriority);
        }
      }

      return highestPriority;
    },
    [
      getUnresolvedPendingInvalidationFields,
      itemPendingInvalidationFields,
      itemsPendingFullInvalidation,
      store,
    ],
  );

  const getVisibleQueryItemKeys = useCallback(
    (queryKey: string, itemKeys: readonly string[]): readonly string[] => {
      const missingOverlayItems = overlayItemsByQueryKey.get(queryKey);
      const hasDeletions = deletedOverlayItemKeys.size > 0;

      if (
        !hasDeletions &&
        (!missingOverlayItems || missingOverlayItems.length === 0)
      ) {
        return itemKeys;
      }

      const visibleItemKeys = hasDeletions
        ? itemKeys.filter((itemKey) => !deletedOverlayItemKeys.has(itemKey))
        : [...itemKeys];

      if (!missingOverlayItems || missingOverlayItems.length === 0) {
        return visibleItemKeys;
      }

      const existingItemKeys = new Set(visibleItemKeys);

      for (const { itemKey, index } of missingOverlayItems) {
        if (existingItemKeys.has(itemKey)) continue;

        visibleItemKeys.splice(
          Math.min(index, visibleItemKeys.length),
          0,
          itemKey,
        );
        existingItemKeys.add(itemKey);
      }

      return visibleItemKeys;
    },
    [deletedOverlayItemKeys, overlayItemsByQueryKey],
  );

  const getDerivedGroupItems = useCallback(
    (state: State, groupKey: string) => {
      if (!derivedQueries) return [];

      const itemsByKey = new Map<string, ItemState>();

      for (const itemKey of Object.keys(state.items)) {
        const overlay = activeOfflineOverlays[itemKey];
        if (overlay?.item === null) continue;

        const item =
          overlay?.item !== undefined ? overlay.item : state.items[itemKey];
        const itemPayload =
          overlay?.itemPayload ?? state.itemQueries[itemKey]?.payload;

        if (item == null || itemPayload === undefined) continue;
        if (derivedQueries.getItemGroup(item, itemPayload) !== groupKey) {
          continue;
        }

        itemsByKey.set(itemKey, item);
      }

      for (const [itemKey, overlay] of Object.entries(activeOfflineOverlays)) {
        if (Object.hasOwn(state.items, itemKey)) continue;
        if (overlay.item == null || overlay.itemPayload === undefined) continue;
        if (
          derivedQueries.getItemGroup(overlay.item, overlay.itemPayload) !==
          groupKey
        ) {
          continue;
        }

        itemsByKey.set(itemKey, overlay.item);
      }

      return Array.from(itemsByKey, ([key, data]) => ({ key, data }));
    },
    [activeOfflineOverlays, derivedQueries],
  );

  const resolveEffectiveQuery = useCallback(
    (
      state: State,
      queryConfig: {
        key: string;
        payload: QueryPayload;
        fields: FieldsInput | undefined;
      },
    ): ResolvedEffectiveQuery => {
      const exactQuery = state.queries[queryConfig.key];
      const stickyDerived = stickyDerivedQueryKeys.has(queryConfig.key);

      if (!derivedQueries) {
        return exactQuery ? { query: exactQuery, isDerived: false } : null;
      }

      const shouldAttemptDerived =
        isOfflineMode || stickyDerived || exactQuery === undefined;

      if (!shouldAttemptDerived) {
        return { query: exactQuery, isDerived: false };
      }

      const groupKey = derivedQueries.getQueryGroup(queryConfig.payload);

      if (!isOfflineMode && !stickyDerived) {
        const groupQueries = Object.values(state.queries)
          .filter(
            // A query that never loaded has no rows to vouch for the group.
            (query) =>
              query.wasLoaded &&
              derivedQueries.getQueryGroup(query.payload) === groupKey,
          )
          .map((query) => ({
            payload: query.payload,
            hasMore: query.hasMore,
            itemCount: query.items.length,
          }));

        if (
          !derivedQueries.isComplete(queryConfig.payload, {
            queries: groupQueries,
          })
        ) {
          return exactQuery ? { query: exactQuery, isDerived: false } : null;
        }
      }

      const derivedItems = getDerivedGroupItems(state, groupKey);
      const deriveQueryContext: DerivedQueryContext = {
        fields: queryConfig.fields,
        isOfflineMode,
        deriveSource: isOfflineMode
          ? 'offline'
          : stickyDerived
            ? 'sticky-offline'
            : 'online',
      };
      const derivedItemKeys = derivedQueries.deriveQuery(
        queryConfig.payload,
        derivedItems,
        deriveQueryContext,
      );

      if (derivedItemKeys !== false) {
        if (derivedItems.length === 0 && derivedItemKeys.length === 0) {
          return exactQuery ? { query: exactQuery, isDerived: false } : null;
        }

        return {
          isDerived: true,
          query: {
            error: null,
            hasMore: false,
            items: derivedItemKeys,
            payload: queryConfig.payload,
            refetchOnMount: false,
            status: 'success',
            wasLoaded: true,
          },
        };
      }

      return exactQuery ? { query: exactQuery, isDerived: false } : null;
    },
    [
      derivedQueries,
      getDerivedGroupItems,
      isOfflineMode,
      stickyDerivedQueryKeys,
    ],
  );

  const resultSelector = useCallback(
    (state: State) => {
      return queriesWithId.map(
        ({
          key: queryKey,
          payload,
          fields,
          omitPayload,
          returnIdleStatus,
          returnRefetchingStatus,
          showPartialAsRefetching,
          queryMetadata,
        }): TSFDUseListQueryReturn<
          SelectedItem,
          QueryPayload,
          QueryMetadata
        > => {
          const effectiveQuery = resolveEffectiveQuery(state, {
            key: queryKey,
            payload,
            fields,
          });
          let loadingFields: string[] | undefined;
          const resultQueryMetadata =
            // WORKAROUND: queryMetadata stays optional on input queries, but the public hook result preserves the caller's QueryMetadata generic.
            __LEGIT_CAST__<QueryMetadata, QueryMetadata | undefined>(
              queryMetadata,
            );

          if (!effectiveQuery) {
            const pendingLoadingFields =
              partialResources &&
              showPartialAsRefetching &&
              Array.isArray(fields) &&
              fields.length > 0 &&
              !returnIdleStatus
                ? fields
                : undefined;

            return {
              queryKey,
              status: returnIdleStatus ? 'idle' : 'loading',
              items: [],
              error: null,
              hasMore: false,
              isDerived: false,
              payload: omitPayload ? undefined : payload,
              fields,
              ...(pendingLoadingFields
                ? { loadingFields: pendingLoadingFields }
                : {}),
              isLoading: !returnIdleStatus,
              isLoadingMore: false,
              pendingSync: false,
              queryMetadata: resultQueryMetadata,
            };
          }

          let status = effectiveQuery.query.status;
          const visibleItemKeys = getVisibleQueryItemKeys(
            queryKey,
            effectiveQuery.query.items,
          );
          const hasCachedItemsInState = effectiveQuery.query.items.some(
            (itemKey) => {
              return state.items[itemKey] != null;
            },
          );

          // Partial-resource bookkeeping shared by the status override and the
          // `loadingFields` computation below — computed at most once per query.
          let staleOrMissingRequestedFields: Set<string> | undefined;
          let hasAnyIncompleteItem = false;
          let hasAnyStaleItem = false;
          let hasAnyFieldInvalidation = false;
          let fullFieldInvalidationSet: Set<string> | undefined;
          let hasMissingRequestedData = false;
          const statusCanBeOverridden =
            status === 'success' || status === 'refetching';

          if (
            partialResources &&
            (statusCanBeOverridden || showPartialAsRefetching)
          ) {
            if (Array.isArray(fields) && fields.length > 0) {
              // Union of stale-or-missing requested fields across the query's
              // items.
              staleOrMissingRequestedFields = new Set();

              for (const itemKey of effectiveQuery.query.items) {
                for (const field of getStaleOrMissingRequestedFields(
                  itemKey,
                  state.itemLoadedFields[itemKey],
                  state.items[itemKey],
                  fields,
                  partialResources.inferFields,
                  itemsPendingFullInvalidation,
                  getUnresolvedPendingInvalidationFields(itemKey, state),
                )) {
                  staleOrMissingRequestedFields.add(field);
                }

                // Stop scanning once no further field could be added — or on
                // the first hit when the per-field breakdown is not needed.
                if (
                  staleOrMissingRequestedFields.size === fields.length ||
                  (!showPartialAsRefetching &&
                    staleOrMissingRequestedFields.size > 0)
                ) {
                  break;
                }
              }
            } else if (fields === '*') {
              // Single pass computing completeness, staleness, and per-field
              // invalidations for '*' queries.
              for (const itemKey of effectiveQuery.query.items) {
                const item = state.items[itemKey];
                const loadedFields = state.itemLoadedFields[itemKey];
                const isFullyLoaded = snapshotIsFullyLoaded(
                  loadedFields,
                  item,
                  partialResources.inferFields,
                );

                if (!isFullyLoaded) {
                  if (
                    itemsPendingFullInvalidation.has(itemKey) &&
                    item != null
                  ) {
                    hasAnyStaleItem = true;
                  } else {
                    hasAnyIncompleteItem = true;
                    break;
                  }
                } else if (
                  loadedFields !== '*' &&
                  itemsPendingFullInvalidation.has(itemKey)
                ) {
                  hasAnyStaleItem = true;
                }

                const itemFieldInv = state.itemFieldInvalidationFields[itemKey];
                if (itemFieldInv && itemFieldInv.length > 0) {
                  hasAnyFieldInvalidation = true;
                  if (showPartialAsRefetching && !hasAnyStaleItem) {
                    fullFieldInvalidationSet ??= new Set();
                    for (const field of itemFieldInv) {
                      fullFieldInvalidationSet.add(field);
                    }
                  }
                }
              }
            }
          }

          // Override status when partial resources has items with missing fields
          if (
            partialResources &&
            Array.isArray(fields) &&
            statusCanBeOverridden &&
            staleOrMissingRequestedFields &&
            staleOrMissingRequestedFields.size > 0
          ) {
            // Some item genuinely lacks data for a requested field: not
            // tracked as loaded, not vouched by `inferFields`, and not merely
            // stale (awaiting an invalidation re-fetch — stale-only fields
            // keep cached items visible as `refetching` while the fetch
            // effect reloads them). Fields may be logical names, so raw key
            // presence must not be used here.
            const someItemMissingFieldDataInState =
              effectiveQuery.query.items.some(
                (itemKey) =>
                  getGenuinelyMissingRequestedFields(
                    itemKey,
                    {
                      item: state.items[itemKey],
                      loadedFields: state.itemLoadedFields[itemKey],
                    },
                    fields,
                    partialResources.inferFields,
                    itemsPendingFullInvalidation,
                    getUnresolvedPendingInvalidationFields(itemKey, state),
                  ).length > 0,
              );

            if (!hasCachedItemsInState) {
              hasMissingRequestedData = true;
              status = 'loading';
            } else if (someItemMissingFieldDataInState) {
              hasMissingRequestedData = true;
              status = showPartialAsRefetching ? 'refetching' : 'loading';
            } else {
              // Requested fields are present in cached items; keep stale data
              // visible and expose a refetching status while metadata catches up.
              status = 'refetching';
            }
          } else if (
            partialResources &&
            fields === '*' &&
            statusCanBeOverridden
          ) {
            if (hasAnyIncompleteItem) {
              hasMissingRequestedData = true;
              if (!hasCachedItemsInState) {
                status = 'loading';
              } else {
                status = showPartialAsRefetching ? 'refetching' : 'loading';
              }
            } else if (hasAnyStaleItem || hasAnyFieldInvalidation) {
              status = 'refetching';
            }
          }

          if (partialResources && showPartialAsRefetching) {
            if (Array.isArray(fields) && fields.length > 0) {
              const pendingRequestedFields =
                status === 'loading' && effectiveQuery.query.items.length === 0
                  ? [...fields]
                  : fields.filter(
                      (field) =>
                        staleOrMissingRequestedFields?.has(field) ?? false,
                    );

              if (pendingRequestedFields.length > 0) {
                loadingFields = pendingRequestedFields;
              }
            } else if (fields === '*') {
              const hasAnyPartialItem = hasAnyIncompleteItem || hasAnyStaleItem;
              if (
                !hasAnyPartialItem &&
                fullFieldInvalidationSet &&
                fullFieldInvalidationSet.size > 0
              ) {
                loadingFields = Array.from(fullFieldInvalidationSet).sort();
              }
            }
          }

          // Offline, the fetch effect does not schedule the refetch of stale or
          // invalidated cached fields, so `refetching` would never settle: the
          // cached items are shown as settled until recovering refetches them.
          if (
            status === 'refetching' &&
            !hasMissingRequestedData &&
            isOfflineMode &&
            effectiveQuery.query.status === 'success'
          ) {
            status = 'success';
            loadingFields = undefined;
          }

          if (!returnRefetchingStatus && status === 'refetching') {
            status = 'success';
          }

          const shouldHideItemsWhileLoading =
            status === 'loading' && partialResources;
          let error = effectiveQuery.query.error;

          // The missing data cannot be fetched while offline (the fetch effect
          // does not even try), so the read settles on the offline error
          // instead of waiting on a `loading` that no fetch will resolve.
          // Items stay hidden exactly as they would be while loading.
          if (
            hasMissingRequestedData &&
            isOfflineMode &&
            effectiveQuery.query.status === 'success'
          ) {
            status = 'error';
            error = offlineConnectivityError;
          }

          return {
            queryKey,
            status,
            items: shouldHideItemsWhileLoading
              ? []
              : selectQueryItemsFromState(
                  state,
                  queryKey,
                  visibleItemKeys,
                  fields,
                ),
            error,
            hasMore: isOfflineMode
              ? effectiveQuery.query.hasMore &&
                canLoadMoreFromCachedQuery(
                  effectiveQuery.query.items,
                  readFallbackQueryState?.(queryKey),
                )
              : effectiveQuery.query.hasMore,
            isDerived: effectiveQuery.isDerived,
            ...(loadingFields ? { loadingFields } : {}),
            isLoading: status === 'loading',
            payload: omitPayload ? undefined : effectiveQuery.query.payload,
            fields,
            isLoadingMore: status === 'loadingMore',
            pendingSync: hasPendingOfflineSync(
              offlineEntitiesByKey,
              visibleItemKeys,
            ),
            queryMetadata: resultQueryMetadata,
          };
        },
      );
    },
    [
      getUnresolvedPendingInvalidationFields,
      getVisibleQueryItemKeys,
      isOfflineMode,
      itemsPendingFullInvalidation,
      offlineEntitiesByKey,
      partialResources,
      queriesWithId,
      readFallbackQueryState,
      resolveEffectiveQuery,
      selectQueryItemsFromState,
    ],
  );

  const storeState = store.useSelector(resultSelector, {
    equalityFn: deepEqual,
  });
  const visibleStoreState = useMemo(() => {
    if (!readFallbackQueryState || !readFallbackItemState) return storeState;

    let mapped:
      | TSFDUseListQueryReturn<SelectedItem, QueryPayload, QueryMetadata>[]
      | undefined;

    for (let index = 0; index < storeState.length; index++) {
      const result = storeState[index];
      if (!result) continue;

      const queryConfig = queriesWithId[index];
      let nextResult = result;

      if (
        queryConfig &&
        (result.status === 'loading' || result.status === 'idle') &&
        // The persisted fallback only stands in for a query the store has
        // not loaded yet (e.g. the first render, before hydration). Once
        // the store holds the loaded query, a `loading` result means its
        // items lack requested fields: storage cannot know more than the
        // store, and its copy of the query lists only the rows it can
        // restore — possibly none — which would show up as a shorter or
        // empty `success` list.
        !store.state.queries[queryConfig.key]?.wasLoaded &&
        !(
          derivedQueries &&
          (isOfflineMode || stickyDerivedQueryKeys.has(queryConfig.key))
        )
      ) {
        const fallbackQuery = readFallbackQueryState(queryConfig.key);

        // A persisted query missing some of its rows is not restored as
        // loaded, so it cannot stand in as a `success` either.
        if (fallbackQuery?.wasLoaded) {
          const visibleItemKeys = getVisibleQueryItemKeys(
            result.queryKey,
            fallbackQuery.items,
          );
          const requestedFields = Array.isArray(queryConfig.fields)
            ? queryConfig.fields
            : undefined;
          const requiresFullItems = queryConfig.fields === '*';
          const fallbackItemStatesByKey = new Map<
            string,
            ReturnType<NonNullable<typeof readFallbackItemState>>
          >();
          let fallbackValid = true;

          for (const itemKey of visibleItemKeys) {
            const fallbackItemState = readFallbackItemState(itemKey);
            fallbackItemStatesByKey.set(itemKey, fallbackItemState);

            if (partialResources) {
              // A '*' query must not present a partial fallback snapshot as a
              // fully-loaded success; require each item to be complete (or
              // reported complete by `inferFields`).
              if (requiresFullItems) {
                if (
                  !snapshotIsFullyLoaded(
                    fallbackItemState?.loadedFields,
                    fallbackItemState?.item,
                    partialResources.inferFields,
                  )
                ) {
                  fallbackValid = false;
                  break;
                }
              } else if (
                requestedFields &&
                !fallbackItemHasRequestedFields(
                  fallbackItemState,
                  requestedFields,
                  partialResources.inferFields,
                )
              ) {
                fallbackValid = false;
                break;
              }
            }
          }

          if (fallbackValid) {
            const fallbackItems = selectVisibleItemsFromFallback(
              visibleItemKeys,
              queryConfig.fields,
              fallbackItemStatesByKey,
            );

            nextResult = {
              queryKey: result.queryKey,
              status: 'success',
              items: fallbackItems,
              error: null,
              hasMore: isOfflineMode ? false : fallbackQuery.hasMore,
              isDerived: false,
              payload: queryConfig.omitPayload
                ? undefined
                : fallbackQuery.payload,
              fields: queryConfig.fields,
              isLoading: false,
              isLoadingMore: false,
              pendingSync: hasPendingOfflineSync(
                offlineEntitiesByKey,
                visibleItemKeys,
              ),
              queryMetadata: result.queryMetadata,
            };
          }
        }
      }

      if (nextResult !== result) {
        mapped ??= storeState.slice();
        mapped[index] = nextResult;
      }
    }

    return mapped ?? storeState;
  }, [
    storeState,
    queriesWithId,
    readFallbackQueryState,
    readFallbackItemState,
    partialResources,
    derivedQueries,
    getVisibleQueryItemKeys,
    isOfflineMode,
    offlineEntitiesByKey,
    selectVisibleItemsFromFallback,
    stickyDerivedQueryKeys,
    store,
  ]);
  const autoFetchSignals = store.useSelector(
    useCallback(
      (state: State) => {
        if (!partialResources) return emptyAutoFetchSignals;

        return queriesWithId.map((queryConfig) => {
          const effectiveQuery = resolveEffectiveQuery(state, queryConfig);
          const query = state.queries[queryConfig.key];

          if (!effectiveQuery) {
            return {
              isDerived: false,
              pendingInvalidationPriority: null,
              queryItemKeys: emptyItemKeysArray,
              refetchOnMount: null,
              status: null,
              missingRequestedFieldsKey: '',
              unresolvedInvalidationFieldsKey: '',
            };
          }

          const requestedFields =
            Array.isArray(queryConfig.fields) && queryConfig.fields.length > 0
              ? queryConfig.fields
              : undefined;
          // Unions over the query's items. This runs on every store change
          // (e.g. each realtime invalidation), so it must stay linear in the
          // item count: a full invalidation makes every item report every
          // requested field.
          const unresolvedFields = new Set<string>();
          const missingRequestedFields = new Set<string>();

          if (queryConfig.fields === '*') {
            for (const itemKey of effectiveQuery.query.items) {
              for (const field of getUnresolvedPendingInvalidationFields(
                itemKey,
                state,
              )) {
                unresolvedFields.add(field);
              }
            }
          } else if (requestedFields) {
            const requestedFieldsSet =
              requestedFields.length > 6 ? new Set(requestedFields) : undefined;
            for (const itemKey of effectiveQuery.query.items) {
              const itemUnresolvedFields =
                getUnresolvedPendingInvalidationFields(itemKey, state);

              for (const field of itemUnresolvedFields) {
                if (
                  requestedFieldsSet
                    ? requestedFieldsSet.has(field)
                    : requestedFields.includes(field)
                ) {
                  unresolvedFields.add(field);
                }
              }

              for (const field of getStaleOrMissingRequestedFields(
                itemKey,
                state.itemLoadedFields[itemKey],
                state.items[itemKey],
                requestedFields,
                partialResources.inferFields,
                itemsPendingFullInvalidation,
                itemUnresolvedFields,
              )) {
                missingRequestedFields.add(field);
              }

              // No other item can add a field once both unions hold every
              // requested field.
              if (
                unresolvedFields.size === requestedFields.length &&
                missingRequestedFields.size === requestedFields.length
              ) {
                break;
              }
            }
          }

          const unresolvedInvalidationFieldsKey =
            unresolvedFields.size > 0
              ? JSON.stringify(Array.from(unresolvedFields).sort())
              : '';

          const pendingInvalidationPriority =
            queryConfig.fields === '*'
              ? getHighestPendingInvalidationPriority(
                  effectiveQuery.query.items,
                  undefined,
                )
              : Array.isArray(queryConfig.fields) &&
                  queryConfig.fields.length > 0
                ? getHighestPendingInvalidationPriority(
                    effectiveQuery.query.items,
                    queryConfig.fields,
                  )
                : undefined;

          return {
            isDerived: effectiveQuery.isDerived,
            status: effectiveQuery.query.status,
            refetchOnMount: query?.refetchOnMount ?? null,
            queryItemKeys: effectiveQuery.query.items,
            missingRequestedFieldsKey:
              missingRequestedFields.size > 0
                ? JSON.stringify(Array.from(missingRequestedFields).sort())
                : '',
            unresolvedInvalidationFieldsKey,
            pendingInvalidationPriority: pendingInvalidationPriority ?? null,
          };
        });
      },
      [
        getHighestPendingInvalidationPriority,
        getUnresolvedPendingInvalidationFields,
        itemsPendingFullInvalidation,
        partialResources,
        queriesWithId,
        resolveEffectiveQuery,
      ],
    ),
    { equalityFn: deepEqual },
  );
  const automaticRetryState = useConst<AutomaticFetchRetryState>(
    () => new Map(),
  );

  useEffect(() => {
    for (const queryConfig of queriesWithId) {
      if (queryConfig.isOffScreen) {
        automaticRetryState.delete(queryConfig.retrySignature);
        continue;
      }

      observeAutomaticFetchStatus(
        automaticRetryState,
        queryConfig.retrySignature,
        resolveEffectiveQuery(store.state, queryConfig)?.query.status,
      );
    }
  }, [
    automaticRetryState,
    queriesWithId,
    resolveEffectiveQuery,
    store,
    visibleStoreState,
  ]);

  // Invalidations that arrived while an instance was off-screen, keyed by
  // query key. The first visible instance handling an `invalidateQuery` event
  // clears the query's shared `refetchOnMount`, so an off-screen instance's
  // obligation must survive per hook instance — the auto-fetch effect
  // consumes it when the instance returns on-screen.
  const pendingOffScreenQueryInvalidations = useConst(
    () => new Map<string, FetchType>(),
  );

  // Whether the data a hook instance requests for the query's items is
  // genuinely missing (never loaded, not vouched by `inferFields`, not merely
  // stale). Missing data has nothing to show, so its fetch must not inherit a
  // throttleable invalidation priority — stale-but-displayable data must keep
  // it so scheduler throttling (e.g. realtime updates) stays effective.
  const queryItemsHaveMissingRequestedData = useCallback(
    (itemKeys: string[], fields: FieldsInput | undefined): boolean => {
      if (!partialResources) return false;

      if (Array.isArray(fields) && fields.length > 0) {
        for (const itemKey of itemKeys) {
          if (
            getGenuinelyMissingRequestedFields(
              itemKey,
              {
                item: store.state.items[itemKey],
                loadedFields: store.state.itemLoadedFields[itemKey],
              },
              fields,
              partialResources.inferFields,
              itemsPendingFullInvalidation,
              getUnresolvedPendingInvalidationFields(itemKey),
            ).length > 0
          ) {
            return true;
          }
        }
        return false;
      }

      if (fields === '*') {
        for (const itemKey of itemKeys) {
          const item = store.state.items[itemKey];
          const loadedFields = store.state.itemLoadedFields[itemKey];
          // A fully invalidated item whose (stale) snapshot is still present
          // is stale data, not missing data.
          const hasStaleFullInvalidation =
            itemsPendingFullInvalidation.has(itemKey) &&
            !hasFullyLoadedFields(loadedFields) &&
            !!item;
          if (
            !hasStaleFullInvalidation &&
            !snapshotIsFullyLoaded(
              loadedFields,
              item,
              partialResources.inferFields,
            )
          ) {
            return true;
          }
        }
      }

      return false;
    },
    [
      getUnresolvedPendingInvalidationFields,
      itemsPendingFullInvalidation,
      partialResources,
      store,
    ],
  );

  useOnEvtmitterEvent(events, 'invalidateQuery', ({ payload: event }) => {
    for (const {
      key,
      payload,
      fields,
      loadSize,
      isOffScreen,
      disableRefetches,
    } of fetchQueriesWithId) {
      if (key !== event.queryKey) continue;

      const resolvedQuery = resolveEffectiveQuery(store.state, {
        key,
        payload,
        fields,
      });
      if (disableRefetches && resolvedQuery?.query.wasLoaded) continue;

      if (isOffScreen) {
        const existingPriority = pendingOffScreenQueryInvalidations.get(key);
        if (
          !existingPriority ||
          fetchTypePriority[event.priority] >
            fetchTypePriority[existingPriority]
        ) {
          pendingOffScreenQueryInvalidations.set(key, event.priority);
        }
        continue;
      }

      if (!queryInvalidationWasTriggered.has(key)) {
        stickyDerivedQueryKeys.delete(key);
        store.produceState((draft) => {
          const query = draft.queries[key];
          if (!query?.refetchOnMount) return;

          query.refetchOnMount = false;
        });

        queryInvalidationWasTriggered.add(key);
      }

      // The refetch inherits the invalidation's priority, which the scheduler
      // may delay (e.g. `realtimeUpdate` with `dynamicRealtimeThrottleMs`).
      // Waiting is only acceptable when the requested data is
      // stale-but-displayable — a query that never loaded (or items whose
      // requested data is genuinely missing) has nothing to show, so its
      // fetch must run immediately (mirrors the mount path). Derived queries
      // borrow their source query's data, so they are displayable even
      // without own loaded data.
      const fetchPriority: FetchType =
        event.priority !== 'highPriority' &&
        (!resolvedQuery ||
          (!resolvedQuery.query.wasLoaded && !resolvedQuery.isDerived) ||
          queryItemsHaveMissingRequestedData(resolvedQuery.query.items, fields))
          ? 'highPriority'
          : event.priority;

      // Every instance schedules its own fields/loadSize — instances watching
      // the same query with different field subsets each contribute theirs,
      // and the scheduler's coalescing window merges the schedules into a
      // single fetch. Deduping the schedule per query key would drop the
      // other instances' fields, leaving them stale forever.
      scheduleAutomaticListQueryFetch(fetchPriority, payload, loadSize, {
        fields,
      });
    }
  });

  const ignoreQueriesInRefetchOnMount = useConst(() => new Set<string>());

  useRegisterActiveKeys(activeQueryKeys, registerActiveQueries, touchQueries);

  useLayoutEffect(() => {
    if (!preloadQueriesBeforePaint || fetchQueriesWithId.length < 1) {
      return;
    }

    if (preloadQueries) {
      void preloadQueries(fetchQueriesWithId.map((query) => query.key));
    }
    const derivedPreloadPayloads =
      getDerivedPreloadPayloads(fetchQueriesWithId);
    if (derivedPreloadPayloads.length > 0 && preloadDerivedQueryItems) {
      void preloadDerivedQueryItems(derivedPreloadPayloads);
    }
  }, [
    fetchQueriesWithId,
    getDerivedPreloadPayloads,
    preloadDerivedQueryItems,
    preloadQueries,
    preloadQueriesBeforePaint,
  ]);

  useEffect(() => {
    const effectState = { cancelled: false };

    void (async () => {
      const derivedPreloadPayloads =
        getDerivedPreloadPayloads(fetchQueriesWithId);
      const shouldPreloadQueries =
        !preloadQueriesBeforePaint &&
        fetchQueriesWithId.length > 0 &&
        !!(preloadQueries || derivedPreloadPayloads.length > 0);

      if (shouldPreloadQueries) {
        await Promise.all([
          preloadQueries
            ? preloadQueries(fetchQueriesWithId.map((query) => query.key))
            : Promise.resolve([]),
          derivedPreloadPayloads.length > 0 && preloadDerivedQueryItems
            ? preloadDerivedQueryItems(derivedPreloadPayloads)
            : Promise.resolve([]),
        ]);
        if (effectState.cancelled) return;
      }

      const removedQueries = new Set(ignoreQueriesInRefetchOnMount);

      for (const {
        key: queryId,
        payload,
        fields,
        isOffScreen,
        loadSize,
        disableRefetches,
        disableRefetchOnMount,
        retrySignature,
      } of fetchQueriesWithId) {
        removedQueries.delete(queryId);

        if (isOffScreen) continue;

        const queryState = store.state.queries[queryId];
        const effectiveQuery = resolveEffectiveQuery(store.state, {
          key: queryId,
          payload,
          fields,
        });
        const effectiveQueryState = effectiveQuery?.query;
        let fetchType = queryState?.refetchOnMount || 'lowPriority';
        let fieldsToFetch = fields;
        let requiredFetch =
          effectiveQueryState === undefined || !effectiveQueryState.wasLoaded;

        let shouldFetch = requiredFetch || !!queryState?.refetchOnMount;

        if (effectiveQuery?.isDerived) {
          requiredFetch = false;
          shouldFetch = !!queryState?.refetchOnMount;
        }

        // For partial resources, refetch when the requested field set changes
        // or when a full-resource hook is affected by field invalidation.
        // These fetches target an already loaded query, so failing offline
        // leaves it at `success` — which never trips the automatic retry
        // lockout. While offline they are not scheduled at all (they would be
        // retried on every effect run); this effect re-runs when offline mode
        // ends (`isOfflineMode` dependency) and schedules them then.
        if (
          partialResources &&
          !shouldFetch &&
          effectiveQueryState &&
          !isOfflineMode
        ) {
          const isQueryFetchInFlight =
            effectiveQueryState.status === 'loading' ||
            effectiveQueryState.status === 'refetching' ||
            effectiveQueryState.status === 'loadingMore';

          if (Array.isArray(fields) && fields.length > 0) {
            // Stale fields (previously loaded, owed after an invalidation)
            // and genuinely missing fields (never loaded, not vouched by
            // `inferFields`) both require a fetch, but at different
            // priorities: missing data justifies an immediate required fetch,
            // while stale data must refetch at the tracked invalidation
            // priority so scheduler throttling (e.g. realtime updates) stays
            // effective.
            let hasStaleOrMissingRequestedFields = false;
            let hasGenuinelyMissingFields = false;
            for (const itemKey of effectiveQueryState.items) {
              const unresolvedInvalidationFields =
                getUnresolvedPendingInvalidationFields(itemKey);
              if (
                getStaleOrMissingRequestedFields(
                  itemKey,
                  store.state.itemLoadedFields[itemKey],
                  store.state.items[itemKey],
                  fields,
                  partialResources.inferFields,
                  itemsPendingFullInvalidation,
                  unresolvedInvalidationFields,
                ).length === 0
              ) {
                continue;
              }

              hasStaleOrMissingRequestedFields = true;

              if (
                getGenuinelyMissingRequestedFields(
                  itemKey,
                  {
                    item: store.state.items[itemKey],
                    loadedFields: store.state.itemLoadedFields[itemKey],
                  },
                  fields,
                  partialResources.inferFields,
                  itemsPendingFullInvalidation,
                  unresolvedInvalidationFields,
                ).length > 0
              ) {
                hasGenuinelyMissingFields = true;
                break;
              }
            }

            if (hasStaleOrMissingRequestedFields && !isQueryFetchInFlight) {
              shouldFetch = true;
              requiredFetch = true;
              fieldsToFetch = fields;

              const invalidationPriority = hasGenuinelyMissingFields
                ? undefined
                : getHighestPendingInvalidationPriority(
                    effectiveQueryState.items,
                    fields,
                  );

              if (!invalidationPriority) {
                // Genuinely missing data — or stale fields with no tracked
                // invalidation priority (e.g. invalidations adopted from
                // another tab) — must fetch immediately. Low-priority
                // follow-ups can be skipped while the scheduler phase is
                // still fetching; keep stronger priorities intact, only lift
                // low priority.
                if (fetchType === 'lowPriority') {
                  fetchType = 'highPriority';
                }
              } else if (
                fetchTypePriority[invalidationPriority] >
                fetchTypePriority[fetchType]
              ) {
                fetchType = invalidationPriority;
              }
            }
          } else if (fields === '*') {
            // Genuinely missing data (fields never loaded on some item) and
            // stale-but-displayable data (a full invalidation whose snapshot
            // is still present, or pending field invalidations) both require
            // a fetch, but at different priorities — mirroring the array
            // branch above and the item-side '*' branch: missing data
            // justifies an immediate fetch, while stale-only data must keep
            // the tracked invalidation priority so scheduler throttling
            // (e.g. realtime updates) stays effective.
            let hasStaleItemData = false;
            let hasGenuinelyMissingItemData = false;
            for (const itemKey of effectiveQueryState.items) {
              const item = store.state.items[itemKey];
              const loadedFields = store.state.itemLoadedFields[itemKey];
              // A '*'-loaded item resolved its full invalidation even if the
              // tracking marker hasn't been pruned yet.
              const hasUnresolvedFullInvalidation =
                itemsPendingFullInvalidation.has(itemKey) &&
                !hasFullyLoadedFields(loadedFields);
              // A fully invalidated item whose (now stale) snapshot is still
              // present is a refetch of stale data, not a load of missing
              // data.
              const hasStaleFullInvalidation =
                hasUnresolvedFullInvalidation && !!item;

              if (
                !hasStaleFullInvalidation &&
                (!snapshotIsFullyLoaded(
                  loadedFields,
                  item,
                  partialResources.inferFields,
                ) ||
                  hasUnresolvedFullInvalidation)
              ) {
                hasGenuinelyMissingItemData = true;
                break;
              }

              if (
                hasStaleFullInvalidation ||
                getUnresolvedPendingInvalidationFields(itemKey).length > 0
              ) {
                hasStaleItemData = true;
              }
            }

            if (
              (hasGenuinelyMissingItemData || hasStaleItemData) &&
              !isQueryFetchInFlight
            ) {
              shouldFetch = true;
              requiredFetch = true;

              const invalidationPriority = hasGenuinelyMissingItemData
                ? undefined
                : getHighestPendingInvalidationPriority(
                    effectiveQueryState.items,
                    undefined,
                  );

              if (!invalidationPriority) {
                // Genuinely missing data — or stale data with no tracked
                // invalidation priority (e.g. invalidations adopted from
                // another tab) — must fetch immediately; only lift low
                // priority.
                if (fetchType === 'lowPriority') {
                  fetchType = 'highPriority';
                }
              } else if (
                fetchTypePriority[invalidationPriority] >
                fetchTypePriority[fetchType]
              ) {
                fetchType = invalidationPriority;
              }
            }
          }
        }

        // A fetch owed via `refetchOnMount` inherits the tracked invalidation
        // priority, which the scheduler may delay (e.g. `realtimeUpdate` with
        // `dynamicRealtimeThrottleMs`). Waiting is only acceptable when the
        // requested data is stale-but-displayable — genuinely missing data
        // has nothing to show, so its fetch must run immediately.
        if (
          queryState?.refetchOnMount &&
          fetchType !== 'highPriority' &&
          (requiredFetch ||
            (effectiveQueryState &&
              queryItemsHaveMissingRequestedData(
                effectiveQueryState.items,
                fields,
              )))
        ) {
          fetchType = 'highPriority';
        }

        // `refetchOnMount` carries only the priority of the LAST invalidation
        // that set it — fields this hook displays may still be owed at a
        // higher tracked priority from an earlier invalidation (e.g. a
        // high-priority per-field invalidation recorded before a later
        // realtime full invalidation). Adopt the highest priority owed to the
        // displayed fields so the mount fetch is not under-prioritized.
        if (
          partialResources &&
          queryState?.refetchOnMount &&
          fetchType !== 'highPriority' &&
          effectiveQueryState
        ) {
          const invalidationPriority = getHighestPendingInvalidationPriority(
            effectiveQueryState.items,
            Array.isArray(fields) && fields.length > 0 ? fields : undefined,
          );
          if (
            invalidationPriority &&
            fetchTypePriority[invalidationPriority] >
              fetchTypePriority[fetchType]
          ) {
            fetchType = invalidationPriority;
          }
        }

        // Consume an invalidation that arrived while this instance was
        // off-screen: the visible instances consumed the event itself (and
        // cleared the query's shared `refetchOnMount`), so this per-instance
        // record is the only surviving signal that the instance's fields are
        // still owed a refetch.
        const offScreenInvalidationPriority =
          pendingOffScreenQueryInvalidations.get(queryId);
        if (offScreenInvalidationPriority !== undefined) {
          pendingOffScreenQueryInvalidations.delete(queryId);
          shouldFetch = true;
          if (
            fetchTypePriority[offScreenInvalidationPriority] >
            fetchTypePriority[fetchType]
          ) {
            fetchType = offScreenInvalidationPriority;
          }
        }

        if (!shouldFetch && ignoreQueriesInRefetchOnMount.has(queryId)) {
          continue;
        }

        ignoreQueriesInRefetchOnMount.add(queryId);

        if (
          shouldScheduleAutomaticFetch(
            effectiveQueryState?.wasLoaded,
            shouldFetch,
            disableRefetches,
            disableRefetchOnMount,
            !!partialResources,
          ) &&
          tryClaimAutomaticFetchSlot(
            automaticRetryState,
            retrySignature,
            effectiveQueryState?.status,
          )
        ) {
          stickyDerivedQueryKeys.delete(queryId);
          scheduleAutomaticListQueryFetch(fetchType, payload, loadSize, {
            fields: fieldsToFetch,
          });
        }
      }

      for (const queryId of removedQueries) {
        ignoreQueriesInRefetchOnMount.delete(queryId);
      }
    })();
    return () => {
      effectState.cancelled = true;
    };
  }, [
    getDerivedPreloadPayloads,
    ignoreQueriesInRefetchOnMount,
    pendingOffScreenQueryInvalidations,
    preloadDerivedQueryItems,
    preloadQueries,
    preloadQueriesBeforePaint,
    fetchQueriesWithId,
    resolveEffectiveQuery,
    store,
    scheduleAutomaticListQueryFetch,
    partialResources,
    autoFetchSignals,
    automaticRetryState,
    itemPendingInvalidationFields,
    itemsPendingFullInvalidation,
    getHighestPendingInvalidationPriority,
    getUnresolvedPendingInvalidationFields,
    isOfflineMode,
    queryItemsHaveMissingRequestedData,
    stickyDerivedQueryKeys,
  ]);

  useEffect(() => {
    if (!derivedQueries) return;

    for (const queryConfig of queriesWithId) {
      const resolved = resolveEffectiveQuery(store.state, queryConfig);

      if (resolved?.isDerived && isOfflineMode) {
        stickyDerivedQueryKeys.add(queryConfig.key);
        continue;
      }

      if (resolved?.isDerived) continue;

      if (store.state.queries[queryConfig.key]?.status === 'success') {
        stickyDerivedQueryKeys.delete(queryConfig.key);
      }
    }
  }, [
    derivedQueries,
    isOfflineMode,
    queriesWithId,
    resolveEffectiveQuery,
    stickyDerivedQueryKeys,
    store,
  ]);

  return visibleStoreState;
}
