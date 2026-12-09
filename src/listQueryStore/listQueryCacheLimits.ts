import { Store } from 't-state';
import { LruCacheRuntime } from '../cacheLimits/lruCacheRuntime';
import type { ValidPayload, ValidStoreState } from '../utils/storeShared';
import type { ListQueryStateCleanup } from './listQueryStore';
import type { TSDFItemQuery, TSFDListQuery, TSFDListQueryState } from './types';

type LiveItemEntry<ItemPayload extends ValidPayload> = {
  itemKey: string;
  itemQuery: TSDFItemQuery<ItemPayload>;
};

/** @internal */
export function createListQueryCacheLimits<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
>(
  store: Store<TSFDListQueryState<ItemState, QueryPayload, ItemPayload>>,
  maxItems: number | undefined,
  maxQueries: number | undefined,
  itemCacheRuntime: Pick<LruCacheRuntime, 'getLastUsed'>,
  queryCacheRuntime: Pick<LruCacheRuntime, 'getLastUsed'>,
  isQueryProtectedFromEviction: (
    queryKey: string,
    query: TSFDListQuery<QueryPayload>,
  ) => boolean,
  isStandaloneItemProtectedFromEviction: (
    itemKey: string,
    itemQuery: TSDFItemQuery<ItemPayload>,
  ) => boolean,
  cleanupItemStateMetadata: (itemKey: string) => void,
  cleanupQueryStateMetadata: (queryKey: string) => void,
  deleteQueryFetchResources: (queryKeys: string[]) => void,
  deleteItemFetchResources: (
    itemsToCleanup: { itemKey: string; payload: ItemPayload }[],
  ) => void,
  onStateCleanup:
    | ((cleanup: ListQueryStateCleanup<QueryPayload, ItemPayload>) => void)
    | undefined,
) {
  let isEnforcingCacheLimits = false;

  function getReferencedItemKeysFromQueries(
    queryKeys: Iterable<string> = Object.keys(store.state.queries),
  ): Set<string> {
    const referencedItemKeys = new Set<string>();

    for (const queryKey of queryKeys) {
      const query = store.state.queries[queryKey];
      if (!query) continue;

      for (const itemKey of query.items) {
        referencedItemKeys.add(itemKey);
      }
    }

    return referencedItemKeys;
  }

  function getLiveItemEntries(): LiveItemEntry<ItemPayload>[] {
    const entries: LiveItemEntry<ItemPayload>[] = [];
    const { items, itemQueries } = store.state;

    for (const itemKey in items) {
      if (!Object.hasOwn(items, itemKey)) continue;
      const item = items[itemKey];
      if (!item) continue;
      const itemQuery = itemQueries[itemKey];
      if (!itemQuery) continue;

      entries.push({ itemKey, itemQuery });
    }

    return entries;
  }

  function deleteQueriesFromState(queryKeys: string[]): void {
    if (queryKeys.length === 0) return;
    const queryPayloads: QueryPayload[] = [];
    for (const queryKey of queryKeys) {
      const query = store.state.queries[queryKey];
      if (query) queryPayloads.push(query.payload);
    }

    isEnforcingCacheLimits = true;
    try {
      store.produceState(
        (draft) => {
          for (const queryKey of queryKeys) {
            delete draft.queries[queryKey];
          }
        },
        { action: 'evict-list-queries' },
      );
    } finally {
      isEnforcingCacheLimits = false;
    }

    deleteQueryFetchResources(queryKeys);
    for (const queryKey of queryKeys) {
      cleanupQueryStateMetadata(queryKey);
    }
    onStateCleanup?.({
      reason: 'cacheLimitEviction',
      itemKeys: [],
      itemPayloads: [],
      queryKeys,
      queryPayloads,
    });
  }

  function deleteItemsFromState(itemKeys: string[]): void {
    if (itemKeys.length === 0) return;

    const itemsToCleanup: { itemKey: string; payload: ItemPayload }[] = [];
    const itemPayloads: ItemPayload[] = [];
    for (const itemKey of itemKeys) {
      const itemQuery = store.state.itemQueries[itemKey];
      if (itemQuery) {
        itemsToCleanup.push({ itemKey, payload: itemQuery.payload });
        itemPayloads.push(itemQuery.payload);
      }
    }

    isEnforcingCacheLimits = true;
    try {
      store.produceState(
        (draft) => {
          for (const itemKey of itemKeys) {
            delete draft.items[itemKey];
            delete draft.itemQueries[itemKey];
            delete draft.itemLoadedFields[itemKey];
            delete draft.itemFieldInvalidationFields[itemKey];
          }
        },
        { action: 'evict-list-items' },
      );
    } finally {
      isEnforcingCacheLimits = false;
    }

    deleteItemFetchResources(itemsToCleanup);
    for (const itemKey of itemKeys) {
      cleanupItemStateMetadata(itemKey);
    }
    onStateCleanup?.({
      reason: 'cacheLimitEviction',
      itemKeys,
      itemPayloads,
      queryKeys: [],
      queryPayloads: [],
    });
  }

  function collectEvictableOrphanItemKeys(
    referencedItemKeys: Set<string>,
  ): string[] {
    return getLiveItemEntries()
      .filter(({ itemKey, itemQuery }) => {
        return (
          !referencedItemKeys.has(itemKey) &&
          !isStandaloneItemProtectedFromEviction(itemKey, itemQuery)
        );
      })
      .map(({ itemKey }) => itemKey);
  }

  function garbageCollectOrphanItems(): void {
    const referencedItemKeys = getReferencedItemKeysFromQueries();
    const orphanItemKeys = collectEvictableOrphanItemKeys(referencedItemKeys);

    if (orphanItemKeys.length > 0) {
      deleteItemsFromState(orphanItemKeys);
    }
  }

  function getStandaloneProtectedItemKeys(
    liveItems: LiveItemEntry<ItemPayload>[],
  ): Set<string> {
    const protectedItemKeys = new Set<string>();

    for (const { itemKey, itemQuery } of liveItems) {
      if (isStandaloneItemProtectedFromEviction(itemKey, itemQuery)) {
        protectedItemKeys.add(itemKey);
      }
    }

    return protectedItemKeys;
  }

  function buildReferencedItemCounts(
    queryEntries: [string, TSFDListQuery<QueryPayload>][],
  ): Map<string, number> {
    const referencedItemCounts = new Map<string, number>();

    for (const [, query] of queryEntries) {
      for (const itemKey of query.items) {
        referencedItemCounts.set(
          itemKey,
          (referencedItemCounts.get(itemKey) ?? 0) + 1,
        );
      }
    }

    return referencedItemCounts;
  }

  function getEvictableQueriesSortedByLastUsed(
    queryEntries: [string, TSFDListQuery<QueryPayload>][],
  ): [string, TSFDListQuery<QueryPayload>][] {
    return queryEntries
      .filter(([queryKey, query]) => {
        return !isQueryProtectedFromEviction(queryKey, query);
      })
      .sort(
        ([queryKeyA], [queryKeyB]) =>
          queryCacheRuntime.getLastUsed(queryKeyA) -
          queryCacheRuntime.getLastUsed(queryKeyB),
      );
  }

  function enforceCacheLimits(): void {
    if (
      isEnforcingCacheLimits ||
      (maxQueries === undefined && maxItems === undefined)
    ) {
      return;
    }

    store.batch(() => {
      if (maxQueries !== undefined) {
        const queryEntries = Object.entries(store.state.queries);
        if (queryEntries.length > maxQueries) {
          let remainingQueries = queryEntries.length;
          const queryKeysToEvict: string[] = [];
          for (const [queryKey] of getEvictableQueriesSortedByLastUsed(
            queryEntries,
          )) {
            if (remainingQueries <= maxQueries) break;
            remainingQueries--;
            queryKeysToEvict.push(queryKey);
          }

          if (queryKeysToEvict.length > 0) {
            deleteQueriesFromState(queryKeysToEvict);
            garbageCollectOrphanItems();
          }
        }
      }

      if (maxItems === undefined) return;

      let liveItems = getLiveItemEntries();
      let liveItemCount = liveItems.length;
      if (liveItemCount <= maxItems) return;

      const currentQueryEntries = Object.entries(store.state.queries);
      const referencedItemCounts =
        buildReferencedItemCounts(currentQueryEntries);
      const standaloneProtectedItemKeys =
        getStandaloneProtectedItemKeys(liveItems);
      const itemPressureQueryEvictions: string[] = [];

      for (const [queryKey, query] of getEvictableQueriesSortedByLastUsed(
        currentQueryEntries,
      )) {
        if (liveItemCount <= maxItems) break;

        let wouldFreeItems = false;
        for (const itemKey of query.items) {
          if (
            referencedItemCounts.get(itemKey) === 1 &&
            !standaloneProtectedItemKeys.has(itemKey)
          ) {
            wouldFreeItems = true;
            break;
          }
        }

        if (!wouldFreeItems) continue;

        for (const itemKey of query.items) {
          const nextRefCount = (referencedItemCounts.get(itemKey) ?? 0) - 1;
          if (nextRefCount > 0) {
            referencedItemCounts.set(itemKey, nextRefCount);
            continue;
          }

          referencedItemCounts.delete(itemKey);
          if (!standaloneProtectedItemKeys.has(itemKey)) {
            liveItemCount--;
          }
        }

        itemPressureQueryEvictions.push(queryKey);
      }

      if (itemPressureQueryEvictions.length > 0) {
        deleteQueriesFromState(itemPressureQueryEvictions);
        garbageCollectOrphanItems();
      }

      const referencedItemKeys = getReferencedItemKeysFromQueries();
      liveItems = getLiveItemEntries();
      liveItemCount = liveItems.length;
      if (liveItemCount <= maxItems) return;

      const standaloneCandidates: LiveItemEntry<ItemPayload>[] = [];
      for (const entry of liveItems) {
        if (
          !referencedItemKeys.has(entry.itemKey) &&
          !isStandaloneItemProtectedFromEviction(entry.itemKey, entry.itemQuery)
        ) {
          standaloneCandidates.push(entry);
        }
      }

      standaloneCandidates.sort(
        ({ itemKey: itemKeyA }, { itemKey: itemKeyB }) =>
          itemCacheRuntime.getLastUsed(itemKeyA) -
          itemCacheRuntime.getLastUsed(itemKeyB),
      );

      const standaloneItemKeysToEvict: string[] = [];
      for (const { itemKey } of standaloneCandidates) {
        if (liveItemCount <= maxItems) break;
        liveItemCount--;
        standaloneItemKeysToEvict.push(itemKey);
      }

      if (standaloneItemKeysToEvict.length > 0) {
        deleteItemsFromState(standaloneItemKeysToEvict);
      }
    });
  }

  return { enforceCacheLimits };
}
