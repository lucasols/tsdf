import {
  Result,
  type Result as ResultType,
  resultify,
  unknownToError,
} from 't-result';
import {
  resolveTSDFLogger,
  type TSDFDebugLogger,
  type TSDFLoggerOptions,
} from './debug';
import {
  createDefaultStatus,
  createForcedOfflineModeUnavailableError,
  createOfflineSession,
  recheckIsSessionInOfflineMode,
  subscribeToOfflineRecovery,
} from './persistentStorage/offline/sessionCoordinator';
import type {
  GlobalOfflineEntity,
  GlobalOfflineStatus,
  OfflineFailureClassification,
  OfflineResolutionGenericAction,
  OfflineResolutionGenericActionFailure,
  OfflineResolutionRecord,
  OfflineRuntimeConfig,
  OfflineRuntimeConfigUpdate,
  OfflineSession,
  OfflineSessionConfig,
  ReportOfflineFailureOptions,
} from './persistentStorage/offline/types';
import {
  defaultOfflineRuntimeConfig,
  OfflineResolutionActionError,
} from './persistentStorage/offline/types';
import {
  idleUploadFile,
  missingUploadFile,
} from './persistentStorage/offlineUploadsShared';
import type {
  OfflineUpload,
  OfflineUploadFile,
  ReplaceOfflineUploadArgs,
  SaveOfflineUploadArgs,
} from './persistentStorage/offlineUploadTypes';
import { assertValidPersistentStoreName } from './persistentStorage/persistentStorageManager';
import {
  scheduleRemovedStoresCleanup,
  type RemovedStore,
} from './persistentStorage/removedStoresCleanup';
import { reportMarkedStorageErrorsOnce } from './persistentStorage/reportStorageErrorOnce';
import type {
  PersistentStorageErrorHandler,
  PersistentStorageStoreInfo,
} from './persistentStorage/types';
import type { BrowserTabsPriorityTimings } from './utils/browserTabsPriority';
import {
  createBrowserTabsPresencePriority,
  type BrowserTabsPresencePriority,
  type BrowserTabsTransportFactory,
} from './utils/browserTabsSync';
import type { BlockWindowCloseHandler } from './utils/performMutation';
import type {
  StoreError,
  StoreMutationErrorOptions,
  ValidPayload,
} from './utils/storeShared';

const DEFAULT_LOW_PRIORITY_THROTTLE_MS = 40 * 60 * 1_000;
const DEFAULT_BASE_COALESCING_WINDOW_MS = 16;
const DEFAULT_BACKGROUND_COALESCING_DELAY_MS = 3_000;

/** Minimum interval between realtime-update fetches, recomputed per fetch.
 * When the window regains focus, a refetch still waiting on the unfocused
 * interval is re-evaluated with the focused one, firing immediately if it has
 * already elapsed. */
export type DynamicRealtimeThrottleMs = (params: {
  readonly lastFetchDuration: number;
  readonly windowIsNotFocused: boolean;
}) => number;

export type StoreManagerStoreDefaults = {
  /** Default minimum interval between low-priority fetches for attached stores. */
  readonly lowPriorityThrottleMs: number;
  /** Default coalescing window used by attached stores when they do not override it. */
  readonly baseCoalescingWindowMs: number;
  /** Extra browser-tab coalescing delay applied only while a tab is in the background. */
  readonly backgroundCoalescingDelayMs: number;
  /** Default adaptive throttle for real-time updates in attached stores. */
  readonly dynamicRealtimeThrottleMs: DynamicRealtimeThrottleMs;
  /** Shared window-close blocker held by every mutation in attached stores from start until it settles. */
  readonly blockWindowClose: BlockWindowCloseHandler | null;
  /** Default focus revalidation policy for attached stores. */
  readonly revalidateOnWindowFocus: boolean | (() => boolean) | undefined;
};

function defaultDynamicRealtimeThrottleMs({
  windowIsNotFocused,
}: Parameters<DynamicRealtimeThrottleMs>[0]): number {
  return windowIsNotFocused ? 1_000 : 100;
}

export type StoreManagerMutationErrorHandler = (
  error: unknown,
  options: StoreMutationErrorOptions,
) => void;

type StoreManagerOfflineApi<TUploadRef extends ValidPayload = ValidPayload> = {
  /** Returns the shared offline config, when configured. */
  getOfflineConfig: () => OfflineSessionConfig<TUploadRef> | undefined;
  /** Latest effective runtime config for this manager's offline session. */
  getOfflineRuntimeConfig: () => OfflineRuntimeConfig;
  /** Updates runtime controls for this manager's offline session. */
  setOfflineRuntimeConfig: (
    update: OfflineRuntimeConfigUpdate,
  ) => ResultType<void, Error>;
  /** Resets runtime controls back to the static session config. */
  resetOfflineRuntimeConfig: () => void;
  /**
   * Forces this manager's offline session into offline mode (or releases it)
   * without cutting the real connection. Intended for manual, end-to-end and
   * support testing of offline flows.
   *
   * While forced, the session's network detection reports offline regardless
   * of `navigator.onLine` / `network.getIsOffline`: fetches are served from
   * cache, offline-enabled mutations are queued and replay is paused. Passing
   * `false` hands control back to the real detection, which recovers and
   * replays like a normal reconnect.
   *
   * Only the offline session goes offline: requests that do not go through it
   * (stores without offline support, mutations without an `offline`
   * descriptor or with network queueing disallowed, the app's own requests)
   * still reach the server.
   *
   * The flag is persisted per session key in `localStorage`, read
   * synchronously at boot (the first fetches after a reload are already
   * offline) and shared with the other tabs of the session. It stays on until
   * it is turned off. `getOfflineStatus().isForcedOffline` reports it.
   *
   * The returned promise resolves once the flag is persisted and, when turning
   * it off, once the network detection has run again, so it is safe to reload
   * right after awaiting it. It resolves to `Result.err(...)` when
   * there is no active session key or `offlineSession.network` is not
   * configured.
   *
   * A failed storage write is not reported in the result: like every other
   * persistence write it goes to `onPersistentStorageError` and the call
   * still resolves to `Result.ok`. In that case the change applies in the
   * open tabs but does not survive a reload.
   */
  setForcedOfflineMode: (forced: boolean) => Promise<ResultType<void, Error>>;
  /** Returns the latest aggregated offline status for this manager. */
  getOfflineStatus: () => GlobalOfflineStatus;
  /**
   * Hands the failure of a request the app ran outside the stores (e.g. a
   * file upload made with its own API client) to the session, which treats it
   * like the failure of an offline-enabled mutation: the network detection is
   * read again, then, unless that already put the session offline,
   * `classifyFailure(error, ctx)` runs with `ctx.phase: 'app'`, followed by
   * `healthCheck` when it answers `'unknown'` (sharing a check in flight and
   * `reuseUpForFailuresMs`). A `network` / `outage` answer puts the session
   * in that mode, as it would for a store request.
   *
   * Resolves to the offline mode the session is in afterwards: `'network'` or
   * `'outage'` (for example, to stage the file for a queued mutation instead
   * of failing), or `'ignore'` when it stays online and the failure belongs to
   * the request. The mode does not account for `mutationQueueing`: check that
   * the mode's policy is not `'disallow'` before staging work for a queued
   * mutation. A mode that is disabled is never entered, and it resolves to
   * `'ignore'` without calling `classifyFailure` or `healthCheck` while the
   * session gate is closed, there is no active session key or no
   * `offlineSession` is configured.
   *
   * It rejects only when `classifyFailure` or `network.getIsOffline` throws
   * (or returns a promise that rejects).
   *
   * The session leaves the mode through its usual recovery checks, which run
   * while an offline-enabled store is in use in the tab: a mode entered from a
   * screen that uses none stays on until one is used.
   */
  reportOfflineFailure: (
    error: unknown,
    options?: ReportOfflineFailureOptions,
  ) => Promise<OfflineFailureClassification>;
  /** Returns the latest aggregated offline entities for this manager. */
  getOfflineEntities: () => readonly GlobalOfflineEntity[];
  /** Returns the latest aggregated offline resolutions for this manager. */
  getOfflineResolutions: () => readonly OfflineResolutionRecord[];
  /**
   * Applies a generic `retry` / `discard` action to any resolution listed by
   * `getOfflineResolutions()` / `useOfflineResolutions()`, delegating to the
   * store that owns it. Equivalent to calling that store's
   * `resolveOfflineResolution(id, operation, { action })`, without needing the
   * store instance or the operation name.
   *
   * Failures are returned instead of thrown: when the action is not applied,
   * the result is an `OfflineResolutionActionError` whose `code` says why
   * (unknown id, owning store not created with this manager, `retry` on a
   * conflict, blocked resolution, ...). `requeue` and `commit` need
   * operation-typed input and stay on the owning store API.
   *
   * A record can be retried when `kind === 'retry-exhausted'`, and can be
   * retried or discarded only while `blockedResolutionCount === 0`.
   */
  resolveOfflineResolution: (
    resolutionId: string,
    action: OfflineResolutionGenericAction,
  ) => Promise<ResultType<void, OfflineResolutionActionError>>;
  /**
   * Returns the latest session-scoped offline uploads for this manager.
   *
   * Right after a reload it is empty until the session listed its stored
   * uploads. Mutations whose operation declares `dependsOnUploads` wait for
   * that list before calling it, so `dependsOnUploads` can read this list.
   */
  getOfflineUploads: () => readonly OfflineUpload<TUploadRef>[];
  /**
   * Returns the server ref an upload id already resolved to, synchronously
   * and without uploading anything, or `null`:
   *
   * - the `resolvedRef` of a staged upload in `uploaded` state (the same
   *   entry `getOfflineUploads()` lists), including one another tab sent
   * - the ref of an upload deleted after it was sent, because the queued work
   *   or direct run that used it is done. Like for `resolveOfflineUpload(id)`,
   *   it is kept in memory for the rest of the app session, in every tab open
   *   when the upload was deleted
   *
   * `null` for an upload that is not sent yet (or whose last attempt failed),
   * an unknown id, and while the session is still restoring its stored
   * uploads after a reload. Use it to swap a staged id for its server ref
   * outside of render, e.g. when serializing editor content;
   * `useOfflineUploadFile(id)` gives the same ref to components.
   */
  getResolvedOfflineUploadRef: (id: string) => TUploadRef | null;
  /**
   * Resolves a staged upload id to its latest final ref, uploading first if
   * needed. An upload deleted after it was sent keeps resolving to its ref for
   * the rest of the app session, in every tab open when it was deleted.
   *
   * When the `upload` transport fails, the result is `Result.err` with the
   * transport error and the upload becomes `failed` with `lastError` set. The
   * session failure classifiers are not consulted (pass the error to
   * `reportOfflineFailure` for that) and nothing is retried automatically:
   * call it again to run the upload again.
   */
  resolveOfflineUpload: (id: string) => Promise<ResultType<TUploadRef, Error>>;
  /**
   * Resolves multiple staged upload ids to their latest final refs.
   *
   * Fails as a whole with the first transport error, following the same rules
   * as `resolveOfflineUpload`. Uploads that already succeeded stay `uploaded`
   * and are not sent again by a later call.
   */
  resolveOfflineUploads: (
    ids: readonly string[],
  ) => Promise<ResultType<Record<string, TUploadRef>, Error>>;
  /**
   * Saves a session-scoped upload locally for later dependency resolution. It
   * is deleted automatically once the queued work that depends on it leaves
   * the queue. Only stores created in the tab count as depending on it, so
   * create the stores that share an upload id before their queued work
   * replays.
   */
  saveOfflineUpload: (
    args: SaveOfflineUploadArgs,
  ) => Promise<ResultType<void, Error>>;
  /** Replaces a previously stored session-scoped upload, keeping its metadata unless new metadata is passed. */
  replaceOfflineUpload: (
    args: ReplaceOfflineUploadArgs,
  ) => Promise<ResultType<void, Error>>;
  /**
   * Loads a previously stored session-scoped upload.
   *
   * The file can read from the stored upload, and then stops being readable
   * once the upload is deleted or replaced: read it into memory
   * (`new File([await file.arrayBuffer()], file.name, { type: file.type })`)
   * to keep it longer.
   */
  loadOfflineUpload: (id: string) => Promise<ResultType<File | null, Error>>;
  /**
   * Deletes a stored upload that no queued work references. Only needed for
   * uploads no mutation used: the others are deleted with the queued work
   * that depends on them, or once the mutation that declares them ran
   * directly.
   */
  deleteOfflineUpload: (id: string) => Promise<ResultType<void, Error>>;
  /** React hook subscribing to the manager's aggregated offline status. */
  useOfflineStatus: () => GlobalOfflineStatus;
  /** React hook subscribing to the manager's aggregated offline entities. */
  useOfflineEntities: () => readonly GlobalOfflineEntity[];
  /** React hook subscribing to the manager's aggregated offline resolutions. */
  useOfflineResolutions: () => readonly OfflineResolutionRecord[];
  /** React hook subscribing to the manager's aggregated offline uploads. */
  useOfflineUploads: () => readonly OfflineUpload<TUploadRef>[];
  /**
   * React hook that reads the file of a staged upload while it is staged, to
   * render local files (e.g. thumbnails of optimistic entities) by upload id.
   *
   * The returned `url` is an object URL managed by TSDF: components using the
   * same id share one read and one URL, and the URL is revoked shortly after
   * the last of them stops using it or as soon as the upload is replaced,
   * deleted or leaves the session. Pass a falsy id to disable the hook (status
   * `idle`), e.g. once the entity holds the uploaded server ref instead of the
   * staged upload id.
   *
   * With an adapter that holds the stored file after writing it (as
   * `opfsOfflineUploadAdapter` does), a file staged in the current page gives
   * a new `file` and `url` once its write finishes, so a `<video>` or
   * `<iframe>` preview reloads once and effects keyed on `file` run again.
   *
   * Once an upload that was sent is deleted because the queued work that used
   * it left the queue, the hook reports `missing` with the upload's server ref
   * in `resolvedRef` (the ref `resolveOfflineUpload(id)` returns), so data
   * that still holds the staged id can render the uploaded file instead of
   * uploading it again.
   */
  useOfflineUploadFile: (
    id: string | false | null | undefined,
  ) => OfflineUploadFile<TUploadRef>;
};

/** Shared coordinator passed to every TSDF store instance in an app/session. */
export type StoreManager<TUploadRef extends ValidPayload = ValidPayload> = {
  /** Returns the active shared session / tenant key. */
  getSessionKey: () => string | false;
  /** Shared debug logger for browser-tab sync, focus lifecycle, and persistent storage internals. */
  debugLogger?: TSDFDebugLogger;
  /** Shared logger for low-volume production signals. */
  logger?: TSDFDebugLogger;
  /** Normalizes raw exceptions into the shared StoreError shape. */
  errorNormalizer: (exception: Error) => StoreError;
  /** Global fallback for persistent storage failures in attached stores. */
  onPersistentStorageError: PersistentStorageErrorHandler | undefined;
  /** Decides per store whether its persistent storage is used, see `CreateStoreManagerOptions.persistentStorageEnabled`. */
  persistentStorageEnabled:
    | ((store: PersistentStorageStoreInfo) => boolean)
    | undefined;
  /** Global fallback for mutation failures in attached stores. */
  onMutationError: StoreManagerMutationErrorHandler | undefined;
  /** Shared defaults used by attached stores unless a store-level override exists. */
  storeDefaults: StoreManagerStoreDefaults;
  /** Returns the unique ids of all currently registered store instances. */
  getAllStoreIds: () => string[];
  /** Resets all registered stores except the ignored logical ids. */
  resetAll: (ignoreStores: string[]) => void;
  /**
   * Signals a shared real-time transport reconnect to all registered stores.
   * While the offline session is in offline mode it only re-checks
   * connectivity instead: each store is revalidated when it recovers (the session is back online, its queued
   * mutations finished replaying and the store has nothing left waiting for
   * a manual resolution).
   */
  onTransportReconnect: () => void;
} & StoreManagerOfflineApi<TUploadRef>;

/**
 * Upload ref type of a store manager, as inferred from the `upload` transport
 * in its `offlineSession.uploads` config.
 *
 * Pass it as the last type argument of `DefineDocumentOfflineOperations`,
 * `DefineCollectionOfflineOperations` or `DefineListQueryOfflineOperations` so
 * `execute` reads typed refs from `ctx.uploads.resolvedRefsById`.
 *
 * @example
 * ```ts
 * type UploadRef = StoreManagerUploadRef<typeof storeManager>;
 *
 * type Operations = DefineDocumentOfflineOperations<
 *   UserDoc,
 *   { setAvatar: DefineOfflineOperation<{ avatarUploadId: string }> },
 *   UploadRef
 * >;
 * ```
 */
export type StoreManagerUploadRef<TStoreManager extends StoreManager> =
  TStoreManager extends StoreManager<infer TUploadRef> ? TUploadRef : never;

type RegisteredStore = {
  id: string;
  reset: () => void;
  onTransportReconnect: () => void;
  /**
   * The store can be revalidated against the server again: its session is
   * back online with its queued mutations replayed.
   */
  onOfflineRecovery: () => void;
  /**
   * Applies a generic resolution action to one of the store's own offline
   * resolutions, returning why it was not applied. `undefined` when the store
   * has no offline operations.
   */
  resolveOfflineResolution:
    | ((
        resolutionId: string,
        action: OfflineResolutionGenericAction,
      ) => Promise<OfflineResolutionGenericActionFailure | undefined>)
    | undefined;
};

type StoreManagerRegistry = {
  appVersion: string | undefined;
  unsubscribeFromOfflineRecovery: (() => void) | undefined;
  removedStoreIds: ReadonlySet<string>;
  browserTabsPresence: BrowserTabsPresencePriority | undefined;
  nextStoreRegistrationId: number;
  stores: Map<number, RegisteredStore>;
};

const storeManagerRegistry = new WeakMap<StoreManager, StoreManagerRegistry>();
const storeManagerOfflineSessionRegistry = new WeakMap<
  StoreManager,
  OfflineSession | undefined
>();

const EMPTY_OFFLINE_ENTITIES: readonly GlobalOfflineEntity[] = [];
const EMPTY_OFFLINE_RESOLUTIONS: readonly OfflineResolutionRecord[] = [];
const INACTIVE_SESSION_KEY = '__inactive__';

function normalizeStoreManagerOfflineError(error: unknown): Error {
  const normalizedError = unknownToError(error);

  if (
    import.meta.env.DEV &&
    normalizedError.message.startsWith('[tsdf] Incompatible offline ')
  ) {
    throw normalizedError;
  }

  return normalizedError;
}

function createDisabledStoreManagerOfflineApi<
  TUploadRef extends ValidPayload = ValidPayload,
>(getSessionKey: () => string | false): StoreManagerOfflineApi<TUploadRef> {
  const emptyUploads: readonly OfflineUpload<TUploadRef>[] = [];
  let cachedStatus: GlobalOfflineStatus | null = null;
  let cachedStatusSessionKey: string | null = null;

  const getOfflineStatus = () => {
    const sessionKey = getSessionKey();
    const resolvedSessionKey =
      typeof sessionKey === 'string' ? sessionKey : INACTIVE_SESSION_KEY;

    if (cachedStatusSessionKey === resolvedSessionKey && cachedStatus) {
      return cachedStatus;
    }

    cachedStatusSessionKey = resolvedSessionKey;
    cachedStatus = createDefaultStatus(resolvedSessionKey);
    return cachedStatus;
  };

  return {
    getOfflineConfig: () => undefined,
    getOfflineRuntimeConfig: () => defaultOfflineRuntimeConfig,
    setOfflineRuntimeConfig: () => Result.ok(undefined),
    resetOfflineRuntimeConfig: () => {},
    setForcedOfflineMode: () =>
      Promise.resolve(Result.err(createForcedOfflineModeUnavailableError())),
    getOfflineStatus,
    reportOfflineFailure: () => Promise.resolve('ignore'),
    getOfflineEntities: () => EMPTY_OFFLINE_ENTITIES,
    getOfflineResolutions: () => EMPTY_OFFLINE_RESOLUTIONS,
    resolveOfflineResolution: (resolutionId) =>
      Promise.resolve(
        Result.err(
          new OfflineResolutionActionError(
            'offline-not-configured',
            resolutionId,
          ),
        ),
      ),
    getOfflineUploads: () => emptyUploads,
    getResolvedOfflineUploadRef: () => null,
    resolveOfflineUpload: () =>
      Promise.resolve(
        Result.err(
          new Error(
            '[tsdf] Offline uploads are not configured for this manager',
          ),
        ),
      ),
    resolveOfflineUploads: () =>
      Promise.resolve(
        Result.err(
          new Error(
            '[tsdf] Offline uploads are not configured for this manager',
          ),
        ),
      ),
    saveOfflineUpload: () => Promise.resolve(Result.ok(undefined)),
    replaceOfflineUpload: () => Promise.resolve(Result.ok(undefined)),
    loadOfflineUpload: () => Promise.resolve(Result.ok(null)),
    deleteOfflineUpload: () => Promise.resolve(Result.ok(undefined)),
    useOfflineStatus: getOfflineStatus,
    useOfflineEntities: () => EMPTY_OFFLINE_ENTITIES,
    useOfflineResolutions: () => EMPTY_OFFLINE_RESOLUTIONS,
    useOfflineUploads: () => emptyUploads,
    useOfflineUploadFile: (id) => (id ? missingUploadFile : idleUploadFile),
  };
}

/** Options used to create a shared TSDF store manager. */
export type CreateStoreManagerOptions<
  TUploadRef extends ValidPayload = ValidPayload,
> = {
  /**
   * Returns the current authenticated session / tenant key shared by all
   * stores attached to this manager. Return `false` to disable session-scoped
   * behavior while no account is loaded.
   */
  getSessionKey: () => string | false;
  /**
   * Returns the stable app build version used to isolate browser-tab sync
   * across deployments. The callback is evaluated once when the manager is
   * created.
   */
  getAppVersion?: () => string;
  /** Normalizes raw exceptions into the shared StoreError shape. */
  errorNormalizer: (exception: Error) => StoreError;
  /** Default minimum interval between low-priority fetches for attached stores. Defaults to 40 minutes. */
  lowPriorityThrottleMs?: number;
  /** Default coalescing window for attached stores. Defaults to 16ms. */
  baseCoalescingWindowMs?: number;
  /** Extra browser-tab coalescing delay applied only while a tab is in the background. Defaults to 3000ms. */
  backgroundCoalescingDelayMs?: number;
  /** Default adaptive throttle for real-time updates in attached stores. Store-level values override it. */
  dynamicRealtimeThrottleMs?: DynamicRealtimeThrottleMs;
  /** Shared window-close blocker held by every mutation in attached stores from start until it settles. Pass `null` to disable. */
  blockWindowClose?: BlockWindowCloseHandler | null;
  /** Global fallback for persistent storage failures when a store does not provide its own handler. */
  onPersistentStorageError?: PersistentStorageErrorHandler;
  /**
   * Decides, for each attached store with `persistentStorage`, whether it
   * uses its persistent storage. Defaults to every store.
   *
   * Read every time a store would read or write storage, like the store's own
   * `persistentStorage.enabled`, and both must allow it. While it returns
   * `false`, the store works as if its session key were not ready:
   *
   * - Nothing is restored and nothing is saved. Data saved before stays in
   *   storage.
   * - The store doesn't open its adapter's storage at all, so an
   *   IndexedDB or OPFS store doesn't create or open its database.
   * - Its offline-enabled mutations run online and its offline queue and
   *   pending resolutions are not restored nor replayed (they stay in
   *   storage), unlike with the store-level `enabled`, which leaves the
   *   offline queue working. A mutation whose `dependsOnUploads` declares
   *   uploads fails with an error, and its deletes don't cancel other
   *   stores' queued work (`cancelledWith`).
   * - `removedStores` entries it returns `false` for are not cleaned until a
   *   page load where it returns `true`.
   *
   * Only the store is affected: browser tabs sync and the offline session
   * keep following `getSessionKey`.
   *
   * Give each store its final answer before the stores are created (e.g.
   * from the session type), and keep it for a session key. A store turned
   * on later starts restoring, saving and running its offline work, but
   * turning off a store already used in the page doesn't undo what started
   * (cleanups scheduled when the store was created can still open its
   * storage). While a store is off, its queued offline changes are not
   * known to the session, so the cached data and staged uploads they rely on
   * are not protected from other stores' cleanups, and changes kept only in
   * memory after a failed write are dropped.
   *
   * @example
   * ```ts
   * // public pages persist only a few small stores, in localStorage
   * const publicPersistedStores = new Set(['user', 'org-data']);
   *
   * createStoreManager({
   *   // ...
   *   persistentStorageEnabled: ({ id, adapter }) =>
   *     !isPublicSession ||
   *     (publicPersistedStores.has(id) && adapter === 'local-sync'),
   * });
   * ```
   */
  persistentStorageEnabled?: (store: PersistentStorageStoreInfo) => boolean;
  /** Global fallback for mutation failures when a store does not provide its own handler. */
  onMutationError?: StoreManagerMutationErrorHandler;
  /** Default focus revalidation policy for attached stores. Store-level values override it. */
  revalidateOnWindowFocus?: boolean | (() => boolean);
  /** Enables verbose development-only logs. Pass `true` to use console logging, or pass a logger function. */
  debugLogger?: TSDFLoggerOptions;
  /** Enables low-volume production-safe logs. Defaults to console logging; pass `false` to disable. */
  logger?: TSDFLoggerOptions;
  /** Optional shared offline session config for every attached store. */
  offlineSession?: OfflineSessionConfig<TUploadRef>;
  /**
   * Stores deleted from the app whose persisted data should be removed.
   *
   * Once, during idle time after startup, TSDF removes everything each listed
   * store persisted with its adapter, in every session: cached data, offline
   * entity records, and any queued offline mutations or pending resolutions,
   * which no store can replay anymore. Unsent records it deletes are reported
   * once through `onPersistentStorageError`. Later startups only read a small
   * marker listing the id and adapter pairs already cleaned, so entries can be
   * removed from this list once every user has run a version that includes
   * them. An adapter that fails is reported and retried on the next startup.
   *
   * A listed id cannot be used by a store attached to this manager.
   *
   * @example
   * ```ts
   * createStoreManager({
   *   // ...
   *   removedStores: [
   *     { id: 'legacy-settings', adapter: 'local-sync' },
   *     { id: 'old-feed', adapter: indexedDbPersistentStorage },
   *   ],
   * });
   * ```
   */
  removedStores?: readonly RemovedStore[];
};

export function createStoreManager<
  TUploadRef extends ValidPayload = ValidPayload,
>(options: CreateStoreManagerOptions<TUploadRef>): StoreManager<TUploadRef> {
  const appVersion = options.getAppVersion?.();
  const debugLogger = import.meta.env.DEV
    ? resolveTSDFLogger(options.debugLogger)
    : undefined;
  const logger = resolveTSDFLogger(options.logger ?? true);
  const removedStores = options.removedStores ?? [];
  if (import.meta.env.DEV) {
    for (const { id } of removedStores) assertValidPersistentStoreName(id);
  }
  const registry: StoreManagerRegistry = {
    appVersion,
    unsubscribeFromOfflineRecovery: undefined,
    removedStoreIds: new Set(removedStores.map(({ id }) => id)),
    browserTabsPresence: undefined,
    nextStoreRegistrationId: 0,
    stores: new Map(),
  };
  let resolvedOfflineSession: OfflineSession<TUploadRef> | undefined;
  if (options.offlineSession) {
    const createOfflineSessionOptions: Parameters<
      typeof createOfflineSession<TUploadRef>
    >[0] = {
      config: options.offlineSession,
      getSessionKey: options.getSessionKey,
      ...(appVersion !== undefined ? { appVersion } : undefined),
    };
    if (debugLogger !== undefined) {
      createOfflineSessionOptions.debugLogger = debugLogger;
    }
    resolvedOfflineSession = createOfflineSession<TUploadRef>(
      createOfflineSessionOptions,
    );
  }
  const offlineApi: StoreManagerOfflineApi<TUploadRef> = resolvedOfflineSession
    ? {
        getOfflineConfig: () => resolvedOfflineSession.getConfig(),
        getOfflineRuntimeConfig: () =>
          resolvedOfflineSession.getOfflineRuntimeConfig(),
        setOfflineRuntimeConfig: (update: OfflineRuntimeConfigUpdate) =>
          resultify(() => {
            resolvedOfflineSession.setOfflineRuntimeConfig(update);
          }, normalizeStoreManagerOfflineError),
        resetOfflineRuntimeConfig: () => {
          resolvedOfflineSession.resetOfflineRuntimeConfig();
        },
        setForcedOfflineMode: (forced: boolean) =>
          resultify(
            () => resolvedOfflineSession.setForcedOfflineMode(forced),
            normalizeStoreManagerOfflineError,
          ),
        getOfflineStatus: () => resolvedOfflineSession.getOfflineStatus(),
        reportOfflineFailure: (error, reportOptions) =>
          resolvedOfflineSession.reportOfflineFailure(error, reportOptions),
        getOfflineEntities: () => resolvedOfflineSession.getOfflineEntities(),
        getOfflineResolutions: () =>
          resolvedOfflineSession.getOfflineResolutions(),
        resolveOfflineResolution: async (resolutionId, action) => {
          const storeName = resolvedOfflineSession
            .getOfflineResolutions()
            .find((resolution) => resolution.id === resolutionId)?.storeName;
          if (storeName === undefined) {
            return Result.err(
              new OfflineResolutionActionError(
                'resolution-not-found',
                resolutionId,
              ),
            );
          }

          let resolveInStore: RegisteredStore['resolveOfflineResolution'];
          for (const registeredStore of registry.stores.values()) {
            if (registeredStore.id === storeName) {
              resolveInStore = registeredStore.resolveOfflineResolution;
              break;
            }
          }
          if (!resolveInStore) {
            return Result.err(
              new OfflineResolutionActionError(
                'store-not-registered',
                resolutionId,
                storeName,
              ),
            );
          }

          try {
            const failure = await resolveInStore(resolutionId, action);
            return failure
              ? Result.err(
                  new OfflineResolutionActionError(
                    failure,
                    resolutionId,
                    storeName,
                  ),
                )
              : Result.ok(undefined);
          } catch (error) {
            return Result.err(
              new OfflineResolutionActionError(
                'action-failed',
                resolutionId,
                storeName,
                normalizeStoreManagerOfflineError(error),
              ),
            );
          }
        },
        getOfflineUploads: () => resolvedOfflineSession.getOfflineUploads(),
        getResolvedOfflineUploadRef: (id: string) =>
          resolvedOfflineSession.getResolvedOfflineUploadRef(id),
        resolveOfflineUpload: (id: string) =>
          resultify(
            () => resolvedOfflineSession.resolveOfflineUpload(id),
            normalizeStoreManagerOfflineError,
          ),
        resolveOfflineUploads: (ids: readonly string[]) =>
          resultify(
            () => resolvedOfflineSession.resolveOfflineUploads(ids),
            normalizeStoreManagerOfflineError,
          ),
        saveOfflineUpload: (args: SaveOfflineUploadArgs) =>
          resultify(
            () => resolvedOfflineSession.saveOfflineUpload(args),
            normalizeStoreManagerOfflineError,
          ),
        replaceOfflineUpload: (args: ReplaceOfflineUploadArgs) =>
          resultify(
            () => resolvedOfflineSession.replaceOfflineUpload(args),
            normalizeStoreManagerOfflineError,
          ),
        loadOfflineUpload: (id: string) =>
          resultify(
            () => resolvedOfflineSession.loadOfflineUpload(id),
            normalizeStoreManagerOfflineError,
          ),
        deleteOfflineUpload: (id: string) =>
          resultify(
            () => resolvedOfflineSession.deleteOfflineUpload(id),
            normalizeStoreManagerOfflineError,
          ),
        useOfflineStatus: () => resolvedOfflineSession.useOfflineStatus(),
        useOfflineEntities: () => resolvedOfflineSession.useOfflineEntities(),
        useOfflineResolutions: () =>
          resolvedOfflineSession.useOfflineResolutions(),
        useOfflineUploads: () => resolvedOfflineSession.useOfflineUploads(),
        useOfflineUploadFile: (id) =>
          resolvedOfflineSession.useOfflineUploadFile(id),
      }
    : createDisabledStoreManagerOfflineApi<TUploadRef>(options.getSessionKey);

  const storeManager: StoreManager<TUploadRef> = {
    getSessionKey: options.getSessionKey,
    errorNormalizer: options.errorNormalizer,
    onPersistentStorageError: options.onPersistentStorageError,
    persistentStorageEnabled: options.persistentStorageEnabled,
    onMutationError: options.onMutationError,
    storeDefaults: Object.freeze({
      lowPriorityThrottleMs:
        options.lowPriorityThrottleMs ?? DEFAULT_LOW_PRIORITY_THROTTLE_MS,
      baseCoalescingWindowMs:
        options.baseCoalescingWindowMs ?? DEFAULT_BASE_COALESCING_WINDOW_MS,
      backgroundCoalescingDelayMs:
        options.backgroundCoalescingDelayMs ??
        DEFAULT_BACKGROUND_COALESCING_DELAY_MS,
      dynamicRealtimeThrottleMs:
        options.dynamicRealtimeThrottleMs ?? defaultDynamicRealtimeThrottleMs,
      blockWindowClose: options.blockWindowClose ?? null,
      revalidateOnWindowFocus: options.revalidateOnWindowFocus,
    }),
    getAllStoreIds: () => Array.from(registry.stores.values(), ({ id }) => id),
    resetAll: (ignoreStores) => {
      const ignoredStoreIds = new Set(ignoreStores);

      for (const registeredStore of [...registry.stores.values()]) {
        if (ignoredStoreIds.has(registeredStore.id)) continue;
        registeredStore.reset();
      }
    },
    onTransportReconnect: () => {
      // Re-checked once for all stores: leaving offline mode revalidates
      // every recovered store, and staying offline holds the revalidations.
      if (recheckIsSessionInOfflineMode(storeManager.getSessionKey())) return;

      for (const registeredStore of [...registry.stores.values()]) {
        registeredStore.onTransportReconnect();
      }
    },
    ...offlineApi,
  };
  storeManager.debugLogger = debugLogger;
  storeManager.logger = logger;

  storeManagerRegistry.set(storeManager, registry);
  storeManagerOfflineSessionRegistry.set(storeManager, resolvedOfflineSession);
  scheduleRemovedStoresCleanup(
    removedStores,
    reportMarkedStorageErrorsOnce(options.onPersistentStorageError),
    options.persistentStorageEnabled,
  );

  return storeManager;
}

function getRegistryOrThrow(storeManager: StoreManager): StoreManagerRegistry {
  const registry = storeManagerRegistry.get(storeManager);
  if (!registry) {
    throw new Error(
      '[tsdf] storeManager must be created with createStoreManager(...)',
    );
  }
  return registry;
}

export function registerStoreWithManager(
  storeManager: StoreManager,
  store: RegisteredStore,
): () => void {
  const registry = getRegistryOrThrow(storeManager);

  if (registry.removedStoreIds.has(store.id)) {
    throw new Error(
      `[tsdf] Store id "${store.id}" is listed in the storeManager's removedStores, which removes its persisted data. Remove it from removedStores to use the id again.`,
    );
  }

  let hasDuplicateId = false;
  for (const registeredStore of registry.stores.values()) {
    if (registeredStore.id === store.id) {
      hasDuplicateId = true;
      break;
    }
  }

  if (hasDuplicateId) {
    throw new Error(
      `[tsdf] Duplicate store id "${store.id}" created in the same storeManager. Store ids must be unique per manager so global operations like resetAll(...) stay unambiguous.`,
    );
  }

  const registrationId = registry.nextStoreRegistrationId;
  registry.nextStoreRegistrationId += 1;
  registry.stores.set(registrationId, store);

  // Also without offline support of its own: the stores hold their
  // revalidations while another manager's session with the same key is in
  // offline mode, so they must still learn when it recovers.
  if (!registry.unsubscribeFromOfflineRecovery) {
    registry.unsubscribeFromOfflineRecovery = subscribeToOfflineRecovery(
      (sessionKey) => {
        if (storeManager.getSessionKey() !== sessionKey) return;

        for (const registeredStore of [...registry.stores.values()]) {
          registeredStore.onOfflineRecovery();
        }
      },
    );
  }

  return () => {
    registry.stores.delete(registrationId);
    if (registry.stores.size === 0) {
      registry.unsubscribeFromOfflineRecovery?.();
      registry.unsubscribeFromOfflineRecovery = undefined;
      registry.browserTabsPresence?.close();
      registry.browserTabsPresence = undefined;
    }
  };
}

export function getStoreManagerAppVersion(
  storeManager: StoreManager,
): string | undefined {
  return getRegistryOrThrow(storeManager).appVersion;
}

export function getOrCreateStoreManagerBrowserTabsPresence(
  storeManager: StoreManager,
  options: {
    getWindowIsFocused: () => boolean;
    onWindowFocusChange?: (handler: () => void) => () => void;
    transportFactory?: BrowserTabsTransportFactory;
    priorityTimings?: BrowserTabsPriorityTimings;
  },
): {
  priority: { getCoalescingWindowMs: (baseMs: number) => number };
  tabId: string;
} {
  const registry = getRegistryOrThrow(storeManager);

  const presence = (registry.browserTabsPresence ??=
    createBrowserTabsPresencePriority({
      getSessionKey: storeManager.getSessionKey,
      ...(registry.appVersion !== undefined
        ? { appVersion: registry.appVersion }
        : undefined),
      getWindowIsFocused: options.getWindowIsFocused,
      onWindowFocusChange: options.onWindowFocusChange,
      transportFactory: options.transportFactory,
      ...(import.meta.env.DEV
        ? { debugLogger: storeManager.debugLogger }
        : undefined),
      priorityTimings: {
        backgroundCoalescingDelayMs:
          storeManager.storeDefaults.backgroundCoalescingDelayMs,
        ...options.priorityTimings,
      },
    }));

  return { priority: presence.priority, tabId: presence.tabId };
}

export function resolveStoreManagerOfflineSession(
  storeManager: StoreManager,
  storeName: string,
  usesOfflineStorage: boolean,
): OfflineSession | null {
  const offlineSession = storeManagerOfflineSessionRegistry.get(storeManager);
  if (!usesOfflineStorage) return null;

  if (!offlineSession) {
    throw new Error(
      `[tsdf] Store "${storeName}" has persistentStorage.offline configured but storeManager was created without offlineSession`,
    );
  }

  return offlineSession;
}
