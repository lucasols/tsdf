import { klona } from 'klona/json';
import { Store } from 't-state';
import {
  normalizeFetchResultError,
  runOfflineAwareFetch,
  type OfflineAwareFetchController,
} from '../persistentStorage/offline/fetchRuntime';
import { BatchRequest, FetchContext } from '../requestScheduler';
import { reusePrevIfEqual } from '../utils/reusePrevIfEqual';
import {
  DEFAULT_BATCH_KEY,
  normalizeStoreError,
  type MaybeTSDFResult,
  StoreError,
  unwrapMaybeTSDFResult,
  ValidPayload,
  ValidStoreState,
} from '../utils/storeShared';
import { applyPartialItemMerge } from './itemFieldUtils';
import { type PartialResourcesConfig, type TSFDListQueryState } from './types';

type ItemFetchData<ItemPayload extends ValidPayload> = {
  payload: ItemPayload;
  fields?: string[];
};

export async function executeItemBatchFetch<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
>(
  requests: BatchRequest<ItemFetchData<ItemPayload>>[],
  fetchCtx: FetchContext,
  store: Store<TSFDListQueryState<ItemState, QueryPayload, ItemPayload>>,
  itemKeyToPayload: Map<string, ItemPayload>,
  fetchItemFn: (
    params: ItemPayload,
    options: { signal: AbortSignal; fields?: string[] },
  ) => Promise<MaybeTSDFResult<ItemState>>,
  batchFetchItemFn:
    | ((
        requests: { payload: ItemPayload; fields?: string[] }[],
        options: { signal: AbortSignal; batchKey: string },
      ) => Promise<
        MaybeTSDFResult<Map<ItemPayload, MaybeTSDFResult<ItemState> | Error>>
      >)
    | undefined,
  errorNormalizer: (exception: Error) => StoreError,
  partialResources?: PartialResourcesConfig<ItemState>,
  batchKey?: string,
  offlineController?: OfflineAwareFetchController | null,
): Promise<Map<string, boolean>> {
  const results = new Map<string, boolean>();
  type State = TSFDListQueryState<ItemState, QueryPayload, ItemPayload>;

  function applyItemResult(
    draft: State,
    itemKey: string,
    data: ItemState,
    prevItems: Record<string, ItemState | null>,
    fields?: string[],
  ) {
    const prevItem = prevItems[itemKey];
    if (partialResources) {
      applyPartialItemMerge(
        draft,
        itemKey,
        data,
        fields,
        partialResources,
        prevItem ?? null,
      );
    } else {
      const next = reusePrevIfEqual(prevItem ?? undefined, data);
      if (next !== prevItem || !(itemKey in draft.items)) {
        draft.items[itemKey] = next;
      }
    }
  }

  function clearSatisfiedItemInvalidationFields(
    draft: State,
    itemKey: string,
    requestFields: string[] | undefined,
  ): void {
    const invalidationFields = draft.itemFieldInvalidationFields[itemKey];
    if (!invalidationFields) return;

    if (!requestFields || requestFields.length === 0) {
      delete draft.itemFieldInvalidationFields[itemKey];
      return;
    }

    const requestFieldsSet =
      requestFields.length > 6 ? new Set(requestFields) : undefined;
    const remainingFields = invalidationFields.filter((field) =>
      requestFieldsSet
        ? !requestFieldsSet.has(field)
        : !requestFields.includes(field),
    );

    if (remainingFields.length === invalidationFields.length) return;

    if (remainingFields.length > 0) {
      draft.itemFieldInvalidationFields[itemKey] = remainingFields;
    } else {
      delete draft.itemFieldInvalidationFields[itemKey];
    }
  }

  for (const { requestId, payload: data } of requests) {
    itemKeyToPayload.set(requestId, data.payload);
  }

  store.produceState(
    (draft) => {
      for (const { requestId: itemKey, payload: data } of requests) {
        const itemQuery = draft.itemQueries[itemKey];
        if (!itemQuery) {
          draft.itemQueries[itemKey] = {
            status: 'loading',
            error: null,
            wasLoaded: false,
            refetchOnMount: false,
            payload: klona(data.payload),
          };
        } else {
          const nextStatus = itemQuery.wasLoaded ? 'refetching' : 'loading';
          if (itemQuery.status !== nextStatus) {
            itemQuery.status = nextStatus;
          }
          if (itemQuery.error !== null) {
            itemQuery.error = null;
          }
          if (itemQuery.refetchOnMount !== false) {
            itemQuery.refetchOnMount = false;
          }
        }
      }
    },
    { action: 'item-batch-fetch-start' },
  );

  if (fetchCtx.shouldAbort()) {
    for (const { requestId } of requests) {
      results.set(requestId, false);
    }
    return results;
  }

  if (batchFetchItemFn && requests.length > 1) {
    try {
      const batchRequests = requests.map((r) => ({
        payload: r.payload.payload,
        fields: r.payload.fields,
      }));
      const fetchResult = await runOfflineAwareFetch(offlineController, () =>
        batchFetchItemFn(batchRequests, {
          signal: fetchCtx.signal,
          batchKey: batchKey ?? DEFAULT_BATCH_KEY,
        }),
      );
      if (!fetchResult.ok) {
        if (fetchCtx.shouldAbort()) {
          for (const { requestId } of requests) {
            results.set(requestId, false);
          }
          return results;
        }

        const error = normalizeFetchResultError(fetchResult, errorNormalizer);

        store.produceState(
          (draft) => {
            for (const { requestId: itemKey } of requests) {
              const itemQuery = draft.itemQueries[itemKey];
              if (!itemQuery) continue;

              if (fetchResult.offline && itemQuery.wasLoaded) {
                itemQuery.error = null;
                itemQuery.status = 'success';
              } else {
                itemQuery.error = error;
                itemQuery.status = 'error';
                delete draft.itemFieldInvalidationFields[itemKey];
              }
              results.set(itemKey, false);
            }
          },
          {
            action: fetchResult.offline
              ? 'item-batch-fetch-offline'
              : 'item-batch-fetch-error',
          },
        );

        return results;
      }
      const batchResults = fetchResult.data;

      if (fetchCtx.shouldAbort()) {
        for (const { requestId } of requests) {
          results.set(requestId, false);
        }
        return results;
      }

      const prevItemsForBatch = store.state.items;
      store.produceState(
        (draft) => {
          for (const { requestId: itemKey, payload: data } of requests) {
            const itemQuery = draft.itemQueries[itemKey];
            if (!itemQuery) continue;

            const result = batchResults.get(data.payload);

            if (result instanceof Error) {
              itemQuery.error = normalizeStoreError(result, errorNormalizer);
              itemQuery.status = 'error';
              delete draft.itemFieldInvalidationFields[itemKey];
              results.set(itemKey, false);
            } else if (result !== undefined) {
              try {
                applyItemResult(
                  draft,
                  itemKey,
                  unwrapMaybeTSDFResult(result),
                  prevItemsForBatch,
                  data.fields,
                );
                itemQuery.status = 'success';
                itemQuery.wasLoaded = true;
                clearSatisfiedItemInvalidationFields(
                  draft,
                  itemKey,
                  data.fields,
                );
                results.set(itemKey, true);
              } catch (error) {
                itemQuery.error = normalizeStoreError(error, errorNormalizer);
                itemQuery.status = 'error';
                delete draft.itemFieldInvalidationFields[itemKey];
                results.set(itemKey, false);
              }
            } else {
              itemQuery.error = errorNormalizer(
                new Error(`No result for item ${itemKey}`),
              );
              itemQuery.status = 'error';
              delete draft.itemFieldInvalidationFields[itemKey];
              results.set(itemKey, false);
            }
          }
        },
        { action: 'item-batch-fetch-complete' },
      );

      return results;
    } catch (exception) {
      if (fetchCtx.shouldAbort()) {
        for (const { requestId } of requests) {
          results.set(requestId, false);
        }
        return results;
      }

      const error = normalizeStoreError(exception, errorNormalizer);

      store.produceState(
        (draft) => {
          for (const { requestId: itemKey } of requests) {
            const itemQuery = draft.itemQueries[itemKey];
            if (!itemQuery) continue;

            itemQuery.error = error;
            itemQuery.status = 'error';
            delete draft.itemFieldInvalidationFields[itemKey];
            results.set(itemKey, false);
          }
        },
        { action: 'item-batch-fetch-error' },
      );

      return results;
    }
  }

  const fetchPromises = requests.map(
    async ({ requestId: itemKey, payload: requestData }) => {
      try {
        const fetchResult = await runOfflineAwareFetch(offlineController, () =>
          fetchItemFn(klona(requestData.payload), {
            signal: fetchCtx.signal,
            fields: requestData.fields,
          }),
        );
        if (!fetchResult.ok) {
          if (fetchCtx.shouldAbort()) {
            results.set(itemKey, false);
            return;
          }

          const error = normalizeFetchResultError(fetchResult, errorNormalizer);

          store.produceState(
            (draft) => {
              const itemQuery = draft.itemQueries[itemKey];
              if (!itemQuery) return;

              if (fetchResult.offline && itemQuery.wasLoaded) {
                itemQuery.error = null;
                itemQuery.status = 'success';
              } else {
                itemQuery.error = error;
                itemQuery.status = 'error';
                delete draft.itemFieldInvalidationFields[itemKey];
              }
            },
            {
              action: fetchResult.offline
                ? 'item-fetch-error-offline'
                : 'item-fetch-error',
            },
          );

          results.set(itemKey, false);
          return;
        }
        const data = fetchResult.data;

        if (fetchCtx.shouldAbort()) {
          results.set(itemKey, false);
          return;
        }

        const prevItemsForSingle = store.state.items;
        store.produceState(
          (draft) => {
            const itemQuery = draft.itemQueries[itemKey];
            if (!itemQuery) return;

            applyItemResult(
              draft,
              itemKey,
              data,
              prevItemsForSingle,
              requestData.fields,
            );
            itemQuery.status = 'success';
            itemQuery.wasLoaded = true;
            clearSatisfiedItemInvalidationFields(
              draft,
              itemKey,
              requestData.fields,
            );
          },
          { action: 'item-fetch-success' },
        );

        results.set(itemKey, true);
      } catch (exception) {
        if (fetchCtx.shouldAbort()) {
          results.set(itemKey, false);
          return;
        }

        const error = normalizeStoreError(exception, errorNormalizer);

        store.produceState(
          (draft) => {
            const itemQuery = draft.itemQueries[itemKey];
            if (!itemQuery) return;

            itemQuery.error = error;
            itemQuery.status = 'error';
            delete draft.itemFieldInvalidationFields[itemKey];
          },
          { action: 'item-fetch-error' },
        );

        results.set(itemKey, false);
      }
    },
  );

  await Promise.all(fetchPromises);

  return results;
}
