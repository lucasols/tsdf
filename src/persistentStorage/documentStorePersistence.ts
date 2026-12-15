import type { Store } from 't-state';
import type { DocumentStoreState } from '../documentStore';
import type { ValidStoreState } from '../utils/storeShared';
import { getGlobalOfflineStatus } from './offline/sessionCoordinator';
import type { AnyOfflineOperationDefinition } from './offline/types';
import {
  convertStoreDataForPersistence,
  normalizePersistentStorageDataSchema,
  parsePersistedDocumentData,
  parsePersistedStoreData,
} from './parsePersistedData';
import {
  getRestoreDeadline,
  trackRestoreRead,
  withRestoreDeadline,
} from './persistenceUtils';
import {
  assertValidPersistentStoreName,
  createPersistentStorageDebugContext,
  createPersistentStorageHandle,
  getLocalStorageAdapter,
  isOfflineNetworkModeActiveSync,
  getStorageKeyForStore,
  readStorageEntryFromLocalStorageSync,
  refreshLocalStorageTimestamp,
} from './persistentStorageManager';
import { scheduleIdleCleanup } from './scheduleIdleCleanup';
import type {
  PersistedDocumentData,
  ResolvedDocumentPersistentStorageConfig,
} from './types';

type DocumentPersistenceOfflineOperations<State extends ValidStoreState> =
  | (Record<string, AnyOfflineOperationDefinition> &
      ([State] extends [never] ? never : unknown))
  | null;

const documentStorageValueCodec = {
  serialize: (data: PersistedDocumentData<unknown>) => ({ d: data.data }),
  deserialize: (value: unknown) =>
    typeof value === 'object' && value !== null && 'd' in value
      ? parsePersistedDocumentData({ data: value.d })
      : null,
};

function readDocumentFromLocalStorageSync(
  key: string,
  version: number | undefined,
  allowExpiredRead: boolean,
  debug:
    | {
        debugLogger: ResolvedDocumentPersistentStorageConfig<ValidStoreState>['debugLogger'];
        storeName: string;
      }
    | undefined,
): { persisted: PersistedDocumentData<unknown> | null; foundEntry: boolean } {
  const entry = readStorageEntryFromLocalStorageSync<
    PersistedDocumentData<unknown>
  >(
    key,
    version,
    {
      allowExpiredRead,
      debug:
        import.meta.env.DEV && debug
          ? {
              context: createPersistentStorageDebugContext(
                'local-sync',
                debug.storeName,
                debug.debugLogger,
                undefined,
                key,
                'document',
              ),
              details: { allowExpiredRead },
              operation: 'sync-load',
            }
          : undefined,
      metadata: 'single',
    },
    documentStorageValueCodec,
  );
  if (!entry) return { persisted: null, foundEntry: false };

  return { persisted: entry.data, foundEntry: true };
}

type DocumentPersistenceSetup<State extends ValidStoreState> = {
  createInitialState(
    baseState: DocumentStoreState<State>,
  ): DocumentStoreState<State>;
  attach(store: Store<DocumentStoreState<State>>): void;
  maybeHydrateFromStorage(): Promise<void>;
  preloadPersistentStorage(): Promise<void>;
  hasAsyncPreload: boolean;
  /**
   * Whether the document in state was restored from storage and was not
   * refreshed with server data since.
   */
  isRestoredFromStorage(this: void): boolean;
  /** Records that the document in state now holds server data. */
  markServerData(this: void): void;
  dispose(): void;
  clear(): Promise<void>;
};

export function setupDocumentPersistence<
  State extends ValidStoreState,
  TOfflineOperations extends DocumentPersistenceOfflineOperations<State> = null,
  StorageState = unknown,
>(
  config: ResolvedDocumentPersistentStorageConfig<
    State,
    StorageState,
    TOfflineOperations
  >,
): DocumentPersistenceSetup<State> {
  assertValidPersistentStoreName(config.storeName);

  const version = config.version;
  const storageAdapter = config.adapter;
  const localStorageAdapter = getLocalStorageAdapter(storageAdapter);
  const dataSchema = normalizePersistentStorageDataSchema(config.schema);
  const asyncDocumentStorageValueCodec = {
    serialize: (data: PersistedDocumentData<State | StorageState>) => data.data,
    deserialize: (value: unknown) =>
      parsePersistedDocumentData({ data: value }, dataSchema),
  };
  const handle = createPersistentStorageHandle<
    PersistedDocumentData<State | StorageState>
  >(config, {
    asyncValueCodec: asyncDocumentStorageValueCodec,
    valueCodec: {
      serialize: (data) => ({ d: data.data }),
      deserialize: (value) =>
        typeof value === 'object' && value !== null && 'd' in value
          ? parsePersistedDocumentData({ data: value.d }, dataSchema)
          : null,
    },
  });

  let storeRef: Store<DocumentStoreState<State>> | null = null;
  let unsubscribe: (() => void) | null = null;
  let generation = 0;
  let preloadPromise: Promise<void> | null = null;
  let syncHydrationMissKnown = false;
  let restoredFromStorage = false;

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

  function readSyncHydratedDocumentData(): State | null {
    if (localStorageAdapter === null) return null;

    const sessionKey = config.getSessionKey();
    if (sessionKey === false) return null;

    const key = getStorageKeyForStore(sessionKey, config.storeName);
    const { persisted, foundEntry } = readDocumentFromLocalStorageSync(
      key,
      version,
      isOfflineNetworkActive(),
      import.meta.env.DEV
        ? { debugLogger: config.debugLogger, storeName: config.storeName }
        : undefined,
    );

    if (!persisted) {
      syncHydrationMissKnown = true;
      if (foundEntry) {
        scheduleIdleCleanup(() => void handle.clear());
      }
      return null;
    }

    const validated = parsePersistedStoreData(persisted.data, dataSchema);
    if (validated === null) {
      syncHydrationMissKnown = true;
      scheduleIdleCleanup(() => void handle.clear());
      return null;
    }

    syncHydrationMissKnown = false;
    refreshLocalStorageTimestamp(key, { metadata: 'single' });

    return validated;
  }

  function hydrateFromLocalStorage(): void {
    if (!storeRef) return;
    if (localStorageAdapter === null) return;

    const initialState = storeRef.state;
    if (initialState.status !== 'idle' || initialState.data !== null) return;
    if (syncHydrationMissKnown) return;

    const validated = readSyncHydratedDocumentData();
    if (validated === null) return;

    restoredFromStorage = true;
    storeRef.setPartialState(
      { data: validated, status: 'success', refetchOnMount: 'lowPriority' },
      { action: 'persistent-storage-hydrate' },
    );
  }

  function createInitialState(
    baseState: DocumentStoreState<State>,
  ): DocumentStoreState<State> {
    if (
      baseState.status !== 'idle' ||
      baseState.data !== null ||
      baseState.error !== null
    ) {
      return baseState;
    }

    if (localStorageAdapter === null) return baseState;
    const validated = readSyncHydratedDocumentData();
    if (validated === null) return baseState;

    restoredFromStorage = true;
    return {
      ...baseState,
      data: validated,
      status: 'success',
      refetchOnMount: 'lowPriority',
    };
  }

  /**
   * Resolves after a few seconds at most, for a fetch that waits for the
   * cache: the read goes on, and restores the document when it answers if the
   * store still has nothing, so it never replaces fetched data.
   */
  async function preloadPersistentStorage(): Promise<void> {
    if (localStorageAdapter !== null) return;
    const read = readPersistentStorage();
    if (read === null) return;

    return withRestoreDeadline(
      read,
      () => undefined,
      getRestoreDeadline([read]),
      isOfflineAtRestoreDeadline,
    );
  }

  /** The restore of the document, `null` when there is nothing to restore. */
  function readPersistentStorage(): Promise<void> | null {
    if (preloadPromise) return preloadPromise;
    if (!storeRef) return null;

    const currentState = storeRef.state;
    if (currentState.status !== 'idle' || currentState.data !== null) {
      return null;
    }

    const currentGeneration = generation;
    preloadPromise = handle
      .load({ touch: 'coarse' })
      .then((cached) => {
        if (!cached || currentGeneration !== generation || !storeRef) return;

        const persisted = parsePersistedDocumentData(cached, dataSchema);
        if (!persisted) {
          scheduleIdleCleanup(() => void handle.clear());
          return;
        }

        const validated = parsePersistedStoreData(persisted.data, dataSchema);
        if (validated === null) {
          void handle.clear().catch(() => {});
          return;
        }

        const liveState = storeRef.state;
        if (liveState.status !== 'idle' || liveState.data !== null) {
          return;
        }

        restoredFromStorage = true;
        storeRef.setPartialState(
          { data: validated, status: 'success', refetchOnMount: 'lowPriority' },
          { action: 'persistent-storage-hydrate' },
        );
      })
      .finally(() => {
        if (currentGeneration === generation) {
          preloadPromise = null;
        }
      });

    return trackRestoreRead(preloadPromise);
  }

  async function maybeHydrateFromStorage(): Promise<void> {
    if (localStorageAdapter !== null) {
      hydrateFromLocalStorage();
      return;
    }

    await preloadPersistentStorage();
  }

  function attach(store: Store<DocumentStoreState<State>>): void {
    storeRef = store;

    unsubscribe = store.subscribe(({ current }) => {
      if (current.status === 'success' && current.data !== null) {
        const capturedData = current.data;

        handle.scheduleSave(() => {
          const storeData = store.state.data;
          const dataToPersist = storeData ?? capturedData;
          const converted = convertStoreDataForPersistence(
            dataToPersist,
            dataSchema,
          );

          if (!converted.ok) {
            throw converted.error;
          }

          return { data: converted.value };
        });
      }
    });
  }

  function dispose(): void {
    generation++;
    preloadPromise = null;
    syncHydrationMissKnown = false;
    restoredFromStorage = false;
    unsubscribe?.();
    unsubscribe = null;
    storeRef = null;
    handle.dispose();
  }

  async function clear(): Promise<void> {
    await handle.clear();
  }

  return {
    createInitialState,
    attach,
    maybeHydrateFromStorage,
    preloadPersistentStorage,
    hasAsyncPreload: localStorageAdapter === null,
    isRestoredFromStorage: () => restoredFromStorage,
    markServerData: () => {
      restoredFromStorage = false;
    },
    dispose,
    clear,
  };
}
