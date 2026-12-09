import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import type { FetchType } from '../requestScheduler';
import { reusePrevIfEqual } from '../utils/reusePrevIfEqual';
import { higherFetchType } from '../utils/storeShared';
import type { ValidStoreState } from '../utils/storeShared';
import type { ItemLoadedFields, PartialResourcesConfig } from './types';

/** Shared empty field list, returned instead of a new array on hot paths. */
export const noFields: readonly string[] = [];

const fieldSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();
const FIELD_SET_THRESHOLD = 6;

function getFieldSet(fields: readonly string[]): ReadonlySet<string> {
  let set = fieldSetCache.get(fields);
  if (!set) {
    set = new Set(fields);
    fieldSetCache.set(fields, set);
  }
  return set;
}

function fieldListHas(fields: readonly string[], field: string): boolean {
  if (fields.length > FIELD_SET_THRESHOLD) {
    return getFieldSet(fields).has(field);
  }
  return fields.includes(field);
}

function filterFieldsExcluding(
  source: readonly string[],
  excluded: readonly string[],
): string[] {
  if (excluded.length === 0) return [...source];
  if (excluded.length > FIELD_SET_THRESHOLD) {
    const excludedSet = getFieldSet(excluded);
    return source.filter((field) => !excludedSet.has(field));
  }
  return source.filter((field) => !excluded.includes(field));
}

function filterFieldsIntersecting(
  source: readonly string[],
  included: readonly string[],
): string[] {
  if (included.length === 0) return [];
  if (included.length > FIELD_SET_THRESHOLD) {
    const includedSet = getFieldSet(included);
    return source.filter((field) => includedSet.has(field));
  }
  return source.filter((field) => included.includes(field));
}

/**
 * Memoizes `selectFields(fields, item)` per `(selectFieldsFn, item, fields)`
 * reference so unchanged items keep referential identity across unrelated
 * store updates and skip repeated projection work.
 */
const selectFieldsResultCache = new WeakMap<
  (...args: never[]) => unknown,
  WeakMap<object, WeakMap<readonly string[], unknown>>
>();

export function selectFieldsMemoized<ItemState extends ValidStoreState>(
  selectFields: (fields: string[], item: ItemState) => ItemState,
  fields: string[],
  item: ItemState,
): ItemState {
  if (typeof item !== 'object') {
    return selectFields(fields, item);
  }

  let byItem = selectFieldsResultCache.get(selectFields);
  let byFields = byItem?.get(item);
  if (byFields && byFields.has(fields)) {
    // WORKAROUND: WeakMap value type is erased across heterogeneous ItemState stores; entries are only ever inserted from `selectFields(fields, item)` for the same `selectFields` function.
    return __LEGIT_CAST__<ItemState, unknown>(byFields.get(fields));
  }

  const selected = selectFields(fields, item);
  if (!byItem) {
    byItem = new WeakMap();
    selectFieldsResultCache.set(selectFields, byItem);
  }
  if (!byFields) {
    byFields = new WeakMap();
    byItem.set(item, byFields);
  }
  byFields.set(fields, selected);
  return selected;
}

export function hasFullyLoadedFields(
  loadedFields: ItemLoadedFields | undefined,
): boolean {
  return loadedFields === '*';
}

/**
 * Whether a snapshot should be treated as holding every field of the item.
 * True when the tracked `loadedFields` is the `'*'` sentinel, or when the
 * snapshot carries no field metadata but `inferFields` reports the item is
 * complete (`'*'`) — e.g. manually inserted items, offline optimistic rows, or
 * persisted fallback snapshots.
 */
export function snapshotIsFullyLoaded<ItemState extends ValidStoreState>(
  loadedFields: ItemLoadedFields | undefined,
  item: ItemState | null | undefined,
  inferFields: (item: ItemState) => ItemLoadedFields,
): boolean {
  if (loadedFields === '*') return true;
  if (!item) return false;
  return inferFields(item) === '*';
}

/**
 * Like {@link snapshotIsFullyLoaded}, but also returns `false` when the item is
 * awaiting a full ('*') re-fetch after a full invalidation. A fully-loaded
 * snapshot that was fully invalidated has its `loadedFields` reset while the
 * (now stale) item data is still present, so `inferFields` would otherwise
 * wrongly vouch for it as complete.
 */
export function snapshotIsFullyLoadedAndFresh<
  ItemState extends ValidStoreState,
>(
  itemKey: string,
  loadedFields: ItemLoadedFields | undefined,
  item: ItemState | null | undefined,
  inferFields: (item: ItemState) => ItemLoadedFields,
  itemsPendingFullInvalidation: Map<string, FetchType>,
): boolean {
  if (loadedFields !== '*' && itemsPendingFullInvalidation.has(itemKey)) {
    return false;
  }
  return snapshotIsFullyLoaded(loadedFields, item, inferFields);
}

/**
 * Missing requested fields for an item snapshot, letting `inferFields` vouch
 * for metadata-free item data (e.g. client-created items) — except for stale
 * fields awaiting a re-fetch after an invalidation (per-field or full), when
 * the item's stale data must not be vouched for.
 */
export function getStaleOrMissingRequestedFields<
  ItemState extends ValidStoreState,
>(
  itemKey: string,
  loadedFields: ItemLoadedFields | undefined,
  item: ItemState | null | undefined,
  requestedFields: readonly string[],
  inferFields: (item: ItemState) => ItemLoadedFields,
  itemsPendingFullInvalidation: Map<string, FetchType>,
  pendingInvalidationFields: readonly string[],
): readonly string[] {
  // Requested fields awaiting an invalidation re-fetch are stale even when
  // they are tracked as loaded — e.g. per-field invalidations on a fully
  // loaded ('*') item keep `loadedFields === '*'` while the stale fields live
  // only in the pending invalidation list.
  const staleRequestedFields =
    pendingInvalidationFields.length > 0
      ? filterFieldsIntersecting(requestedFields, pendingInvalidationFields)
      : noFields;

  const missingLoadedFields = getMissingLoadedFields(
    loadedFields,
    requestedFields,
  );
  if (missingLoadedFields.length === 0) return staleRequestedFields;

  // While a full ('*') invalidation is unresolved, or when there is no item
  // data to inspect, `inferFields` must not vouch for any missing field.
  let unvouchedMissingFields: readonly string[];
  if (
    (loadedFields !== '*' && itemsPendingFullInvalidation.has(itemKey)) ||
    !item
  ) {
    unvouchedMissingFields = missingLoadedFields;
  } else {
    const inferredFields = inferFields(item);
    unvouchedMissingFields =
      inferredFields === '*'
        ? noFields
        : filterFieldsExcluding(missingLoadedFields, inferredFields);
  }

  if (staleRequestedFields.length === 0) return unvouchedMissingFields;

  // Preserve the requested-fields order while deduping the stale ∪ missing
  // union (a stale field is usually also missing from `loadedFields`).
  const resultFields = new Set([
    ...staleRequestedFields,
    ...unvouchedMissingFields,
  ]);
  return requestedFields.filter((field) => resultFields.has(field));
}

export function fallbackItemHasRequestedFields<
  ItemState extends ValidStoreState,
>(
  fallbackItemState:
    | {
        item: ItemState | null | undefined;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined,
  requestedFields: readonly string[],
  inferFields: (item: ItemState) => ItemLoadedFields,
): boolean {
  return (
    getFallbackMissingRequestedFields(
      fallbackItemState,
      requestedFields,
      inferFields,
    ).length === 0
  );
}

export function getFallbackMissingRequestedFields<
  ItemState extends ValidStoreState,
>(
  fallbackItemState:
    | {
        item: ItemState | null | undefined;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined,
  requestedFields: readonly string[],
  inferFields: (item: ItemState) => ItemLoadedFields,
): readonly string[] {
  const missingLoadedFields = getMissingLoadedFields(
    fallbackItemState?.loadedFields,
    requestedFields,
  );
  if (missingLoadedFields.length === 0) return noFields;

  const item = fallbackItemState?.item;
  if (!item) return missingLoadedFields;

  const inferredFields = inferFields(item);
  if (inferredFields === '*') return noFields;

  return filterFieldsExcluding(missingLoadedFields, inferredFields);
}

/**
 * Fields from `requestedFields` that are genuinely absent from the snapshot —
 * not tracked as loaded, not vouched by `inferFields`, and not merely stale
 * (awaiting an invalidation re-fetch). Stale fields were loaded when their
 * invalidation was recorded, so their stale data is still present and may stay
 * visible while the re-fetch runs; only genuinely absent fields have no data
 * to show. Staleness is proven either by the field being in the unresolved
 * pending invalidation list, or — for an item with data still present — by the
 * unresolved full ('*') invalidation marker, which means the snapshot was
 * complete when invalidated.
 */
export function getGenuinelyMissingRequestedFields<
  ItemState extends ValidStoreState,
>(
  itemKey: string,
  fallbackItemState:
    | {
        item: ItemState | null | undefined;
        loadedFields: ItemLoadedFields | undefined;
      }
    | undefined,
  requestedFields: readonly string[],
  inferFields: (item: ItemState) => ItemLoadedFields,
  itemsPendingFullInvalidation: Map<string, FetchType>,
  unresolvedPendingInvalidationFields: readonly string[],
): readonly string[] {
  // Checked first: after a full invalidation every item of a query is in
  // this state, and it needs no field comparison.
  if (itemsPendingFullInvalidation.has(itemKey) && fallbackItemState?.item) {
    return noFields;
  }

  const fallbackMissingFields = getFallbackMissingRequestedFields(
    fallbackItemState,
    requestedFields,
    inferFields,
  );
  if (fallbackMissingFields.length === 0) return fallbackMissingFields;

  if (unresolvedPendingInvalidationFields.length === 0) {
    return fallbackMissingFields;
  }

  return filterFieldsExcluding(
    fallbackMissingFields,
    unresolvedPendingInvalidationFields,
  );
}

/**
 * Highest tracked invalidation priority owed to `requestedFields` (or to any
 * unresolved field when `requestedFields` is `undefined` — an unbounded hook).
 * Fields without a tracked priority (e.g. invalidations adopted from another
 * tab via state sync) contribute nothing, so an all-unknown result stays
 * `undefined` and callers treat the refetch as untracked (ungated, immediate).
 * The full-invalidation marker owes a requested field only when that field is
 * neither reloaded nor covered by a per-field entry (an entry supersedes the
 * marker for its field). A `'*'`-loaded item has already resolved the marker
 * (it only awaits pruning), so the marker contributes nothing then.
 */
export function getPendingInvalidationPriorityOfFields(
  requestedFields: readonly string[] | undefined,
  loadedFields: ItemLoadedFields | undefined,
  unresolvedPendingInvalidationFields: readonly string[],
  pendingFieldPriorities: Map<string, FetchType | null> | undefined,
  fullInvalidationPriority: FetchType | undefined,
): FetchType | undefined {
  let highestPriority: FetchType | undefined;

  const fieldsToCheck = requestedFields
    ? filterFieldsIntersecting(
        requestedFields,
        unresolvedPendingInvalidationFields,
      )
    : unresolvedPendingInvalidationFields;
  for (const field of fieldsToCheck) {
    const fieldPriority = pendingFieldPriorities?.get(field);
    if (fieldPriority) {
      highestPriority = higherFetchType(highestPriority, fieldPriority);
    }
  }

  // When `loadedFields` is '*' the item was fully reloaded after the marker
  // was set — the marker is resolved and only awaits pruning, so it owes
  // nothing. Skipping it here also avoids the `'*'.includes(field)` substring
  // trap below (`loadedFields` would be the string '*', not an array).
  if (fullInvalidationPriority !== undefined && loadedFields !== '*') {
    const owedByMarker = requestedFields
      ? requestedFields.some(
          (field) =>
            !(loadedFields ? fieldListHas(loadedFields, field) : false) &&
            !pendingFieldPriorities?.has(field),
        )
      : true;
    if (owedByMarker) {
      highestPriority = higherFetchType(
        highestPriority,
        fullInvalidationPriority,
      );
    }
  }

  return highestPriority;
}

/**
 * Returns the fields from `requestedFields` that are not yet present in
 * `loadedFields`. When either argument is `undefined` or empty, returns `[]`.
 */
export function excludeLoadedFields(
  loadedFields: ItemLoadedFields | undefined,
  requestedFields: readonly string[] | undefined,
): string[] {
  if (!requestedFields || requestedFields.length === 0) return [];
  if (loadedFields === '*') return [];
  if (!loadedFields || loadedFields.length === 0) return [...requestedFields];

  return filterFieldsExcluding(requestedFields, loadedFields);
}

const missingLoadedFieldsCache = new WeakMap<
  readonly string[],
  WeakMap<readonly string[], readonly string[]>
>();

/**
 * Like {@link excludeLoadedFields}, but cached by the `(loadedFields,
 * requestedFields)` pair. Hooks compare every item's loaded fields with their
 * requested fields on each store change, while an item's `loadedFields` array
 * is replaced, never mutated, when its fields change.
 */
function getMissingLoadedFields(
  loadedFields: ItemLoadedFields | undefined,
  requestedFields: readonly string[],
): readonly string[] {
  if (requestedFields.length === 0 || loadedFields === '*') return noFields;
  if (!loadedFields || loadedFields.length === 0) return requestedFields;

  let byRequested = missingLoadedFieldsCache.get(loadedFields);
  const cached = byRequested?.get(requestedFields);
  if (cached !== undefined) return cached;

  const missingFields = filterFieldsExcluding(requestedFields, loadedFields);
  const result = missingFields.length === 0 ? noFields : missingFields;
  if (!byRequested) {
    byRequested = new WeakMap();
    missingLoadedFieldsCache.set(loadedFields, byRequested);
  }
  byRequested.set(requestedFields, result);
  return result;
}

/**
 * Applies a fetched item to the state using partial-resource merging. Merges
 * `data` into any existing item and updates `itemLoadedFields` to reflect the
 * fields now available. When `fields` is empty the loaded-field set is
 * replaced with `'*'` (a full fetch is assumed).
 *
 * Pass the non-draft `prevItem` (captured from `store.state.items[itemKey]`
 * before `produceState`) to avoid walking Immer Draft Proxies inside
 * `reusePrevIfEqual`, and optional `sortedUniqueFields` (pre-computed once per
 * batch/list fetch) so newly loaded items share one sorted array reference.
 */
export function applyPartialItemMerge<ItemState extends ValidStoreState>(
  draft: {
    items: Record<string, ItemState | null>;
    itemLoadedFields: Record<string, ItemLoadedFields>;
  },
  itemKey: string,
  data: ItemState,
  fields: string[] | undefined,
  partialResources: PartialResourcesConfig<ItemState>,
  prevItem?: ItemState | null,
  sortedUniqueFields?: string[],
): ItemState {
  const prev =
    prevItem !== undefined
      ? (prevItem ?? undefined)
      : (draft.items[itemKey] ?? undefined);
  const merged = partialResources.mergeItems(prev, data);
  const next = reusePrevIfEqual(prev, merged);
  if (next !== prev || !(itemKey in draft.items)) {
    draft.items[itemKey] = next;
  }

  if (fields && fields.length > 0) {
    const existingFields = draft.itemLoadedFields[itemKey];
    if (existingFields === '*') return next;

    if (!existingFields || existingFields.length === 0) {
      draft.itemLoadedFields[itemKey] =
        sortedUniqueFields ?? Array.from(new Set(fields)).sort();
    } else {
      let allPresent = true;
      for (const field of fields) {
        if (!fieldListHas(existingFields, field)) {
          allPresent = false;
          break;
        }
      }
      if (!allPresent) {
        const fieldSet = new Set(existingFields);
        for (const field of fields) {
          fieldSet.add(field);
        }
        draft.itemLoadedFields[itemKey] = Array.from(fieldSet).sort();
      }
    }
  } else if (draft.itemLoadedFields[itemKey] !== '*') {
    draft.itemLoadedFields[itemKey] = '*';
  }

  return next;
}
