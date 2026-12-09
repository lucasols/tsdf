import { filterAndMap, sortBy } from '@ls-stack/utils/arrayUtils';
import { __LEGIT_ANY__, __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { evtmitter } from 'evtmitter';
import { klona } from 'klona/json';
import { Result, type Result as ResultType } from 't-result';
import { Store } from 't-state';
import type { TestOfflineTimelineEvent } from '../internal/testTimelineTypes';
import { GET_ALL } from '../invalidationUtils';
import {
  createDirectMutationContext,
  type OfflineMutationResult,
  runHybridOfflineMutation,
  type OfflineAwareMutationController,
} from '../persistentStorage/offline/mutationRuntime';
import type {
  OfflineMutationInput,
  OfflineOperationDirectMutationContext,
  OfflineOperationName,
} from '../persistentStorage/offline/types';
import type {
  OfflineDirectMutationContext,
  OfflineMutationUploadsInput,
} from '../persistentStorage/offlineUploadTypes';
import type { ListQueryOfflineOperationsConfig } from '../persistentStorage/types';
import { FetchType, getAutoIncrementId } from '../requestScheduler';
import { type SnapshotConsistency } from '../utils/browserTabsSync';
import { createOptimisticMutationTracker } from '../utils/optimisticMutationTracker';
import { revertOptimisticChange } from '../utils/optimisticRollback';
import {
  cancelPendingDebouncedMutation,
  performMutationWithLifecycle,
  type BlockWindowCloseHandler,
  type MutationDebounceKey,
  type PendingDebouncedMutation,
} from '../utils/performMutation';
import {
  fetchTypePriority,
  higherFetchType,
  mutationSkipped,
  type MutationSkipped,
  type StoreError,
  type StoreMutationErrorOptions,
  StoreMutationError,
  toStoreMutationError,
  unwrapTSDFResult,
  type MaybeTSDFResult,
  type UnwrapTSDFResult,
  type ValidPayload,
  type ValidStoreState,
} from '../utils/storeShared';
import { type FilterItemFn, type FilterQueryFn } from './createFetchApi';
import {
  type OnListQueryInvalidate,
  type OnListQueryItemInvalidate,
  type OptimisticListUpdate,
  type ItemLoadedFields,
  type ListQueryAddItemToQueries,
  type PartialResourcesConfig,
  type TSDFItemQuery,
  type TSFDListQuery,
  type TSFDListQueryState,
} from './types';

type InvalidateQueryEvent = { priority: FetchType; queryKey: string };
type InvalidateItemEvent = {
  priority: FetchType;
  itemKey: string;
  invalidateFields?: string[];
};

type SchedulerWithMutation = { startMutation: (key: string) => () => boolean };

type ItemSchedulerWithMutation<ItemPayload extends ValidPayload> =
  SchedulerWithMutation & {
    scheduleFetch: (
      key: string,
      fetchType: FetchType,
      payload: { payload: ItemPayload; fields?: string[] },
    ) => unknown;
    hasPendingRequest: (key: string) => boolean;
  };

type CreateMutationApiOptions<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  > = null,
> = {
  store: Store<TSFDListQueryState<ItemState, QueryPayload, ItemPayload>>;
  fetchItemFn?: (
    payload: ItemPayload,
    options: { signal: AbortSignal; fields?: string[] },
  ) => Promise<MaybeTSDFResult<ItemState>>;
  partialResources?: PartialResourcesConfig<ItemState>;
  optimisticListUpdates?: OptimisticListUpdate<
    ItemState,
    QueryPayload,
    ItemPayload
  >[];
  onInvalidateQuery?: OnListQueryInvalidate<QueryPayload>;
  onInvalidateItem?: OnListQueryItemInvalidate<ItemState, ItemPayload>;
  onMutationError?: (
    error: unknown,
    options: StoreMutationErrorOptions,
  ) => void;
  errorNormalizer: (exception: Error) => StoreError;
  getItemKey: (params: ItemPayload) => string;
  getQueriesKeyArray: (
    payloads: QueryPayload | QueryPayload[] | FilterQueryFn<QueryPayload>,
  ) => { key: string; payload: QueryPayload }[];
  getQueriesRelatedToItem: (
    itemPayload: ItemPayload,
  ) => { key: string; query: { items: string[] } }[];
  getItemsKeyArray: (
    itemsPayload:
      | ItemPayload
      | ItemPayload[]
      | FilterItemFn<ItemState, ItemPayload>,
  ) => { itemKey: string; payload: ItemPayload }[];
  getOrCreateItemScheduler: (
    itemKey: string,
    payload: ItemPayload,
  ) => ItemSchedulerWithMutation<ItemPayload>;
  getOrCreateQueryScheduler: (queryKey: string) => SchedulerWithMutation;
  deleteItemFetchResources: (
    items: { itemKey: string; payload: ItemPayload }[],
  ) => void;
  emitInvalidateQuery: (event: InvalidateQueryEvent) => void;
  emitInvalidateItem: (event: InvalidateItemEvent) => void;
  blockWindowClose: BlockWindowCloseHandler | null;
  offlineController?: OfflineAwareMutationController<
    Exclude<TOfflineOperations, null>
  > | null;
  runWithBroadcastConsistency: <T>(
    consistency: SnapshotConsistency,
    callback: () => T,
  ) => T;
  publishQuerySnapshot: (
    queryKey: string,
    consistency?: SnapshotConsistency,
  ) => void;
  publishItemSnapshot: (
    itemKey: string,
    consistency?: SnapshotConsistency,
  ) => void;
  onOfflineTimelineEvent?: (event: TestOfflineTimelineEvent) => void;
};

type ListQueryStoreStoreEvents<ItemPayload extends ValidPayload> = {
  /** Emitted when a mutation begins executing */
  mutationStart: { mutationId: number; items: ItemPayload[] };
  /** Emitted when a mutation completes, fails, or is skipped */
  mutationEnd: {
    mutationId: number;
    items: ItemPayload[];
    status: 'success' | 'error' | 'skipped';
  };
  /**
   * Emitted when an offline temp item is reconciled to its final payload, in
   * every tab of the session, not only the one that sent the creation.
   */
  tempEntityReconciled: { tempId: ItemPayload; finalPayload: ItemPayload };
};

/**
 * A per-field invalidation that arrived for a field with no displayable
 * cached value. It is deliberately not recorded as stale (the field must stay
 * "genuinely missing" so its first load runs immediately instead of being
 * throttled), but a fetch already in flight at `invalidatedAt` will commit a
 * response produced before the invalidation — fetch-settle re-announces the
 * invalidation when such a fetch ends up loading the field.
 *
 * @internal
 */
export type DroppedFieldInvalidation = {
  invalidatedAt: number;
  priority: FetchType;
};

/** @internal */
export function createMutationApi<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  > = null,
>(
  store: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['store'],
  fetchItemFn: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['fetchItemFn'],
  partialResources: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['partialResources'],
  optimisticListUpdates: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['optimisticListUpdates'],
  onInvalidateQuery: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['onInvalidateQuery'],
  onInvalidateItem: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['onInvalidateItem'],
  onMutationError: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['onMutationError'],
  errorNormalizer: (exception: Error) => StoreError,
  getItemKey: (params: ItemPayload) => string,
  getQueriesKeyArray: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['getQueriesKeyArray'],
  getQueriesRelatedToItem: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['getQueriesRelatedToItem'],
  getItemsKeyArray: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['getItemsKeyArray'],
  getOrCreateItemScheduler: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['getOrCreateItemScheduler'],
  getOrCreateQueryScheduler: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['getOrCreateQueryScheduler'],
  deleteItemFetchResources: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['deleteItemFetchResources'],
  emitInvalidateQuery: (event: InvalidateQueryEvent) => void,
  emitInvalidateItem: (event: InvalidateItemEvent) => void,
  blockWindowClose: BlockWindowCloseHandler | null,
  offlineController: CreateMutationApiOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >['offlineController'],
  runWithBroadcastConsistency: <T>(
    consistency: SnapshotConsistency,
    callback: () => T,
  ) => T,
  publishQuerySnapshot: (
    queryKey: string,
    consistency?: SnapshotConsistency,
  ) => void,
  publishItemSnapshot: (
    itemKey: string,
    consistency?: SnapshotConsistency,
  ) => void,
  onOfflineTimelineEvent:
    | ((event: TestOfflineTimelineEvent) => void)
    | undefined,
  itemPendingInvalidationFields: Map<string, Map<string, FetchType | null>>,
  itemsPendingFullInvalidation: Map<string, FetchType>,
  itemDroppedFieldInvalidations: Map<
    string,
    Map<string, DroppedFieldInvalidation>
  >,
  itemMutationCountsWithoutScheduler: Map<string, number>,
  onItemMutationsEnd: () => void,
  /** Offline creations not sent yet: local-only items that cannot be refetched. */
  unsentCreationItemKeys: ReadonlySet<string>,
  /**
   * Whether queries that are not in memory may have a copy in persistent
   * storage, which optimistic list updates must not replace.
   */
  hasPersistentStorage: boolean,
  /**
   * Captures again the offline overlays of items with queued work after a
   * local optimistic change, so hooks show the change before it is queued.
   */
  recaptureOfflineOverlays: (itemKeys: Iterable<string>) => void,
  /** Items whose data was restored from persistent storage, if persisted. */
  restoredItemKeys: Set<string> | undefined,
  getExistingItemScheduler?: (
    itemKey: string,
    payload?: ItemPayload,
  ) =>
    | ReturnType<
        CreateMutationApiOptions<
          ItemState,
          QueryPayload,
          ItemPayload,
          TOfflineOperations
        >['getOrCreateItemScheduler']
      >
    | undefined,
) {
  type FilterQuery = FilterQueryFn<QueryPayload>;
  type FilterItem = FilterItemFn<ItemState, ItemPayload>;
  type MutationPayload = ItemPayload | ItemPayload[] | FilterItem | null;
  type MutationPayloadToUse = ItemPayload | ItemPayload[] | FilterItem;
  type InvalidateQueryAndItemsArgs =
    | {
        all: true;
        type?: FetchType;
        fields?: string[];
        itemPayload?: never;
        queryPayload?: never;
      }
    | {
        all?: never;
        itemPayload: ItemPayload | ItemPayload[] | FilterItem | false;
        queryPayload: QueryPayload | QueryPayload[] | FilterQuery | false;
        type?: FetchType;
        fields?: string[];
      };
  type ItemRollbackState = {
    item: ItemState | null | undefined;
    itemQuery: TSDFItemQuery<ItemPayload> | null | undefined;
    loadedFields: ItemLoadedFields | undefined;
    invalidationFields: string[] | undefined;
  };
  type ItemInvalidationTracking = {
    pendingInvalidationFields: Map<string, FetchType | null> | undefined;
    pendingFullInvalidation: FetchType | undefined;
    droppedFieldInvalidations:
      | Map<string, DroppedFieldInvalidation>
      | undefined;
    invalidationWasTriggered: boolean;
    restoredFromStorage: boolean;
  };
  type ListQueryItemRollback = {
    itemKey: string;
    payload: ItemPayload;
    before: ItemRollbackState;
    trackingBefore: ItemInvalidationTracking;
    after: ItemRollbackState;
    hadPendingFetch: boolean;
  };
  type MutationQueryRollbackSnapshot = {
    queryKey: string;
    before: TSFDListQuery<QueryPayload> | undefined;
    invalidationWasTriggered: boolean;
  };
  type ListQueryQueryRollback = MutationQueryRollbackSnapshot & {
    after: TSFDListQuery<QueryPayload> | undefined;
  };
  type ListQueryMutationRollback = {
    items: ListQueryItemRollback[];
    queries: ListQueryQueryRollback[];
    mutationId: number;
    /** List revalidations deferred until the mutation succeeds */
    deferredQueryInvalidations: Map<string, QueryPayload>;
  };
  type OptimisticMutationQueryContext = {
    dynamicQueryMutationEnders: Array<() => boolean>;
    lockedQueryKeys: Set<string>;
    queryRollbackSnapshots: Map<string, MutationQueryRollbackSnapshot>;
  };

  const storeEvents = evtmitter<ListQueryStoreStoreEvents<ItemPayload>>();
  // Stack of Maps that collect query invalidations triggered by optimistic list
  // updates. During an optimistic mutation, applyOptimisticListUpdates is called
  // indirectly via user callbacks (updateItemState/addItemToState), so we cannot
  // thread a collector parameter without changing the public API. Instead, the
  // mutation pushes a Map onto this stack before calling the optimistic update
  // callback and pops it in a finally block; applyOptimisticListUpdates reads
  // the top of the stack to defer invalidations until the mutation succeeds.
  const deferredOptimisticQueryInvalidationsStack: Map<string, QueryPayload>[] =
    [];
  const optimisticMutationQueryContextStack: OptimisticMutationQueryContext[] =
    [];

  function resolveAffectedItems(payload: MutationPayloadToUse): ItemPayload[] {
    if (Array.isArray(payload)) return payload;
    if (typeof payload === 'function') {
      return getItemsKeyArray(payload).map((item) => item.payload);
    }
    return [payload];
  }

  const pendingDebounces = new Map<
    string,
    PendingDebouncedMutation<ListQueryMutationRollback>
  >();
  const optimisticMutations = createOptimisticMutationTracker();

  function getItemRollbackState(itemKey: string): ItemRollbackState {
    return {
      item: store.state.items[itemKey],
      itemQuery: store.state.itemQueries[itemKey],
      loadedFields: store.state.itemLoadedFields[itemKey],
      invalidationFields: store.state.itemFieldInvalidationFields[itemKey],
    };
  }

  function getItemInvalidationTracking(
    itemKey: string,
  ): ItemInvalidationTracking {
    const pendingInvalidationFields =
      itemPendingInvalidationFields.get(itemKey);
    const droppedFieldInvalidations =
      itemDroppedFieldInvalidations.get(itemKey);
    return {
      pendingInvalidationFields:
        pendingInvalidationFields && new Map(pendingInvalidationFields),
      pendingFullInvalidation: itemsPendingFullInvalidation.get(itemKey),
      droppedFieldInvalidations:
        droppedFieldInvalidations && new Map(droppedFieldInvalidations),
      invalidationWasTriggered: itemInvalidationWasTriggered.has(itemKey),
      restoredFromStorage: !!restoredItemKeys?.has(itemKey),
    };
  }

  function revertOptimisticMutations(
    rollbacks: ListQueryMutationRollback[],
    mutationId: number,
  ): void {
    // `tracking` is the invalidation tracking to restore, if any
    const revertedItems = new Map<
      string,
      {
        payload: ItemPayload;
        state: ItemRollbackState;
        tracking: ItemInvalidationTracking | undefined;
        hadPendingFetch: boolean;
      }
    >();
    const revertedQueries = new Map<
      string,
      {
        query: TSFDListQuery<QueryPayload> | undefined;
        invalidationWasTriggered: boolean | undefined;
      }
    >();
    const changedItems = new Map<string, ItemPayload>();
    // Items whose data, not only metadata, is kept until the revalidation
    const keptDataItemKeys = new Set<string>();
    const changedQueryKeys = new Set<string>();
    // The oldest reverted mutation of each item, older than this one when
    // reverting superseded debounced calls
    const oldestMutationIds = new Map<string, number>();

    // Newest first, so each update is reverted on top of the state it
    // produced. Data changed again since is kept and revalidated.
    for (let i = rollbacks.length - 1; i >= 0; i--) {
      const rollback = rollbacks[i];
      if (!rollback) continue;

      for (const {
        itemKey,
        payload,
        before,
        after,
        trackingBefore,
        hadPendingFetch,
      } of rollback.items) {
        oldestMutationIds.set(itemKey, rollback.mutationId);
        const reverted = revertedItems.get(itemKey);
        const current = reverted?.state ?? getItemRollbackState(itemKey);
        const { value, changed } = revertOptimisticChange(
          current,
          before,
          after,
        );
        // A failed create (or recreation of a deleted item) is reverted with
        // all its metadata, even if the metadata changed since, e.g. by an
        // invalidation. If newer data is kept instead, its metadata is kept
        // too, so the item stays readable and can be revalidated.
        const isCreate = !before.item && !!after.item;
        const createReverted = isCreate && value.item === before.item;
        // Invalidations change the item metadata, so its tracking is only
        // restored if no invalidation happened since the update
        const metadataUnchanged =
          current.itemQuery === after.itemQuery &&
          current.loadedFields === after.loadedFields &&
          current.invalidationFields === after.invalidationFields;

        revertedItems.set(itemKey, {
          payload,
          state: createReverted ? before : isCreate ? current : value,
          tracking:
            createReverted || (!isCreate && metadataUnchanged)
              ? trackingBefore
              : reverted?.tracking,
          hadPendingFetch: hadPendingFetch || !!reverted?.hadPendingFetch,
        });
        if (changed && !createReverted) changedItems.set(itemKey, payload);
        if (current.item !== after.item && before.item !== after.item) {
          keptDataItemKeys.add(itemKey);
        }
      }

      for (const queryRollback of rollback.queries) {
        const { queryKey } = queryRollback;
        const reverted = revertedQueries.get(queryKey);
        const current = reverted
          ? reverted.query
          : store.state.queries[queryKey];
        const { value, changed } = revertOptimisticChange(
          current,
          queryRollback.before,
          queryRollback.after,
        );

        revertedQueries.set(queryKey, {
          query: value,
          invalidationWasTriggered:
            current?.refetchOnMount === queryRollback.after?.refetchOnMount
              ? queryRollback.invalidationWasTriggered
              : reverted?.invalidationWasTriggered,
        });
        if (changed) changedQueryKeys.add(queryKey);
      }
    }

    // Skip entries the rollback leaves as they are. `removedItemKeys` are the
    // items that end up removed, which the kept lists can't list.
    const removedItemKeys = new Set<string>();
    for (const [itemKey, { payload, state }] of revertedItems) {
      const current = getItemRollbackState(itemKey);
      if (
        state.item === current.item &&
        state.itemQuery === current.itemQuery &&
        state.loadedFields === current.loadedFields &&
        state.invalidationFields === current.invalidationFields
      ) {
        revertedItems.delete(itemKey);
        continue;
      }

      // A newer optimistic update may have left the item as it was, e.g.
      // saving the same value, so a revert can contradict a newer mutation
      // that succeeded
      if (
        state.item !== current.item &&
        optimisticMutations.hasNewer(
          itemKey,
          oldestMutationIds.get(itemKey) ?? mutationId,
          mutationId,
        )
      ) {
        changedItems.set(itemKey, payload);
        keptDataItemKeys.add(itemKey);

        // A removed item can't be revalidated, so it's kept until then
        if (!state.item && current.item) {
          revertedItems.delete(itemKey);
          continue;
        }
      }

      if (!state.item && current.item) removedItemKeys.add(itemKey);
    }
    for (const [queryKey, reverted] of revertedQueries) {
      const { query } = reverted;
      // A query can't list the items the rollback removes
      if (
        query &&
        query.items.some((itemKey) => removedItemKeys.has(itemKey))
      ) {
        reverted.query = {
          ...query,
          items: query.items.filter((itemKey) => !removedItemKeys.has(itemKey)),
        };
      } else if (query === store.state.queries[queryKey]) {
        revertedQueries.delete(queryKey);
      }
    }

    // List hooks don't refetch on item invalidations, so the queries showing
    // kept item data, before or after the rollback, are revalidated too
    function addQueriesShowingKeptData() {
      for (const [queryKey, query] of Object.entries(store.state.queries)) {
        if (query.items.some((itemKey) => keptDataItemKeys.has(itemKey))) {
          changedQueryKeys.add(queryKey);
        }
      }
    }
    if (keptDataItemKeys.size > 0) addQueriesShowingKeptData();

    // Deleting an item drops its pending fetch work (an in-flight or delayed
    // refetch), so restoring it must resume that work, even when no hook is
    // mounted to react to an invalidation. With partial resources the fetched
    // fields are only known once some were loaded; otherwise the item is
    // invalidated so its hooks refetch their fields.
    const interruptedFetches: {
      itemKey: string;
      payload: ItemPayload;
      fields: string[] | undefined;
    }[] = [];
    const interruptedFetchPayloadsToInvalidate: ItemPayload[] = [];

    for (const [itemKey, { state, hadPendingFetch }] of revertedItems) {
      const { itemQuery, loadedFields } = state;
      if (itemQuery && hadPendingFetch && !store.state.itemQueries[itemKey]) {
        if (partialResources && !loadedFields) {
          interruptedFetchPayloadsToInvalidate.push(itemQuery.payload);
        } else {
          interruptedFetches.push({
            itemKey,
            payload: itemQuery.payload,
            fields:
              loadedFields === '*' || !partialResources
                ? undefined
                : loadedFields,
          });
        }
      }
    }

    if (revertedItems.size > 0 || revertedQueries.size > 0) {
      runWithBroadcastConsistency('confirmed', () => {
        store.produceState(
          (draftState) => {
            for (const [itemKey, { state }] of revertedItems) {
              if (state.item === undefined) {
                delete draftState.items[itemKey];
              } else {
                draftState.items[itemKey] = state.item;
              }

              if (state.itemQuery === undefined) {
                delete draftState.itemQueries[itemKey];
              } else {
                draftState.itemQueries[itemKey] = state.itemQuery;
              }

              if (state.loadedFields === undefined) {
                delete draftState.itemLoadedFields[itemKey];
              } else {
                draftState.itemLoadedFields[itemKey] = state.loadedFields;
              }

              if (state.invalidationFields === undefined) {
                delete draftState.itemFieldInvalidationFields[itemKey];
              } else {
                draftState.itemFieldInvalidationFields[itemKey] =
                  state.invalidationFields;
              }
            }

            for (const [queryKey, { query }] of revertedQueries) {
              if (query === undefined) {
                delete draftState.queries[queryKey];
              } else {
                draftState.queries[queryKey] = query;
              }
            }
          },
          { action: 'rollback-mutation-error' },
        );

        for (const [itemKey, { tracking }] of revertedItems) {
          if (tracking) {
            if (tracking.pendingInvalidationFields === undefined) {
              itemPendingInvalidationFields.delete(itemKey);
            } else {
              itemPendingInvalidationFields.set(
                itemKey,
                tracking.pendingInvalidationFields,
              );
            }

            if (tracking.pendingFullInvalidation === undefined) {
              itemsPendingFullInvalidation.delete(itemKey);
            } else {
              itemsPendingFullInvalidation.set(
                itemKey,
                tracking.pendingFullInvalidation,
              );
            }

            // Dropped field invalidations record invalidations that happened,
            // so the ones the update cleared are merged back into the newer ones
            if (tracking.droppedFieldInvalidations) {
              const dropped = itemDroppedFieldInvalidations.get(itemKey);
              if (dropped) {
                for (const [
                  field,
                  record,
                ] of tracking.droppedFieldInvalidations) {
                  if (!dropped.has(field)) dropped.set(field, record);
                }
              } else {
                itemDroppedFieldInvalidations.set(
                  itemKey,
                  tracking.droppedFieldInvalidations,
                );
              }
            }

            if (tracking.invalidationWasTriggered) {
              itemInvalidationWasTriggered.add(itemKey);
            } else {
              itemInvalidationWasTriggered.delete(itemKey);
            }

            // Deleting an item drops its restored from storage mark, which the
            // restored data brings back. Only a fetch clears it otherwise, and
            // that changes the item metadata, so the tracking isn't restored.
            if (tracking.restoredFromStorage) restoredItemKeys?.add(itemKey);
          }

          // Newer data kept until the revalidation, or still carrying another
          // in-flight optimistic update, isn't confirmed by the server, so
          // other tabs must not treat it as such
          publishItemSnapshot(
            itemKey,
            keptDataItemKeys.has(itemKey) ||
              optimisticMutations.hasOtherInFlight(itemKey, mutationId)
              ? 'optimistic'
              : 'confirmed',
          );
        }

        for (const [
          queryKey,
          { query, invalidationWasTriggered },
        ] of revertedQueries) {
          if (invalidationWasTriggered === true) {
            queryInvalidationWasTriggered.add(queryKey);
          } else if (invalidationWasTriggered === false) {
            queryInvalidationWasTriggered.delete(queryKey);
          }

          // A query snapshot carries its items, so it isn't confirmed while
          // one of them has kept data or another optimistic mutation in flight
          publishQuerySnapshot(
            queryKey,
            changedQueryKeys.has(queryKey) ||
              query?.items.some(
                (itemKey) =>
                  keptDataItemKeys.has(itemKey) ||
                  optimisticMutations.hasOtherInFlight(itemKey, mutationId),
              )
              ? 'optimistic'
              : 'confirmed',
          );
        }
      });

      recaptureOfflineOverlays(revertedItems.keys());
    }

    if (keptDataItemKeys.size > 0) addQueriesShowingKeptData();

    const changedQueries: QueryPayload[] = [];
    for (const queryKey of changedQueryKeys) {
      const query = store.state.queries[queryKey];
      if (query) changedQueries.push(query.payload);
    }

    for (const { itemKey, payload, fields } of interruptedFetches) {
      getOrCreateItemScheduler(itemKey, payload).scheduleFetch(
        itemKey,
        'highPriority',
        { payload, fields },
      );
    }

    if (interruptedFetchPayloadsToInvalidate.length > 0) {
      invalidateItem(interruptedFetchPayloadsToInvalidate);
    }

    if (changedItems.size > 0 || changedQueries.length > 0) {
      invalidateQueryAndItems({
        itemPayload: changedItems.size > 0 ? [...changedItems.values()] : false,
        queryPayload: changedQueries.length > 0 ? changedQueries : false,
      });
    }
  }

  function getCurrentOptimisticMutationQueryContext():
    | OptimisticMutationQueryContext
    | undefined {
    return optimisticMutationQueryContextStack[
      optimisticMutationQueryContextStack.length - 1
    ];
  }

  function captureAndLockOptimisticMutationQuery(queryKey: string): void {
    const context = getCurrentOptimisticMutationQueryContext();

    if (!context) return;

    if (!context.queryRollbackSnapshots.has(queryKey)) {
      context.queryRollbackSnapshots.set(queryKey, {
        queryKey,
        before: store.state.queries[queryKey],
        invalidationWasTriggered: queryInvalidationWasTriggered.has(queryKey),
      });
    }

    lockOptimisticMutationQuery(context, queryKey);
  }

  /**
   * Makes the fetches of the query wait for the mutation to settle, so they
   * can't return data that predates it.
   */
  function lockOptimisticMutationQuery(
    context: OptimisticMutationQueryContext,
    queryKey: string,
  ): void {
    if (context.lockedQueryKeys.has(queryKey)) return;

    context.lockedQueryKeys.add(queryKey);
    context.dynamicQueryMutationEnders.push(
      getOrCreateQueryScheduler(queryKey).startMutation(queryKey),
    );
  }

  const queryInvalidationWasTriggered = new Set<string>();
  const itemInvalidationWasTriggered = new Set<string>();

  /**
   * The staleness baseline for invalidations: a field is invalidatable
   * exactly when it is displayable, and hooks display the UNION of the
   * tracked `itemLoadedFields` metadata and whatever `inferFields` currently
   * vouches for (e.g. fields a mutation wrote beyond the tracked metadata).
   * Collapses to '*' when either side is '*' — the displayable set is then
   * not enumerable.
   */
  function getInvalidationBaselineFields(
    itemKey: string,
  ): ItemLoadedFields | undefined {
    const trackedLoadedFields = store.state.itemLoadedFields[itemKey];
    if (trackedLoadedFields === '*') return '*';

    if (!partialResources) return trackedLoadedFields;

    const itemState = store.state.items[itemKey];
    if (!itemState) return trackedLoadedFields;

    const inferredFields = partialResources.inferFields(itemState);
    if (inferredFields === '*') return '*';

    if (!trackedLoadedFields || trackedLoadedFields.length === 0) {
      return inferredFields;
    }

    return Array.from(new Set([...trackedLoadedFields, ...inferredFields]));
  }

  function invalidateQueryAndItems(args: InvalidateQueryAndItemsArgs) {
    const itemPayload: ItemPayload | ItemPayload[] | FilterItem | false =
      args.all ? GET_ALL : args.itemPayload;
    const queryPayload: QueryPayload | QueryPayload[] | FilterQuery | false =
      args.all ? GET_ALL : args.queryPayload;
    const priority = args.type ?? 'highPriority';
    const invalidateFields = args.fields;
    const queriesKey = queryPayload ? getQueriesKeyArray(queryPayload) : [];

    const queriesToInvalidate: { key: string; payload: QueryPayload }[] = [];
    const seenQueryKeys = new Set<string>();
    const newInvalidationPriority = fetchTypePriority[priority];

    for (const { key, payload } of queriesKey) {
      if (seenQueryKeys.has(key)) continue;
      const queryState = store.state.queries[key];

      if (!queryState) continue;

      const currentInvalidationPriority = queryState.refetchOnMount
        ? fetchTypePriority[queryState.refetchOnMount]
        : -1;

      if (currentInvalidationPriority >= newInvalidationPriority) continue;

      seenQueryKeys.add(key);
      captureAndLockOptimisticMutationQuery(key);
      queriesToInvalidate.push({ key, payload });
    }

    if (queriesToInvalidate.length > 0) {
      store.produceState(
        (draft) => {
          for (const { key } of queriesToInvalidate) {
            const query = draft.queries[key];
            if (!query) continue;

            query.refetchOnMount = priority;
          }
        },
        { action: 'invalidate-query' },
      );

      for (const { key, payload } of queriesToInvalidate) {
        queryInvalidationWasTriggered.delete(key);
        emitInvalidateQuery({ priority, queryKey: key });

        onInvalidateQuery?.(payload, priority);
      }
    }

    if (itemPayload) {
      if (partialResources && invalidateFields) {
        // Per-field invalidation: remove specified fields from itemLoadedFields
        const itemsKey = getItemsKeyArray(itemPayload);
        // Only fields with a displayable cached value can go stale (see
        // getInvalidationBaselineFields). A never-loaded field must not be
        // recorded — it stays classified as genuinely missing so its first
        // load runs immediately instead of waiting out a throttle.
        const staleInvalidateFieldsByItemKey = new Map<string, string[]>();
        const invalidatedAt = Date.now();

        for (const { itemKey } of itemsKey) {
          if (unsentCreationItemKeys.has(itemKey)) continue;

          const effectiveLoadedFields = getInvalidationBaselineFields(itemKey);

          let staleInvalidateFields: string[];
          if (effectiveLoadedFields === '*') {
            staleInvalidateFields = invalidateFields;
          } else if (
            !effectiveLoadedFields ||
            effectiveLoadedFields.length === 0
          ) {
            staleInvalidateFields = [];
          } else if (effectiveLoadedFields.length > 6) {
            const loadedSet = new Set(effectiveLoadedFields);
            staleInvalidateFields = invalidateFields.filter((field) =>
              loadedSet.has(field),
            );
          } else {
            staleInvalidateFields = invalidateFields.filter((field) =>
              effectiveLoadedFields.includes(field),
            );
          }

          // Fields dropped from the stale record (never loaded) would be lost
          // to a fetch already in flight — its response predates this
          // invalidation but will still commit the field as fresh. Remember
          // when each dropped invalidation arrived so fetch-settle can
          // re-announce it when such a fetch loads the field.
          if (staleInvalidateFields.length < invalidateFields.length) {
            let droppedForItem = itemDroppedFieldInvalidations.get(itemKey);
            const staleSet =
              staleInvalidateFields.length > 6
                ? new Set(staleInvalidateFields)
                : undefined;
            for (const field of invalidateFields) {
              if (
                staleSet
                  ? staleSet.has(field)
                  : staleInvalidateFields.includes(field)
              ) {
                continue;
              }

              if (!droppedForItem) {
                droppedForItem = new Map();
                itemDroppedFieldInvalidations.set(itemKey, droppedForItem);
              }
              const existingDropped = droppedForItem.get(field);
              droppedForItem.set(field, {
                invalidatedAt,
                priority: higherFetchType(existingDropped?.priority, priority),
              });
            }
          }

          if (staleInvalidateFields.length === 0) continue;

          staleInvalidateFieldsByItemKey.set(itemKey, staleInvalidateFields);
        }

        // Keep map-based tracking in sync before the state update so selectors
        // that read these maps see the same invalidation transaction. Each
        // field keeps the highest priority it has been invalidated with since
        // it was last reloaded.
        for (const [
          itemKey,
          staleInvalidateFields,
        ] of staleInvalidateFieldsByItemKey) {
          let pendingFields = itemPendingInvalidationFields.get(itemKey);
          if (!pendingFields) {
            pendingFields = new Map();
            itemPendingInvalidationFields.set(itemKey, pendingFields);
          }

          const fullInvalidationPriority =
            itemsPendingFullInvalidation.get(itemKey);
          const loadedFields = store.state.itemLoadedFields[itemKey];

          for (const field of staleInvalidateFields) {
            const existingPriority = pendingFields.get(field);
            // `null` entries keep their stronger unknown-priority (immediate
            // refetch) semantics — a known lower priority must not downgrade
            // them.
            if (existingPriority === null) continue;
            let fieldPriority = higherFetchType(existingPriority, priority);
            // A field not reloaded since an unresolved full invalidation is
            // still owed at the marker's priority — absorb it into the field
            // entry, which supersedes the marker for this field from now on.
            if (
              fullInvalidationPriority !== undefined &&
              loadedFields !== '*' &&
              !(loadedFields?.includes(field) ?? false)
            ) {
              fieldPriority = higherFetchType(
                fullInvalidationPriority,
                fieldPriority,
              );
            }
            pendingFields.set(field, fieldPriority);
          }
        }

        store.produceState(
          (draft) => {
            for (const [
              itemKey,
              staleInvalidateFields,
            ] of staleInvalidateFieldsByItemKey) {
              const loadedFields = draft.itemLoadedFields[itemKey];
              if (!loadedFields) continue;

              if (loadedFields !== '*') {
                draft.itemLoadedFields[itemKey] = loadedFields.filter(
                  (f) => !staleInvalidateFields.includes(f),
                );
              }
              const existingInvalidationFields =
                draft.itemFieldInvalidationFields[itemKey] ?? [];
              draft.itemFieldInvalidationFields[itemKey] = Array.from(
                new Set([
                  ...existingInvalidationFields,
                  ...staleInvalidateFields,
                ]),
              ).sort();
            }
          },
          { action: 'invalidate-item-fields' },
        );

        // Emit invalidation events so hooks can refetch their stale fields.
        // Items where no invalidated field was loaded have nothing stale to
        // re-announce; hooks requesting such fields already treat them as
        // missing and fetch immediately on their own.
        // The event carries the INCOMING priority only: fields owed to
        // earlier invalidations keep their own tracked per-field priorities,
        // and merging them into the event would escalate unrelated
        // lower-priority refetches (e.g. break the realtime throttle).
        for (const [
          itemKey,
          staleInvalidateFields,
        ] of staleInvalidateFieldsByItemKey) {
          itemInvalidationWasTriggered.delete(itemKey);
          emitInvalidateItem({
            priority,
            itemKey,
            invalidateFields: staleInvalidateFields,
          });
        }
      } else {
        invalidateItem(itemPayload, priority);
      }
    }
  }

  function invalidateItem(
    itemId: ItemPayload | ItemPayload[] | FilterItem,
    priority: FetchType = 'highPriority',
  ) {
    if (!fetchItemFn) return;

    const itemsKey = getItemsKeyArray(itemId);
    // Applied in one state update after the loop: a predicate matching a
    // whole list would otherwise notify every subscriber once per item.
    const invalidatedItems: { itemKey: string; payload: ItemPayload }[] = [];
    const invalidatedItemKeys = new Set<string>();

    for (const { itemKey, payload } of itemsKey) {
      const item = store.state.itemQueries[itemKey];

      if (!item) continue;
      if (unsentCreationItemKeys.has(itemKey)) continue;
      if (invalidatedItemKeys.has(itemKey)) continue;

      const effectiveLoadedFields = getInvalidationBaselineFields(itemKey);

      const itemWasFullyLoaded =
        partialResources && effectiveLoadedFields === '*';
      const existingPendingFields = itemPendingInvalidationFields.get(itemKey);
      const trackedInvalidationFields =
        partialResources && !itemWasFullyLoaded
          ? Array.from(
              new Set([
                ...(effectiveLoadedFields === '*'
                  ? []
                  : (effectiveLoadedFields ?? [])),
                ...(existingPendingFields?.keys() ?? []),
              ]),
            ).sort()
          : [];
      const currentInvalidationPriority = item.refetchOnMount
        ? fetchTypePriority[item.refetchOnMount]
        : -1;

      if (currentInvalidationPriority >= fetchTypePriority[priority]) continue;

      // Update the invalidation tracking maps before the state change so
      // subscribers notified by it see the same invalidation transaction.
      // This invalidation itself only propagates at the INCOMING priority;
      // fields owed to earlier invalidations keep their own tracked
      // priorities instead of escalating the whole item (which would e.g.
      // break the realtime throttle for every later realtime invalidation).
      if (itemWasFullyLoaded) {
        // No enumerable field list for a '*' item — record the durable
        // full-invalidation marker so catch-up hooks refetch their own fields
        // instead of trusting the stale snapshot. The marker keeps only the
        // highest priority IT was invalidated with; existing per-field
        // entries stay and supersede the marker for their fields, so a
        // leftover obligation on an undisplayed field cannot escalate the
        // whole item. Each entry is escalated to at least the incoming
        // priority (the full invalidation owes every field that much), while
        // `null` entries keep their stronger unknown-priority (immediate
        // refetch) semantics.
        itemsPendingFullInvalidation.set(
          itemKey,
          higherFetchType(itemsPendingFullInvalidation.get(itemKey), priority),
        );
        if (existingPendingFields) {
          for (const [field, fieldPriority] of existingPendingFields) {
            if (fieldPriority !== null) {
              existingPendingFields.set(
                field,
                higherFetchType(fieldPriority, priority),
              );
            }
          }
        }
        // The baseline can be '*' via `inferFields` vouching while the
        // tracked `itemLoadedFields` is still an enumerable array (e.g. a
        // narrow refetch after an earlier full invalidation). Those tracked
        // fields were reloaded since any surviving marker, so the marker no
        // longer owes them — record them as per-field entries at the
        // incoming priority (superseding the marker) BEFORE the state update
        // clears the loaded metadata, or they would fall back to the
        // marker's possibly higher priority and escalate their refetch.
        const trackedLoadedFields = store.state.itemLoadedFields[itemKey];
        if (trackedLoadedFields && trackedLoadedFields !== '*') {
          const pendingFields =
            existingPendingFields ?? new Map<string, FetchType | null>();
          for (const field of trackedLoadedFields) {
            // Existing entries were already escalated above; `null` entries
            // keep their stronger unknown-priority (immediate) semantics.
            if (!pendingFields.has(field)) pendingFields.set(field, priority);
          }
          if (pendingFields.size > 0) {
            itemPendingInvalidationFields.set(itemKey, pendingFields);
          }
        }
      } else if (trackedInvalidationFields.length > 0) {
        const markerPriority = itemsPendingFullInvalidation.get(itemKey);
        const loadedFields = store.state.itemLoadedFields[itemKey];
        const pendingFields =
          existingPendingFields ?? new Map<string, FetchType | null>();

        for (const field of trackedInvalidationFields) {
          const existingPriority = pendingFields.get(field);
          // `null` entries keep their stronger unknown-priority (immediate
          // refetch) semantics — a known lower priority must not downgrade
          // them.
          if (existingPriority === null) continue;
          let fieldPriority = higherFetchType(existingPriority, priority);
          // A field not reloaded since an unresolved full invalidation is
          // still owed at the marker's priority — absorb it into the field
          // entry, which supersedes the marker for this field from now on.
          if (
            markerPriority !== undefined &&
            loadedFields !== '*' &&
            !(loadedFields?.includes(field) ?? false)
          ) {
            fieldPriority = higherFetchType(markerPriority, fieldPriority);
          }
          pendingFields.set(field, fieldPriority);
        }
        itemPendingInvalidationFields.set(itemKey, pendingFields);
      } else {
        itemPendingInvalidationFields.delete(itemKey);
      }
      itemInvalidationWasTriggered.delete(itemKey);
      invalidatedItemKeys.add(itemKey);
      invalidatedItems.push({ itemKey, payload });
    }

    if (invalidatedItems.length === 0) return;

    store.produceState(
      (draft) => {
        for (const { itemKey } of invalidatedItems) {
          const query = draft.itemQueries[itemKey];
          if (!query) continue;

          query.refetchOnMount = priority;

          // Clear loaded fields so all hooks refetch their fields
          if (partialResources) {
            draft.itemLoadedFields[itemKey] = [];
            delete draft.itemFieldInvalidationFields[itemKey];
          }
        }
      },
      { action: 'invalidate-item' },
    );

    for (const { itemKey, payload } of invalidatedItems) {
      emitInvalidateItem({ priority, itemKey });

      if (onInvalidateItem) {
        const itemState = store.state.items[itemKey];

        if (itemState) {
          onInvalidateItem({ priority, itemState, payload });
        }
      }
    }
  }

  /**
   * Called when a fetch settles for `itemKeys` (item fetches and list fetches
   * that committed the items). Per-field invalidations of never-loaded fields
   * are dropped at invalidation time (see `invalidateQueryAndItems`) — but a
   * fetch that STARTED BEFORE such an invalidation commits a response
   * produced before it, so the just-loaded value may already be stale.
   * Re-announce those invalidations as a regular per-field invalidation (the
   * field now has a displayable value). Fields loaded by a fetch started
   * after the invalidation are fresh relative to it — their record is simply
   * discarded.
   */
  function reannounceInvalidationsDroppedDuringFetch(
    itemKeys: string[],
    fetchStartedAt: number,
  ): void {
    if (itemDroppedFieldInvalidations.size === 0) return;

    const toReannounce: {
      itemKey: string;
      staleFields: string[];
      stalePriority: FetchType;
    }[] = [];

    for (const itemKey of itemKeys) {
      const droppedForItem = itemDroppedFieldInvalidations.get(itemKey);
      if (!droppedForItem) continue;

      const loadedFields = store.state.itemLoadedFields[itemKey];
      const loadedFieldsSet =
        loadedFields && loadedFields !== '*' && loadedFields.length > 6
          ? new Set(loadedFields)
          : undefined;
      let staleFieldPriorities: Map<string, FetchType> | undefined;
      let stalePriority: FetchType | undefined;

      for (const [field, dropped] of droppedForItem) {
        const fieldIsLoaded =
          loadedFields === '*' ||
          (loadedFieldsSet
            ? loadedFieldsSet.has(field)
            : (loadedFields?.includes(field) ?? false));
        // Still unloaded: nothing was committed for the field, keep waiting
        // for a fetch that loads it.
        if (!fieldIsLoaded) continue;

        droppedForItem.delete(field);

        if (dropped.invalidatedAt > fetchStartedAt) {
          (staleFieldPriorities ??= new Map()).set(field, dropped.priority);
          stalePriority = higherFetchType(stalePriority, dropped.priority);
        }
      }

      if (droppedForItem.size === 0) {
        itemDroppedFieldInvalidations.delete(itemKey);
      }

      if (!staleFieldPriorities || !stalePriority) continue;

      const staleFields = Array.from(staleFieldPriorities.keys());

      // Same transaction as the per-field path of `invalidateQueryAndItems`:
      // record the pending fields, strip them from the loaded metadata, and
      // re-emit the invalidation event.
      let pendingFields = itemPendingInvalidationFields.get(itemKey);
      if (!pendingFields) {
        pendingFields = new Map();
        itemPendingInvalidationFields.set(itemKey, pendingFields);
      }
      for (const [field, fieldPriority] of staleFieldPriorities) {
        const existingPriority = pendingFields.get(field);
        // `null` entries keep their stronger unknown-priority (immediate
        // refetch) semantics — a known lower priority must not downgrade
        // them.
        if (existingPriority === null) continue;
        pendingFields.set(
          field,
          higherFetchType(existingPriority, fieldPriority),
        );
      }

      toReannounce.push({ itemKey, staleFields, stalePriority });
    }

    if (toReannounce.length === 0) return;

    store.produceState(
      (draft) => {
        for (const { itemKey, staleFields } of toReannounce) {
          const draftLoadedFields = draft.itemLoadedFields[itemKey];
          if (!draftLoadedFields) continue;

          if (draftLoadedFields !== '*') {
            const staleSet =
              staleFields.length > 6 ? new Set(staleFields) : undefined;
            draft.itemLoadedFields[itemKey] = draftLoadedFields.filter((f) =>
              staleSet ? !staleSet.has(f) : !staleFields.includes(f),
            );
          }
          const existingInvalidationFields =
            draft.itemFieldInvalidationFields[itemKey] ?? [];
          draft.itemFieldInvalidationFields[itemKey] = Array.from(
            new Set([...existingInvalidationFields, ...staleFields]),
          ).sort();
        }
      },
      { action: 'invalidate-item-fields' },
    );

    for (const { itemKey, staleFields, stalePriority } of toReannounce) {
      itemInvalidationWasTriggered.delete(itemKey);
      emitInvalidateItem({
        priority: stalePriority,
        itemKey,
        invalidateFields: staleFields,
      });
    }
  }

  function startItemMutation(
    itemId: ItemPayload | ItemPayload[] | FilterItem,
  ): () => void {
    const itemsKey = getItemsKeyArray(itemId);

    const endMutations: (() => boolean)[] = [];
    const targetItemKeys = new Set<string>();

    for (const { itemKey, payload } of itemsKey) {
      targetItemKeys.add(itemKey);
      if (fetchItemFn) {
        const itemScheduler = getOrCreateItemScheduler(itemKey, payload);
        endMutations.push(itemScheduler.startMutation(itemKey));
      } else {
        // List-only stores have no item scheduler to track the mutation, but
        // a standalone item (not referenced by any query) still needs cache
        // eviction protection while a mutation targets it. Refcounted so
        // overlapping mutations on the same item keep the protection until
        // the last one ends.
        itemMutationCountsWithoutScheduler.set(
          itemKey,
          (itemMutationCountsWithoutScheduler.get(itemKey) ?? 0) + 1,
        );
        let ended = false;
        endMutations.push(() => {
          // Idempotent: `performMutation` may call the ender more than once
          // (e.g. on both settle and error paths).
          if (ended) return false;
          ended = true;
          const count = itemMutationCountsWithoutScheduler.get(itemKey) ?? 0;
          if (count <= 1) itemMutationCountsWithoutScheduler.delete(itemKey);
          else itemMutationCountsWithoutScheduler.set(itemKey, count - 1);
          return true;
        });
      }
    }

    if (targetItemKeys.size > 0) {
      const queries = store.state.queries;
      for (const queryKey in queries) {
        if (!Object.hasOwn(queries, queryKey)) continue;
        const query = queries[queryKey];
        if (!query) continue;

        for (const itemKey of query.items) {
          if (targetItemKeys.has(itemKey)) {
            endMutations.push(
              getOrCreateQueryScheduler(queryKey).startMutation(queryKey),
            );
            break;
          }
        }
      }
    }

    return () => {
      for (const endMutation of endMutations) {
        endMutation();
      }

      onItemMutationsEnd();
    };
  }

  /**
   * `previousState` is the store state before the `updateItemState` /
   * `addItemToState` call, which immer leaves untouched, so the `filterItem`
   * context can read the previous item and query membership without copies.
   */
  function applyOptimisticListUpdates(
    items: { itemKey: string; payload: ItemPayload }[],
    previousState: TSFDListQueryState<ItemState, QueryPayload, ItemPayload>,
  ): Set<string> | undefined {
    if (!optimisticListUpdates) return undefined;

    const queriesToInvalidate = new Map<string, QueryPayload>();
    const changedQueryKeys = new Set<string>();
    const deferredOptimisticQueryInvalidations =
      deferredOptimisticQueryInvalidationsStack[
        deferredOptimisticQueryInvalidationsStack.length - 1
      ];
    // Resolved before the draft is created: a filter reads the saved queries
    // that are not in memory, and with sync storage that loads them into the
    // state, so the draft must already include them
    const rulesWithQueries = optimisticListUpdates.map((rule) => ({
      rule,
      relatedFilterQueries: getQueriesKeyArray(rule.queries),
    }));

    // Lazy reverse index for multi-item updates when any rule reads
    // `context.previousQueries`, turning O(K × Q × L) into O(Q × L).
    let previousQueriesByItemKey: Map<string, QueryPayload[]> | undefined;
    const getPreviousQueriesForItem = (itemKey: string): QueryPayload[] => {
      if (items.length > 1) {
        if (!previousQueriesByItemKey) {
          previousQueriesByItemKey = new Map();
          const prevQueries = previousState.queries;
          for (const qKey in prevQueries) {
            if (!Object.hasOwn(prevQueries, qKey)) continue;
            const query = prevQueries[qKey];
            if (!query) continue;
            for (const qItemKey of query.items) {
              let list = previousQueriesByItemKey.get(qItemKey);
              if (!list) {
                list = [];
                previousQueriesByItemKey.set(qItemKey, list);
              }
              list.push(query.payload);
            }
          }
        }
        return previousQueriesByItemKey.get(itemKey) ?? [];
      }

      const result: QueryPayload[] = [];
      const prevQueries = previousState.queries;
      for (const qKey in prevQueries) {
        if (!Object.hasOwn(prevQueries, qKey)) continue;
        const query = prevQueries[qKey];
        if (query && query.items.includes(itemKey)) {
          result.push(query.payload);
        }
      }
      return result;
    };

    // Defer sorting until after all items in this batch have updated membership
    // so bulk edits sort each affected query at most once per rule.
    type PendingSort = {
      queryKey: string;
      payload: QueryPayload;
      sort: NonNullable<(typeof optimisticListUpdates)[number]['sort']>;
      invalidateQueries: boolean | undefined;
    };
    const pendingSorts: PendingSort[] = [];
    const seenPendingSorts = new Set<string>();

    store.produceState((draftState) => {
      for (const { itemKey, payload: itemPayload } of items) {
        const item = draftState.items[itemKey];

        if (!item) continue;

        const previousItem = previousState.items[itemKey] ?? null;
        let previousQueries: QueryPayload[] | undefined;
        const getPreviousQueries = () =>
          (previousQueries ??= getPreviousQueriesForItem(itemKey));

        for (
          let ruleIndex = 0;
          ruleIndex < rulesWithQueries.length;
          ruleIndex++
        ) {
          const ruleEntry = rulesWithQueries[ruleIndex];
          if (!ruleEntry) continue;
          const {
            rule: { filterItem, appendNewTo = 'end', invalidateQueries, sort },
            relatedFilterQueries,
          } = ruleEntry;

          for (const { key: queryKey, payload } of relatedFilterQueries) {
            const queryState = draftState.queries[queryKey];
            let knownInQuery: boolean | undefined;

            if (filterItem) {
              // The membership scan is shared between `context.isInQuery` and
              // the add/remove branches below, so it runs at most once per
              // query and not at all when the rule returns `null` without
              // reading `isInQuery`.
              let cachedItemIndex: number | undefined;
              const getItemIndex = () =>
                (cachedItemIndex ??= queryState
                  ? queryState.items.indexOf(itemKey)
                  : -1);

              const itemShouldBeIncluded = filterItem(item, {
                queryPayload: payload,
                itemPayload,
                get isInQuery() {
                  return getItemIndex() !== -1;
                },
                previousItem,
                get previousQueries() {
                  return getPreviousQueries();
                },
              });

              if (itemShouldBeIncluded === null) continue;

              if (itemShouldBeIncluded) {
                // A query only in persistent storage (not loaded yet, being
                // loaded, or evicted from memory) would be replaced by a list
                // with only this item. It is left as is: a query restored from
                // storage is refetched when it is used. That refetch waits for
                // the mutation, or it could return the query without the item.
                // There is no rollback snapshot, so a rollback doesn't delete
                // the query restored meanwhile.
                if (!queryState && hasPersistentStorage) {
                  const context = getCurrentOptimisticMutationQueryContext();
                  if (context) lockOptimisticMutationQuery(context, queryKey);
                  continue;
                }

                captureAndLockOptimisticMutationQuery(queryKey);

                if (!queryState) {
                  draftState.queries[queryKey] = {
                    status: 'success',
                    items: [itemKey],
                    error: null,
                    hasMore: false,
                    payload,
                    refetchOnMount: 'lowPriority',
                    wasLoaded: true,
                  };

                  changedQueryKeys.add(queryKey);

                  continue;
                }

                // Existing members skip the insertion but still reach the sort
                // block below, their sort values may have changed.
                if (getItemIndex() === -1) {
                  if (invalidateQueries) {
                    queriesToInvalidate.set(queryKey, payload);
                  }

                  if (appendNewTo === 'end') {
                    queryState.items.push(itemKey);
                  } else {
                    queryState.items.unshift(itemKey);
                  }
                  changedQueryKeys.add(queryKey);
                }
                knownInQuery = true;
              } else {
                if (!queryState) continue;

                const itemIndex = getItemIndex();

                if (itemIndex !== -1) {
                  captureAndLockOptimisticMutationQuery(queryKey);

                  if (invalidateQueries) {
                    queriesToInvalidate.set(queryKey, queryState.payload);
                  }

                  queryState.items.splice(itemIndex, 1);
                  changedQueryKeys.add(queryKey);
                }
                knownInQuery = false;
              }
            }

            if (sort) {
              if (!queryState) continue;

              const queryHasItem =
                knownInQuery !== undefined
                  ? knownInQuery
                  : queryState.items.includes(itemKey);

              if (!queryHasItem) continue;

              const sortDedupeKey = `${ruleIndex}\u0000${queryKey}`;
              if (!seenPendingSorts.has(sortDedupeKey)) {
                seenPendingSorts.add(sortDedupeKey);
                pendingSorts.push({
                  queryKey,
                  payload,
                  sort,
                  invalidateQueries,
                });
              }
            }
          }
        }
      }

      for (const {
        queryKey,
        payload,
        sort,
        invalidateQueries,
      } of pendingSorts) {
        const queryState = draftState.queries[queryKey];
        if (!queryState) continue;

        captureAndLockOptimisticMutationQuery(queryKey);

        if (invalidateQueries) {
          queriesToInvalidate.set(queryKey, payload);
        }

        queryState.items = sortBy(
          queryState.items,
          (itemId) => {
            const itemState = store.state.items[itemId];
            const itemPayloadFromState =
              store.state.itemQueries[itemId]?.payload;

            if (!itemState || itemPayloadFromState === undefined) {
              return Infinity;
            }

            return sort.sortBy(itemState, itemPayloadFromState);
          },
          { order: sort.order },
        );
        changedQueryKeys.add(queryKey);
      }
    });

    for (const queryKey of changedQueryKeys) {
      publishQuerySnapshot(queryKey);
    }

    if (queriesToInvalidate.size === 0) return changedQueryKeys;

    if (deferredOptimisticQueryInvalidations) {
      for (const [queryKey, queryPayload] of queriesToInvalidate) {
        deferredOptimisticQueryInvalidations.set(queryKey, queryPayload);
      }

      return changedQueryKeys;
    }

    invalidateQueryAndItems({
      queryPayload: [...queriesToInvalidate.values()],
      itemPayload: false,
    });

    return changedQueryKeys;
  }

  function getSuccessInvalidationQueryPayloads(
    deferredOptimisticQueryInvalidations: ReadonlyMap<string, QueryPayload>,
    revalidateQueries: FilterQuery | null,
    shouldRevalidateOnSuccess: boolean,
  ): QueryPayload[] {
    const queryPayloads = new Map(deferredOptimisticQueryInvalidations);

    if (shouldRevalidateOnSuccess && revalidateQueries) {
      for (const { key, payload } of getQueriesKeyArray(revalidateQueries)) {
        queryPayloads.set(key, payload);
      }
    }

    return [...queryPayloads.values()];
  }

  type RevalidateOnSuccessOption =
    | boolean
    | 'queries'
    | FilterQuery
    | { queries: FilterQuery; items?: boolean };

  function normalizeRevalidateOnSuccessOption(
    revalidateOnSuccess: RevalidateOnSuccessOption | undefined,
  ): {
    shouldRevalidate: boolean;
    includeItems: boolean;
    queryFilter: FilterQuery | null;
  } {
    if (!revalidateOnSuccess) {
      return {
        shouldRevalidate: false,
        includeItems: false,
        queryFilter: null,
      };
    }

    if (revalidateOnSuccess === true) {
      return {
        shouldRevalidate: true,
        includeItems: true,
        queryFilter: () => true,
      };
    }

    if (revalidateOnSuccess === 'queries') {
      return {
        shouldRevalidate: true,
        includeItems: false,
        queryFilter: () => true,
      };
    }

    if (typeof revalidateOnSuccess === 'function') {
      return {
        shouldRevalidate: true,
        includeItems: true,
        queryFilter: revalidateOnSuccess,
      };
    }

    return {
      shouldRevalidate: true,
      includeItems: revalidateOnSuccess.items ?? true,
      queryFilter: revalidateOnSuccess.queries,
    };
  }

  function updateItemState(
    itemIds: ItemPayload | ItemPayload[] | FilterItem,
    produceNewData: (
      draftData: ItemState,
      itemPayload: ItemPayload,
    ) => void | ItemState,
    options: { ifNothingWasUpdated?: () => void } = {},
  ): boolean {
    const itemKeys = getItemsKeyArray(itemIds);

    let someItemWasUpdated = false;
    const updatedItemKeys = new Set<string>();
    const previousState = store.state;
    let alreadyPublishedQueryKeys: Set<string> | undefined;

    store.batch(
      () => {
        store.produceState((draftState) => {
          for (const { itemKey, payload } of itemKeys) {
            const item = draftState.items[itemKey];

            if (!item) continue;

            someItemWasUpdated = true;
            updatedItemKeys.add(itemKey);
            const newData = produceNewData(item, payload);

            if (newData) {
              draftState.items[itemKey] = newData;
            }
          }
        });

        if (someItemWasUpdated) {
          alreadyPublishedQueryKeys = applyOptimisticListUpdates(
            itemKeys,
            previousState,
          );
        }

        if (options.ifNothingWasUpdated && !someItemWasUpdated) {
          options.ifNothingWasUpdated();
        }
      },
      { type: 'update-item-state' },
    );

    if (updatedItemKeys.size > 0) {
      for (const itemKey of updatedItemKeys) {
        publishItemSnapshot(itemKey);
      }

      const queries = store.state.queries;
      for (const queryKey in queries) {
        if (!Object.hasOwn(queries, queryKey)) continue;
        if (alreadyPublishedQueryKeys?.has(queryKey)) continue;
        const query = queries[queryKey];
        if (!query) continue;

        for (const qItemKey of query.items) {
          if (updatedItemKeys.has(qItemKey)) {
            publishQuerySnapshot(queryKey);
            break;
          }
        }
      }
    }

    return someItemWasUpdated;
  }

  function addItemToState(
    itemPayload: ItemPayload,
    data: ItemState,
    options: {
      addItemToQueries?: ListQueryAddItemToQueries<QueryPayload, ItemPayload>;
    } = {},
    loadedFields?: ItemLoadedFields,
  ) {
    const itemKey = getItemKey(itemPayload);
    const previousState = store.state;
    // Resolved before the draft is created: a filter reads the saved queries
    // that are not in memory, and with sync storage that loads them into the
    // state, so the draft must already include them
    const queriesToAddTo =
      options.addItemToQueries &&
      getQueriesKeyArray(options.addItemToQueries.queries);

    let alreadyPublishedQueryKeys: Set<string> | undefined;
    store.batch(() => {
      store.produceState(
        (draftState) => {
          draftState.items[itemKey] = data;
          if (loadedFields !== undefined) {
            draftState.itemLoadedFields[itemKey] = loadedFields;
          }
          draftState.itemQueries[itemKey] = {
            status: 'success',
            wasLoaded: true,
            refetchOnMount: false,
            error: null,
            payload: klona(itemPayload),
          };

          if (options.addItemToQueries && queriesToAddTo) {
            for (const { key } of queriesToAddTo) {
              const queryState = draftState.queries[key];
              if (!queryState) continue;

              if (queryState.items.includes(itemKey)) continue;

              captureAndLockOptimisticMutationQuery(key);

              if (options.addItemToQueries.appendTo === 'start') {
                queryState.items.unshift(itemKey);
              } else if (options.addItemToQueries.appendTo === 'end') {
                queryState.items.push(itemKey);
              } else {
                const index = options.addItemToQueries.appendTo(
                  filterAndMap(queryState.items, (itemKey2) => {
                    const payload = draftState.itemQueries[itemKey2]?.payload;
                    return payload ?? false;
                  }),
                );

                queryState.items.splice(index, 0, itemKey);
              }
            }
          }
        },
        { action: 'create-item-state' },
      );

      alreadyPublishedQueryKeys = applyOptimisticListUpdates(
        [{ itemKey, payload: itemPayload }],
        previousState,
      );
    });

    publishItemSnapshot(itemKey);
    const queries = store.state.queries;
    for (const queryKey in queries) {
      if (!Object.hasOwn(queries, queryKey)) continue;
      if (alreadyPublishedQueryKeys?.has(queryKey)) continue;
      const query = queries[queryKey];
      if (query && query.items.includes(itemKey)) {
        publishQuerySnapshot(queryKey);
      }
    }
  }

  function deleteItemState(itemId: ItemPayload | ItemPayload[] | FilterItem) {
    const itemsId = getItemsKeyArray(itemId);
    if (itemsId.length === 0) return;

    const deletedKeysSet = new Set<string>();
    for (const { itemKey } of itemsId) {
      deletedKeysSet.add(itemKey);
    }

    const relatedQueryKeys = new Set<string>();

    store.produceState(
      (draftState) => {
        for (const { itemKey } of itemsId) {
          draftState.items[itemKey] = null;
          draftState.itemQueries[itemKey] = null;
          delete draftState.itemLoadedFields[itemKey];
          delete draftState.itemFieldInvalidationFields[itemKey];
        }

        for (const queryKey in draftState.queries) {
          if (!Object.hasOwn(draftState.queries, queryKey)) continue;
          const query = draftState.queries[queryKey];
          if (!query) continue;

          let hasDeleted = false;
          for (const qItemKey of query.items) {
            if (deletedKeysSet.has(qItemKey)) {
              hasDeleted = true;
              break;
            }
          }
          if (!hasDeleted) continue;

          relatedQueryKeys.add(queryKey);
          captureAndLockOptimisticMutationQuery(queryKey);
          query.items = query.items.filter((i) => !deletedKeysSet.has(i));
        }
      },
      { action: 'delete-item-state' },
    );

    for (const { itemKey } of itemsId) {
      itemPendingInvalidationFields.delete(itemKey);
      itemsPendingFullInvalidation.delete(itemKey);
      itemDroppedFieldInvalidations.delete(itemKey);
      itemInvalidationWasTriggered.delete(itemKey);
      publishItemSnapshot(itemKey);
    }

    deleteItemFetchResources(itemsId);

    for (const queryKey of relatedQueryKeys) {
      publishQuerySnapshot(queryKey);
    }
  }

  function resetInvalidationTracking() {
    queryInvalidationWasTriggered.clear();
    itemInvalidationWasTriggered.clear();
    itemPendingInvalidationFields.clear();
    itemsPendingFullInvalidation.clear();
    itemDroppedFieldInvalidations.clear();
  }

  type ListQueryMutationArgs<T, TMutationExtraArgs extends unknown[] = []> = {
    /**
     * Applies optimistic updates for the affected item payloads before the
     * mutation runs. Return `false` to cancel the mutation before the async
     * mutation function is called.
     */
    optimisticUpdate?: (payload: MutationPayloadToUse) => void | boolean;
    /** Performs the server mutation for the affected item payloads. */
    mutation: (
      payload: MutationPayloadToUse,
      ...args: TMutationExtraArgs
    ) => Promise<T>;
    /** Controls query/item invalidation after a successful online mutation. */
    revalidateOnSuccess?: RevalidateOnSuccessOption;
    /** Called after a successful online mutation. */
    onSuccess?: (
      response: UnwrapTSDFResult<Awaited<T>>,
      payload: MutationPayloadToUse,
      ...args: TMutationExtraArgs
    ) => void;
    /** Called after a failed mutation with the normalized mutation error. */
    onError?: (error: StoreMutationError | MutationSkipped) => void;
    /**
     * Passes `{ silentErrors: true }` to `onMutationError`.
     *
     * The handler is still called so centralized logging and recovery can run,
     * but UI handlers can suppress user-facing notifications.
     */
    silentErrors?: boolean;
    /** Debounces mutations with the same context and payload. Superseded calls are skipped. */
    debounce?: { context: string; payload: __LEGIT_ANY__; ms: number };
  };

  type ListQueryOnlineMutationArgs<T> = ListQueryMutationArgs<T> & {
    offline?: undefined;
    upload?: undefined;
  };

  type ListQueryOfflineMutationArgs<
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  > = ListQueryMutationArgs<
    T,
    [ctx: OfflineOperationDirectMutationContext<TOfflineOperations, TName>]
  > & {
    /**
     * When provided, the mutation tries the direct request while the session is
     * online, but degrades into durable offline queueing when the session is
     * already offline or the failure is classified as offline/outage. Callers
     * must not assume a successful result always includes the server payload.
     */
    offline: TOfflineOperations extends null
      ? never
      : OfflineMutationInput<Exclude<TOfflineOperations, null>, TName>;
    upload?: OfflineMutationUploadsInput;
  };

  type ListQueryOptionalOfflineMutationArgs<
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  > = ListQueryMutationArgs<
    T,
    [ctx?: OfflineOperationDirectMutationContext<TOfflineOperations, TName>]
  > & {
    /** Like the offline overload's `offline`, but `undefined` runs online. */
    offline?: TOfflineOperations extends null
      ? never
      :
          | OfflineMutationInput<Exclude<TOfflineOperations, null>, TName>
          | undefined;
    upload?: OfflineMutationUploadsInput;
  };

  /** Replaces the temp payloads of saved creations by their final payloads */
  function resolveSavedTempPayloads(
    payload: MutationPayloadToUse,
  ): MutationPayloadToUse {
    if (!offlineController || typeof payload === 'function') return payload;
    return Array.isArray(payload)
      ? payload.map((itemPayload) =>
          offlineController.resolveEntityRef(itemPayload),
        )
      : offlineController.resolveEntityRef(payload);
  }

  /**
   * Runs a list-query mutation for one or more existing item payloads, or for a
   * mutation with no current item target.
   *
   * Pass `null` for create mutations that do not have a pre-generated item
   * payload yet. Returns the direct server result when offline replay is not
   * configured for this call.
   */
  async function performMutation<T>(
    payload: MutationPayload,
    args: ListQueryOnlineMutationArgs<T>,
  ): Promise<
    ResultType<
      UnwrapTSDFResult<Awaited<T>>,
      StoreMutationError | MutationSkipped
    >
  >;
  /**
   * Runs a list-query mutation that may fall back to durable offline queueing.
   *
   * Pass `null` for create mutations that do not have a pre-generated item
   * payload yet. When the mutation is queued, the result is `{ kind: 'queued' }`
   * instead of the server payload.
   */
  async function performMutation<
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  >(
    payload: MutationPayload,
    args: ListQueryOfflineMutationArgs<T, TName>,
  ): Promise<
    ResultType<
      OfflineMutationResult<UnwrapTSDFResult<Awaited<T>>>,
      StoreMutationError | MutationSkipped
    >
  >;
  async function performMutation<
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  >(
    payload: MutationPayload,
    args:
      | ListQueryOnlineMutationArgs<T>
      | ListQueryOfflineMutationArgs<T, TName>
      | ListQueryOptionalOfflineMutationArgs<T, TName>,
  ): Promise<
    ResultType<
      | UnwrapTSDFResult<Awaited<T>>
      | OfflineMutationResult<UnwrapTSDFResult<Awaited<T>>>,
      StoreMutationError | MutationSkipped
    >
  >;
  async function performMutation<T>(
    payload: MutationPayload,
    {
      optimisticUpdate,
      mutation,
      silentErrors,
      revalidateOnSuccess,
      onSuccess,
      onError,
      debounce,
      offline,
      upload,
    }:
      | ListQueryOnlineMutationArgs<T>
      | ListQueryOfflineMutationArgs<T>
      | ListQueryOptionalOfflineMutationArgs<T>,
  ): Promise<
    ResultType<
      | UnwrapTSDFResult<Awaited<T>>
      | OfflineMutationResult<UnwrapTSDFResult<Awaited<T>>>,
      StoreMutationError | MutationSkipped
    >
  > {
    const payloadToUse: MutationPayloadToUse = payload === null ? [] : payload;

    const affectedItemEntries = optimisticUpdate
      ? getItemsKeyArray(payloadToUse)
      : undefined;
    const affectedItems = affectedItemEntries
      ? affectedItemEntries.map(({ payload: p }) => p)
      : resolveAffectedItems(payloadToUse);
    const normalizedRevalidateOnSuccess =
      normalizeRevalidateOnSuccessOption(revalidateOnSuccess);
    const mutationId = getAutoIncrementId();

    const deferredOptimisticQueryInvalidations = new Map<
      string,
      QueryPayload
    >();
    const optimisticMutationQueryContext: OptimisticMutationQueryContext = {
      dynamicQueryMutationEnders: [],
      lockedQueryKeys: new Set<string>(),
      queryRollbackSnapshots: new Map<string, MutationQueryRollbackSnapshot>(),
    };

    storeEvents.emit('mutationStart', { mutationId, items: affectedItems });

    // WORKAROUND: The uploads and the offline input are resolved at runtime
    // with untyped shapes, and the offline variant of `mutation` reads them
    // with the upload ref type and the operation input type of the store
    // operations, as `execute` does on replay.
    const mutationFn = __LEGIT_CAST__<
      (
        payload: MutationPayloadToUse,
        ctx?: OfflineDirectMutationContext,
      ) => Promise<T>,
      unknown
    >(mutation);
    // WORKAROUND: As with `mutation`, the offline variant of `onSuccess` reads
    // the untyped context with the types of the store operations.
    const onSuccessFn = __LEGIT_CAST__<
      | ((
          response: UnwrapTSDFResult<Awaited<T>>,
          payload: MutationPayloadToUse,
          ctx?: OfflineDirectMutationContext,
        ) => void)
      | undefined,
      unknown
    >(onSuccess);
    // A plain online mutation is called with the payload only. An
    // offline-enabled one is called with the final payload of an item whose
    // creation was saved since the call (e.g. during the debounce window).
    let sentPayload = payloadToUse;
    let sentCtx: OfflineDirectMutationContext | undefined;
    const directMutation = async (ctx?: OfflineDirectMutationContext) => {
      if (!ctx) return unwrapTSDFResult(await mutationFn(payloadToUse));
      sentPayload = resolveSavedTempPayloads(payloadToUse);
      sentCtx = ctx;
      return unwrapTSDFResult(await mutationFn(sentPayload, ctx));
    };
    const runOnlineMutation = async () => ({
      kind: 'online' as const,
      // An offline-enabled mutation always gets its offline context
      data: await directMutation(
        offline ? createDirectMutationContext(offline.input) : undefined,
      ),
    });

    // Whether the server accepted the mutation, even if `onSuccess` threw
    let accepted = false;
    const result = await performMutationWithLifecycle(
      () => {
        const endBaseMutations = startItemMutation(payloadToUse);

        return () => {
          endBaseMutations();

          for (const endQueryMutation of optimisticMutationQueryContext.dynamicQueryMutationEnders) {
            endQueryMutation();
          }
        };
      },
      offline
        ? () =>
            offlineController
              ? runHybridOfflineMutation(
                  offlineController,
                  offline,
                  upload,
                  directMutation,
                )
              : runOnlineMutation()
        : runOnlineMutation,
      (exception, rollbacks) => {
        const error = toStoreMutationError(exception, errorNormalizer);

        revertOptimisticMutations(rollbacks, mutationId);

        if (onMutationError) {
          onMutationError(exception, { silentErrors });
        }

        if (onError) {
          onError(error);
        }

        return error;
      },
      optimisticUpdate
        ? (addRollback) => {
            const itemSnapshots = (affectedItemEntries ?? []).map(
              ({ itemKey, payload: itemPayload }) => {
                optimisticMutations.start(itemKey, mutationId);
                return {
                  itemKey,
                  payload: itemPayload,
                  before: getItemRollbackState(itemKey),
                  trackingBefore: getItemInvalidationTracking(itemKey),
                  hadPendingFetch:
                    !!fetchItemFn &&
                    (getExistingItemScheduler
                      ? (getExistingItemScheduler(
                          itemKey,
                          itemPayload,
                        )?.hasPendingRequest(itemKey) ?? false)
                      : getOrCreateItemScheduler(
                          itemKey,
                          itemPayload,
                        ).hasPendingRequest(itemKey)),
                };
              },
            );

            deferredOptimisticQueryInvalidationsStack.push(
              deferredOptimisticQueryInvalidations,
            );
            optimisticMutationQueryContextStack.push(
              optimisticMutationQueryContext,
            );

            try {
              const updateResult = runWithBroadcastConsistency(
                'optimistic',
                () => optimisticUpdate(payloadToUse),
              );

              if (updateResult !== false) {
                recaptureOfflineOverlays(
                  filterAndMap(itemSnapshots, ({ itemKey, before }) =>
                    store.state.items[itemKey] !== before.item
                      ? itemKey
                      : false,
                  ),
                );
              }

              return updateResult;
            } finally {
              optimisticMutationQueryContextStack.pop();
              deferredOptimisticQueryInvalidationsStack.pop();

              addRollback({
                items: itemSnapshots.map((snapshot) => ({
                  ...snapshot,
                  after: getItemRollbackState(snapshot.itemKey),
                })),
                queries: Array.from(
                  optimisticMutationQueryContext.queryRollbackSnapshots.values(),
                  (snapshot) => ({
                    ...snapshot,
                    after: store.state.queries[snapshot.queryKey],
                  }),
                ),
                mutationId,
                deferredQueryInvalidations:
                  deferredOptimisticQueryInvalidations,
              });
            }
          }
        : undefined,
      (result, rollbacks) => {
        accepted = true;
        // Includes the list revalidations of the debounced calls this one
        // superseded
        for (const rollback of rollbacks) {
          for (const [
            queryKey,
            queryPayload,
          ] of rollback.deferredQueryInvalidations) {
            deferredOptimisticQueryInvalidations.set(queryKey, queryPayload);
          }
        }

        const successInvalidationQueryPayloads =
          result.kind === 'online'
            ? getSuccessInvalidationQueryPayloads(
                deferredOptimisticQueryInvalidations,
                normalizedRevalidateOnSuccess.queryFilter,
                normalizedRevalidateOnSuccess.shouldRevalidate,
              )
            : [];

        if (
          result.kind === 'online' &&
          (normalizedRevalidateOnSuccess.shouldRevalidate ||
            successInvalidationQueryPayloads.length > 0)
        ) {
          invalidateQueryAndItems({
            itemPayload:
              !normalizedRevalidateOnSuccess.includeItems ||
              affectedItems.length === 0
                ? false
                : // The items the request was sent for, even if their temp
                  // ids were reused since
                  sentPayload,
            queryPayload:
              successInvalidationQueryPayloads.length > 0
                ? successInvalidationQueryPayloads
                : false,
          });
        }

        if (onSuccessFn && result.kind === 'online') {
          if (sentCtx) onSuccessFn(result.data, sentPayload, sentCtx);
          else onSuccessFn(result.data, sentPayload);
        }
      },
      debounce,
      blockWindowClose ?? undefined,
      pendingDebounces,
      (rollbacks) => revertOptimisticMutations(rollbacks, mutationId),
    ).finally(() => {
      for (const { itemKey } of affectedItemEntries ?? []) {
        optimisticMutations.end(itemKey, mutationId, accepted);
      }
    });

    storeEvents.emit('mutationEnd', {
      mutationId,
      items: affectedItems,
      status: result.ok
        ? 'success'
        : result.error === mutationSkipped
          ? 'skipped'
          : 'error',
    });

    if (import.meta.env.TEST) {
      if (offline && result.ok && result.value.kind === 'queued') {
        onOfflineTimelineEvent?.({
          operation: offline.operation,
          phase: 'queued',
        });
      }
    }

    if (!offline && result.ok && result.value.kind === 'online') {
      return Result.ok(result.value.data);
    }

    return result;
  }

  function cancelDebouncedMutation(debounce: MutationDebounceKey): boolean {
    return cancelPendingDebouncedMutation(pendingDebounces, debounce);
  }

  return {
    storeEvents,
    queryInvalidationWasTriggered,
    itemInvalidationWasTriggered,
    invalidateQueryAndItems,
    invalidateItem,
    reannounceInvalidationsDroppedDuringFetch,
    startItemMutation,
    updateItemState,
    addItemToState,
    deleteItemState,
    resetInvalidationTracking,
    performMutation,
    cancelDebouncedMutation,
  };
}
