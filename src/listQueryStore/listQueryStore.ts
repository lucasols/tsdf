import {
  isWindowFocused,
  onWindowFocus as onWindowFocusDefault,
} from '@ls-stack/browser-utils/window';
import { filterAndMap } from '@ls-stack/utils/arrayUtils';
import { notNullish } from '@ls-stack/utils/assertions';
import { deepEqual } from '@ls-stack/utils/deepEqual';
import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { evtmitter, type Emitter } from 'evtmitter';
import { klona } from 'klona/json';
import { useCallback } from 'react';
import { Result, type Result as ResultType } from 't-result';
import { Store } from 't-state';
import { createLruCacheRuntime } from '../cacheLimits/lruCacheRuntime';
import {
  CACHE_LIMIT_ENFORCEMENT_THROTTLE_MS,
  createIdleThrottledScheduler,
} from '../cacheLimits/scheduleIdleThrottled';
import {
  wrapGetSessionKeyForTest,
  wrapOfflineOperationsForTimeline,
} from '../internal/offlineTestInstrumentation';
import type {
  TestOfflineTimelineEvent,
  TestSessionKeyChangedEvent,
} from '../internal/testTimelineTypes';
import { setupListQueryPersistence } from '../persistentStorage/listQueryStorePersistence';
import {
  createDirectMutationContext,
  type OfflineMutationResult,
} from '../persistentStorage/offline/mutationRuntime';
import { isOfflineResolutionRecordForStore } from '../persistentStorage/offline/offlineResolution.typeGuards';
import {
  captureOfflineOverlayEntries,
  getRecapturableOfflineOverlayKeys,
  rebindOfflineOverlayEntries,
} from '../persistentStorage/offline/overlayStoreLifecycle';
import {
  recheckIsSessionInOfflineMode,
  useOfflineStoreEntities,
  useOfflineStoreAttemptedCreationEntityIds,
  useOfflineStoreEntitiesWithPayload,
  useOfflineStoreItemState,
  useOfflineStoreResolutions,
  useOfflineStoreIsOfflineMode,
} from '../persistentStorage/offline/sessionCoordinator';
import {
  createOfflineStoreController,
  initializeOfflineStoreController,
  type OfflineStoreController,
} from '../persistentStorage/offline/storeController';
import {
  offlineItemEntityRefSchema,
  OfflineResolutionConflictParseError,
  type GlobalOfflineEntity,
  type ItemOfflineState,
  type OfflineMutationInput,
  type OfflineOperationDirectMutationContext,
  type OfflineOperationName,
  type OfflineResolutionActionForOperation,
  type OfflineResolutionRecord,
  type ParsedOfflineResolutionConflictResultForStore,
} from '../persistentStorage/offline/types';
import type {
  OfflineDirectMutationContext,
  OfflineMutationUploadsInput,
} from '../persistentStorage/offlineUploadTypes';
import type { ParsedPersistedListQueryData } from '../persistentStorage/parsePersistedData';
import { getPersistenceSessionKeyGetter } from '../persistentStorage/persistenceUtils';
import {
  createProtectedStorageKey,
  isOfflineNetworkModeActiveSync,
} from '../persistentStorage/persistentStorageManager';
import type {
  ListQueryOfflineOperationsConfig,
  ListQueryPersistentStorageConfig,
  PersistentStoragePreloadResult,
  ResolvedListQueryPersistentStorageConfig,
} from '../persistentStorage/types';
import {
  BatchRequest,
  FetchType,
  RequestSchedulerEventData,
  RequestSchedulerEvents,
  ScheduleFetchOptions,
  ScheduleFetchResults,
} from '../requestScheduler';
import {
  getStoreManagerAppVersion,
  getOrCreateStoreManagerBrowserTabsPresence,
  registerStoreWithManager,
  resolveStoreManagerOfflineSession,
  type StoreManager,
} from '../storeManager';
import { type BrowserTabsPriorityTimings } from '../utils/browserTabsPriority';
import {
  createBrowserTabsCoordinator,
  isBrowserTabsSyncVersionNewer,
  toBrowserTabsSyncVersion,
  type BrowserTabsMessageMeta,
  type BrowserTabsSyncVersion,
  type BrowserTabsTransportFactory,
  type SnapshotConsistency,
} from '../utils/browserTabsSync';
import { getPayloadKey } from '../utils/getPayloadKey';
import type { MutationDebounceKey } from '../utils/performMutation';
import { createStoreFocusLifecycle } from '../utils/storeFocusLifecycle';
import {
  DEFAULT_BATCH_KEY,
  higherFetchType,
  resolveManagerFallback,
  StoreFetchError,
  StoreMutationError,
  type MaybeTSDFResult,
  type MutationSkipped,
  type StoreMutationErrorOptions,
  type UnwrapTSDFResult,
  type ValidPayload,
  type ValidStoreState,
} from '../utils/storeShared';
import { createFetchApi, type FilterQueryFn } from './createFetchApi';
import {
  createMutationApi,
  type DroppedFieldInvalidation,
} from './createMutationApi';
import {
  excludeLoadedFields,
  fallbackItemHasRequestedFields,
  snapshotIsFullyLoaded,
} from './itemFieldUtils';
import { createListQueryCacheLimits } from './listQueryCacheLimits';
import {
  type DerivedQueriesConfig,
  type FetchListFnReturn,
  type FieldsInput,
  type FieldsOption,
  type ItemLoadedFields,
  type ListQueryAddItemToQueries,
  type ListQueryOfflineOverlay,
  type ListQueryStoreInitialData,
  type ListQueryUseMultipleItemsQuery,
  type ListQueryUseMultipleListQueriesQuery,
  type OffsetPaginationConfig,
  type OnListQueryInvalidate,
  type OnListQueryItemInvalidate,
  type OptimisticListUpdate,
  type PartialResourcesConfig,
  type PartialResourcesHookOptions,
  type QueryFetchPayload,
  type TSDFItemQuery,
  type TSFDListQuery,
  type TSFDListQueryState,
  type TSFDUseListItemReturn,
  type TSFDUseListQueryReturn,
  type TSFDUsePendingOfflineItemsReturn,
} from './types';
import { useFindItem as useFindItemHook } from './useFindItem';
import { useItem as useItemHook, UseItemOptions } from './useItem';
import {
  useListQuery as useListQueryHook,
  UseListQueryOptions,
} from './useListQuery';
import {
  useMultipleItems as useMultipleItemsHook,
  UseMultipleItemsOptions,
} from './useMultipleItems';
import {
  useMultipleListQueries as useMultipleListQueriesHook,
  type SharedQueryItemsCache,
  UseMultipleListQueriesOptions,
} from './useMultipleListQueries';
import {
  usePendingOfflineItems as usePendingOfflineItemsHook,
  type UsePendingOfflineItemsOptions,
} from './usePendingOfflineItems';

/** Event payloads emitted by `ListQueryStore.events`. */
export type ListQueryStoreEvents = {
  /** Emitted whenever one or more list queries are invalidated. */
  invalidateQuery: {
    /** Fetch priority requested by the invalidation. */
    priority: FetchType;
    /** Store key for the invalidated query. */
    queryKey: string;
  };
  /** Emitted whenever one or more list-query items are invalidated. */
  invalidateItem: {
    /** Fetch priority requested by the invalidation. */
    priority: FetchType;
    /** Store key for the invalidated item. */
    itemKey: string;
    /** Partial-resource fields invalidated on this item, when applicable. */
    invalidateFields?: string[];
  };
};

type ListQueryStoreStoreEvents<ItemPayload extends ValidPayload> = {
  mutationStart: { mutationId: number; items: ItemPayload[] };
  mutationEnd: {
    mutationId: number;
    items: ItemPayload[];
    status: 'success' | 'error' | 'skipped';
  };
  /**
   * An item created offline was saved: `tempId` was replaced by
   * `finalPayload`. Emitted in every tab of the session, whichever tab sent
   * the creation.
   */
  tempEntityReconciled: { tempId: ItemPayload; finalPayload: ItemPayload };
};

type ResolvedListQueryOfflineOperations<TOfflineOperations> =
  TOfflineOperations extends null
    ? Record<never, never>
    : Exclude<TOfflineOperations, null>;

type ListQueryHasPartialResources<TPartialResources extends boolean> = [
  TPartialResources,
] extends [true]
  ? true
  : false;

type ListQueryFetchFieldsOption<TPartialResources extends boolean> =
  ListQueryHasPartialResources<TPartialResources> extends true
    ? {
        /**
         * Partial-resource fields to request.
         *
         * Pass `'*'` to fetch complete items. This option is required when
         * `partialResources` is enabled.
         */
        fields: FieldsInput;
      }
    : {
        /**
         * Partial-resource fields to request.
         *
         * Pass `'*'` to fetch complete items. This option is optional when
         * `partialResources` is not enabled.
         */
        fields?: FieldsInput;
      };

type ListQueryScheduleFetchWithFieldsOption<TPartialResources extends boolean> =
  ScheduleFetchOptions & ListQueryFetchFieldsOption<TPartialResources>;

type ListQueryScheduleListQueryFetchApi<
  QueryPayload extends ValidPayload,
  TPartialResources extends boolean,
> = {
  (
    fetchType: FetchType,
    payload: QueryPayload,
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [
          /** Number of items to request. Defaults to the store's `defaultQuerySize`. */
          size: number | undefined,
          options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
      : [
          /** Number of items to request. Defaults to the store's `defaultQuerySize`. */
          size?: number,
          options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
  ): ScheduleFetchResults;
  (
    fetchType: FetchType,
    payload: QueryPayload[],
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [
          /** Number of items to request. Defaults to the store's `defaultQuerySize`. */
          size: number | undefined,
          options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
      : [
          /** Number of items to request. Defaults to the store's `defaultQuerySize`. */
          size?: number,
          options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
  ): ScheduleFetchResults[];
};

type ListQueryScheduleItemFetchApi<
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = {
  (
    fetchType: FetchType,
    itemPayload: ItemPayload,
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
      : [options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
  ): ScheduleFetchResults;
  (
    fetchType: FetchType,
    itemPayload: ItemPayload[],
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
      : [options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
  ): ScheduleFetchResults[];
};

type ListQueryLoadMoreWithFieldsOptions<TPartialResources extends boolean> = {
  /** Number of additional items to request. Defaults to the store's `defaultQuerySize`. */
  size?: number;
} & ListQueryFetchFieldsOption<TPartialResources>;

type ListQueryLoadMoreApi<
  QueryPayload extends ValidPayload,
  TPartialResources extends boolean,
> = (
  params: QueryPayload,
  ...args: ListQueryHasPartialResources<TPartialResources> extends true
    ?
        | [size: number, options: ListQueryFetchFieldsOption<TPartialResources>]
        | [options: ListQueryLoadMoreWithFieldsOptions<TPartialResources>]
    :
        | [
            /** Number of additional items to request. Defaults to the store's `defaultQuerySize`. */
            size?: number,
            options?: ListQueryFetchFieldsOption<TPartialResources>,
          ]
        | [options?: ListQueryLoadMoreWithFieldsOptions<TPartialResources>]
) => ScheduleFetchResults;

type ListQueryAwaitListQueryFetchOptions<TPartialResources extends boolean> = {
  /** Number of items to request. Defaults to the store's `defaultQuerySize`. */
  size?: number;
  timeoutMs?: number;
} & ListQueryFetchFieldsOption<TPartialResources>;

type ListQueryAwaitListQueryFetchApi<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = (
  params: QueryPayload,
  ...args: ListQueryHasPartialResources<TPartialResources> extends true
    ? [options: ListQueryAwaitListQueryFetchOptions<TPartialResources>]
    : [options?: ListQueryAwaitListQueryFetchOptions<TPartialResources>]
) => Promise<
  | { items: []; error: StoreFetchError; hasMore: boolean }
  | {
      items: { data: ItemState; itemPayload: ItemPayload }[];
      error: null;
      hasMore: boolean;
    }
>;

type ListQueryGetQueryFromStateOrFetchOptions<
  TPartialResources extends boolean,
> = {
  /** When `true`, stale cached queries are ignored and refetched before returning. Defaults to `false`. */
  ignoreStaleState?: boolean;
  /** Number of items to request when a fetch is needed. Defaults to the store's `defaultQuerySize`. */
  size?: number;
  timeoutMs?: number;
} & ListQueryFetchFieldsOption<TPartialResources>;

type ListQueryGetQueryFromStateOrFetchApi<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = (
  params: QueryPayload,
  ...args: ListQueryHasPartialResources<TPartialResources> extends true
    ? [options: ListQueryGetQueryFromStateOrFetchOptions<TPartialResources>]
    : [options?: ListQueryGetQueryFromStateOrFetchOptions<TPartialResources>]
) => Promise<
  ResultType<
    {
      items: { data: ItemState; itemPayload: ItemPayload }[];
      hasMore: boolean;
    },
    StoreFetchError
  >
>;

type ListQueryAwaitItemFetchOptions<TPartialResources extends boolean> = {
  timeoutMs?: number;
} & ListQueryFetchFieldsOption<TPartialResources>;

type ListQueryAwaitItemFetchApi<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = (
  itemPayload: ItemPayload,
  ...args: ListQueryHasPartialResources<TPartialResources> extends true
    ? [options: ListQueryAwaitItemFetchOptions<TPartialResources>]
    : [options?: ListQueryAwaitItemFetchOptions<TPartialResources>]
) => Promise<
  { data: null; error: StoreFetchError } | { data: ItemState; error: null }
>;

type ListQueryGetItemFromStateOrFetchOptions<
  TPartialResources extends boolean,
> = {
  /** When `true`, stale cached items are ignored and refetched before returning. Defaults to `false`. */
  ignoreStaleState?: boolean;
  timeoutMs?: number;
} & ListQueryFetchFieldsOption<TPartialResources>;

type ListQueryGetItemFromStateOrFetchApi<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = (
  itemPayload: ItemPayload,
  ...args: ListQueryHasPartialResources<TPartialResources> extends true
    ? [options: ListQueryGetItemFromStateOrFetchOptions<TPartialResources>]
    : [options?: ListQueryGetItemFromStateOrFetchOptions<TPartialResources>]
) => Promise<ResultType<ItemState, StoreFetchError>>;

type ListQueryUseMultipleListQueriesApi<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = {
  <
    SelectedItem = ItemState,
    QueryMetadata extends undefined | Record<string, unknown> = undefined,
  >(
    queries: (ListQueryUseMultipleListQueriesQuery<
      QueryPayload,
      QueryMetadata
    > &
      FieldsOption<ListQueryHasPartialResources<TPartialResources>>)[],
    options?: UseMultipleListQueriesOptions<
      ItemState,
      ItemPayload,
      SelectedItem
    >,
  ): readonly TSFDUseListQueryReturn<
    SelectedItem,
    QueryPayload,
    QueryMetadata
  >[];
  <S = ItemState>(
    queries: ListQueryUseMultipleListQueriesQuery<QueryPayload, undefined>[],
    options: UseMultipleListQueriesOptions<ItemState, ItemPayload, S>,
  ): readonly TSFDUseListQueryReturn<S, QueryPayload, undefined>[];
};

type ListQueryUseListQueryApi<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = {
  <SelectedItem = ItemState>(
    payload: QueryPayload | false | null | undefined,
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [
          options: UseListQueryOptions<ItemState, ItemPayload, SelectedItem> &
            PartialResourcesHookOptions,
        ]
      : [options?: UseListQueryOptions<ItemState, ItemPayload, SelectedItem>]
  ): TSFDUseListQueryReturn<SelectedItem, QueryPayload, undefined>;
};

type ListQueryUseMultipleItemsApi<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = {
  <
    Selected = ItemState | null,
    QueryMetadata extends undefined | Record<string, unknown> = undefined,
  >(
    items: (ListQueryUseMultipleItemsQuery<ItemPayload, QueryMetadata> &
      FieldsOption<ListQueryHasPartialResources<TPartialResources>>)[],
    options?: UseMultipleItemsOptions<ItemState, Selected>,
  ): readonly TSFDUseListItemReturn<Selected, ItemPayload, QueryMetadata>[];
  <S = ItemState | null>(
    items: ListQueryUseMultipleItemsQuery<ItemPayload, undefined>[],
    options: UseMultipleItemsOptions<ItemState, S>,
  ): readonly TSFDUseListItemReturn<S, ItemPayload, undefined>[];
};

type ListQueryUseItemApi<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean,
> = {
  <Selected = ItemState | null>(
    itemPayload: ItemPayload | false | null | undefined,
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [
          options: UseItemOptions<ItemState, Selected> &
            PartialResourcesHookOptions,
        ]
      : [options?: UseItemOptions<ItemState, Selected>]
  ): TSFDUseListItemReturn<Selected, ItemPayload>;
};

type ListQueryUsePendingOfflineItemsApi<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> = {
  <SelectedItem = ItemState>(
    options?: UsePendingOfflineItemsOptions<
      ItemState,
      ItemPayload,
      SelectedItem
    >,
  ): TSFDUsePendingOfflineItemsReturn<SelectedItem, ItemPayload>;
};

type ListQueryFilterQuery<QueryPayload extends ValidPayload> = (
  params: QueryPayload,
  data: TSFDListQuery<QueryPayload>,
  queryKey: string,
) => boolean;

type ListQueryRevalidateOnSuccessOption<QueryPayload extends ValidPayload> =
  | boolean
  | 'queries'
  | ListQueryFilterQuery<QueryPayload>
  | { queries: ListQueryFilterQuery<QueryPayload>; items?: boolean };

type ListQueryFilterItem<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> = (itemPayload: ItemPayload, itemState: ItemState) => boolean;

type ListQueryMutationPayload<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> =
  | ItemPayload
  | ItemPayload[]
  | ListQueryFilterItem<ItemState, ItemPayload>
  | null;

type ListQueryMutationPayloadToUse<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> = ItemPayload | ItemPayload[] | ListQueryFilterItem<ItemState, ItemPayload>;

type ListQueryMutationArgsBase<
  T,
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TMutationExtraArgs extends unknown[] = [],
> = {
  /**
   * Applies optimistic updates for the affected item payloads before the
   * mutation runs. Return `false` to cancel the mutation before the async
   * mutation function is called.
   */
  optimisticUpdate?: (
    payload: ListQueryMutationPayloadToUse<ItemState, ItemPayload>,
  ) => void | boolean;
  /**
   * Performs the server mutation for the affected item payloads. With an
   * `offline` descriptor, an item created offline whose creation was saved
   * since the call (e.g. during the `debounce` window) is passed with its
   * final payload, and `ctx.offlineInput` is the `offline` input with the
   * temp payloads the operation declares replaced the same way, so build the
   * request from these arguments. Other temp payloads the request references
   * are not rewritten: resolve them with `resolveTempItemPayload` of their
   * store.
   */
  mutation: (
    payload: ListQueryMutationPayloadToUse<ItemState, ItemPayload>,
    ...args: TMutationExtraArgs
  ) => Promise<T>;
  /**
   * Controls query and item invalidation after a successful online mutation.
   *
   * Use `true` to invalidate affected items and all queries, `'queries'` to
   * invalidate only queries, a query filter to invalidate affected items and
   * matching queries, or `{ queries, items }` to choose both explicitly.
   */
  revalidateOnSuccess?: ListQueryRevalidateOnSuccessOption<QueryPayload>;
  /**
   * Called after a successful online mutation, with the same final payload
   * and context as `mutation` (e.g. `ctx.offlineInput`) for an item whose
   * creation was saved since the call.
   */
  onSuccess?: (
    response: UnwrapTSDFResult<Awaited<T>>,
    payload: ListQueryMutationPayloadToUse<ItemState, ItemPayload>,
    ...args: TMutationExtraArgs
  ) => void;
  /** Called after a failed or skipped mutation. */
  onError?: (error: StoreMutationError | MutationSkipped) => void;
  /**
   * Passes `{ silentErrors: true }` to `onMutationError`.
   *
   * The handler is still called so centralized logging and recovery can run,
   * but UI handlers can suppress user-facing notifications.
   */
  silentErrors?: boolean;
  /** Debounces mutations with the same context and payload. Superseded calls are skipped. */
  debounce?: { context: string; payload: unknown; ms: number };
};

type ListQueryOnlineMutationArgs<
  T,
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> = ListQueryMutationArgsBase<T, ItemState, QueryPayload, ItemPayload> & {
  offline?: undefined;
  upload?: undefined;
};

type ListQueryOfflineMutationArgs<
  T,
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  >,
  TName extends OfflineOperationName<TOfflineOperations> =
    OfflineOperationName<TOfflineOperations>,
> = ListQueryMutationArgsBase<
  T,
  ItemState,
  QueryPayload,
  ItemPayload,
  [ctx: OfflineOperationDirectMutationContext<TOfflineOperations, TName>]
> & {
  /**
   * Queues this mutation through the store's registered offline operation when
   * the session is offline or the direct request fails with an offline outage.
   *
   * When it runs directly, the uploads the operation declares with
   * `dependsOnUploads` are uploaded first and passed to `mutation` as
   * `ctx.uploads.resolvedRefsById`. They are deleted once `mutation`
   * succeeds, and kept for the replay when the mutation is queued instead.
   * `mutation` and `onSuccess` also get this input as `ctx.offlineInput`, as
   * `execute` would get it on replay.
   */
  offline: TOfflineOperations extends null
    ? never
    : OfflineMutationInput<Exclude<TOfflineOperations, null>, TName>;
  /** Files to attach if this mutation is queued for offline replay. */
  upload?: OfflineMutationUploadsInput;
};

/**
 * {@link ListQueryOfflineMutationArgs} whose `offline` descriptor may be
 * `undefined`, for calls that only queue offline in some cases.
 */
type ListQueryOptionalOfflineMutationArgs<
  T,
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  >,
  TName extends OfflineOperationName<TOfflineOperations> =
    OfflineOperationName<TOfflineOperations>,
> = ListQueryMutationArgsBase<
  T,
  ItemState,
  QueryPayload,
  ItemPayload,
  [ctx?: OfflineOperationDirectMutationContext<TOfflineOperations, TName>]
> & {
  /**
   * Queues this mutation through the store's registered offline operation when
   * the session is offline or the direct request fails with an offline outage.
   * `undefined` runs it as a plain online mutation.
   *
   * When it is set and the mutation runs directly, `mutation` gets the
   * offline context as its second argument (`onSuccess` as its third), as
   * with a required `offline` descriptor. It is `undefined` when `offline` is
   * `undefined`.
   */
  offline?: TOfflineOperations extends null
    ? never
    :
        | OfflineMutationInput<Exclude<TOfflineOperations, null>, TName>
        | undefined;
  /**
   * Files to attach if this mutation is queued for offline replay. Ignored
   * when `offline` is `undefined`.
   */
  upload?: OfflineMutationUploadsInput;
};

type ListQueryPerformMutationApi<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  >,
> = {
  /**
   * Runs a list-query mutation for existing item payloads or an item filter.
   *
   * Returns the direct server result when offline replay is not configured for
   * this call.
   */
  <T>(
    payload: ListQueryMutationPayloadToUse<ItemState, ItemPayload>,
    args: ListQueryOnlineMutationArgs<T, ItemState, QueryPayload, ItemPayload>,
  ): Promise<
    ResultType<
      UnwrapTSDFResult<Awaited<T>>,
      StoreMutationError | MutationSkipped
    >
  >;
  /**
   * Runs a list-query mutation for existing item payloads or an item filter,
   * with durable offline queueing as a fallback.
   *
   * When the mutation is queued, the result is `{ kind: 'queued' }` instead of
   * the server payload.
   */
  <
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  >(
    payload: ListQueryMutationPayloadToUse<ItemState, ItemPayload>,
    args: ListQueryOfflineMutationArgs<
      T,
      ItemState,
      QueryPayload,
      ItemPayload,
      TOfflineOperations,
      TName
    >,
  ): Promise<
    ResultType<
      OfflineMutationResult<UnwrapTSDFResult<Awaited<T>>>,
      StoreMutationError | MutationSkipped
    >
  >;
  /**
   * Runs a list-query mutation with no current item target.
   *
   * Use this for create mutations that do not have a pre-generated item payload
   * yet. Optimistic updates are not available without a target payload.
   */
  <T>(
    payload: null,
    args: Omit<
      ListQueryOnlineMutationArgs<T, ItemState, QueryPayload, ItemPayload>,
      'optimisticUpdate'
    >,
  ): Promise<
    ResultType<
      UnwrapTSDFResult<Awaited<T>>,
      StoreMutationError | MutationSkipped
    >
  >;
  /**
   * Runs an offline-capable list-query mutation with no current item target.
   *
   * Use this for create mutations that do not have a pre-generated item payload
   * yet. When the mutation is queued, the result is `{ kind: 'queued' }`.
   */
  <
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  >(
    payload: null,
    args: Omit<
      ListQueryOfflineMutationArgs<
        T,
        ItemState,
        QueryPayload,
        ItemPayload,
        TOfflineOperations,
        TName
      >,
      'optimisticUpdate'
    >,
  ): Promise<
    ResultType<
      OfflineMutationResult<UnwrapTSDFResult<Awaited<T>>>,
      StoreMutationError | MutationSkipped
    >
  >;
  /**
   * Runs a list-query mutation for existing item payloads or an item filter,
   * whose `offline` descriptor may be `undefined`
   * (`offline: descriptor | undefined`), so one call covers mutations that
   * only queue offline in some cases.
   *
   * The success value is the direct server result when `offline` is
   * `undefined`, and an `OfflineMutationResult` (`{ kind: 'online', data }` or
   * `{ kind: 'queued' }`) otherwise.
   */
  <
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  >(
    payload: ListQueryMutationPayloadToUse<ItemState, ItemPayload>,
    args: ListQueryOptionalOfflineMutationArgs<
      T,
      ItemState,
      QueryPayload,
      ItemPayload,
      TOfflineOperations,
      TName
    >,
  ): Promise<
    ResultType<
      | UnwrapTSDFResult<Awaited<T>>
      | OfflineMutationResult<UnwrapTSDFResult<Awaited<T>>>,
      StoreMutationError | MutationSkipped
    >
  >;
  /**
   * Runs a list-query mutation whose target may be `null` (no current item
   * target) and whose `offline` descriptor may be `undefined`. Optimistic
   * updates are not available, since the target may have no payload.
   *
   * The success value is the direct server result when `offline` is
   * `undefined`, and an `OfflineMutationResult` (`{ kind: 'online', data }` or
   * `{ kind: 'queued' }`) otherwise.
   */
  <
    T,
    TName extends OfflineOperationName<TOfflineOperations> =
      OfflineOperationName<TOfflineOperations>,
  >(
    payload: ListQueryMutationPayload<ItemState, ItemPayload>,
    args: Omit<
      ListQueryOptionalOfflineMutationArgs<
        T,
        ItemState,
        QueryPayload,
        ItemPayload,
        TOfflineOperations,
        TName
      >,
      'optimisticUpdate'
    >,
  ): Promise<
    ResultType<
      | UnwrapTSDFResult<Awaited<T>>
      | OfflineMutationResult<UnwrapTSDFResult<Awaited<T>>>,
      StoreMutationError | MutationSkipped
    >
  >;
};

type ListQueryUpdateItemStateApi<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> = (
  itemIds:
    | ItemPayload
    | ItemPayload[]
    | ListQueryFilterItem<ItemState, ItemPayload>,
  produceNewData: (
    draftData: ItemState,
    itemPayload: ItemPayload,
  ) => void | ItemState,
  options?: { ifNothingWasUpdated?: () => void },
) => boolean;

type ListQueryAddItemToStateApi<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> = (
  itemPayload: ItemPayload,
  data: ItemState,
  options?: {
    /** Queries that receive the item, and where it is inserted in them. */
    addItemToQueries?: ListQueryAddItemToQueries<QueryPayload, ItemPayload>;
  },
) => void;

type ListQueryDeleteItemStateApi<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> = (
  itemId:
    | ItemPayload
    | ItemPayload[]
    | ListQueryFilterItem<ItemState, ItemPayload>,
) => void;

type ListQueryInvalidateQueryAndItemsArgs<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> =
  | {
      /** Invalidate every cached query and every cached item. */
      all: true;
      /** Fetch priority used for refetches triggered by this invalidation. Defaults to `highPriority`. */
      type?: FetchType;
      /**
       * Partial-resource fields to invalidate on matching items.
       *
       * Omit to invalidate the full item data.
       */
      fields?: string[];
      /** Not allowed when invalidating every query and item. */
      itemPayload?: undefined;
      /** Not allowed when invalidating every query and item. */
      queryPayload?: undefined;
    }
  | {
      /** Leave unset when invalidating selected queries or items. */
      all?: undefined;
      /**
       * Items to invalidate.
       *
       * Pass one payload, many payloads, a predicate over cached items, or
       * `false` to skip item invalidation.
       */
      itemPayload:
        | ItemPayload
        | ItemPayload[]
        | ListQueryFilterItem<ItemState, ItemPayload>
        | false;
      /**
       * Queries to invalidate.
       *
       * Pass one payload, many payloads, a predicate over cached queries, or
       * `false` to skip query invalidation.
       */
      queryPayload:
        | QueryPayload
        | QueryPayload[]
        | ListQueryFilterQuery<QueryPayload>
        | false;
      /** Fetch priority used for refetches triggered by this invalidation. Defaults to `highPriority`. */
      type?: FetchType;
      /**
       * Partial-resource fields to invalidate on matching items.
       *
       * Omit to invalidate the full item data.
       */
      fields?: string[];
    };

/** Public API returned by `createListQueryStore(...)`. */
export type ListQueryStore<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean = false,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  > = null,
> = {
  /** Underlying t-state store containing raw cached queries and items. */
  store: Store<TSFDListQueryState<ItemState, QueryPayload, ItemPayload>>;
  /** Invalidation event emitter used by hooks and integrations. */
  events: Emitter<ListQueryStoreEvents>;
  /** Mutation lifecycle event emitter for observers and tests. */
  storeEvents: Emitter<ListQueryStoreStoreEvents<ItemPayload>>;
  /** Query keys that have been explicitly invalidated and are awaiting refresh. */
  readonly queryInvalidationWasTriggered: Set<string>;
  /** Item keys that have been explicitly invalidated and are awaiting refresh. */
  readonly itemInvalidationWasTriggered: Set<string>;
  /** Clears in-memory state and cancels store-local runtime state. */
  reset: () => void;
  /** Unregisters listeners and releases resources owned by this store. */
  dispose: () => void;
  /** Schedules a list-query fetch with the requested priority. */
  scheduleListQueryFetch: ListQueryScheduleListQueryFetchApi<
    QueryPayload,
    TPartialResources
  >;
  /** Reads one cached query directly from store state. */
  getQueryState: (
    params: QueryPayload,
  ) => TSFDListQuery<QueryPayload> | undefined;
  /** Returns the stable cache key for a query payload. */
  getQueryKey: (params: QueryPayload) => string;
  /** Reads many cached queries directly from store state. */
  getQueriesState: (
    params: QueryPayload[] | ListQueryFilterQuery<QueryPayload>,
  ) => { query: TSFDListQuery<QueryPayload>; key: string }[];
  /** Finds cached queries that currently include the item payload. */
  getQueriesRelatedToItem: (
    itemPayload: ItemPayload,
  ) => { query: TSFDListQuery<QueryPayload>; key: string }[];
  /** Waits for a list-query fetch to settle and returns query data or a fetch error. */
  awaitListQueryFetch: ListQueryAwaitListQueryFetchApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources
  >;
  /** Returns a cached query when usable, otherwise fetches it first. */
  getQueryFromStateOrFetch: ListQueryGetQueryFromStateOrFetchApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources
  >;
  /** Loads query payloads from persistent storage into memory when available. */
  preloadQueryFromStorage: (
    params: QueryPayload | QueryPayload[],
  ) => Promise<PersistentStoragePreloadResult<QueryPayload>[]>;
  /** Fetches and appends the next page for a list query. */
  loadMore: ListQueryLoadMoreApi<QueryPayload, TPartialResources>;
  /** Returns the stable cache key for an item payload. */
  getItemKey: (params: ItemPayload) => string;
  /** Reads one or many cached items directly from store state. */
  getItemState: {
    (itemPayload: ItemPayload): ItemState | null | undefined;
    (
      itemPayload: ItemPayload[] | ListQueryFilterItem<ItemState, ItemPayload>,
    ): { payload: ItemPayload; data: ItemState }[];
  };
  /** React hook for locally pending offline items in this store. */
  usePendingOfflineItems: ListQueryUsePendingOfflineItemsApi<
    ItemState,
    ItemPayload
  >;
  /** Returns offline sync metadata for this store's tracked entities. */
  getOfflineEntities: () => GlobalOfflineEntity[];
  /** React hook subscribing to this store's offline entity metadata. */
  useOfflineEntities: () => readonly GlobalOfflineEntity[];
  /**
   * React hook returning the offline sync state of one item, or `null` when
   * the item has nothing queued and no manual resolution waiting. The
   * component re-renders only when that item's own state changes, so it is
   * suited for per-row sync badges.
   */
  useItemOfflineState: (
    itemPayload: ItemPayload | false | null | undefined,
  ) => ItemOfflineState | null;
  /** Non-reactive version of `useItemOfflineState`, for event handlers. */
  getItemOfflineState: (itemPayload: ItemPayload) => ItemOfflineState | null;
  /**
   * Returns the final payload of an item created offline once the server
   * saved it (in this tab or another one), for code that still holds its
   * temporary payload. Returns the given payload while it was not replaced,
   * or when it is not a temporary payload. The mapping is kept in memory for
   * the session (the 1000 most recent creations of the store); subscribe to
   * `storeEvents` `tempEntityReconciled` to be told when it happens.
   */
  resolveTempItemPayload: (itemPayload: ItemPayload) => ItemPayload;
  /** React hook subscribing to manual offline resolutions for this store. */
  useOfflineResolutions: () => readonly OfflineResolutionRecord[];
  /** Returns manual offline resolutions for this store. */
  getOfflineResolutions: () => OfflineResolutionRecord[];
  /** Parses a stored offline conflict into the operation-specific conflict shape. */
  parseOfflineResolutionConflict: (
    resolution: OfflineResolutionRecord,
  ) => ParsedOfflineResolutionConflictResultForStore<
    ResolvedListQueryOfflineOperations<TOfflineOperations>
  >;
  /** Applies a retry/discard/requeue/commit action to a pending offline resolution. */
  resolveOfflineResolution: <
    TName extends keyof ResolvedListQueryOfflineOperations<TOfflineOperations> &
      string,
  >(
    resolutionId: string,
    operationName: TName,
    resolution: OfflineResolutionActionForOperation<
      ResolvedListQueryOfflineOperations<TOfflineOperations>,
      TName
    >,
  ) => Promise<void> | void;
  /** Loads item payloads from persistent storage into memory when available. */
  preloadItemFromStorage: (
    params: ItemPayload | ItemPayload[],
  ) => Promise<PersistentStoragePreloadResult<ItemPayload>[]>;
  /** Schedules an item fetch with the requested priority. */
  scheduleItemFetch: ListQueryScheduleItemFetchApi<
    ItemPayload,
    TPartialResources
  >;
  /** Waits for an item fetch to settle and returns data or a fetch error. */
  awaitItemFetch: ListQueryAwaitItemFetchApi<
    ItemState,
    ItemPayload,
    TPartialResources
  >;
  /** Returns cached item data when usable, otherwise fetches it first. */
  getItemFromStateOrFetch: ListQueryGetItemFromStateOrFetchApi<
    ItemState,
    ItemPayload,
    TPartialResources
  >;
  /** Invalidates selected queries and items together. Defaults to `highPriority`. */
  invalidateQueryAndItems: (
    args: ListQueryInvalidateQueryAndItemsArgs<
      ItemState,
      QueryPayload,
      ItemPayload
    >,
  ) => void;
  /** Marks cached items stale and schedules refetches for active subscriptions. Defaults to `highPriority`. */
  invalidateItem: (
    itemId:
      | ItemPayload
      | ItemPayload[]
      | ListQueryFilterItem<ItemState, ItemPayload>,
    /** Fetch priority used for refetches triggered by this invalidation. Defaults to `highPriority`. */
    priority?: FetchType,
  ) => void;
  /** Marks one or more items as mutating and returns a function that ends the mutation. */
  startItemMutation: (
    itemId:
      | ItemPayload
      | ItemPayload[]
      | ListQueryFilterItem<ItemState, ItemPayload>,
  ) => () => void;
  /** Applies an immutable update to one or more cached list-query items. */
  updateItemState: ListQueryUpdateItemStateApi<ItemState, ItemPayload>;
  /** Adds or replaces one cached item directly in state. */
  addItemToState: ListQueryAddItemToStateApi<
    ItemState,
    QueryPayload,
    ItemPayload
  >;
  /** Deletes one cached item directly from state and query membership. */
  deleteItemState: ListQueryDeleteItemStateApi<ItemState, ItemPayload>;
  /**
   * Runs the full mutation lifecycle: optional optimistic update, async
   * mutation, rollback/error handling, revalidation, and offline queue fallback.
   */
  performMutation: ListQueryPerformMutationApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >;
  /**
   * Cancels the `performMutation` call waiting for the debounce window of the
   * `debounce` group with this `context` and `payload`, e.g. an edit of an
   * item deleted within the window. The call never runs its mutation (nor is
   * queued offline) and resolves `Err(mutationSkipped)`, and the optimistic
   * updates of the group (the call and the calls it superseded) are reverted
   * as on a failure. Call it before starting the mutation that replaces it.
   *
   * Returns `false` when no call of the group is waiting, e.g. its mutation
   * already started, which is not cancelled.
   */
  cancelDebouncedMutation: (debounce: MutationDebounceKey) => boolean;
  /** React hook for subscribing to many list queries at once. */
  useMultipleListQueries: ListQueryUseMultipleListQueriesApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources
  >;
  /** React hook for subscribing to one list query. */
  useListQuery: ListQueryUseListQueryApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources
  >;
  /** React hook for subscribing to many list-query items at once. */
  useMultipleItems: ListQueryUseMultipleItemsApi<
    ItemState,
    ItemPayload,
    TPartialResources
  >;
  /** React hook for subscribing to one list-query item. */
  useItem: ListQueryUseItemApi<ItemState, ItemPayload, TPartialResources>;
  /** React hook for selecting the first cached item matching a predicate. */
  useFindItem: <SelectedItem = ItemState | null>(
    findItemFn: (item: ItemState, itemPayload: ItemPayload) => boolean,
    options?: {
      /** Maps the matched item before it is returned from the hook. */
      selector?: (data: ItemState, id: ItemPayload) => SelectedItem;
    },
  ) => SelectedItem | null;
  /** Notifies the store that a shared transport reconnected and should revalidate active data. */
  onTransportReconnect: () => void;
};

/** Details passed when list-query cache-limit cleanup evicts cached items or queries. */
export type ListQueryStateCleanup<
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> = {
  /** Cleanup trigger that removed these records. */
  reason: 'cacheLimitEviction';
  /** Item store keys removed from state. */
  itemKeys: string[];
  /** Original item payloads removed from state. */
  itemPayloads: ItemPayload[];
  /** Query store keys removed from state. */
  queryKeys: string[];
  /** Original query payloads removed from state. */
  queryPayloads: QueryPayload[];
};

const EMPTY_LIST_QUERY_OFFLINE_OPERATIONS = {};

const noPartialResourcesFieldsOptionError =
  'fields option is required when partialResources is enabled';

type FetchListFnSizeMode<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> = (
  payload: QueryPayload,
  size: number,
  options: { signal: AbortSignal; fields?: string[] },
) => Promise<MaybeTSDFResult<FetchListFnReturn<ItemState, ItemPayload>>>;

type FetchListFnOffsetMode<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> = (
  payload: QueryPayload,
  pagination: { offset: number; limit: number },
  options: { signal: AbortSignal; fields?: string[] },
) => Promise<MaybeTSDFResult<FetchListFnReturn<ItemState, ItemPayload>>>;

type ListQuerySnapshotItemEntry<
  ItemState extends ValidStoreState,
  ItemPayload extends ValidPayload,
> = {
  itemKey: string;
  item: ItemState | null;
  itemQuery: TSDFItemQuery<ItemPayload> | null;
  /**
   * The sender's loaded-fields metadata, published as-is: `undefined` means
   * the sender has no metadata for the item (`inferFields` governs), while an
   * explicit `[]` means the item is fully invalidated on the sender and it
   * vouches for nothing.
   */
  loadedFields: ItemLoadedFields | undefined;
};

/** @internal */
export type ListQueryBrowserTabsMessage<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
> =
  | (BrowserTabsMessageMeta & {
      kind: 'list-query-snapshot';
      queryKey: string;
      consistency: SnapshotConsistency;
      query: TSFDListQuery<QueryPayload>;
      items: ListQuerySnapshotItemEntry<ItemState, ItemPayload>[];
      /**
       * Items the sender invalidated because the fetch behind this snapshot,
       * started at `fetchStartedAt`, returned the complete list without them
       * and asked for it (`invalidateDroppedItems`). Receivers invalidate
       * their own cached copies too.
       */
      droppedItems?: { itemKeys: string[]; fetchStartedAt: number };
    })
  | (BrowserTabsMessageMeta & {
      kind: 'list-item-snapshot';
      itemKey: string;
      consistency: SnapshotConsistency;
      item: ItemState | null;
      itemQuery: TSDFItemQuery<ItemPayload> | null;
      /** See {@link ListQuerySnapshotItemEntry.loadedFields}. */
      loadedFields: ItemLoadedFields | undefined;
    })
  | (BrowserTabsMessageMeta & {
      kind: 'fetch-start';
      targetKey: string;
      requestIds: string[];
      startedAt: number;
    })
  | (BrowserTabsMessageMeta & {
      kind: 'fetch-success';
      targetKey: string;
      requestIds: string[];
      startedAt: number;
      duration: number;
    });

type ListQueryStoreOptionsBase<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean = false,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  > = null,
  StorageState = unknown,
> = {
  /**
   * Stable id for this logical list-query store. Used for debug labels,
   * persistence namespaces, and browser tab sync.
   */
  id: string;
  /** Shared global store manager providing session scoping and error normalization. */
  storeManager: StoreManager;
  /** Fetches one item by payload. Required when items can be loaded outside list pages. */
  fetchItemFn?: (
    payload: ItemPayload,
    options: { signal: AbortSignal; fields?: string[] },
  ) => Promise<MaybeTSDFResult<ItemState>>;
  /** Optional batch fetch function for fetching multiple items at once. */
  batchFetchItemFn?: (
    requests: { payload: ItemPayload; fields?: string[] }[],
    options: { signal: AbortSignal; batchKey: string },
  ) => Promise<
    MaybeTSDFResult<Map<ItemPayload, MaybeTSDFResult<ItemState> | Error>>
  >;
  /** Optional function to group item batch fetches by key. When omitted, all batched items share one default batch key. Return false to fetch individually. */
  getItemsBatchKey?: (payload: ItemPayload) => string | false;
  /** Default number of items requested by list-query fetches. Defaults to 50. */
  defaultQuerySize?: number;
  /** Max items per item batch. Defaults to 50. Triggers an immediate fetch when reached. */
  maxItemBatchSize?: number;
  /** Maximum number of cached items kept in memory. Defaults to 5,000. Item pressure may evict whole inactive queries to avoid leaving cached queries partially loaded. */
  maxItems?: number;
  /** Maximum number of cached queries kept in memory. Defaults to 1,000. Inactive queries are evicted in LRU order while mounted hook queries stay protected. */
  maxQueries?: number;
  /** Called when cache-limit eviction removes items or queries from in-memory state. */
  onStateCleanup?: (
    cleanup: ListQueryStateCleanup<QueryPayload, ItemPayload>,
  ) => void;
  /** Treats refetches as real-time driven, disabling stale mount refetches by default. Defaults to `false`. */
  usesRealTimeUpdates?: boolean;
  /** @internal */
  '~test'?: {
    initialData?: ListQueryStoreInitialData<
      ItemState,
      QueryPayload,
      ItemPayload
    >;
    initialRefetchOnMount?: FetchType | false;
    initialLastFetchStartTime?: number;
    getWindowIsFocused?: () => boolean;
    onWindowFocus?: (handler: () => void) => () => void;
    onWindowFocusChange?: (handler: () => void) => () => void;
    browserTabsTransportFactory?: BrowserTabsTransportFactory;
    browserTabsPriorityTimings?: BrowserTabsPriorityTimings;
    browserTabsLeadershipTimings?: BrowserTabsPriorityTimings;
    onReceiveRemoteMsg?: (
      message: ListQueryBrowserTabsMessage<
        ItemState,
        QueryPayload,
        ItemPayload
      >,
    ) => void;
    onSessionKeyChanged?: (event: TestSessionKeyChangedEvent) => void;
    onOfflineTimelineEvent?: (event: TestOfflineTimelineEvent) => void;
  };
  /** Overrides the manager's default minimum interval between low-priority fetches for this store. */
  lowPriorityThrottleMs?: number;
  /** Overrides the manager's default coalescing window for this store. */
  baseCoalescingWindowMs?: number;
  /** Delay applied to medium-priority requests before they enter the scheduler. */
  mediumPriorityDelayMs?: number;
  /** Computes a per-fetch throttle for real-time updates using recent fetch cost and focus state. */
  dynamicRealtimeThrottleMs?: (params: {
    lastFetchDuration: number;
    windowIsNotFocused: boolean;
  }) => number;
  /** Store-level focus revalidation policy. Overrides the manager default. */
  revalidateOnWindowFocus?: boolean | (() => boolean);
  /** Reconnect-specific cooldown. Defaults to 2,000ms. The first reconnect revalidates immediately;
   * additional reconnects within the cooldown are coalesced into one trailing
   * revalidation. Recovering from offline mode waits one cooldown for a
   * reconnect before revalidating, so the two share one revalidation. Set to
   * `0` to disable this cooldown. */
  transportReconnectCooldownMs?: number;
  /** Rules that keep cached query membership in sync after item updates. */
  optimisticListUpdates?: OptimisticListUpdate<
    ItemState,
    QueryPayload,
    ItemPayload
  >[];
  /** Called when an already-loaded query is invalidated. */
  onInvalidateQuery?: OnListQueryInvalidate<QueryPayload>;
  /**
   * Called when an already-loaded item is invalidated, including an item the
   * store invalidates by itself because a `fetchListFn` response with
   * `invalidateDroppedItems` no longer has it (see `docs/invalidation.md`).
   * Not called for an item the invalidation leaves alone: an unsent offline
   * creation (see `docs/offline.md`).
   */
  onInvalidateItem?: OnListQueryItemInvalidate<ItemState, ItemPayload>;
  /** Observes request scheduler lifecycle events for this store. */
  onSchedulerEvent?: (
    event: RequestSchedulerEvents,
    data?: RequestSchedulerEventData,
  ) => void;
  /**
   * Store-specific mutation error handler.
   *
   * Overrides the manager fallback. Use `null` to disable inherited mutation
   * error handling for this store.
   */
  onMutationError?:
    | ((error: unknown, options: StoreMutationErrorOptions) => void)
    | null;
  /** Opt-in hook-level query derivation from locally materialized items. */
  derivedQueries?: DerivedQueriesConfig<ItemState, QueryPayload, ItemPayload>;
  /** Converts a query payload to the stable cache key used by this store. */
  getQueryKey?: (params: QueryPayload) => ValidPayload | unknown[];
  /** Converts an item payload to the stable cache key used by this store. */
  getItemKey?: (params: ItemPayload) => ValidPayload | unknown[];
  /** Opt-in persistent storage configuration. When provided, cached items and queries
   * are loaded from storage on first read and saved back on successful fetches.
   * Session scoping always reuses this store manager's `getSessionKey`, and the
   * persisted namespace always reuses this store's `id`. */
  persistentStorage?: ListQueryPersistentStorageConfig<
    ItemState,
    QueryPayload,
    ItemPayload,
    StorageState,
    TOfflineOperations
  >;
} & ([TPartialResources] extends [true]
  ? { partialResources: PartialResourcesConfig<ItemState> }
  : { partialResources?: undefined });

/** Options used to create a list-query store. */
export type ListQueryStoreOptions<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean = false,
  TOffsetPagination extends boolean = false,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  > = null,
  StorageState = unknown,
> = ListQueryStoreOptionsBase<
  ItemState,
  QueryPayload,
  ItemPayload,
  TPartialResources,
  TOfflineOperations,
  StorageState
> &
  ([TOffsetPagination] extends [true]
    ? {
        /** Fetches one offset-paginated list query page. */
        fetchListFn: FetchListFnOffsetMode<
          ItemState,
          QueryPayload,
          ItemPayload
        >;
        /** Enables offset-pagination behavior and invalidation sizing. */
        offsetPagination: OffsetPaginationConfig;
      }
    : {
        /** Fetches one size-based list query page. */
        fetchListFn: FetchListFnSizeMode<ItemState, QueryPayload, ItemPayload>;
        /** Not allowed unless offset pagination is enabled. */
        offsetPagination?: undefined;
      });

export function createListQueryStore<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  TPartialResources extends boolean = false,
  TOffsetPagination extends boolean = false,
  TOfflineOperations extends ListQueryOfflineOperationsConfig<
    ItemState,
    QueryPayload,
    ItemPayload
  > = null,
  StorageState = unknown,
>(
  storeOptions: ListQueryStoreOptions<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources,
    TOffsetPagination,
    TOfflineOperations,
    StorageState
  >,
): ListQueryStore<
  ItemState,
  QueryPayload,
  ItemPayload,
  TPartialResources,
  TOfflineOperations
> {
  const {
    id,
    storeManager,
    fetchItemFn,
    batchFetchItemFn,
    getItemsBatchKey,
    defaultQuerySize = 50,
    maxItemBatchSize = 50,
    maxItems = 5_000,
    maxQueries = 1_000,
    onStateCleanup,
    usesRealTimeUpdates = false,
    '~test': testOptions,
    lowPriorityThrottleMs: storeLowPriorityThrottleMs,
    baseCoalescingWindowMs: storeBaseCoalescingWindowMs,
    mediumPriorityDelayMs,
    dynamicRealtimeThrottleMs,
    revalidateOnWindowFocus,
    transportReconnectCooldownMs = 2_000,
    optimisticListUpdates,
    onInvalidateQuery,
    onInvalidateItem,
    onSchedulerEvent,
    onMutationError,
    derivedQueries,
    getQueryKey: customGetQueryKey,
    getItemKey: customGetItemKey,
    partialResources,
    persistentStorage: persistentStorageConfig,
  } = storeOptions;

  const lowPriorityThrottleMs =
    storeLowPriorityThrottleMs ??
    storeManager.storeDefaults.lowPriorityThrottleMs;
  const baseCoalescingWindowMs =
    storeBaseCoalescingWindowMs ??
    storeManager.storeDefaults.baseCoalescingWindowMs;
  const resolvedDynamicRealtimeThrottleMs =
    dynamicRealtimeThrottleMs ??
    storeManager.storeDefaults.dynamicRealtimeThrottleMs;
  const blockWindowClose = storeManager.storeDefaults.blockWindowClose;
  const resolvedRevalidateOnWindowFocus =
    revalidateOnWindowFocus ??
    storeManager.storeDefaults.revalidateOnWindowFocus;
  const resolvedOnMutationError = resolveManagerFallback(
    onMutationError,
    storeManager.onMutationError,
  );

  let remoteApplyDepth = 0;
  let currentBroadcastConsistency: SnapshotConsistency = 'confirmed';
  const lastQuerySyncVersions = new Map<string, BrowserTabsSyncVersion>();
  const lastItemSyncVersions = new Map<string, BrowserTabsSyncVersion>();
  /**
   * Latest confirmed sibling-tab snapshots ignored because a local item
   * mutation was in flight. Once those mutations end, the affected items and
   * queries are revalidated unless the local state already matches the
   * snapshot, so the tabs converge again.
   */
  const ignoredConfirmedItemSnapshots = new Map<string, ItemState | null>();
  const ignoredConfirmedQuerySnapshots = new Map<
    string,
    Extract<
      ListQueryBrowserTabsMessage<ItemState, QueryPayload, ItemPayload>,
      { kind: 'list-query-snapshot' }
    >
  >();
  const offlineOverlayStore = new Store<
    Record<string, ListQueryOfflineOverlay<ItemState, ItemPayload>>
  >({ debugName: `${id}:list-query-offline-overlays`, state: () => ({}) });
  offlineOverlayStore.initializeStore();
  let offlineOverlaySessionKey: string | null = null;
  // Items that only exist locally: offline creations the server has not
  // confirmed yet (still queued, or waiting for a manual resolution), of a
  // temp entity or of an item with an id the app generated. They cannot be
  // refetched, so invalidations skip them.
  const unsentCreationItemKeys = new Set<string>();
  const itemCacheRuntime = createLruCacheRuntime();
  const queryCacheRuntime = createLruCacheRuntime();

  const offsetPagination: OffsetPaginationConfig | undefined =
    storeOptions.offsetPagination;

  const normalizedFetchListFn = storeOptions.offsetPagination
    ? (
        payload: QueryPayload,
        offset: number,
        limit: number,
        fetchOptions: { signal: AbortSignal; fields?: string[] },
      ) => storeOptions.fetchListFn(payload, { offset, limit }, fetchOptions)
    : (
        payload: QueryPayload,
        _offset: number,
        limit: number,
        fetchOptions: { signal: AbortSignal; fields?: string[] },
      ) => storeOptions.fetchListFn(payload, limit, fetchOptions);
  type State = TSFDListQueryState<ItemState, QueryPayload, ItemPayload>;

  function normalizeFieldsOption(
    fields: FieldsInput | undefined,
  ): string[] | undefined {
    if (partialResources && fields === undefined) {
      throw new Error(noPartialResourcesFieldsOptionError);
    }

    if (fields === '*') return undefined;

    return fields;
  }

  const resolvedOfflineSession = resolveStoreManagerOfflineSession(
    storeManager,
    id,
    persistentStorageConfig?.offline !== undefined,
  );
  const getSessionKeyForRuntime =
    import.meta.env.TEST && testOptions
      ? wrapGetSessionKeyForTest(
          storeManager.getSessionKey,
          testOptions.onSessionKeyChanged,
        )
      : storeManager.getSessionKey;
  const errorNormalizer = storeManager.errorNormalizer;
  const resolvedOfflineSessionForPersistentStorage =
    persistentStorageConfig?.offline === undefined
      ? undefined
      : (() => {
          if (resolvedOfflineSession === null) {
            throw new Error(
              `[tsdf] Store "${id}" requires an offline session but none was configured on the store manager`,
            );
          }

          return resolvedOfflineSession;
        })();

  const globalDisableRefetchOnMount = usesRealTimeUpdates;
  // WORKAROUND: The public persistent-storage config intentionally omits the
  // manager-owned offline session, so stores reattach that resolved session at
  // runtime before passing the config to persistence internals.
  const resolvedPersistentStorageConfig: ResolvedListQueryPersistentStorageConfig<
    ItemState,
    QueryPayload,
    ItemPayload,
    StorageState,
    TOfflineOperations
  > | null = persistentStorageConfig
    ? __LEGIT_CAST__<
        ResolvedListQueryPersistentStorageConfig<
          ItemState,
          QueryPayload,
          ItemPayload,
          StorageState,
          TOfflineOperations
        >,
        unknown
      >({
        ...persistentStorageConfig,
        onPersistentStorageError: resolveManagerFallback(
          persistentStorageConfig.onPersistentStorageError,
          storeManager.onPersistentStorageError,
        ),
        offline: persistentStorageConfig.offline
          ? {
              ...persistentStorageConfig.offline,
              session: resolvedOfflineSessionForPersistentStorage,
            }
          : undefined,
        debugLogger: storeManager.debugLogger,
        logger: storeManager.logger,
        getSessionKey: getPersistenceSessionKeyGetter(
          getSessionKeyForRuntime,
          persistentStorageConfig.enabled,
        ),
        storeName: id,
      })
    : null;

  // Invalidation obligations that outlive the state-level
  // `itemFieldInvalidationFields` record (which is consumed when a re-fetch
  // starts). Shared by the fetch api (require-fresh imperative reads), the
  // mutation api (which records invalidations) and the hooks. Each field maps
  // to the highest priority it was invalidated with since it was last
  // reloaded — hooks adopt the max over THEIR requested fields only, so a
  // leftover high-priority obligation on an undisplayed field cannot escalate
  // unrelated refetches. `null` means the obligation was adopted without a
  // known priority (e.g. synced from another tab); later invalidations never
  // downgrade a `null` entry to a known priority. When `null` entries are the
  // only pending information for a hook's requested fields, the refetch is
  // treated as untracked (ungated, immediate); when they are mixed with
  // tracked-priority fields, the max over the KNOWN priorities wins — the
  // unknown-priority fields simply ride along with that refetch.
  const itemPendingInvalidationFields = new Map<
    string,
    Map<string, FetchType | null>
  >();
  // Items whose entire ('*') snapshot was invalidated, mapped to the highest
  // priority of those invalidations. A fully-loaded ('*') item has no
  // enumerable field list to store in `itemPendingInvalidationFields`, so this
  // map is the durable "everything is stale" marker that survives partial
  // refetches. It keeps other mounted hooks from trusting the stale snapshot
  // via `inferFields` until the item is fully reloaded (`loadedFields === '*'`
  // again).
  const itemsPendingFullInvalidation = new Map<string, FetchType>();
  /**
   * Loaded fields to persist for an in-state item. An invalidation strips the
   * stale fields from `itemLoadedFields` and keeps the baseline only in the
   * in-memory tracking maps above, which do not survive a reload — persisting
   * the stripped metadata would leave the cached snapshot unusable (every
   * field `inferFields` cannot vouch for reads as never loaded). Restored
   * items are always stale (`refetchOnMount`), so the snapshot is persisted
   * with every field it still holds, stale or not.
   */
  function getItemLoadedFieldsToPersist(
    itemKey: string,
    loadedFields: ItemLoadedFields | undefined,
  ): ItemLoadedFields | undefined {
    if (loadedFields === undefined || loadedFields === '*') return loadedFields;
    if (itemsPendingFullInvalidation.has(itemKey)) return '*';

    const pendingFields = itemPendingInvalidationFields.get(itemKey);
    if (!pendingFields || pendingFields.size === 0) return loadedFields;

    return Array.from(
      new Set([...loadedFields, ...pendingFields.keys()]),
    ).sort();
  }

  // Persistent storage setup
  const persistence = resolvedPersistentStorageConfig
    ? setupListQueryPersistence(resolvedPersistentStorageConfig, {
        getItemKey,
        getItemDerivedGroup: derivedQueries?.getItemGroup,
        getItemLoadedFieldsToPersist: partialResources
          ? getItemLoadedFieldsToPersist
          : undefined,
        getQueryKey,
      })
    : null;
  const persistentStorageErrorReporter = resolvedPersistentStorageConfig
    ? resolvedPersistentStorageConfig.onPersistentStorageError
    : storeManager.onPersistentStorageError;
  const resolvedOfflineConfig = resolvedPersistentStorageConfig?.offline;
  // WORKAROUND: Session-only offline config omits operations, so list-query stores normalize that case to an empty registry before passing it through the generic offline controller surface.
  const resolvedOfflineOperations = __LEGIT_CAST__<
    ResolvedOfflineOperations,
    Record<string, unknown>
  >(resolvedOfflineConfig?.operations ?? EMPTY_LIST_QUERY_OFFLINE_OPERATIONS);
  const offlineOperationsForRuntime =
    import.meta.env.TEST &&
    testOptions?.onOfflineTimelineEvent &&
    resolvedOfflineConfig
      ? wrapOfflineOperationsForTimeline(
          resolvedOfflineOperations,
          testOptions.onOfflineTimelineEvent,
        )
      : resolvedOfflineOperations;

  const store = new Store<State>({
    debugName: id,
    state: () => {
      const initialState: State = {
        items: {},
        queries: {},
        itemQueries: {},
        itemLoadedFields: {},
        itemFieldInvalidationFields: {},
      };

      if (import.meta.env.TEST && testOptions) {
        const initialData = testOptions.initialData;
        const initialRefetchOnMount =
          testOptions.initialRefetchOnMount ?? false;

        if (initialData) {
          for (const { payload, data } of initialData.items) {
            const itemKey = getItemKey(payload);

            initialState.items[itemKey] = data;
            initialState.itemQueries[itemKey] = {
              error: null,
              status: 'success',
              refetchOnMount: initialRefetchOnMount,
              wasLoaded: true,
              payload,
            };
          }

          for (const { payload, items, hasMore } of initialData.queries) {
            const queryKey = getQueryKey(payload);

            initialState.queries[queryKey] = {
              error: null,
              status: 'success',
              refetchOnMount: initialRefetchOnMount,
              wasLoaded: true,
              payload,
              items,
              hasMore,
            };
          }
        }
      }

      return persistence?.createInitialState(initialState) ?? initialState;
    },
  });

  function getQueryKey(params: QueryPayload): string {
    return getPayloadKey(
      customGetQueryKey ? customGetQueryKey(params) : params,
    );
  }

  function getItemKey(params: ItemPayload): string {
    return getPayloadKey(customGetItemKey ? customGetItemKey(params) : params);
  }

  type ResolvedOfflineOperations = TOfflineOperations extends null
    ? Record<never, never>
    : Exclude<TOfflineOperations, null>;

  let offlineController: OfflineStoreController<ResolvedOfflineOperations> | null =
    null;
  function isOfflineFetchModeActive(): boolean {
    return (
      (offlineController?.shouldTreatFetchAsOffline() ?? false) ||
      resolvedOfflineConfig?.session.getOfflineStatus().isOfflineMode ===
        true ||
      isOfflineNetworkModeActiveSync(resolvedOfflineConfig?.session.getConfig())
    );
  }

  const offlineFetchController = {
    prepareForFetch: () =>
      offlineController?.prepareForFetch() ?? Promise.resolve(),
    getSessionStatus: () => offlineController?.getSessionStatus() ?? null,
    shouldTreatFetchAsOffline: isOfflineFetchModeActive,
    handleFetchSuccess: () =>
      offlineController?.handleFetchSuccess() ?? Promise.resolve(),
    evaluateOfflineFetchError: (error: unknown, operationName?: string) =>
      offlineController
        ? offlineController.evaluateOfflineFetchError(error, operationName)
        : Promise.resolve(),
  };
  const offlineMutationController = {
    canQueueMutation: () => offlineController?.canQueueMutation() ?? false,
    resolveEntityRef: <TRef extends ValidPayload>(entityRef: TRef): TRef =>
      offlineController?.resolveEntityRef(entityRef) ?? entityRef,
    prepareForMutation: <
      TName extends keyof Exclude<TOfflineOperations, null> & string,
    >(args: {
      offline: OfflineMutationInput<Exclude<TOfflineOperations, null>, TName>;
      upload?: OfflineMutationUploadsInput;
    }) =>
      offlineController
        ? // WORKAROUND: The shared controller also supports session-only offline configs with no operation map, so list-query mutation calls re-narrow it only when typed offline mutation input is present.
          __LEGIT_CAST__<
            OfflineStoreController<Exclude<TOfflineOperations, null>>,
            unknown
          >(offlineController).prepareForMutation(args)
        : Promise.reject(new Error('Offline mutation controller unavailable')),
    runUnqueuedMutation: <
      T,
      TName extends keyof Exclude<TOfflineOperations, null> & string,
    >(
      offline: OfflineMutationInput<Exclude<TOfflineOperations, null>, TName>,
      directMutation: (ctx: OfflineDirectMutationContext) => Promise<T>,
    ) =>
      offlineController
        ? // WORKAROUND: The shared controller also supports session-only offline configs with no operation map, so list-query mutation calls re-narrow it only when typed offline mutation input is present.
          __LEGIT_CAST__<
            OfflineStoreController<Exclude<TOfflineOperations, null>>,
            unknown
          >(offlineController).runUnqueuedMutation(offline, directMutation)
        : directMutation(createDirectMutationContext(offline.input)),
    queueMutation: <
      TName extends keyof Exclude<TOfflineOperations, null> & string,
    >(args: {
      offline: OfflineMutationInput<Exclude<TOfflineOperations, null>, TName>;
      upload?: OfflineMutationUploadsInput;
    }) =>
      offlineController
        ? // WORKAROUND: The shared controller also supports session-only offline configs with no operation map, so list-query mutation calls re-narrow it only when typed offline mutation input is present.
          __LEGIT_CAST__<
            OfflineStoreController<Exclude<TOfflineOperations, null>>,
            unknown
          >(offlineController).queueMutation(args)
        : Promise.resolve(),
  };

  function touchQueries(queryKeys: string[]): void {
    queryCacheRuntime.touch(queryKeys, (queryKey) => {
      return store.state.queries[queryKey] !== undefined;
    });
  }

  function touchItems(itemKeys: string[]): void {
    itemCacheRuntime.touch(itemKeys, (itemKey) => {
      return store.state.itemQueries[itemKey] !== undefined;
    });
  }

  function registerActiveQueryRefs(queryKeys: string[]): () => void {
    if (queryKeys.length === 0) return () => {};

    const unregister = queryCacheRuntime.registerActive(queryKeys);

    return () => {
      unregister();
      if (shouldScheduleCacheLimitEnforcement()) {
        scheduleCacheLimitEnforcement();
      }
    };
  }

  function registerActiveStandaloneItems(itemKeys: string[]): () => void {
    if (itemKeys.length === 0) return () => {};

    const unregister = itemCacheRuntime.registerActive(itemKeys);

    return () => {
      unregister();
      if (shouldScheduleCacheLimitEnforcement()) {
        scheduleCacheLimitEnforcement();
      }
    };
  }

  // the check counts every cached entry, and it runs on each hook unmount: a
  // list unmounting many rows at once would count the whole cache per row. The
  // state is immutable, so the result is reused while it doesn't change
  let lastLimitCheck: { state: unknown; exceedsLimits: boolean } | null = null;

  function shouldScheduleCacheLimitEnforcement(): boolean {
    if (lastLimitCheck?.state !== store.state) {
      lastLimitCheck = {
        state: store.state,
        exceedsLimits: cacheExceedsLimits(),
      };
    }

    return lastLimitCheck.exceedsLimits;
  }

  function cacheExceedsLimits(): boolean {
    if (Object.keys(store.state.queries).length > maxQueries) {
      return true;
    }

    let itemCount = 0;
    const itemQueries = store.state.itemQueries;
    for (const itemKey in itemQueries) {
      if (!Object.hasOwn(itemQueries, itemKey)) continue;
      if (itemQueries[itemKey] !== null) {
        itemCount++;
        if (itemCount > maxItems) return true;
      }
    }

    return false;
  }

  const getWindowIsFocused = testOptions?.getWindowIsFocused ?? isWindowFocused;

  function runWithoutBroadcast<T>(callback: () => T): T {
    remoteApplyDepth++;
    try {
      return callback();
    } finally {
      remoteApplyDepth--;
    }
  }

  function runWithBroadcastConsistency<T>(
    consistency: SnapshotConsistency,
    callback: () => T,
  ): T {
    const previousConsistency = currentBroadcastConsistency;
    currentBroadcastConsistency = consistency;

    try {
      return callback();
    } finally {
      currentBroadcastConsistency = previousConsistency;
    }
  }

  const events = evtmitter<ListQueryStoreEvents>();

  const wrappedDynamicRealtimeThrottleMs = (lastFetchDuration: number) =>
    resolvedDynamicRealtimeThrottleMs({
      lastFetchDuration,
      windowIsNotFocused: !getWindowIsFocused(),
    });

  const { priority: browserTabsPriority, tabId: browserTabsTabId } =
    getOrCreateStoreManagerBrowserTabsPresence(storeManager, {
      getWindowIsFocused,
      onWindowFocusChange: testOptions?.onWindowFocusChange,
      transportFactory: testOptions?.browserTabsTransportFactory,
      priorityTimings:
        testOptions?.browserTabsPriorityTimings ??
        testOptions?.browserTabsLeadershipTimings,
    });

  function getCoalescingWindowMs(): number {
    return browserTabsPriority.getCoalescingWindowMs(baseCoalescingWindowMs);
  }

  const browserTabsSync = createBrowserTabsCoordinator<
    ListQueryBrowserTabsMessage<ItemState, QueryPayload, ItemPayload>
  >(
    'listQuery',
    id,
    getSessionKeyForRuntime,
    handleRemoteBrowserTabsMessage,
    () => {
      lastQuerySyncVersions.clear();
      lastItemSyncVersions.clear();
      clearOfflineOverlays();
    },
    testOptions?.browserTabsTransportFactory,
    import.meta.env.DEV ? storeManager.debugLogger : undefined,
    browserTabsTabId,
    getStoreManagerAppVersion(storeManager),
  );

  function getQueryTargetKey(queryKey: string): string {
    return `query:${queryKey}`;
  }

  function getItemTargetKey(itemKey: string): string {
    return `item:${itemKey}`;
  }

  function getItemBatchTargetKey(batchKey: string): string {
    return `item-batch:${batchKey}`;
  }

  function getItemBatchKey(payload: ItemPayload): string | false {
    if (!fetchItemFn || !batchFetchItemFn) return false;
    if (!getItemsBatchKey) return DEFAULT_BATCH_KEY;
    return getItemsBatchKey(payload);
  }

  function recordQuerySyncVersion(
    queryKey: string,
    meta: Pick<BrowserTabsMessageMeta, 'tabId' | 'seq' | 'sentAt'>,
    consistency: SnapshotConsistency,
  ): void {
    lastQuerySyncVersions.set(
      queryKey,
      toBrowserTabsSyncVersion(meta, consistency),
    );
  }

  function recordItemSyncVersion(
    itemKey: string,
    meta: Pick<BrowserTabsMessageMeta, 'tabId' | 'seq' | 'sentAt'>,
    consistency: SnapshotConsistency,
  ): void {
    lastItemSyncVersions.set(
      itemKey,
      toBrowserTabsSyncVersion(meta, consistency),
    );
  }

  function getQuerySnapshotItems(
    query: TSFDListQuery<QueryPayload>,
  ): ListQuerySnapshotItemEntry<ItemState, ItemPayload>[] {
    return query.items.map((itemKey) => ({
      itemKey,
      item: store.state.items[itemKey] ?? null,
      itemQuery: store.state.itemQueries[itemKey] ?? null,
      loadedFields: store.state.itemLoadedFields[itemKey],
    }));
  }

  function publishQuerySnapshot(
    queryKey: string,
    consistency: SnapshotConsistency = currentBroadcastConsistency,
    droppedItems?: { itemKeys: string[]; fetchStartedAt: number },
  ): void {
    if (remoteApplyDepth > 0) return;

    const query = store.state.queries[queryKey];
    if (!query) return;
    const items = getQuerySnapshotItems(query);

    const message = browserTabsSync.publish({
      kind: 'list-query-snapshot',
      queryKey,
      consistency,
      query,
      items,
      droppedItems,
    });
    if (!message) return;

    recordQuerySyncVersion(queryKey, message, consistency);
    for (const item of items) {
      recordItemSyncVersion(item.itemKey, message, consistency);
    }
  }

  function publishItemSnapshot(
    itemKey: string,
    consistency: SnapshotConsistency = currentBroadcastConsistency,
  ): void {
    if (remoteApplyDepth > 0) return;

    const message = browserTabsSync.publish({
      kind: 'list-item-snapshot',
      itemKey,
      consistency,
      item: store.state.items[itemKey] ?? null,
      itemQuery: store.state.itemQueries[itemKey] ?? null,
      loadedFields: store.state.itemLoadedFields[itemKey],
    });
    if (!message) return;

    recordItemSyncVersion(itemKey, message, consistency);
  }

  /**
   * Attempts to hydrate cached queries from persistent storage before the first
   * hook read. Returns one result per requested query.
   */
  async function preloadQueryFromPersistentStorage(
    payload: QueryPayload | QueryPayload[],
  ): Promise<PersistentStoragePreloadResult<QueryPayload>[]> {
    const payloads = Array.isArray(payload) ? payload : [payload];

    if (!persistence) {
      persistentStorageErrorReporter?.(
        new Error('Persistent storage preload is not available'),
      );
      return payloads.map((queryPayload) => ({
        payload: queryPayload,
        preloaded: false,
      }));
    }

    const results = await preloadQueriesFromPersistentStorage(
      payloads.map((queryPayload) => getQueryKey(queryPayload)),
    );
    return payloads.map((queryPayload, index) => ({
      payload: queryPayload,
      preloaded: results[index] ?? false,
    }));
  }

  async function preloadQueriesFromPersistentStorage(
    queryKeys: string[],
  ): Promise<boolean[]> {
    if (!persistence) return queryKeys.map(() => false);
    const results = await persistence.preloadQueries(queryKeys);
    const preloadedQueryKeys = queryKeys.filter(
      (_key, index) => results[index],
    );
    if (preloadedQueryKeys.length > 0) {
      touchQueries(preloadedQueryKeys);
      touchItems(
        preloadedQueryKeys.flatMap(
          (queryKey) => store.state.queries[queryKey]?.items ?? [],
        ),
      );
      if (shouldScheduleCacheLimitEnforcement()) {
        scheduleCacheLimitEnforcement();
      }
    }
    return results;
  }

  /**
   * Attempts to hydrate cached items from persistent storage before the first
   * hook read. Returns one result per requested item.
   */
  async function preloadItemFromPersistentStorage(
    payload: ItemPayload | ItemPayload[],
  ): Promise<PersistentStoragePreloadResult<ItemPayload>[]> {
    const payloads = Array.isArray(payload) ? payload : [payload];

    if (!persistence) {
      persistentStorageErrorReporter?.(
        new Error('Persistent storage preload is not available'),
      );
      return payloads.map((itemPayload) => ({
        payload: itemPayload,
        preloaded: false,
      }));
    }

    const itemKeys = payloads.map((itemPayload) => getItemKey(itemPayload));
    const results = await persistence.preloadItems(itemKeys);
    const preloadedItemKeys = itemKeys.filter((_key, index) => results[index]);
    if (preloadedItemKeys.length > 0) {
      touchItems(preloadedItemKeys);
      if (shouldScheduleCacheLimitEnforcement()) {
        scheduleCacheLimitEnforcement();
      }
    }
    return payloads.map((itemPayload, index) => ({
      payload: itemPayload,
      preloaded: results[index] ?? false,
    }));
  }

  // Per-field invalidations of never-loaded fields, dropped from the stale
  // record so the field's first load stays immediate — kept here so a fetch
  // that was already in flight when the invalidation arrived (and whose
  // response therefore predates it) gets re-announced at settle. See
  // `reannounceInvalidationsDroppedDuringFetch`.
  const itemDroppedFieldInvalidations = new Map<
    string,
    Map<string, DroppedFieldInvalidation>
  >();
  // In-flight mutation refcounts for items on stores without a `fetchItemFn`
  // (which have no item scheduler to track mutations). Used only to protect
  // standalone items — items not referenced by any query — from cache eviction
  // while a mutation targeting them is in flight. Entries self-clean when the
  // last overlapping mutation on the item settles.
  const itemMutationCountsWithoutScheduler = new Map<string, number>();

  const {
    getQueryState,
    getQueriesKeyArray,
    getQueriesState,
    getQueriesRelatedToItem,
    getItemsKeyArray,
    getItemState,
    scheduleListQueryFetch,
    loadMore,
    awaitListQueryFetch,
    getQueryFromStateOrFetch,
    scheduleItemFetch,
    awaitItemFetch,
    getItemFromStateOrFetch,
    getOrCreateQueryScheduler,
    getOrCreateItemScheduler,
    getExistingQueryScheduler,
    getExistingItemScheduler,
    getKnownQueryScheduler,
    getKnownItemScheduler,
    syncRemoteFetchStart,
    syncRemoteFetchSuccess,
    deleteQueryFetchResources,
    deleteItemFetchResources,
    resetSchedulers,
    reevaluateDelayedRTUs,
  } = createFetchApi<ItemState, QueryPayload, ItemPayload>(
    store,
    normalizedFetchListFn,
    offsetPagination,
    fetchItemFn,
    batchFetchItemFn,
    getItemsBatchKey,
    errorNormalizer,
    partialResources,
    lowPriorityThrottleMs,
    getCoalescingWindowMs,
    mediumPriorityDelayMs,
    wrappedDynamicRealtimeThrottleMs,
    onSchedulerEvent,
    usesRealTimeUpdates,
    defaultQuerySize,
    maxItemBatchSize,
    getQueryKey,
    getItemKey,
    normalizeFieldsOption,
    !!persistence && !persistence.hasAsyncPreload,
    persistence
      ? (queryKeys) => persistence.preloadQueries(queryKeys)
      : undefined,
    persistence ? (itemKeys) => persistence.preloadItems(itemKeys) : undefined,
    persistence,
    testOptions?.initialLastFetchStartTime,
    (requests, startedAt) => {
      const queryKey = requests[0]?.requestId;
      if (!queryKey) return;

      browserTabsSync.publish({
        kind: 'fetch-start',
        targetKey: getQueryTargetKey(queryKey),
        requestIds: requests.map(({ requestId }) => requestId),
        startedAt,
      });
    },
    ({ requests, results, startedAt, duration, droppedItemKeys }) => {
      const successfulQueryKeys = requests
        .filter(({ requestId }) => results.get(requestId) === true)
        .map(({ requestId }) => requestId);
      forgetRestoredQueriesLoadedFromServer(requests, results);
      if (successfulQueryKeys.length > 0) {
        const committedItemKeys = successfulQueryKeys.flatMap(
          (queryKey) => store.state.queries[queryKey]?.items ?? [],
        );
        pruneItemInvalidationTracking(committedItemKeys);
        touchQueries(successfulQueryKeys);
        touchItems(committedItemKeys);
        reannounceInvalidationsDroppedDuringFetch(committedItemKeys, startedAt);
        if (shouldScheduleCacheLimitEnforcement()) {
          scheduleCacheLimitEnforcement();
        }
      }
      const firstQueryKey = successfulQueryKeys[0];

      if (firstQueryKey) {
        browserTabsSync.publish({
          kind: 'fetch-success',
          targetKey: getQueryTargetKey(firstQueryKey),
          requestIds: successfulQueryKeys,
          startedAt,
          duration,
        });

        for (const queryKey of successfulQueryKeys) {
          const droppedFromQuery = droppedItemKeys?.get(queryKey);
          const invalidatedItemKeys = droppedFromQuery
            ? invalidateItemsDroppedFromQuery(droppedFromQuery, startedAt)
            : undefined;

          publishQuerySnapshot(
            queryKey,
            'confirmed',
            invalidatedItemKeys && invalidatedItemKeys.length > 0
              ? { itemKeys: invalidatedItemKeys, fetchStartedAt: startedAt }
              : undefined,
          );
        }
      }
    },
    (requests, startedAt) => {
      const firstRequest = requests[0];
      if (!firstRequest) return;

      const payload = firstRequest.payload.payload;
      const batchKey = getItemBatchKey(payload);
      const targetKey =
        batchKey === false
          ? getItemTargetKey(firstRequest.requestId)
          : getItemBatchTargetKey(batchKey);

      browserTabsSync.publish({
        kind: 'fetch-start',
        targetKey,
        requestIds: requests.map(({ requestId }) => requestId),
        startedAt,
      });
    },
    ({ requests, results, startedAt, duration }) => {
      if (persistence) {
        for (const { requestId, payload } of requests) {
          // An item loaded with only some fields keeps the other ones restored
          if (results.get(requestId) === true && !payload.fields) {
            persistence.restoredItemKeys.delete(requestId);
          }
        }
      }
      const successfulItems = requests
        .filter(({ requestId }) => results.get(requestId) === true)
        .map((request) => ({ itemKey: request.requestId }));
      if (successfulItems.length > 0) {
        const committedItemKeys = successfulItems.map(({ itemKey }) => itemKey);
        pruneItemInvalidationTracking(committedItemKeys);
        touchItems(committedItemKeys);
        reannounceInvalidationsDroppedDuringFetch(committedItemKeys, startedAt);
        if (shouldScheduleCacheLimitEnforcement()) {
          scheduleCacheLimitEnforcement();
        }
      }
      const firstSuccessfulItem = successfulItems[0];

      if (firstSuccessfulItem) {
        const payload = requests[0]?.payload.payload;
        const batchKey = payload ? getItemBatchKey(payload) : false;
        const targetKey =
          batchKey === false
            ? getItemTargetKey(firstSuccessfulItem.itemKey)
            : getItemBatchTargetKey(batchKey);

        browserTabsSync.publish({
          kind: 'fetch-success',
          targetKey,
          requestIds: successfulItems.map(({ itemKey }) => itemKey),
          startedAt,
          duration,
        });

        for (const { itemKey } of successfulItems) {
          publishItemSnapshot(itemKey, 'confirmed');
        }
      }
    },
    offlineFetchController,
    itemPendingInvalidationFields,
    itemsPendingFullInvalidation,
  );

  const {
    storeEvents,
    queryInvalidationWasTriggered,
    itemInvalidationWasTriggered,
    invalidateQueryAndItems,
    invalidateItem,
    reannounceInvalidationsDroppedDuringFetch,
    startItemMutation,
    updateItemState: updateItemStateBase,
    addItemToState: addItemToStateBase,
    deleteItemState: deleteItemStateBase,
    resetInvalidationTracking,
    performMutation: performMutationBase,
    cancelDebouncedMutation,
  } = createMutationApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TOfflineOperations
  >(
    store,
    fetchItemFn,
    partialResources,
    optimisticListUpdates,
    onInvalidateQuery,
    onInvalidateItem,
    resolvedOnMutationError,
    errorNormalizer,
    getItemKey,
    getQueriesKeyArray,
    getQueriesRelatedToItem,
    getItemsKeyArray,
    getOrCreateItemScheduler,
    getOrCreateQueryScheduler,
    deleteItemFetchResources,
    (event) => {
      events.emit('invalidateQuery', event);
    },
    (event) => {
      events.emit('invalidateItem', event);
    },
    blockWindowClose,
    resolvedOfflineConfig ? offlineMutationController : null,
    runWithBroadcastConsistency,
    publishQuerySnapshot,
    publishItemSnapshot,
    import.meta.env.TEST && testOptions
      ? testOptions.onOfflineTimelineEvent
      : undefined,
    itemPendingInvalidationFields,
    itemsPendingFullInvalidation,
    itemDroppedFieldInvalidations,
    itemMutationCountsWithoutScheduler,
    () => {
      revalidateAfterIgnoredConfirmedSnapshots();
    },
    unsentCreationItemKeys,
    persistence !== null,
    (itemKeys) => {
      captureOfflineOverlays(
        getRecapturableOfflineOverlayKeys(offlineOverlayStore.state, itemKeys),
      );
    },
    persistence?.restoredItemKeys,
    getExistingItemScheduler,
  );

  if (resolvedPersistentStorageConfig && resolvedOfflineConfig) {
    offlineController = createOfflineStoreController<
      ResolvedOfflineOperations,
      QueryPayload
    >(
      id,
      'listQuery',
      getSessionKeyForRuntime,
      resolvedPersistentStorageConfig.onPersistentStorageError,
      import.meta.env.DEV ? storeManager.debugLogger : undefined,
      resolvedPersistentStorageConfig.adapter,
      {
        normalizeEntityRefs: (entityRefs) =>
          entityRefs.map((ref) => {
            // Temp entities are queued internally as normalized refs.
            const normalizedRef = offlineItemEntityRefSchema
              .parse(ref)
              .unwrapOrNull();
            if (normalizedRef !== null) return normalizedRef;

            return {
              entityKey: getItemKey(
                // WORKAROUND: normalizeEntityRefs accepts either normalized refs or raw payloads, and after the ref schema fails the remaining value is treated as the caller's ItemPayload.
                __LEGIT_CAST__<ItemPayload, unknown>(ref),
              ),
              entityKind: 'item' as const,
            };
          }),
        getProtectedCacheKeys: (entityRefs) => {
          const sessionKey = getSessionKeyForRuntime();
          if (sessionKey === false) return [];
          return entityRefs.map((ref) =>
            createProtectedStorageKey(
              sessionKey,
              id,
              'listQuery.item',
              ref.entityKey,
              resolvedPersistentStorageConfig.adapter !== 'local-sync'
                ? 'async'
                : 'localStorage',
            ),
          );
        },
        applyPendingEntity: ({
          tempId,
          pendingEntity,
          addToQueries,
          loadedFields,
        }) => {
          if (!pendingEntity || typeof pendingEntity !== 'object') return;
          addItemToState(
            // WORKAROUND: Offline temp ids are stored as generic ValidPayload values, so this list-query adapter has to narrow them back to ItemPayload when applying queued entities.
            __LEGIT_CAST__<ItemPayload, ValidPayload>(tempId),
            // WORKAROUND: Pending entity snapshots cross the offline queue as unknown and are rehydrated back to ItemState at this store-specific boundary.
            __LEGIT_CAST__<ItemState, unknown>(pendingEntity),
            addToQueries && { addItemToQueries: addToQueries },
            // Loaded fields are only tracked with partial resources
            partialResources ? loadedFields : undefined,
          );
        },
        rollbackPendingEntity: ({ tempId }) => {
          deleteItemState(
            // WORKAROUND: Offline temp ids are stored as generic ValidPayload values, so this list-query adapter has to narrow them back to ItemPayload when removing queued temp entities.
            __LEGIT_CAST__<ItemPayload, ValidPayload>(tempId),
          );
        },
        reconcileTempEntity: ({ tempId, reconciliation }) => {
          // Removed when its creation started waiting for a decision (then
          // sent again): with no data to show, fetch what the server saved
          // for screens that show it outside of a list (the recovery
          // revalidation refetches the lists). An item deleted by queued
          // work (it has an overlay) stays deleted.
          const tempItemKey = getItemKey(
            // WORKAROUND: Offline temp ids are stored as generic ValidPayload values, so this list-query adapter has to narrow them back to ItemPayload when reconciling queued temp entities.
            __LEGIT_CAST__<ItemPayload, ValidPayload>(tempId),
          );
          if (
            fetchItemFn &&
            reconciliation.finalData === undefined &&
            store.state.itemQueries[tempItemKey] === null &&
            !offlineOverlayStore.state[tempItemKey]
          ) {
            scheduleItemFetch(
              'highPriority',
              // WORKAROUND: Reconciliation payloads flow through the shared offline controller as ValidPayload and are narrowed back to the list-query store's ItemPayload here.
              __LEGIT_CAST__<ItemPayload, ValidPayload>(
                reconciliation.finalPayload,
              ),
              { fields: '*' },
            );
          }
          reconcileOfflineTempItem(
            tempId,
            reconciliation.finalPayload,
            reconciliation.finalData,
          );
          // Listeners are told even when this tab had no item to replace
          emitTempItemReconciled(tempId, reconciliation.finalPayload);
        },
        loadTempEntities: (tempIds, addToQueries) =>
          loadOfflineTempEntities(
            // WORKAROUND: Offline temp ids are stored as generic ValidPayload values, so this list-query adapter has to narrow them back to ItemPayload when loading queued temp entities.
            __LEGIT_CAST__<ItemPayload[], ValidPayload[]>(tempIds),
            addToQueries,
          ),
        applyTempReconciliationFromAnotherTab: (
          tempId,
          finalPayload,
          finalData,
        ) => {
          const tempItemKey = getItemKey(
            // WORKAROUND: Offline temp ids are stored as generic ValidPayload values, so this list-query adapter has to narrow them back to ItemPayload when replacing the temp item.
            __LEGIT_CAST__<ItemPayload, ValidPayload>(tempId),
          );
          // The replaying tab only knows the query memberships it loaded, so
          // this tab moves its own memberships of the temp item to the final
          // one. A tab with neither the temp item nor a query listing it has
          // nothing to replace: the saved item reaches it through the store's
          // tab sync.
          const holdsTempItem =
            store.state.items[tempItemKey] != null ||
            Object.values(store.state.queries).some((query) =>
              query.items.includes(tempItemKey),
            );
          if (holdsTempItem) {
            runWithoutBroadcast(() =>
              reconcileOfflineTempItem(tempId, finalPayload, finalData),
            );
          }
          // The changes this tab queued for the temp item follow it to the
          // saved one, also when there was nothing to replace (a queued
          // deletion already removed the temp item here).
          unsentCreationItemKeys.delete(tempItemKey);
          rebindOfflineOverlays([
            {
              previousItemKey: tempItemKey,
              nextItemKey: getItemKey(
                // WORKAROUND: Same ValidPayload-to-ItemPayload boundary as above.
                __LEGIT_CAST__<ItemPayload, ValidPayload>(finalPayload),
              ),
            },
          ]);
          // Listeners are told either way, e.g. a page that only holds the id
          emitTempItemReconciled(tempId, finalPayload);
        },
        captureQueuedMutationOverlays: ({ entityRefs, sessionKey }) => {
          if (offlineOverlaySessionKey !== sessionKey)
            clearOfflineOverlays(sessionKey);
          captureOfflineOverlays(
            entityRefs.flatMap((ref) => {
              return ref.entityKind === 'item' ? [ref.entityKey] : [];
            }),
          );
        },
        rebindQueuedMutationOverlays: ({ itemKeyRewrites, sessionKey }) => {
          if (offlineOverlaySessionKey !== sessionKey)
            clearOfflineOverlays(sessionKey);

          rebindOfflineOverlays(itemKeyRewrites);
        },
        revalidateDiscardedEntities: (entities, refetchLists) => {
          // Discarding the last queued change of a realtime store schedules
          // its recovery revalidation for the end of the reconnect cooldown:
          // run it now with this refetch instead of fetching twice.
          focusLifecycle.flushPendingReconnectRevalidate();
          invalidateQueryAndItems({
            itemPayload: filterAndMap(
              entities,
              (ref) => store.state.itemQueries[ref.entityKey]?.payload ?? false,
            ),
            // Queries too: the discarded change may have removed the item
            // from lists (a delete) or moved it between them.
            queryPayload: refetchLists ? () => true : false,
            type: 'highPriority',
          });

          if (!fetchItemFn) return;

          for (const { entityKey, payload } of entities) {
            if (
              store.state.itemQueries[entityKey] !== null ||
              payload === undefined
            ) {
              continue;
            }

            // The discarded change deleted the item locally and invalidations
            // skip deleted items: fetch it again for screens that show it
            // outside of a list.
            scheduleItemFetch(
              'highPriority',
              // WORKAROUND: Entity ref payloads cross the offline controller as ValidPayload and are narrowed back to the list-query store's ItemPayload here.
              __LEGIT_CAST__<ItemPayload, ValidPayload>(payload),
              { fields: '*' },
            );
          }
        },
        syncEntityOverlays: ({ entities, sessionKey }) => {
          if (offlineOverlaySessionKey !== sessionKey)
            clearOfflineOverlays(sessionKey);
          unsentCreationItemKeys.clear();
          for (const entity of entities) {
            if (entity.entityKind !== 'item') continue;

            if (
              entity.tempId !== undefined ||
              entity.isClientIdCreation === true
            ) {
              unsentCreationItemKeys.add(entity.entityKey);
            }
          }
          // Work waiting for a decision only lives in its resolution
          // records: the items show the server version, not its overlay.
          const activeItemKeys = new Set(
            entities
              .filter(
                (entity) =>
                  entity.entityKind === 'item' && !entity.requiresResolution,
              )
              .map((entity) => entity.entityKey),
          );

          offlineOverlayStore.produceState((draft) => {
            for (const itemKey of Object.keys(draft)) {
              if (!activeItemKeys.has(itemKey)) {
                delete draft[itemKey];
              }
            }
          });
        },
        confirmClientIdCreations: (entities) => {
          for (const { entityKey, payload } of entities) {
            unsentCreationItemKeys.delete(entityKey);
            // Removed when its creation started waiting for a decision, and
            // invalidations skip deleted items: fetch what the server saved
            // for screens that show it outside of a list (the recovery
            // revalidation refetches the lists). An item deleted by queued
            // work (it has an overlay) stays deleted.
            if (
              fetchItemFn &&
              store.state.itemQueries[entityKey] === null &&
              !offlineOverlayStore.state[entityKey] &&
              payload !== undefined
            ) {
              scheduleItemFetch(
                'highPriority',
                // WORKAROUND: Entity ref payloads cross the offline controller as ValidPayload and are narrowed back to the list-query store's ItemPayload here.
                __LEGIT_CAST__<ItemPayload, ValidPayload>(payload),
                { fields: '*' },
              );
            }
          }
        },
      },
      resolvedOfflineConfig.session,
      // WORKAROUND: The list-query persistent config keeps operations behind a
      // widened generic boundary, so the controller input has to re-narrow
      // them back to the caller's concrete offline operation map here.
      __LEGIT_CAST__<ResolvedOfflineOperations, Record<string, unknown>>(
        offlineOperationsForRuntime,
      ),
      blockWindowClose,
    );
  }

  function applyLoadedFieldsFromSnapshot(
    draft: State,
    itemKey: string,
    loadedFields: ItemLoadedFields | undefined,
  ): void {
    // `undefined` means the sender has no metadata for the item (`inferFields`
    // governs there) — it says nothing about what this tab has loaded.
    if (loadedFields === undefined) return;

    if (loadedFields === '*') {
      draft.itemLoadedFields[itemKey] = '*';
    } else if (loadedFields.length > 0) {
      const existingLoadedFields = draft.itemLoadedFields[itemKey];
      if (existingLoadedFields !== '*') {
        draft.itemLoadedFields[itemKey] = Array.from(
          new Set([...(existingLoadedFields ?? []), ...loadedFields]),
        ).sort();
      }
    } else if (draft.itemLoadedFields[itemKey] === undefined) {
      // An explicit `[]` means the item is fully invalidated on the sender.
      // That is only adoptable when this tab has no metadata of its own —
      // local metadata must never be erased by a snapshot that vouches for
      // nothing (e.g. a mutation published while the sender's invalidation
      // refetch is still in flight).
      draft.itemLoadedFields[itemKey] = [];
    }

    const invalidationFields = draft.itemFieldInvalidationFields[itemKey];
    if (!invalidationFields) return;

    const remainingFields = excludeLoadedFields(
      loadedFields,
      invalidationFields,
    );

    if (remainingFields.length > 0) {
      draft.itemFieldInvalidationFields[itemKey] = remainingFields;
    } else {
      delete draft.itemFieldInvalidationFields[itemKey];
    }
  }

  /**
   * A confirmed remote snapshot cancels the pending local fetches it
   * satisfies, but the sender may have refetched only a subset of the
   * invalidated fields (it fetches only its own hooks' fields). Any fields
   * still owed after applying the snapshot are re-announced so mounted hooks
   * re-schedule refetches of their own remaining stale fields — without
   * this, the cancelled local refetch would leave them stale forever.
   *
   * Only called when the snapshot actually cancelled a pending local fetch:
   * that cancellation is the refetch obligation being destroyed, and gating
   * on it also guarantees the cross-tab re-announce ping-pong terminates —
   * a repeat cycle requires a new pending fetch at snapshot arrival.
   */
  function emitRemainingInvalidationFieldsAfterSnapshot(itemKey: string): void {
    // A surviving full-invalidation marker means every not-yet-reloaded
    // field is still owed, not just the explicitly tracked field list (a
    // per-field invalidation can coexist with an unresolved full one).
    // Re-announce the full invalidation itself so hooks whose fields are
    // owed only through the marker also re-schedule — downgrading it to the
    // explicit field list would leave them stale forever.
    const fullInvalidationPriority = itemsPendingFullInvalidation.get(itemKey);
    if (fullInvalidationPriority !== undefined) {
      events.emit('invalidateItem', {
        priority: fullInvalidationPriority,
        itemKey,
      });
      return;
    }

    const pendingFields = itemPendingInvalidationFields.get(itemKey);
    const stateInvalidationFields =
      store.state.itemFieldInvalidationFields[itemKey];
    const remainingFields =
      stateInvalidationFields && stateInvalidationFields.length > 0
        ? stateInvalidationFields
        : excludeLoadedFields(
            store.state.itemLoadedFields[itemKey],
            pendingFields && Array.from(pendingFields.keys()),
          );

    if (remainingFields.length === 0) return;

    // Re-announce at the highest priority still owed to the remaining
    // fields; fields without a tracked priority refetch immediately.
    let priority: FetchType | undefined;
    for (const field of remainingFields) {
      priority = higherFetchType(
        priority,
        pendingFields?.get(field) ?? 'highPriority',
      );
    }

    events.emit('invalidateItem', {
      priority: priority ?? 'highPriority',
      itemKey,
      invalidateFields: remainingFields,
    });
  }

  // Hooks render queries and items not materialized yet straight from storage
  function isQueryRestoredFromStorage(queryKey: string): boolean {
    if (!persistence) return false;
    if (store.state.queries[queryKey] !== undefined) {
      return persistence.restoredQueryKeys.has(queryKey);
    }

    return persistence.readHydratedQuery(queryKey) !== undefined;
  }

  function isItemRestoredFromStorage(itemKey: string): boolean {
    if (!persistence) return false;
    if (store.state.itemQueries[itemKey] !== undefined) {
      return persistence.restoredItemKeys.has(itemKey);
    }

    return persistence.readHydratedItem(itemKey) !== undefined;
  }

  function forgetRestoredQueriesLoadedFromServer(
    requests: BatchRequest<QueryFetchPayload<QueryPayload>>[],
    results: Map<string, boolean>,
  ): void {
    if (!persistence) return;

    for (const { requestId: queryKey, payload } of requests) {
      if (results.get(queryKey) !== true) continue;
      // An offset `loadMore` only appends a page to the rows already loaded
      if (
        offsetPagination &&
        payload.type === 'loadMore' &&
        payload.offset > 0
      ) {
        continue;
      }

      persistence.restoredQueryKeys.delete(queryKey);

      // Rows loaded with only some fields keep the other ones restored
      if (payload.fields) continue;

      for (const itemKey of store.state.queries[queryKey]?.items ?? []) {
        persistence.restoredItemKeys.delete(itemKey);
      }
    }
  }

  /**
   * A response with the complete list of a query, from a request started at
   * `listFetchStartedAt`, no longer has `itemKeys`: they changed on the server
   * (e.g. they stopped matching the query), so their cached data is stale even
   * though nothing invalidated it. Invalidates them like a server push would,
   * and returns the invalidated ones.
   *
   * Items whose data may be newer than the list response are left alone. With
   * partial resources a fetch may have loaded only some fields, so it does not
   * vouch for the item and the item is invalidated anyway.
   */
  function invalidateItemsDroppedFromQuery(
    itemKeys: string[],
    listFetchStartedAt: number,
  ): string[] {
    const invalidatedItemKeys: string[] = [];
    const payloads: ItemPayload[] = [];

    for (const itemKey of itemKeys) {
      const itemQuery = store.state.itemQueries[itemKey];
      // Deleted locally, or never cached
      if (!itemQuery) continue;

      const scheduler = getKnownItemScheduler(itemKey);
      if (!scheduler) continue;
      // The mutation owns the item until it ends
      if (scheduler.isMutationInProgress(itemKey)) continue;

      if (!partialResources) {
        // Left to the request in flight instead of making a second one. A
        // request that started before the list request, outlasted it and read
        // the server before the change commits the old data as fresh: a rare
        // race, left as is.
        if (
          itemQuery.status === 'loading' ||
          itemQuery.status === 'refetching'
        ) {
          continue;
        }

        const lastFetchStartedAt =
          scheduler.getLastFetchStartTimeForRequest(itemKey);
        if (
          lastFetchStartedAt !== undefined &&
          lastFetchStartedAt >= listFetchStartedAt
        ) {
          continue;
        }
      }

      invalidatedItemKeys.push(itemKey);
      payloads.push(itemQuery.payload);
    }

    if (payloads.length > 0) {
      invalidateItem(
        payloads,
        usesRealTimeUpdates ? 'realtimeUpdate' : 'highPriority',
      );
    }

    return invalidatedItemKeys;
  }

  function pruneItemInvalidationTrackingForKey(itemKey: string): void {
    const pendingFields = itemPendingInvalidationFields.get(itemKey);
    if (pendingFields) {
      const loadedFields = store.state.itemLoadedFields[itemKey];
      const stateInvalidationFields =
        store.state.itemFieldInvalidationFields[itemKey];
      const stateInvSet =
        stateInvalidationFields && stateInvalidationFields.length > 6
          ? new Set(stateInvalidationFields)
          : undefined;
      const loadedSet =
        loadedFields && loadedFields !== '*' && loadedFields.length > 6
          ? new Set(loadedFields)
          : undefined;

      // Fields reloaded since their invalidation are resolved — unless the
      // state record still lists them as stale (a per-field invalidation on
      // a '*'-loaded item keeps them in `loadedFields`).
      for (const field of pendingFields.keys()) {
        if (
          stateInvSet
            ? stateInvSet.has(field)
            : (stateInvalidationFields?.includes(field) ?? false)
        ) {
          continue;
        }
        if (
          loadedFields === '*' ||
          (loadedSet
            ? loadedSet.has(field)
            : (loadedFields?.includes(field) ?? false))
        ) {
          pendingFields.delete(field);
        }
      }

      // Per-field invalidations recorded only in state (e.g. adopted from
      // another tab) must also be tracked so the obligation survives the
      // record's consumption at fetch start. Their priority is unknown —
      // hooks treat them as an immediate refetch.
      if (stateInvalidationFields) {
        for (const field of stateInvalidationFields) {
          if (!pendingFields.has(field)) pendingFields.set(field, null);
        }
      }

      if (pendingFields.size === 0) {
        itemPendingInvalidationFields.delete(itemKey);
      }
    }

    if (
      itemsPendingFullInvalidation.has(itemKey) &&
      store.state.itemLoadedFields[itemKey] === '*'
    ) {
      itemsPendingFullInvalidation.delete(itemKey);
    }
  }

  function pruneItemInvalidationTracking(
    onlyItemKeys?: readonly string[],
  ): void {
    if (
      itemPendingInvalidationFields.size === 0 &&
      itemsPendingFullInvalidation.size === 0
    ) {
      return;
    }

    if (onlyItemKeys) {
      for (const itemKey of onlyItemKeys) {
        pruneItemInvalidationTrackingForKey(itemKey);
      }
      return;
    }

    for (const itemKey of itemPendingInvalidationFields.keys()) {
      pruneItemInvalidationTrackingForKey(itemKey);
    }

    for (const itemKey of itemsPendingFullInvalidation.keys()) {
      if (store.state.itemLoadedFields[itemKey] === '*') {
        itemsPendingFullInvalidation.delete(itemKey);
      }
    }
  }

  function emitTempItemReconciled(
    tempId: ValidPayload,
    finalPayload: ValidPayload,
  ): void {
    storeEvents.emit('tempEntityReconciled', {
      // WORKAROUND: Offline temp ids are stored as generic ValidPayload values, so this list-query adapter has to narrow them back to ItemPayload when notifying listeners.
      tempId: __LEGIT_CAST__<ItemPayload, ValidPayload>(tempId),
      // WORKAROUND: Reconciliation payloads flow through the shared offline controller as ValidPayload and are narrowed back to the list-query store's ItemPayload here.
      finalPayload: __LEGIT_CAST__<ItemPayload, ValidPayload>(finalPayload),
    });
  }

  /**
   * Loads offline temp items, and the queries they are declared into, that are
   * only in persistent storage: the queries then receive the pending items,
   * and reconciliation reads the items' data and loaded fields from memory.
   * Returns `undefined` when there is nothing to load.
   */
  function loadOfflineTempEntities(
    tempPayloads: ItemPayload[],
    addToQueries: ListQueryAddItemToQueries<QueryPayload, ValidPayload>[],
  ): Promise<unknown> | undefined {
    if (!persistence) return undefined;
    const unloadedItemKeys = filterAndMap(tempPayloads, (tempPayload) => {
      const itemKey = getItemKey(tempPayload);
      return store.state.items[itemKey] === undefined ? itemKey : false;
    });
    const unloadedQueryKeys = new Set<string>();
    const filters: FilterQueryFn<QueryPayload>[] = [];
    for (const { queries } of addToQueries) {
      if (typeof queries === 'function') {
        filters.push(queries);
        continue;
      }
      for (const { key } of getQueriesKeyArray(queries)) {
        if (store.state.queries[key] === undefined) unloadedQueryKeys.add(key);
      }
    }

    // A filter can match any saved query. It runs on the saved data of the
    // ones not loaded yet, and only the matches are loaded, so the others don't
    // count as used
    const tempItemKeys = new Set(
      tempPayloads.map((tempPayload) => getItemKey(tempPayload)),
    );
    const addMatchingQueryKeys = (
      queryKeys: string[],
      savedQueries: (ParsedPersistedListQueryData<QueryPayload> | undefined)[],
    ): void => {
      for (const [index, queryKey] of queryKeys.entries()) {
        const savedQuery = savedQueries[index];
        if (!savedQuery) continue;
        // At replay only the lists that hold a temp row are reconciled, so
        // they are loaded whatever the filter returns now, and the filter is
        // not run on the others
        if (tempItemKeys.size > 0) {
          if (savedQuery.items.some((itemKey) => tempItemKeys.has(itemKey))) {
            unloadedQueryKeys.add(queryKey);
          }
          continue;
        }
        const query: TSFDListQuery<QueryPayload> = {
          error: null,
          hasMore: savedQuery.hasMore,
          items: savedQuery.items,
          payload: savedQuery.payload,
          refetchOnMount: 'lowPriority',
          status: 'success',
          wasLoaded: true,
        };
        try {
          if (
            filters.some((filter) => filter(query.payload, query, queryKey))
          ) {
            unloadedQueryKeys.add(queryKey);
          }
        } catch {
          // Loaded so the filter runs again when the item is added to the
          // queries, and throws there as it does for the lists in memory
          unloadedQueryKeys.add(queryKey);
        }
      }
    };
    const matchSavedQueries = (
      persistedQueryKeys: ReadonlySet<string>,
    ): Promise<void> | undefined => {
      const candidateQueryKeys = [...persistedQueryKeys].filter(
        (queryKey) =>
          store.state.queries[queryKey] === undefined &&
          !unloadedQueryKeys.has(queryKey),
      );
      if (candidateQueryKeys.length === 0) return undefined;
      const savedQueries = persistence.peekPersistedQueries(candidateQueryKeys);
      if (!(savedQueries instanceof Promise)) {
        addMatchingQueryKeys(candidateQueryKeys, savedQueries);
        return undefined;
      }
      return savedQueries.then((queries) => {
        addMatchingQueryKeys(candidateQueryKeys, queries);
      });
    };
    let savedQueriesMatch: Promise<void> | undefined;
    if (filters.length > 0) {
      const persistedQueryKeys = persistence.getPersistedQueryKeys();
      savedQueriesMatch =
        persistedQueryKeys instanceof Promise
          ? persistedQueryKeys.then(matchSavedQueries)
          : matchSavedQueries(persistedQueryKeys);
    }
    if (
      unloadedItemKeys.length === 0 &&
      unloadedQueryKeys.size === 0 &&
      !savedQueriesMatch
    ) {
      return undefined;
    }

    const loadQueries = async (): Promise<void> => {
      await savedQueriesMatch;
      if (unloadedQueryKeys.size === 0) return;
      await preloadQueriesFromPersistentStorage([...unloadedQueryKeys]);
    };

    return Promise.all([
      unloadedItemKeys.length > 0 && persistence.preloadItems(unloadedItemKeys),
      loadQueries(),
    ]);
  }

  /**
   * Replaces an offline temp item with its final one, in place in every query
   * that lists it. Does nothing when there is no data for the final item.
   */
  function reconcileOfflineTempItem(
    tempId: ValidPayload,
    finalPayloadValue: ValidPayload,
    finalDataValue: unknown,
  ): void {
    const tempPayload =
      // WORKAROUND: Offline temp ids are stored as generic ValidPayload values, so this list-query adapter has to narrow them back to ItemPayload when reconciling queued temp entities.
      __LEGIT_CAST__<ItemPayload, ValidPayload>(tempId);
    const tempItemKey = getItemKey(tempPayload);
    const currentItem = getItemState(tempPayload);
    const finalData =
      finalDataValue !== undefined
        ? // WORKAROUND: Reconciliation data is stored as unknown by the shared offline queue and is rehydrated to ItemState by the list-query store.
          __LEGIT_CAST__<ItemState, unknown>(finalDataValue)
        : (currentItem ?? undefined);
    if (finalData === undefined) return;

    const finalPayload =
      // WORKAROUND: Reconciliation payloads flow through the shared offline controller as ValidPayload and are narrowed back to the list-query store's ItemPayload here.
      __LEGIT_CAST__<ItemPayload, ValidPayload>(finalPayloadValue);
    const finalItemKey = getItemKey(finalPayload);
    const queryMemberships = Object.entries(store.state.queries)
      .map(([queryKey, query]) => ({
        queryKey,
        index: query.items.indexOf(tempItemKey),
      }))
      .filter(({ index }) => index !== -1);
    // The final entity replaces the temp one, so it is as loaded as the temp
    // entity was declared to be
    const tempLoadedFields = store.state.itemLoadedFields[tempItemKey];

    deleteItemState(tempPayload);
    addItemToState(finalPayload, finalData, undefined, tempLoadedFields);

    if (queryMemberships.length === 0) return;

    store.produceState(
      (draft) => {
        for (const { queryKey, index } of queryMemberships) {
          const query = notNullish(draft.queries[queryKey]);
          const existingIndex = query.items.indexOf(finalItemKey);
          if (existingIndex !== -1) {
            query.items.splice(existingIndex, 1);
          }

          query.items.splice(
            Math.min(index, query.items.length),
            0,
            finalItemKey,
          );
        }
      },
      { action: 'offline-reconcile-temp-item' },
    );

    touchQueries(queryMemberships.map(({ queryKey }) => queryKey));
    for (const { queryKey } of queryMemberships) {
      publishQuerySnapshot(queryKey);
    }
  }

  function cleanupItemStateMetadata(itemKey: string): void {
    itemPendingInvalidationFields.delete(itemKey);
    itemsPendingFullInvalidation.delete(itemKey);
    itemDroppedFieldInvalidations.delete(itemKey);
    itemInvalidationWasTriggered.delete(itemKey);
    itemCacheRuntime.clear(itemKey);
    persistence?.restoredItemKeys.delete(itemKey);
  }

  function cleanupQueryStateMetadata(queryKey: string): void {
    queryInvalidationWasTriggered.delete(queryKey);
    queryCacheRuntime.clear(queryKey);
    persistence?.restoredQueryKeys.delete(queryKey);
  }

  function clearOfflineOverlays(nextSessionKey: string | null = null): void {
    offlineOverlaySessionKey = nextSessionKey;
    offlineOverlayStore.setState({});
    unsentCreationItemKeys.clear();
  }

  function rebindOfflineOverlays(
    itemKeyRewrites: readonly {
      previousItemKey: string;
      nextItemKey: string;
    }[],
  ): void {
    rebindOfflineOverlayEntries(
      offlineOverlayStore,
      itemKeyRewrites,
      ({ existingOverlay, nextItemKey }) => ({
        item: existingOverlay.item ?? null,
        itemPayload:
          store.state.itemQueries[nextItemKey]?.payload ??
          existingOverlay.itemPayload,
        queryMemberships: existingOverlay.queryMemberships,
        keepDataOnNextCapture: true,
      }),
    );
  }

  function captureOfflineOverlays(itemKeys: readonly string[]): void {
    const targetItemKeySet = new Set(itemKeys);
    if (targetItemKeySet.size === 0) return;
    const queryMembershipsByItemKey = new Map<string, Record<string, number>>();

    for (const itemKey of targetItemKeySet) {
      queryMembershipsByItemKey.set(itemKey, {});
    }

    for (const [queryKey, query] of Object.entries(store.state.queries)) {
      for (const [index, itemKey] of query.items.entries()) {
        if (!targetItemKeySet.has(itemKey)) continue;

        const queryMemberships = queryMembershipsByItemKey.get(itemKey);
        if (!queryMemberships) continue;

        queryMemberships[queryKey] = index;
      }
    }

    captureOfflineOverlayEntries(
      offlineOverlayStore,
      [...targetItemKeySet],
      (itemKey) => {
        const item = store.state.items[itemKey];
        const itemPayload = store.state.itemQueries[itemKey]?.payload;

        return {
          item: item == null ? null : klona(item),
          itemPayload:
            itemPayload === undefined ? undefined : klona(itemPayload),
          queryMemberships: queryMembershipsByItemKey.get(itemKey) ?? {},
        };
      },
    );
  }

  function isQueryProtectedFromEviction(
    queryKey: string,
    query: TSFDListQuery<QueryPayload>,
  ): boolean {
    if (queryCacheRuntime.isActive(queryKey)) return true;
    if (
      query.status === 'loading' ||
      query.status === 'refetching' ||
      query.status === 'loadingMore'
    ) {
      return true;
    }
    const scheduler = getExistingQueryScheduler(queryKey);
    if (!scheduler) return false;
    if (scheduler.getFetchIsInProgress()) {
      return true;
    }

    return scheduler.isMutationInProgress(queryKey);
  }

  function isStandaloneItemProtectedFromEviction(
    itemKey: string,
    itemQuery: TSDFItemQuery<ItemPayload>,
  ): boolean {
    if (itemCacheRuntime.isActive(itemKey)) return true;
    if (itemQuery.status === 'loading' || itemQuery.status === 'refetching') {
      return true;
    }
    if (itemMutationCountsWithoutScheduler.has(itemKey)) return true;

    const scheduler = getExistingItemScheduler(itemKey, itemQuery.payload);
    if (!scheduler) return false;
    if (scheduler.getFetchIsInProgress()) {
      return true;
    }

    return scheduler.isMutationInProgress(itemKey);
  }

  function mergeIncomingItemSnapshot(
    currentItem: ItemState | null | undefined,
    incomingItem: ItemState | null,
  ): ItemState | null {
    if (!partialResources || incomingItem === null) {
      return incomingItem;
    }

    return partialResources.mergeItems(currentItem ?? undefined, incomingItem);
  }

  function itemSnapshotSatisfiesRequestedFields(
    item: ItemState | null,
    loadedFields: ItemLoadedFields | undefined,
    requestedFields: readonly string[] | undefined,
  ): boolean {
    if (!partialResources) return true;

    if (item === null) return true;

    // An explicit `[]` means the item is fully invalidated on the sender — the
    // snapshot vouches for no field, so it must not cancel a pending fetch.
    if (
      loadedFields !== undefined &&
      loadedFields !== '*' &&
      loadedFields.length === 0
    ) {
      return false;
    }

    if (!requestedFields || requestedFields.length === 0) {
      return snapshotIsFullyLoaded(
        loadedFields,
        item,
        partialResources.inferFields,
      );
    }

    return fallbackItemHasRequestedFields(
      { item, loadedFields },
      requestedFields,
      partialResources.inferFields,
    );
  }

  function querySnapshotSatisfiesPendingQueryFetch(
    message: Extract<
      ListQueryBrowserTabsMessage<ItemState, QueryPayload, ItemPayload>,
      { kind: 'list-query-snapshot' }
    >,
    snapshotItemsByKey: ReadonlyMap<string, (typeof message.items)[number]>,
    request: { payload: { offset: number; limit: number; fields?: string[] } },
  ): boolean {
    const requestedEnd = request.payload.offset + request.payload.limit;
    if (message.query.items.length < requestedEnd && message.query.hasMore) {
      return false;
    }

    const requestedFields = request.payload.fields;
    if (!partialResources) return true;

    const coveredItemKeys = message.query.items.slice(
      request.payload.offset,
      requestedEnd,
    );

    return coveredItemKeys.every((itemKey) => {
      const item = snapshotItemsByKey.get(itemKey);
      return (
        !!item &&
        itemSnapshotSatisfiesRequestedFields(
          item.item,
          item.loadedFields,
          requestedFields,
        )
      );
    });
  }

  function applyRemoteItemSnapshot(
    message: Extract<
      ListQueryBrowserTabsMessage<ItemState, QueryPayload, ItemPayload>,
      { kind: 'list-item-snapshot' }
    >,
  ): void {
    const currentItemQuery = store.state.itemQueries[message.itemKey];
    const payloadToCleanup = currentItemQuery?.payload;
    const itemScheduler = getExistingItemScheduler(
      message.itemKey,
      payloadToCleanup,
    );

    runWithoutBroadcast(() => {
      store.produceState(
        (draft) => {
          draft.items[message.itemKey] = mergeIncomingItemSnapshot(
            draft.items[message.itemKey],
            message.item,
          );
          draft.itemQueries[message.itemKey] =
            message.itemQuery === null
              ? null
              : {
                  ...message.itemQuery,
                  status: 'success',
                  error: null,
                  refetchOnMount: false,
                };

          applyLoadedFieldsFromSnapshot(
            draft,
            message.itemKey,
            message.loadedFields,
          );

          if (!message.itemQuery && message.item === null) {
            // The item was deleted on the sender — drop all local metadata.
            delete draft.itemLoadedFields[message.itemKey];
            delete draft.itemFieldInvalidationFields[message.itemKey];

            for (const queryKey in draft.queries) {
              if (!Object.hasOwn(draft.queries, queryKey)) continue;
              const query = draft.queries[queryKey];
              if (!query) continue;
              const idx = query.items.indexOf(message.itemKey);
              if (idx !== -1) {
                query.items.splice(idx, 1);
              }
            }
          }
        },
        { action: 'browser-tabs-list-item-snapshot' },
      );
    });

    let cancelledPendingItemFetch = false;
    if (message.consistency === 'confirmed' && itemScheduler) {
      cancelledPendingItemFetch = itemScheduler.cancelPendingRequests(
        [message.itemKey],
        ({ payload }) =>
          itemSnapshotSatisfiesRequestedFields(
            message.item,
            message.loadedFields,
            payload.fields,
          ),
      );
    }

    itemInvalidationWasTriggered.delete(message.itemKey);
    if (message.item === null && message.itemQuery === null) {
      cleanupItemStateMetadata(message.itemKey);
    }
    pruneItemInvalidationTracking([message.itemKey]);
    if (cancelledPendingItemFetch) {
      emitRemainingInvalidationFieldsAfterSnapshot(message.itemKey);
    }
    if (message.item === null && message.itemQuery === null) {
      if (payloadToCleanup) {
        deleteItemFetchResources([
          { itemKey: message.itemKey, payload: payloadToCleanup },
        ]);
      }
    } else if (message.item !== null && message.itemQuery !== null) {
      touchItems([message.itemKey]);
      if (shouldScheduleCacheLimitEnforcement()) {
        scheduleCacheLimitEnforcement();
      }
    }
  }

  function applyRemoteQuerySnapshot(
    message: Extract<
      ListQueryBrowserTabsMessage<ItemState, QueryPayload, ItemPayload>,
      { kind: 'list-query-snapshot' }
    >,
  ): void {
    let cancelledPendingQueryFetch = false;
    const itemKeysWithCancelledFetch = new Set<string>();
    if (message.consistency === 'confirmed') {
      const snapshotItemsByKey = new Map(
        message.items.map((item) => [item.itemKey, item]),
      );

      cancelledPendingQueryFetch =
        getExistingQueryScheduler(message.queryKey)?.cancelPendingRequests(
          [message.queryKey],
          (request) =>
            querySnapshotSatisfiesPendingQueryFetch(
              message,
              snapshotItemsByKey,
              request,
            ),
        ) ?? false;

      for (const item of message.items) {
        const itemScheduler = getExistingItemScheduler(item.itemKey);

        const cancelled = itemScheduler?.cancelPendingRequests(
          [item.itemKey],
          ({ payload }) =>
            itemSnapshotSatisfiesRequestedFields(
              item.item,
              item.loadedFields,
              payload.fields,
            ),
        );
        if (cancelled) itemKeysWithCancelledFetch.add(item.itemKey);
      }
    }

    runWithoutBroadcast(() => {
      store.produceState(
        (draft) => {
          draft.queries[message.queryKey] = {
            ...message.query,
            status: 'success',
            error: null,
            refetchOnMount: false,
          };

          for (const item of message.items) {
            draft.items[item.itemKey] = mergeIncomingItemSnapshot(
              draft.items[item.itemKey],
              item.item,
            );
            draft.itemQueries[item.itemKey] =
              item.itemQuery === null
                ? null
                : {
                    ...item.itemQuery,
                    status: 'success',
                    error: null,
                    refetchOnMount: false,
                  };

            applyLoadedFieldsFromSnapshot(
              draft,
              item.itemKey,
              item.loadedFields,
            );
          }
        },
        { action: 'browser-tabs-list-query-snapshot' },
      );
    });

    queryInvalidationWasTriggered.delete(message.queryKey);
    const snapshotItemKeys = message.items.map(({ itemKey }) => itemKey);
    pruneItemInvalidationTracking(snapshotItemKeys);
    lastQuerySyncVersions.set(
      message.queryKey,
      toBrowserTabsSyncVersion(message, message.consistency),
    );
    for (const item of message.items) {
      itemInvalidationWasTriggered.delete(item.itemKey);
      lastItemSyncVersions.set(
        item.itemKey,
        toBrowserTabsSyncVersion(message, message.consistency),
      );
      if (
        cancelledPendingQueryFetch ||
        itemKeysWithCancelledFetch.has(item.itemKey)
      ) {
        emitRemainingInvalidationFieldsAfterSnapshot(item.itemKey);
      }
    }
    touchQueries([message.queryKey]);
    touchItems(snapshotItemKeys);
    if (shouldScheduleCacheLimitEnforcement()) {
      scheduleCacheLimitEnforcement();
    }
  }

  function querySnapshotHasLocallyMutatingItem(
    message: Extract<
      ListQueryBrowserTabsMessage<ItemState, QueryPayload, ItemPayload>,
      { kind: 'list-query-snapshot' }
    >,
  ): boolean {
    for (const item of message.items) {
      const localItemQuery = store.state.itemQueries[item.itemKey];
      if (!localItemQuery) continue;

      if (isItemMutationInProgress(item.itemKey)) return true;
    }

    return false;
  }

  function isItemMutationInProgress(itemKey: string): boolean {
    return (
      getExistingItemScheduler(itemKey)?.isMutationInProgress(itemKey) ?? false
    );
  }

  function localItemMatches(itemKey: string, item: ItemState | null): boolean {
    return deepEqual(item, store.state.items[itemKey] ?? null);
  }

  function revalidateAfterIgnoredConfirmedSnapshots(): void {
    if (
      ignoredConfirmedItemSnapshots.size === 0 &&
      ignoredConfirmedQuerySnapshots.size === 0
    ) {
      return;
    }

    const itemPayloads: ItemPayload[] = [];
    for (const [itemKey, item] of ignoredConfirmedItemSnapshots) {
      if (isItemMutationInProgress(itemKey)) continue;

      ignoredConfirmedItemSnapshots.delete(itemKey);
      const itemQuery = store.state.itemQueries[itemKey];
      if (itemQuery && !localItemMatches(itemKey, item)) {
        itemPayloads.push(itemQuery.payload);
      }
    }

    const queryPayloads: QueryPayload[] = [];
    for (const [queryKey, message] of ignoredConfirmedQuerySnapshots) {
      if (
        message.items.some(({ itemKey }) => isItemMutationInProgress(itemKey))
      ) {
        continue;
      }

      ignoredConfirmedQuerySnapshots.delete(queryKey);
      const query = store.state.queries[queryKey];
      if (!query) continue;

      const localQueryMatches =
        query.hasMore === message.query.hasMore &&
        deepEqual(query.items, message.query.items) &&
        message.items.every(({ itemKey, item }) =>
          localItemMatches(itemKey, item),
        );
      if (!localQueryMatches) queryPayloads.push(query.payload);
    }

    if (itemPayloads.length === 0 && queryPayloads.length === 0) return;

    invalidateQueryAndItems({
      itemPayload: itemPayloads.length > 0 ? itemPayloads : false,
      queryPayload: queryPayloads.length > 0 ? queryPayloads : false,
    });
  }

  function handleRemoteBrowserTabsMessage(
    message: ListQueryBrowserTabsMessage<ItemState, QueryPayload, ItemPayload>,
  ): void {
    if (message.kind === 'fetch-start') {
      syncRemoteFetchStart(
        message.targetKey,
        message.requestIds,
        message.startedAt,
      );
      return;
    }

    if (message.kind === 'fetch-success') {
      syncRemoteFetchSuccess(
        message.targetKey,
        message.requestIds,
        message.startedAt,
        message.duration,
      );
      return;
    }

    if (message.kind === 'list-item-snapshot') {
      const candidateVersion = toBrowserTabsSyncVersion(
        message,
        message.consistency,
      );
      const currentVersion = lastItemSyncVersions.get(message.itemKey);
      if (!isBrowserTabsSyncVersionNewer(candidateVersion, currentVersion)) {
        return;
      }

      const localItemQuery = store.state.itemQueries[message.itemKey];
      const itemScheduler =
        localItemQuery === null ? null : getKnownItemScheduler(message.itemKey);
      if (localItemQuery === undefined && !itemScheduler?.hasPendingFetch) {
        lastItemSyncVersions.set(message.itemKey, candidateVersion);
        return;
      }

      if (
        message.consistency === 'confirmed' &&
        itemScheduler?.isMutationInProgress(message.itemKey)
      ) {
        lastItemSyncVersions.set(message.itemKey, candidateVersion);
        ignoredConfirmedItemSnapshots.set(message.itemKey, message.item);
        return;
      }

      if (import.meta.env.TEST) {
        testOptions?.onReceiveRemoteMsg?.(message);
      }

      applyRemoteItemSnapshot(message);
      lastItemSyncVersions.set(message.itemKey, candidateVersion);
      return;
    }

    const candidateVersion = toBrowserTabsSyncVersion(
      message,
      message.consistency,
    );
    const currentVersion = lastQuerySyncVersions.get(message.queryKey);
    if (!isBrowserTabsSyncVersionNewer(candidateVersion, currentVersion)) {
      return;
    }

    // The dropped items are stale in this tab too, whether or not it applies
    // the snapshot: it may cache them without having the query loaded
    if (message.droppedItems) {
      invalidateItemsDroppedFromQuery(
        message.droppedItems.itemKeys,
        message.droppedItems.fetchStartedAt,
      );
    }

    const localQuery = store.state.queries[message.queryKey];
    const queryScheduler = getKnownQueryScheduler(message.queryKey);
    if (!localQuery && !queryScheduler?.hasPendingFetch) {
      lastQuerySyncVersions.set(message.queryKey, candidateVersion);
      for (const item of message.items) {
        lastItemSyncVersions.set(item.itemKey, candidateVersion);
      }
      return;
    }

    if (
      message.consistency === 'confirmed' &&
      querySnapshotHasLocallyMutatingItem(message)
    ) {
      lastQuerySyncVersions.set(message.queryKey, candidateVersion);
      for (const item of message.items) {
        lastItemSyncVersions.set(item.itemKey, candidateVersion);
      }
      ignoredConfirmedQuerySnapshots.set(message.queryKey, message);
      return;
    }

    if (import.meta.env.TEST) {
      testOptions?.onReceiveRemoteMsg?.(message);
    }

    applyRemoteQuerySnapshot(message);
  }

  /**
   * Reactive version of `isOfflineFetchModeActive` for the hooks: it re-renders
   * them when the session enters or leaves offline mode, and, unlike the
   * session status getter, reads nothing that writes state during render.
   */
  function useIsStoreOfflineMode(sessionKey: string | false): boolean {
    const isSessionOfflineMode = useOfflineStoreIsOfflineMode({
      sessionKey,
      inactiveScope: id,
    });

    return (
      isSessionOfflineMode ||
      isOfflineNetworkModeActiveSync(resolvedOfflineConfig?.session.getConfig())
    );
  }

  const sharedQueryItemsCache: SharedQueryItemsCache<ItemState> = new WeakMap();
  const hasOfflineSupport = Boolean(
    resolvedPersistentStorageConfig && resolvedOfflineConfig,
  );
  const needsOfflineModeSubscription = Boolean(
    resolvedOfflineConfig || derivedQueries,
  );
  const emptyListOfflineEntities: readonly GlobalOfflineEntity[] = [];
  const emptyListOfflineOverlays: Readonly<
    Record<string, ListQueryOfflineOverlay<ItemState, ItemPayload>>
  > = {};
  const selectIdentity = <T>(state: T) => state;
  const preloadQueriesForHook = persistence
    ? (queryKeys: string[]) => persistence.maybeHydrateQueries(queryKeys)
    : undefined;
  const preloadQueriesBeforePaint = Boolean(
    persistence && !persistence.hasAsyncPreload,
  );
  const preloadDerivedQueryItemsForHook =
    persistence && derivedQueries
      ? (payloads: QueryPayload[]) =>
          persistence.preloadItemsByDerivedQueryGroup(
            payloads.map((payload) => derivedQueries.getQueryGroup(payload)),
          )
      : undefined;
  const preloadItemsForHook = persistence
    ? (itemKeys: string[]) => persistence.maybeHydrateItems(itemKeys)
    : undefined;
  const preloadPendingOfflineItemsForHook = persistence?.preloadItems
    ? (itemKeys: string[]) => persistence.preloadItems(itemKeys)
    : undefined;

  const useMultipleListQueries: ListQueryUseMultipleListQueriesApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources
  > = function useMultipleListQueries<
    SelectedItem = ItemState,
    QueryMetadata extends undefined | Record<string, unknown> = undefined,
  >(
    queries: ListQueryUseMultipleListQueriesQuery<
      QueryPayload,
      QueryMetadata
    >[],
    options: UseMultipleListQueriesOptions<
      ItemState,
      ItemPayload,
      SelectedItem
    > = {},
  ): readonly TSFDUseListQueryReturn<
    SelectedItem,
    QueryPayload,
    QueryMetadata
  >[] {
    let offlineEntities: readonly GlobalOfflineEntity[] =
      emptyListOfflineEntities;
    let offlineOverlays: Readonly<
      Record<string, ListQueryOfflineOverlay<ItemState, ItemPayload>>
    > = emptyListOfflineOverlays;
    let isStoreOfflineMode = false;

    if (hasOfflineSupport || needsOfflineModeSubscription) {
      const sessionKey = getSessionKeyForRuntime();
      if (hasOfflineSupport) {
        // oxlint-disable-next-line react-hooks/rules-of-hooks -- hasOfflineSupport is constant for the lifetime of this store instance
        offlineEntities = useOfflineStoreEntities({
          sessionKey,
          inactiveScope: id,
          storeName: id,
        });
        offlineOverlays = offlineOverlayStore.useSelector(selectIdentity);
      }
      if (needsOfflineModeSubscription) {
        // oxlint-disable-next-line react-hooks/rules-of-hooks -- needsOfflineModeSubscription is constant for the lifetime of this store instance
        isStoreOfflineMode = useIsStoreOfflineMode(sessionKey);
      }
    }

    return useMultipleListQueriesHook<
      ItemState,
      QueryPayload,
      ItemPayload,
      SelectedItem,
      QueryMetadata
    >(
      queries,
      options,
      store,
      events,
      getQueryKey,
      registerActiveQueryRefs,
      touchQueries,
      persistence?.readHydratedQuery,
      preloadQueriesForHook,
      preloadQueriesBeforePaint,
      preloadDerivedQueryItemsForHook,
      persistence?.readHydratedItem,
      scheduleAutomaticListQueryFetch,
      queryInvalidationWasTriggered,
      itemPendingInvalidationFields,
      itemsPendingFullInvalidation,
      globalDisableRefetchOnMount,
      partialResources,
      derivedQueries,
      isStoreOfflineMode,
      offlineEntities,
      offlineOverlays,
      sharedQueryItemsCache,
    );
  };

  const useListQuery: {
    <SelectedItem = ItemState>(
      payload: QueryPayload | false | null | undefined,
      ...args: ListQueryHasPartialResources<TPartialResources> extends true
        ? [
            options: UseListQueryOptions<ItemState, ItemPayload, SelectedItem> &
              PartialResourcesHookOptions,
          ]
        : [options?: UseListQueryOptions<ItemState, ItemPayload, SelectedItem>]
    ): TSFDUseListQueryReturn<SelectedItem, QueryPayload, undefined>;
  } = function useListQuery<SelectedItem = ItemState>(
    payload: QueryPayload | false | null | undefined,
    options: UseListQueryOptions<ItemState, ItemPayload, SelectedItem> = {},
  ): TSFDUseListQueryReturn<SelectedItem, QueryPayload, undefined> {
    return useListQueryHook<ItemState, QueryPayload, ItemPayload, SelectedItem>(
      payload,
      options,
      store,
      scheduleListQueryFetch,
      useMultipleListQueries,
      persistence ? isQueryRestoredFromStorage : undefined,
    );
  };

  const useMultipleItems: ListQueryUseMultipleItemsApi<
    ItemState,
    ItemPayload,
    TPartialResources
  > = function useMultipleItems<
    Selected = ItemState | null,
    QueryMetadata extends undefined | Record<string, unknown> = undefined,
  >(
    items: ListQueryUseMultipleItemsQuery<ItemPayload, QueryMetadata>[],
    options: UseMultipleItemsOptions<ItemState, Selected> = {},
  ): readonly TSFDUseListItemReturn<Selected, ItemPayload, QueryMetadata>[] {
    let offlineEntities: readonly GlobalOfflineEntity[] =
      emptyListOfflineEntities;
    let offlineOverlays: Readonly<
      Record<string, ListQueryOfflineOverlay<ItemState, ItemPayload>>
    > = emptyListOfflineOverlays;
    let isStoreOfflineMode = false;

    if (hasOfflineSupport || needsOfflineModeSubscription) {
      const sessionKey = getSessionKeyForRuntime();
      if (hasOfflineSupport) {
        // oxlint-disable-next-line react-hooks/rules-of-hooks -- hasOfflineSupport is constant for the lifetime of this store instance
        offlineEntities = useOfflineStoreEntities({
          sessionKey,
          inactiveScope: id,
          storeName: id,
        });
        offlineOverlays = offlineOverlayStore.useSelector(selectIdentity);
      }
      if (needsOfflineModeSubscription) {
        // oxlint-disable-next-line react-hooks/rules-of-hooks -- needsOfflineModeSubscription is constant for the lifetime of this store instance
        isStoreOfflineMode = useIsStoreOfflineMode(sessionKey);
      }
    }

    return useMultipleItemsHook<
      ItemState,
      QueryPayload,
      ItemPayload,
      Selected,
      QueryMetadata
    >(
      items,
      options,
      store,
      events,
      getItemKey,
      registerActiveStandaloneItems,
      touchItems,
      scheduleAutomaticItemFetch,
      preloadItemsForHook,
      preloadQueriesBeforePaint,
      persistence?.readHydratedItem,
      itemInvalidationWasTriggered,
      itemPendingInvalidationFields,
      itemsPendingFullInvalidation,
      globalDisableRefetchOnMount,
      fetchItemFn,
      partialResources,
      offlineEntities,
      offlineOverlays,
      isStoreOfflineMode,
    );
  };

  const useItem: {
    <Selected = ItemState | null>(
      itemPayload: ItemPayload | false | null | undefined,
      ...args: ListQueryHasPartialResources<TPartialResources> extends true
        ? [
            options: UseItemOptions<ItemState, Selected> &
              PartialResourcesHookOptions,
          ]
        : [options?: UseItemOptions<ItemState, Selected>]
    ): TSFDUseListItemReturn<Selected, ItemPayload>;
  } = function useItem<Selected = ItemState | null>(
    itemPayload: ItemPayload | false | null | undefined,
    options: UseItemOptions<ItemState, Selected> = {},
  ): TSFDUseListItemReturn<Selected, ItemPayload> {
    return useItemHook<ItemState, QueryPayload, ItemPayload, Selected>(
      itemPayload,
      options,
      store,
      scheduleAutomaticItemFetch,
      useMultipleItems,
      persistence ? isItemRestoredFromStorage : undefined,
    );
  };

  /**
   * Returns the current offline-tracked list items for this store without
   * performing any fetches. Visible queued creates/updates are exposed through
   * `items`, while pending deletes are exposed separately through
   * `deletedItems`.
   */
  const usePendingOfflineItems: ListQueryUsePendingOfflineItemsApi<
    ItemState,
    ItemPayload
  > = function usePendingOfflineItems<SelectedItem = ItemState>(
    options: UsePendingOfflineItemsOptions<
      ItemState,
      ItemPayload,
      SelectedItem
    > = {},
  ): TSFDUsePendingOfflineItemsReturn<SelectedItem, ItemPayload> {
    const offlineStoreName = resolvedPersistentStorageConfig ? id : undefined;
    const sessionKey = getSessionKeyForRuntime();
    const offlineEntities = useOfflineStoreEntitiesWithPayload({
      sessionKey,
      inactiveScope: id,
      storeName: offlineStoreName,
    });
    // Only read by the `selector`'s `offlineState`, so hooks without one
    // don't re-render when a creation of the store starts being sent
    const attemptedCreationEntityIds =
      useOfflineStoreAttemptedCreationEntityIds(
        sessionKey,
        id,
        options.selector ? offlineStoreName : undefined,
      );
    const offlineOverlaysSelector = useCallback(
      (
        state: Record<string, ListQueryOfflineOverlay<ItemState, ItemPayload>>,
      ) => {
        return state;
      },
      [],
    );
    const offlineOverlays = offlineOverlayStore.useSelector(
      offlineOverlaysSelector,
    );

    return usePendingOfflineItemsHook<
      ItemState,
      QueryPayload,
      ItemPayload,
      SelectedItem
    >(
      options,
      store,
      registerActiveStandaloneItems,
      touchItems,
      preloadPendingOfflineItemsForHook,
      preloadQueriesBeforePaint,
      persistence?.readHydratedItem,
      offlineEntities,
      attemptedCreationEntityIds,
      offlineOverlays,
    );
  };

  function useFindItem<SelectedItem = ItemState | null>(
    findItemFn: (item: ItemState, itemPayload: ItemPayload) => boolean,
    options: {
      /** Maps the matched item before it is returned from the hook. */
      selector?: (data: ItemState, id: ItemPayload) => SelectedItem;
    } = {},
  ): SelectedItem | null {
    return useFindItemHook<ItemState, QueryPayload, ItemPayload, SelectedItem>(
      findItemFn,
      options,
      store,
      registerActiveStandaloneItems,
      touchItems,
    );
  }

  function getIsOfflineMode(): boolean {
    return recheckIsSessionInOfflineMode(storeManager.getSessionKey());
  }

  const focusLifecycle = createStoreFocusLifecycle(
    resolvedRevalidateOnWindowFocus,
    usesRealTimeUpdates,
    transportReconnectCooldownMs,
    getWindowIsFocused,
    testOptions?.onWindowFocus ?? onWindowFocusDefault,
    () => {
      invalidateQueryAndItems({ all: true, type: 'lowPriority' });
    },
    () => {
      invalidateQueryAndItems({
        all: true,
        type: usesRealTimeUpdates ? 'realtimeUpdate' : 'highPriority',
      });
    },
    reevaluateDelayedRTUs,
    getIsOfflineMode,
    import.meta.env.DEV
      ? {
          debugLogger: storeManager.debugLogger,
          storeId: id,
          storeType: 'listQuery',
        }
      : undefined,
  );

  // Attach persistent storage after store creation
  const { enforceCacheLimits } = createListQueryCacheLimits(
    store,
    maxItems,
    maxQueries,
    itemCacheRuntime,
    queryCacheRuntime,
    isQueryProtectedFromEviction,
    isStandaloneItemProtectedFromEviction,
    cleanupItemStateMetadata,
    cleanupQueryStateMetadata,
    deleteQueryFetchResources,
    deleteItemFetchResources,
    onStateCleanup,
  );

  const cacheLimitEnforcementScheduler = createIdleThrottledScheduler(
    CACHE_LIMIT_ENFORCEMENT_THROTTLE_MS,
    enforceCacheLimits,
  );

  function scheduleCacheLimitEnforcement(): void {
    cacheLimitEnforcementScheduler.schedule();
  }

  persistence?.attach(store);
  initializeOfflineStoreController(offlineController);
  if (store.isInitialized) {
    touchQueries(Object.keys(store.state.queries));
    touchItems(
      Object.keys(store.state.itemQueries).filter((itemKey) => {
        return store.state.itemQueries[itemKey] !== undefined;
      }),
    );
    if (shouldScheduleCacheLimitEnforcement()) {
      scheduleCacheLimitEnforcement();
    }
  }

  /**
   * Signals that the real-time transport (e.g. WebSocket) has reconnected after
   * a disconnection. Events may have been missed during the outage, so all
   * queries and items need to be revalidated.
   *
   * - No-op when `usesRealTimeUpdates` is `false`.
   * - If the window is focused, the first reconnect invalidates all queries
   *   and items immediately with `realtimeUpdate` priority.
   * - Additional reconnects within `transportReconnectCooldownMs` are
   *   coalesced into one trailing invalidation.
   * - If the window is **not** focused, reconnect invalidation waits until the
   *   next window focus event.
   */
  function onTransportReconnect(): void {
    if (isDisposed) return;
    focusLifecycle.onTransportReconnect();
  }

  function reset() {
    if (isDisposed) return;
    resetSchedulers();
    resetInvalidationTracking();
    lastQuerySyncVersions.clear();
    lastItemSyncVersions.clear();
    ignoredConfirmedItemSnapshots.clear();
    ignoredConfirmedQuerySnapshots.clear();
    clearOfflineOverlays();
    queryCacheRuntime.clearAll();
    itemCacheRuntime.clearAll();
    cacheLimitEnforcementScheduler.cancel();

    persistence?.dispose();
    void persistence?.clear();

    store.setState(
      persistence?.createInitialState({
        items: {},
        queries: {},
        itemQueries: {},
        itemLoadedFields: {},
        itemFieldInvalidationFields: {},
      }) ?? {
        items: {},
        queries: {},
        itemQueries: {},
        itemLoadedFields: {},
        itemFieldInvalidationFields: {},
      },
    );
    focusLifecycle.reset();
    persistence?.attach(store);
  }

  /** Releases store resources and unregisters the store from its manager. */
  function dispose(): void {
    if (isDisposed) return;

    isDisposed = true;
    unregisterStoreFromManager();
    resetSchedulers();
    resetInvalidationTracking();
    lastQuerySyncVersions.clear();
    lastItemSyncVersions.clear();
    ignoredConfirmedItemSnapshots.clear();
    ignoredConfirmedQuerySnapshots.clear();
    clearOfflineOverlays();
    queryCacheRuntime.clearAll();
    itemCacheRuntime.clearAll();
    cacheLimitEnforcementScheduler.cancel();
    browserTabsSync.close();
    focusLifecycle.dispose();
    persistence?.dispose();
    offlineController?.dispose();
  }

  function scheduleListQueryFetchApiImpl(
    fetchType: FetchType,
    payload: QueryPayload,
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [
          size: number | undefined,
          options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
      : [
          size?: number,
          options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
  ): ScheduleFetchResults;
  function scheduleListQueryFetchApiImpl(
    fetchType: FetchType,
    payload: QueryPayload[],
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [
          size: number | undefined,
          options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
      : [
          size?: number,
          options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
        ]
  ): ScheduleFetchResults[];
  function scheduleListQueryFetchApiImpl(
    fetchType: FetchType,
    payload: QueryPayload | QueryPayload[],
    ...args: [
      size?: number,
      options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
    ]
  ): ScheduleFetchResults | ScheduleFetchResults[] {
    const [size, options] = args;
    if (Array.isArray(payload)) {
      return scheduleListQueryFetch(fetchType, payload, size, options);
    }
    return scheduleListQueryFetch(fetchType, payload, size, options);
  }

  const scheduleListQueryFetchApi: ListQueryScheduleListQueryFetchApi<
    QueryPayload,
    TPartialResources
  > = scheduleListQueryFetchApiImpl;

  function scheduleAutomaticListQueryFetch(
    fetchType: FetchType,
    payload: QueryPayload,
    size?: number,
    options?: { fields?: FieldsInput },
  ): ScheduleFetchResults {
    const queryKey = getQueryKey(payload);
    const scheduler = getOrCreateQueryScheduler(queryKey);
    const fields = normalizeFieldsOption(options?.fields);
    const currentQuerySize = store.state.queries[queryKey]?.items.length ?? 0;
    const querySize = Math.max(currentQuerySize, size ?? defaultQuerySize);

    return scheduler.scheduleFetch(queryKey, fetchType, {
      type: 'load',
      payload,
      offset: 0,
      limit: querySize,
      fields,
    });
  }

  function loadMoreApiImpl(
    params: QueryPayload,
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ?
          | [
              size: number,
              options: ListQueryFetchFieldsOption<TPartialResources>,
            ]
          | [options: ListQueryLoadMoreWithFieldsOptions<TPartialResources>]
      :
          | [
              size?: number,
              options?: ListQueryFetchFieldsOption<TPartialResources>,
            ]
          | [options?: ListQueryLoadMoreWithFieldsOptions<TPartialResources>]
  ): ScheduleFetchResults {
    if (typeof args[0] === 'number') {
      return loadMore(params, args[0], args[1]);
    }
    return loadMore(params, args[0]);
  }

  const loadMoreApi: ListQueryLoadMoreApi<QueryPayload, TPartialResources> =
    loadMoreApiImpl;

  function scheduleItemFetchApiImpl(
    fetchType: FetchType,
    itemPayload: ItemPayload,
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
      : [options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
  ): ScheduleFetchResults;
  function scheduleItemFetchApiImpl(
    fetchType: FetchType,
    itemPayload: ItemPayload[],
    ...args: ListQueryHasPartialResources<TPartialResources> extends true
      ? [options: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
      : [options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>]
  ): ScheduleFetchResults[];
  function scheduleItemFetchApiImpl(
    fetchType: FetchType,
    itemPayload: ItemPayload | ItemPayload[],
    ...args: [
      options?: ListQueryScheduleFetchWithFieldsOption<TPartialResources>,
    ]
  ): ScheduleFetchResults | ScheduleFetchResults[] {
    const [options] = args;
    if (Array.isArray(itemPayload)) {
      return scheduleItemFetch(fetchType, itemPayload, options);
    }
    return scheduleItemFetch(fetchType, itemPayload, options);
  }

  const scheduleItemFetchApi: ListQueryScheduleItemFetchApi<
    ItemPayload,
    TPartialResources
  > = scheduleItemFetchApiImpl;

  /**
   * Schedules an item fetch hooks start on their own, skipping unsent
   * creations; `onSkipped` is called when the fetch is skipped.
   */
  function scheduleAutomaticItemFetch(
    fetchType: FetchType,
    itemPayload: ItemPayload,
    options?: { fields?: FieldsInput },
    onSkipped?: () => void,
  ): ScheduleFetchResults {
    // The unsent creations are only known once the queued work is read, e.g.
    // for a screen mounted at startup
    if (offlineController && !offlineController.isHydrated()) {
      const schedule = () => {
        if (isDisposed) return;
        scheduleAutomaticFetchOfKnownItem(
          fetchType,
          itemPayload,
          options,
          onSkipped,
        );
      };
      void offlineController.hydrateIfNeeded().then(schedule, schedule);
      return 'scheduled';
    }

    return scheduleAutomaticFetchOfKnownItem(
      fetchType,
      itemPayload,
      options,
      onSkipped,
    );
  }

  function scheduleAutomaticFetchOfKnownItem(
    fetchType: FetchType,
    itemPayload: ItemPayload,
    options: { fields?: FieldsInput } | undefined,
    onSkipped: (() => void) | undefined,
  ): ScheduleFetchResults {
    const itemKey = getItemKey(itemPayload);
    // Only exists locally until its creation is confirmed, so the server
    // doesn't know it yet
    if (unsentCreationItemKeys.has(itemKey)) {
      onSkipped?.();
      return 'skipped';
    }

    const scheduler = getOrCreateItemScheduler(itemKey, itemPayload);
    const fields = normalizeFieldsOption(options?.fields);

    return scheduler.scheduleFetch(itemKey, fetchType, {
      payload: itemPayload,
      fields,
    });
  }

  const awaitListQueryFetchApi: ListQueryAwaitListQueryFetchApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources
  > = (params, ...args) => {
    const [options] = args;
    return awaitListQueryFetch(params, options);
  };

  const getQueryFromStateOrFetchApi: ListQueryGetQueryFromStateOrFetchApi<
    ItemState,
    QueryPayload,
    ItemPayload,
    TPartialResources
  > = (params, ...args) => {
    const [options] = args;
    return getQueryFromStateOrFetch(params, options);
  };

  const awaitItemFetchApi: ListQueryAwaitItemFetchApi<
    ItemState,
    ItemPayload,
    TPartialResources
  > = (itemPayload, ...args) => {
    const [options] = args;
    return awaitItemFetch(itemPayload, options);
  };

  const getItemFromStateOrFetchApi: ListQueryGetItemFromStateOrFetchApi<
    ItemState,
    ItemPayload,
    TPartialResources
  > = (itemPayload, ...args) => {
    const [options] = args;
    return getItemFromStateOrFetch(itemPayload, options);
  };

  function getRelatedQueryKeysForItemEntries(
    itemEntries: { itemKey: string }[],
  ): string[] {
    if (itemEntries.length === 0) return [];
    const targetKeys = new Set<string>();
    for (const { itemKey } of itemEntries) {
      targetKeys.add(itemKey);
    }

    const related: string[] = [];
    const queries = store.state.queries;
    for (const queryKey in queries) {
      if (!Object.hasOwn(queries, queryKey)) continue;
      const query = queries[queryKey];
      if (!query) continue;

      for (const qItemKey of query.items) {
        if (targetKeys.has(qItemKey)) {
          related.push(queryKey);
          break;
        }
      }
    }
    return related;
  }

  function touchUpdatedItemEntries(
    itemEntries: { itemKey: string; payload: ItemPayload }[],
    checkLimits: boolean,
  ): void {
    touchItems(itemEntries.map(({ itemKey }) => itemKey));
    touchQueries(getRelatedQueryKeysForItemEntries(itemEntries));
    if (checkLimits && shouldScheduleCacheLimitEnforcement()) {
      scheduleCacheLimitEnforcement();
    }
  }

  function updateItemState(
    itemIds: Parameters<typeof updateItemStateBase>[0],
    produceNewData: Parameters<typeof updateItemStateBase>[1],
    options?: Parameters<typeof updateItemStateBase>[2],
  ): ReturnType<typeof updateItemStateBase> {
    const itemEntries = getItemsKeyArray(itemIds);
    const wasUpdated = updateItemStateBase(itemIds, produceNewData, options);

    if (!wasUpdated) return wasUpdated;

    // `updateItemState` may trigger optimistic list updates that create a new
    // query when `optimisticListUpdates` is configured; only check limits then.
    touchUpdatedItemEntries(itemEntries, !!optimisticListUpdates);

    return wasUpdated;
  }

  function addItemToState(
    itemPayload: Parameters<typeof addItemToStateBase>[0],
    data: Parameters<typeof addItemToStateBase>[1],
    options?: Parameters<typeof addItemToStateBase>[2],
    loadedFields?: Parameters<typeof addItemToStateBase>[3],
  ): void {
    addItemToStateBase(itemPayload, data, options, loadedFields);
    touchUpdatedItemEntries(
      [{ itemKey: getItemKey(itemPayload), payload: itemPayload }],
      true,
    );
  }

  function deleteItemState(
    itemId: Parameters<typeof deleteItemStateBase>[0],
  ): void {
    const itemEntries = getItemsKeyArray(itemId);
    const relatedQueryKeys = getRelatedQueryKeysForItemEntries(itemEntries);

    deleteItemStateBase(itemId);

    for (const { itemKey } of itemEntries) {
      cleanupItemStateMetadata(itemKey);
    }
    touchQueries(relatedQueryKeys);
  }

  let isDisposed = false;
  const unregisterStoreFromManager = registerStoreWithManager(storeManager, {
    id,
    reset,
    onTransportReconnect,
    onOfflineRecovery: focusLifecycle.onOfflineRecovery,
    resolveOfflineResolution:
      offlineController?.resolveOfflineResolutionWithGenericAction,
  });

  return {
    store,
    events,
    storeEvents,
    get queryInvalidationWasTriggered() {
      return queryInvalidationWasTriggered;
    },
    get itemInvalidationWasTriggered() {
      return itemInvalidationWasTriggered;
    },
    reset,
    dispose,
    scheduleListQueryFetch: scheduleListQueryFetchApi,
    getQueryState,
    getQueryKey,
    getQueriesState,
    getQueriesRelatedToItem,
    awaitListQueryFetch: awaitListQueryFetchApi,
    getQueryFromStateOrFetch: getQueryFromStateOrFetchApi,
    preloadQueryFromStorage: preloadQueryFromPersistentStorage,
    loadMore: loadMoreApi,
    getItemKey,
    getItemState,
    usePendingOfflineItems,
    getOfflineEntities: () => offlineController?.getOfflineEntities() ?? [],
    useOfflineEntities: () =>
      useOfflineStoreEntities({
        sessionKey: getSessionKeyForRuntime(),
        inactiveScope: id,
        storeName: resolvedPersistentStorageConfig ? id : undefined,
      }),
    useItemOfflineState: (itemPayload) =>
      useOfflineStoreItemState(
        getSessionKeyForRuntime(),
        id,
        resolvedPersistentStorageConfig ? id : undefined,
        itemPayload === false || itemPayload == null
          ? null
          : getItemKey(itemPayload),
      ),
    getItemOfflineState: (itemPayload) =>
      offlineController?.getItemOfflineState(getItemKey(itemPayload)) ?? null,
    resolveTempItemPayload: (itemPayload) =>
      offlineController?.resolveEntityRef(itemPayload) ?? itemPayload,
    useOfflineResolutions: () =>
      useOfflineStoreResolutions({
        sessionKey: getSessionKeyForRuntime(),
        inactiveScope: id,
        storeName: resolvedPersistentStorageConfig ? id : undefined,
      }),
    getOfflineResolutions: () =>
      offlineController?.getOfflineResolutions() ?? [],
    parseOfflineResolutionConflict: (resolution) => {
      if (!offlineController) {
        return Result.err(
          new OfflineResolutionConflictParseError({
            code: 'offline-not-configured',
            operation: resolution.operation,
          }),
        );
      }

      if (
        !isOfflineResolutionRecordForStore(
          resolution,
          resolvedOfflineOperations,
        )
      ) {
        return Result.err(
          new OfflineResolutionConflictParseError({
            code: 'operation-not-found',
            operation: resolution.operation,
          }),
        );
      }

      return offlineController.parseOfflineResolutionConflict(resolution);
    },
    resolveOfflineResolution: <
      TName extends keyof ResolvedOfflineOperations & string,
    >(
      resolutionId: string,
      operationName: TName,
      resolution: OfflineResolutionActionForOperation<
        ResolvedOfflineOperations,
        TName
      >,
    ) =>
      offlineController?.resolveOfflineResolution(
        resolutionId,
        operationName,
        resolution,
      ),
    preloadItemFromStorage: preloadItemFromPersistentStorage,
    scheduleItemFetch: scheduleItemFetchApi,
    awaitItemFetch: awaitItemFetchApi,
    getItemFromStateOrFetch: getItemFromStateOrFetchApi,
    invalidateQueryAndItems,
    invalidateItem,
    startItemMutation,
    updateItemState,
    addItemToState,
    deleteItemState,
    performMutation: performMutationBase,
    cancelDebouncedMutation,
    useMultipleListQueries,
    useListQuery,
    useMultipleItems,
    useItem,
    useFindItem,
    onTransportReconnect,
  };
}
