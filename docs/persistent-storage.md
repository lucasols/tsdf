# Persistent Storage

TSDF can persist cached data across page reloads and browser sessions through the optional `persistentStorage` option on each store type.

See also: [Document Store](./document-store.md) | [Collection Store](./collection-store.md) | [List Query Store](./list-query-store.md) | [Offline](./offline.md)

## What it does

- Loads cached entries before network fetches when available.
- Persists successful fetch results back to local storage.
- Invalidates and drops cache entries when schema or version checks fail.
- Uses session scoped keys, so data is isolated per tenant/account.
- Restored data is served right away and revalidated like other cached data. Hooks that must not use restored data before it is refreshed can pass [`requireFreshData: 'ifFromStorage'`](./hooks.md#iffromstorage).

## Public API

Exported from `tsdf`:

| Export                                                                                                       | Description                                                                |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `PersistentStorageSchema`                                                                                    | Schema type supported by cache validation                                  |
| `PersistentStorageDataSchema` / `ConvertedPersistentStorageDataSchema`                                       | Direct or converted persisted data schema config                           |
| `StorageAdapter`                                                                                             | `'local-sync'` or a managed async storage adapter                          |
| `DocumentPersistentStorageConfig` / `CollectionPersistentStorageConfig` / `ListQueryPersistentStorageConfig` | Store-level persistence config types                                       |
| `createStoreManager(options)`                                                                                | Creates the shared store manager used by all stores                        |
| `RemovedStore`                                                                                               | A deleted store listed in the manager's `removedStores`                    |
| `PersistentStoragePreloadResult<Payload>`                                                                    | Return shape for preload methods                                           |
| `localPersistentStorage`                                                                                     | Built-in localStorage helper used by the `'local-sync'` adapter            |
| `clearSessionStorage(sessionKey, adapter)`                                                                   | Clears all TSDF entries for one session/adapter                            |
| `clearAllSessionStorage(sessionKey)`                                                                         | Clears all TSDF entries for one session across built-in adapters           |
| `resetPersistentStorage()`                                                                                   | Deletes everything TSDF stored on the device, even when IndexedDB is stuck |

Exported from async-storage subpaths:

| Export                                       | Import From               | Description                                                   |
| -------------------------------------------- | ------------------------- | ------------------------------------------------------------- |
| `opfsPersistentStorage`                      | `tsdf/opfs-storage`       | Built-in OPFS async storage adapter                           |
| `indexedDbPersistentStorage`                 | `tsdf/indexed-db-storage` | Built-in IndexedDB async storage adapter                      |
| `createIndexedDbPersistentStorage(options?)` | `tsdf/indexed-db-storage` | Creates an IndexedDB adapter, optionally with a database name |
| `createAsyncStorageAdapter(driver)`          | `tsdf/async-storage`      | Wraps a custom async storage driver                           |

## Configuration

Each store accepts `persistentStorage` in options:

| Store            | Config Type                                                              |
| ---------------- | ------------------------------------------------------------------------ |
| Document Store   | `DocumentPersistentStorageConfig<State>`                                 |
| Collection Store | `CollectionPersistentStorageConfig<ItemState, ItemPayload>`              |
| List Query Store | `ListQueryPersistentStorageConfig<ItemState, QueryPayload, ItemPayload>` |

Common options (applies to all store configs):

| Option                            | Required | Description                                                                                                                      |
| --------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                          | Yes      | Schema used to validate restored data.                                                                                           |
| `adapter`                         | Yes      | `'local-sync'`, `opfsPersistentStorage`, `indexedDbPersistentStorage`, or a custom async adapter.                                |
| `version`                         | No       | Cache version; bump to invalidate old entries.                                                                                   |
| `onPersistentStorageError(error)` | No       | Store-specific callback for write/read failures (quota, decode, etc.). Overrides the manager fallback; use `null` to disable it. |
| `enabled()`                       | No       | Runtime switch for this store's persistence. See [Disabling persistence at runtime](#disabling-persistence-at-runtime).          |

Store-specific options:

| Store            | Additional options                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Collection Store | `payloadSchema`, `maxBytes`, `pinnedItems`, `ignoreItems`                                                                                 |
| List Query Store | `itemPayloadSchema`, `queryPayloadSchema`, `maxItemBytes`, `maxQueryBytes`, `maxQuerySize`, `pinnedItems`, `pinnedQueries`, `ignoreItems` |

> With [Partial Resources](./partial-resources.md), items are saved with only the fields loaded so far, and each restored item is validated against `schema`. Make the fields that hooks may leave out optional in the schema: an item saved without a required field is discarded when it is read back, so it is not available as cached data.

> `persistentStorage` automatically reuses the store's existing `id` for its storage namespace and the store manager's `getSessionKey` for session scoping. When `getSessionKey` returns `false`, no persistence operations run.

Enable `createStoreManager({ debugLogger: true, ... })` to inspect load, save/write, commit, clear, metadata, and offline protection persistence operations in development. Production-safe quota cleanup logs are emitted through the manager `logger` by default; they include the affected quota, configured byte budget, total unprotected bytes, and kept/evicted entry counts. Pass `logger: false` to disable them. Async adapters also emit timed `adapter-operation` entries with `durationMs` for concrete OPFS, IndexedDB, or custom driver work in development.

## Converted Data Schemas

Use `ConvertedPersistentStorageDataSchema<TStore, TStorage>` when the in-memory store shape should differ from the data saved in persistent storage. This is useful for compact cache formats, migration-friendly storage shapes, or persisted data that should omit derived fields.

```ts
import { rc_number, rc_object, rc_string } from 'runcheck';
import type { ConvertedPersistentStorageDataSchema } from 'tsdf';

type User = { profile: { name: string; score: number } };

type StoredUser = { n: string; s: number };

const userPersistenceSchema: ConvertedPersistentStorageDataSchema<
  User,
  StoredUser
> = {
  storeSchema: rc_object({
    profile: rc_object({ name: rc_string(), score: rc_number() }),
  }),
  storageSchema: rc_object({ n: rc_string(), s: rc_number() }),
  convertToStorage: (user) => ({ n: user.profile.name, s: user.profile.score }),
  convertFromStorage: (stored) => ({
    profile: { name: stored.n, score: stored.s },
  }),
};

const userStore = createDocumentStore<User>({
  id: 'document-user',
  storeManager,
  fetchFn: (signal) => api.getUser(signal),
  lowPriorityThrottleMs: 2000,
  baseCoalescingWindowMs: 100,
  blockWindowClose: null,
  persistentStorage: { adapter: 'local-sync', schema: userPersistenceSchema },
});
```

Validation runs on both sides of the conversion:

- Loaded cache data must pass `storageSchema`.
- `convertFromStorage(...)` maps it to the store shape.
- The converted result must pass `storeSchema`.
- Successful fetch data passes through `convertToStorage(...)` before being saved.

If `convertFromStorage(...)`, `convertToStorage(...)`, or either schema fails, TSDF reports the error through `onPersistentStorageError` when available and removes or skips the invalid cache entry.

If `persistentStorage.offline` is configured, pass one shared offline session config to `createStoreManager(...)` and keep store-local offline behavior in `persistentStorage.offline.operations`. `createStoreManager(...)` owns that session internally and expects config, not an existing `OfflineSession` object.

Each offline operation now requires a `kind`:

- `create` for temp-entity or create-style mutations
- `update` for in-place edits
- `delete` for destructive mutations

TSDF reduces those operation kinds into a derived `GlobalOfflineEntity.kind`
value (`create`, `createAndUpdate`, `update`, or `delete`) so queue-aware UI
can read one stable lifecycle field instead of inferring it from store
snapshots.

Session-level `mutationQueueing` can allow or disallow durable offline mutation queueing separately for `network` and `outage` causes. This only affects mutations using the `offline` option and does not change offline reads. With `'disallow'`, a mutation of an entity that already has queued work still joins the queue behind it, so the older work does not overwrite it.

## Adapter behavior

TSDF does not choose a persistence adapter automatically. Pass one of the built-in adapters or a custom async adapter in every `persistentStorage` config.

Scheduled collection and list-query maintenance is deadline-aware for every adapter. TSDF slices its own metadata validation, filtering, and byte-budget ordering across idle callbacks, carrying its progress from one callback to the next. Async adapters additionally commit removals in bounded batches, with each batch using a self-contained driver transaction or write; TSDF never keeps an IndexedDB, OPFS, or custom-driver transaction open while waiting for another idle deadline. Each batch is a conditional remove: the adapter checks every entry's access time, size, version, and offline protection against what the run planned from, in the same write that removes it, and keeps entries that changed meanwhile. TSDF then schedules another maintenance pass that plans from fresh metadata. Adapters created with `createAsyncStorageAdapter` (including the built-in OPFS and IndexedDB adapters) perform this check atomically; for other custom adapters TSDF re-reads metadata right before removing, so a write landing in between is not detected.

### `local-sync`

- Uses managed `localStorage` entries.
- Can hydrate synchronously during initial state creation for `DocumentStore`.
- `CollectionStore` and `ListQueryStore` use lazy hydration for unknown entries from initial keys scan.
- Writes are debounced and may be dropped if serialization errors occur.
- Scheduled expiration and byte-budget maintenance is split across browser idle deadlines. Timeout-fired callbacks and browsers without `requestIdleCallback` use short timer-backed slices, so large scans and eviction batches yield between slices while keeping payload entries and manifests consistent.
- When a write hits the browser `QuotaExceededError` (the shared origin quota is full, e.g. because other parts of the app filled `localStorage`), TSDF automatically evicts its own least recently used entries — across all TSDF stores and sessions — and retries, escalating to all non-offline-protected entries if needed. Offline data and non-TSDF keys are never touched. If even that cannot free enough space, a single descriptive error is reported through `onPersistentStorageError` and persistence writes are silently skipped until the next page load. Removals of persisted entries (e.g. after deleting an item) still go through while writes are disabled, so deleted data never resurrects on the next load.

Use it with:

```ts
persistentStorage: {
  adapter: 'local-sync',
  schema: settingsSchema,
}
```

### `opfsPersistentStorage`

- Uses `FileSystemAccess`-backed persistent storage.
- Hydration is asynchronous, and can be triggered explicitly with preload APIs.

### `indexedDbPersistentStorage`

- Alternative built-in async adapter for browsers where IndexedDB is preferred.
- Stores one logical row per entry and uses native indexes for recency ordering, group lookups, and protected-key scans.
- Hydration is asynchronous, and can be triggered explicitly with preload APIs.

Use `createIndexedDbPersistentStorage({ databaseName })` from `tsdf/indexed-db-storage` when an app needs an isolated IndexedDB database.

#### Connection recovery

Browsers can take an IndexedDB connection away from a page that keeps running: the storage process restarts, a backgrounded mobile tab comes back with a dead connection, or another tab upgrades or deletes the database. The adapter recovers without a page reload:

- A failed open is not remembered. The next operation opens the database again.
- When the browser closes the connection (`close`), or another tab needs it released (`versionchange`), the adapter closes and forgets it, so the other tab is not blocked. The next operation opens a new connection.
- When an operation fails with a connection error (`InvalidStateError`, `AbortError`, or `UnknownError`, e.g. WebKit's "Connection to Indexed Database server lost"), the adapter drops the connection, opens a new one, and runs the operation once more. Every adapter operation is a self-contained transaction that writes whole values, so repeating it never applies a batch twice or leaves half of it behind. Quota, data, and version errors are not retried.
- When IndexedDB stops answering — an open or a transaction delivers no event at all — the operation is treated like a lost connection after two consecutive checks, 15 seconds apart, during which no event of the same database reached the page while the tab was visible (30 to 45 seconds). Progress is what is measured, not total duration: a large batch on a slow device is never cut short in the tab running it. Only events reaching this page count, so an operation of another tab that waits more than 30 seconds behind that batch can still be given up and retried. A check interval during which the tab was hidden at any point, or the page was not running at all (frozen tab, sleeping device), does not count, so an operation is never given up the moment a page resumes.

If the second attempt also fails, the error is reported through `onPersistentStorageError`. Recovery depends on the browser accepting a new connection; some Safari versions refuse one until the page is reloaded, in which case each failing operation is reported instead of staying pending.

#### When IndexedDB stops responding

The cache never holds back the network. A store that waits for a cache restore before fetching (a hook's first mount, `awaitFetch`, `awaitListQueryFetch`, `awaitItemFetch`, the preload APIs) waits at most 3 seconds for it, then fetches as if nothing was cached; for a list query, those 3 seconds cover its queries and their items. The read goes on, and when it answers it restores only what the store still does not have, so it never replaces fetched data. A store with [offline support](./offline.md) whose session is offline when the 3 seconds are up keeps waiting for the cache, since no fetch can replace it, and fetches if the device is back online first. A screen that asks for more items while it waits (e.g. a list of items that keeps changing) does not wait longer for the items it already asked for. The reads that need what is stored rather than a head start on the fetch always wait for storage: the items and lists that replayed offline work reconciles, and the items `usePendingOfflineItems` checks.

Stores with offline support read the changes queued on the device before they fetch, and wait at most the same 3 seconds for that read too. The read goes on, and when it answers its queued changes are marked as pending and sent as usual; the fetched data shows them once they are sent and the data is revalidated. Until then, on an IndexedDB that takes more than 3 seconds to answer, the fetched data does not show the queued changes yet, and an item created offline whose creation is not sent yet can be fetched, which fails until it is sent. Mutations are different: a mutation of a store with offline support still waits for that read before it is sent, so changes go out in the order they were made. On an IndexedDB that stopped responding, the first change saved in the page is sent once IndexedDB is given up on (see below), up to a minute and a half after the page loaded; it is not lost meanwhile, and `blockWindowClose` is held until it settles.

When an operation stops answering on a new connection too, IndexedDB is given up on for the rest of the page: every later operation of the page fails right away instead of stalling again, so reads are cache misses and writes are not stored, as when a write fails (see below). The app is told once through `onPersistentStorageError`, with a `TimeoutError` whose message says what happens next, also when another adapter of the page uses the same database. The device also remembers it in `localStorage` (`tsdf-indexeddb-recovery:<databaseName>`):

- The next page load tries the same database again, with the data in it: a stall is often temporary, e.g. a tab coming back from the background, or a browser whose IndexedDB only answers again after a reload. The other tabs of the app that were already open, and stop getting answers in the same incident, count as the same stall.
- If the same database stops answering again, within a week of the previous stall, it may be stuck or damaged: the next page load opens a fresh database (`<databaseName>-tsdf-recovery-1`, then `-2`, and so on) and deletes the one given up on in idle time. A delete is never waited for, since it can hang like the database did; one that does not succeed is tried again on a later page load. Pages that store nothing (e.g. signed out) delete it too, during their startup cleanup, which also deletes a fresh database the device forgot about because the app cleared `localStorage`. Tabs still open on the old database move to the fresh one when they next open a connection.
- If the fresh database stops answering too, within a week of the previous stall, the browser's whole IndexedDB is probably hung: IndexedDB persistence is disabled on the device for 24 hours, then tried again on another fresh database, also by tabs that stayed open meanwhile. While it is disabled, stores run on the network alone, IndexedDB is not opened, and the app is not told again.

Cached data and offline work stored in a database that is abandoned for a fresh one are not recovered. The page's queued mutations stay in memory and are still sent if the connection comes back before the page is closed. The ones queued after IndexedDB was given up on are flagged as not stored on the device (see [Offline - Changes not stored on the device](./offline.md#changes-not-stored-on-the-device)); the ones queued before are not: they are still in the database, which the next page load tries again after a first stall, but are lost if the database is abandoned before they are sent. This includes a tab that was still working on the old database when the device moved on: its queued mutations that only exist in that database are lost once the database is deleted.

The give-up also covers the offline queue, which the page can no longer update. Two consequences follow when IndexedDB answers again later in the same page, before a reload:

- Queued mutations stored before the give-up are still sent, but their queue entries cannot be removed. The next page load, which reopens the same database after a first stall, sends them again, so an older change can be applied again over a newer one. Prefer idempotent mutation endpoints (see [Offline](./offline.md)).
- A store first used after the give-up reads an empty queue. The cleanup of staged offline uploads can then remove the files of a queued mutation stored before the give-up, which then fails on a later page load with a missing upload.

This only starts when an operation makes no progress at all. For an IndexedDB that is only slow, or cached data that is wrong, the app can offer a manual reset: see [Resetting the device's stored data](#resetting-the-devices-stored-data).

#### When a write fails

A persistence write that still fails after the recovery above is reported through `onPersistentStorageError` and dropped. In-memory store state is not affected and the app keeps working; the entry keeps its previous persisted value (or stays absent) until the store saves it again. See [Offline - Changes not stored on the device](./offline.md#changes-not-stored-on-the-device) for what this means for queued mutations.

### Custom async adapters

Use `createAsyncStorageAdapter(driver)` only when the built-in OPFS and IndexedDB adapters are not a fit. It wraps an `AsyncStorageDriver`, which is the low-level async backend contract used by TSDF persistence internals.

A driver is responsible for storing raw records by logical namespace:

```ts
import type { AsyncStorageDriver } from 'tsdf';
import { createAsyncStorageAdapter } from 'tsdf/async-storage';

const driver: AsyncStorageDriver = {
  // Stable id, needed to list this adapter's deleted stores in `removedStores`
  storageId: 'custom-store',
  get: (scope, key) => customStore.get(scope, key),
  set: (scope, key, value) => customStore.set(scope, key, value),
  remove: (scope, key) => customStore.remove(scope, key),
  listKeys: (scope) => customStore.listKeys(scope),
  clear: (scope) => customStore.clear(scope),
  listScopes: (sessionKey) => customStore.listScopes(sessionKey),
  listScopesWithKnownRecordKeys: (sessionKey) =>
    customStore.listScopesWithKnownRecordKeys(sessionKey),
  getMany: (scope, keys) => customStore.getMany(scope, keys),
  setMany: (scope, entries) => customStore.setMany(scope, entries),
  removeMany: (scope, keys) => customStore.removeMany(scope, keys),
};

const customPersistentStorage = createAsyncStorageAdapter(driver);
```

Driver methods should preserve the JSON-compatible values TSDF gives them, isolate data by the full namespace scope, and implement bulk methods consistently with their single-record equivalents. `listScopes(...)` and `listScopesWithKnownRecordKeys(...)` are required for cleanup, session clearing, and offline protected-key restoration. The expiry cleanup also calls them on pages whose `getSessionKey` returns `false`, so they should return an empty list instead of creating the backend when it doesn't exist yet. The optional `storageId` must stay the same across page loads and be unique among the app's adapters. It is needed to list stores persisted with this adapter in the store manager's `removedStores`, and gives the adapter its own expiry schedule: adapters without one share a schedule, so their expiry can be delayed while another async adapter is in use.

### Changing a store's adapter

Each adapter is a separate storage. A store only reads what was written through its current `adapter`, so after the adapter changes the store starts with an empty cache and refetches. Nothing is migrated between adapters.

Moving a store from `'local-sync'` to an async adapter:

- The first time the store runs with the async adapter, TSDF removes everything that store left in `localStorage` for the active session (cached entries and their metadata) during browser idle time. Other stores, other sessions and non-TSDF keys are not touched; entries a store left under another session key are only removed by the regular expiry while some store still uses `'local-sync'`.
- Detecting this costs one `localStorage.getItem` of a missing key per store namespace at startup for stores that never used `localStorage`; the removal only runs when that read finds something.
- Queued offline work is never deleted. Offline mutations and pending resolutions are stored through the store's adapter, so they do not follow the store to the new adapter and are only replayed while the store uses `'local-sync'`. When `localStorage` still holds any for the store, TSDF keeps all of that store's `localStorage` entries and reports an error through `onPersistentStorageError` on every page load. Let the offline queue drain before changing the adapter of an offline-enabled store, or roll the adapter back so the queue can replay; the leftovers are removed on the next load after the queue is empty.
- A tab still running the previous app version keeps working: it serves its data from memory and writes its entries to `localStorage` again. They are removed the next time the new version starts.

Moving a store from an async adapter to `'local-sync'`, or from one async adapter to another, does not clean the previous adapter. Its old entries are still removed by that adapter's regular expiry while another store keeps using it; once no store uses that adapter anymore, they stay there.

### Deleting a store

Deleting a store from the app leaves its persisted data behind: nothing reads it anymore, regular expiry only covers it while another store keeps using the same adapter, and it never removes list queries or offline data. Declare deleted stores in the store manager so TSDF removes their data:

```ts
import { createStoreManager } from 'tsdf';
import { indexedDbPersistentStorage } from 'tsdf/indexed-db-storage';

const storeManager = createStoreManager({
  // ...
  removedStores: [
    { id: 'legacy-settings', adapter: 'local-sync' },
    { id: 'old-feed', adapter: indexedDbPersistentStorage },
  ],
});
```

- Each entry names the deleted store's `id` and the `adapter` it persisted with. Add one entry per adapter when the store used more than one. Naming the adapter lets TSDF clean it even when no remaining store uses it, without bundling or opening adapters the app does not import.
- Once, during browser idle time after startup, TSDF removes everything each listed store persisted with that adapter, in every session: cached entries and their metadata, offline entity records, and any queued offline mutations or pending resolutions. Other stores and non-TSDF keys are not touched.
- Unsent offline work can no longer be replayed once its store is deleted, so it is removed too, and the number of records dropped is reported once per store through the manager's `onPersistentStorageError`.
- TSDF then records each cleaned id and adapter pair in a small `localStorage` marker. Every later startup reads that marker once during idle time and stops there; apps without `removedStores` pay nothing. Adding an adapter for an id already cleaned from another adapter still cleans the new one. Entries can be dropped from `removedStores` once every user has run a version that includes them.
- When an adapter fails (for example a file it cannot delete), the error is reported through `onPersistentStorageError` and only that adapter is retried on the next page load; the other adapters stay marked as done.
- A store attached to the manager cannot use an id listed in `removedStores`: creating it throws, since the cleanup would remove its data.
- Custom async adapters are supported when created with `createAsyncStorageAdapter` from a driver with a `storageId`: a stable id, unique among the app's adapters, that TSDF uses to remember the cleanup across page loads. For other adapters TSDF reports an error through `onPersistentStorageError` on every page load and removes nothing, until the entry names a supported adapter.
- The cleanup runs once per id and adapter. A tab still running the previous app version can write the deleted store's entries again after the cleanup; those are only removed by the adapter's regular expiry while another store keeps using it.
- In `localStorage`, a store is found through its metadata entries, so a list-query store whose every cached query was empty (and that cached no items) is not found; those small query entries stay.
- Offline uploads belong to the session, not to a store, and are not removed.

## Example configuration

```ts
import { rc_object, rc_string } from 'runcheck';
import { createDocumentStore, createStoreManager } from 'tsdf';

type Settings = { id: string; theme: string };

const getSessionKey = () => (userId ? `tenant:${userId}` : false);

const storeManager = createStoreManager({
  getSessionKey,
  errorNormalizer: normalizeError,
  lowPriorityThrottleMs: 40 * 60 * 1_000,
  baseCoalescingWindowMs: 16,
  blockWindowClose: null,
  onPersistentStorageError: (error) => {
    console.error('TSDF persistence failed', error);
  },
  offlineSession: {
    network: { enabled: true },
    mutationQueueing: { network: 'allow', outage: 'allow' },
  },
});

const settingsStore = createDocumentStore<Settings>({
  id: 'document-settings',
  storeManager,
  fetchFn: (signal) => api.getSettings(signal),
  persistentStorage: {
    adapter: 'local-sync',
    version: 2,
    schema: rc_object({ id: rc_string(), theme: rc_string() }),
    onPersistentStorageError: (error) => {
      console.error('Settings persistence failed', error);
    },
    offline: {},
  },
});
```

## Lifecycle behavior

- On successful fetch, stores save to persistence after debounce (approximately 1s).
- On startup/reload, stores attempt restore and set `refetchOnMount: 'lowPriority'` so stale data is revalidated.
- When a store instance is permanently discarded, call `store.dispose()` to release listeners, browser-tab coordination, and store-manager registration.
- Invalid or incompatible cache entries are removed automatically.
- Expired entries are removed by a periodic scan:
  - `local-sync`: ~1 week old entries
  - `opfsPersistentStorage`: ~2 weeks old entries
  - `indexedDbPersistentStorage`: ~2 weeks old entries
- Queued offline mutations and unresolved offline resolutions never expire, in any adapter.
- Entries referenced by queued offline mutations are protected from expiry until that queued work is replayed or discarded.
- Expiry runs for an adapter only while at least one store uses it, and then covers every entry in that adapter, including ones left by stores that moved elsewhere. Each async storage (each IndexedDB database, OPFS, and custom adapters whose driver has a `storageId`) runs it on its own schedule, so apps using several async adapters expire data in all of them. See [Changing a store's adapter](#changing-a-stores-adapter).
- Expiry also runs while `getSessionKey` returns `false`, so pages that stopped persisting (e.g. public pages) still remove the entries of past sessions. With `indexedDbPersistentStorage` it skips origins that have no TSDF database instead of creating one, and browsers without `indexedDB.databases()` skip it on those pages.

## Preload APIs

These are useful in components that need control over when async hydration should happen.

### Document store

- `preloadPersistentStorage(): Promise<void>`

### Collection store

- `preloadItemFromStorage(params): Promise<PersistentStoragePreloadResult<ItemPayload>[]>`
- `params`: single payload or payload array.

### List query store

- `preloadQueryFromStorage(payloads): Promise<PersistentStoragePreloadResult<QueryPayload>[]>`
- `preloadItemFromStorage(params): Promise<PersistentStoragePreloadResult<ItemPayload>[]>`
- `params`: single payload or payload array.

When list-query offline persistence is enabled, `usePendingOfflineItems()` can
also restore pending offline item state from persistence without mounting
`useListQuery()`. This is especially useful for offline-first screens that boot
directly into queued work.

`preload*` returns `preloaded` boolean for each payload.

When the selected adapter does not support async preload, preload methods report errors to `onPersistentStorageError` and return `preloaded: false`.

## Cache retention controls

- `maxBytes` limits the serialized storage budget for collection items.
- `maxItemBytes` limits the serialized storage budget for list-query items.
- `maxQueryBytes` limits the serialized storage budget for list-query query entries.
- `maxQuerySize` limits how many items each cached query can keep.
- Pinned entries are never evicted.
- `ignoreItems` removes/blocks entries from being persisted or hydrated.
  - Can be an explicit list or predicate.
  - Takes precedence over pinned lists.

### Cached list queries that lost rows

Items and queries are stored and evicted separately, so a cached list query can outlive some of its rows: `maxItemBytes` evicts the least recently read item entries while the query entry stays, and an item entry that fails `schema` (or is now covered by `ignoreItems`) is discarded when it is read.

A cached query is restored as a loaded query (`status: 'success'`, shown immediately and revalidated in the background) when every row it was saved with can be restored, or when only its last rows are missing: like a list cut by `maxQuerySize`, the rows that are left are restored as a loaded list with `hasMore: true`. This is what happens to a list larger than `maxItemBytes`: the budget evicts its last rows right after it is saved.

Eviction follows read recency, not the order of the rows in a list. A list larger than `maxItemBytes` is restored as loaded on the first start after its last rows were cut, but once an online refetch saves it again, the rows that were rewritten look more recent than the unchanged ones, so the budget can evict earlier rows instead. The next start then restores it as a list with a gap (see below). To keep such a list restorable, raise `maxItemBytes` or lower `maxQuerySize`.

When a row before one of the rows that are left is missing, or no row is left, the rows that are left are still restored, but the query is not restored as loaded (`wasLoaded: false`), so the list with a gap — or an empty list — is never presented as the complete one:

- Online, hooks report `status: 'loading'` and fetch the query right away, as for a query that was never cached. The remaining rows are available in `items` meanwhile (stores using [Partial Resources](./partial-resources.md) hide items while loading, as usual).
- Offline, the fetch fails with the offline error: hooks report `status: 'error'` with `error.id === 'offline'` and the remaining rows in `items`, so a screen can show what is left of the list together with a notice that it is incomplete. `awaitListQueryFetch` returns the offline error instead of the incomplete list. A loaded list doesn't load more rows from such a cached list while offline (`loadMore` is skipped and `hasMore` is `false`), since its next rows may come after a missing one.
- The stored query is left as it is until the list is fetched again, so the next start sees the same state. With `local-sync`, the query entry rewritten after an eviction lists only the rows that are left, and is flagged (`"m": true`) as incomplete unless only its last rows were evicted (then it is saved with `"h": true`).

### Lists that were never loaded

A list query is saved once it was loaded. A list that was never loaded (e.g. opened offline, its fetch failed) is saved only when it has rows, which means rows added to it in the meantime with `addItemToState`'s `addItemToQueries` or an offline `tempEntity.addToQueries`, typically by a change waiting in the offline queue (a message sent offline in a chat never loaded on the device). It is saved with these rows and flagged as incomplete, so after a restart it is restored like a list that lost rows (see above): hooks report the offline error next to the rows while offline, and the list is fetched when it is used online. Once the session recovers, the revalidation runs after the queue is replayed, so the fetched list already has the rows sent meanwhile. As for any list restored after a restart, a hook that first reads it while the queue is still being replayed fetches it right away: the rows whose change is not sent yet are missing from it until the revalidation that follows the replay.

## Disabling persistence at runtime

`enabled` turns a store's persistence off without recreating the store, for
example in public or portal sessions that must not keep data on the device:

```ts
const docContentStore = createCollectionStore<DocContent, string>({
  // ...
  persistentStorage: {
    adapter: 'local-sync',
    schema: docContentSchema,
    payloadSchema: rc_string,
    enabled: () => !auth.isPublicSession,
  },
});
```

TSDF calls it every time the store would read or write storage. While it
returns `false`, the store works as if it had no persistence, for its items
and its queries alike (`ignoreItems` only skips items):

- Nothing is restored: data saved by an earlier session, for example an
  authenticated one on the same device, is not shown and hooks load from the
  server.
- Nothing is saved, including the data fetched while it is disabled.
- `reset()` doesn't remove the data saved before, and turning persistence off
  doesn't remove it either. Use `clearSessionStorage` /
  `clearAllSessionStorage` to delete stored data.
- Only this store is affected. Other stores and browser tabs sync keep working,
  unlike a `getSessionKey` that returns `false`, which disables persistence and
  tabs sync for every store.
- The offline queue is kept separately and keeps working: edits queued offline
  are saved and sent as usual. While offline, reads have no stored data to
  fall back to, so after a reload hooks report the offline error until the
  connection is back.

Once it returns `true` again, the next changes are saved, including the data
fetched while it was disabled. Switch it at session boundaries, together with
a store `reset()` when the data in memory must not be saved under the new
session.

### Deciding for every store in the store manager

`enabled` must be added to each store, and a store added later persists unless
someone remembers to add it. The store manager's `persistentStorageEnabled`
decides for every store in one place, from its `id` and `adapter`, so a session
can persist only an allowlist of stores:

```ts
// public share pages persist only a few small stores, in localStorage
const publicPersistedStores = new Set(['user', 'org-data']);

const storeManager = createStoreManager({
  // ...
  persistentStorageEnabled: ({ id, adapter }) =>
    !auth.isPublicSession ||
    (publicPersistedStores.has(id) && adapter === 'local-sync'),
});
```

It is called like `enabled`, every time a store would read or write storage,
and both must allow persistence. A store it turns off works like one whose
`enabled` returns `false` (see above), with these differences, so that the
device keeps nothing of it:

- The store doesn't open its adapter's storage at all: an IndexedDB or OPFS
  store doesn't open or create its database, not even for the startup cleanups
  that otherwise run whatever the session key (expired data of past sessions,
  `localStorage` left by an earlier adapter).
- Its offline work is turned off too: offline-enabled mutations run as plain
  online mutations, and edits queued while the store was allowed are neither
  restored nor sent. They stay in storage and are sent on a later page load
  that allows the store again. Without offline work of its own, the store
  can't send staged uploads: a mutation whose `dependsOnUploads` declares any
  fails with an error instead of running without them, and its successful
  deletes don't cancel the queued work of other stores (`cancelledWith`).
- A `removedStores` entry it returns `false` for is not cleaned, and is cleaned
  on a later page load that allows it.

Give each store its final answer before the stores are created, for example
from the session type, and keep it for a session key:

- A store turned on later in the page starts restoring, saving and running its
  offline work on its next storage access.
- Turning off a store the page already used stops its restores and saves, but
  doesn't undo what started: the cleanups scheduled when the store was created
  can still open its storage, and its hooks keep showing the offline changes
  they knew of until the page reloads.
- While a store is off, the session doesn't know its queued changes: the
  cached data and staged uploads they rely on aren't protected from the
  cleanups of other stores of the session, and changes kept only in memory
  after a failed storage write are dropped. Use a session key of their own for
  sessions that turn stores off, as public pages usually have.

The offline session itself is shared by every store and follows
`getSessionKey`, not this option: with `offlineSession.uploads`, it can read the
session's staged uploads from the uploads adapter (e.g.
`opfsOfflineUploadAdapter`). Leave `uploads` out of the session's config when
such sessions must not use that storage either.

## Clearing stored data

- `clearSessionStorage(sessionKey, adapter)`:
  remove all TSDF entries for one session and adapter.
- `clearAllSessionStorage(sessionKey)`:
  remove TSDF entries for one session across the built-in `local-sync`, OPFS, and IndexedDB adapters, and the files staged for that session with the built-in `opfsOfflineUploadAdapter`, even when the offline session of that key was not started in the page.

Both also remove the staged offline uploads of the session from the upload adapter it was configured with, when the offline session of that key was started in the page. Files staged with a custom upload adapter for a session not opened in the page are not reached: clear them with that adapter's `clearSession(sessionKey)`. When the adapter fails to clear its entries (e.g. an IndexedDB given up on after it stopped responding), the offline status and staged uploads of the session are still removed before the returned promise rejects.

Use these on logout, user switch, or explicit privacy actions. They clear every store of the session, so do not use them to clean up after a deleted store: declare it in `removedStores` instead (see [Deleting a store](#deleting-a-store)).

### Resetting the device's stored data

`resetPersistentStorage()` deletes everything TSDF stored on the device, in every session: the cached data and the offline queues of the stores using `'local-sync'`, `indexedDbPersistentStorage` / `createIndexedDbPersistentStorage(...)` or `opfsPersistentStorage`, and the files staged with `opfsOfflineUploadAdapter`. Custom adapters (`createAsyncStorageAdapter(driver)`) and custom upload adapters are not reached: clear their data in the app, before reloading. It is meant for a "reset local data" action, e.g. in a support page, when cached data is wrong or IndexedDB is too slow to use:

```ts
import { resetPersistentStorage } from 'tsdf';

async function resetLocalData() {
  await resetPersistentStorage();
  location.reload();
}
```

- It works when IndexedDB stopped responding, or answers only after many seconds: nothing waits for IndexedDB. The device moves to fresh databases, named after the time of the reset (see [When IndexedDB stops responding](#when-indexeddb-stops-responding)), and the previous ones are deleted in the background, also on later page loads until it succeeds. IndexedDB persistence turned off on the device after it stopped responding is used again.
- OPFS is given at most 3 seconds to remove its files. What it could not remove by then stays: cached data is removed by the regular expiry, but offline queues never expire, so their changes are sent after the reload. This only happens when OPFS fails or is that slow; call the reset again to retry.
- Only the `localStorage` keys TSDF owns are removed (`tsdf.` and the IndexedDB recovery state, which then holds the move to fresh databases), so the app's own keys, e.g. a login token, are kept.
- IndexedDB databases of `createIndexedDbPersistentStorage({ databaseName })` adapters are reached when the adapter was created in the page, or when that database stopped responding on the device before. The default database always is.
- Reload the page right after the returned promise settles. Until then, every persistence read of the page misses and every write is dropped, so nothing of before the reset is written back, and no error is reported for it. An offline change made meanwhile is kept in memory only, which holds the store manager's [`blockWindowClose`](./mutations.md#window-close-blocking): make the app's handler let this reload through. Other tabs of the app keep their state, and may write it back: reload them too.

Changes not sent yet are lost, those queued offline included. To ask the user first, check the offline work of each session the user works in: `getGlobalOfflineEntities(sessionKey)` lists the entities with queued changes (`pendingMutations`) or a resolution to make (`requiresResolution`), and the store manager's `getOfflineUploads()` lists the staged files. They only know what this page has read: when IndexedDB does not answer, the queue of an earlier page load may not be readable at all.
