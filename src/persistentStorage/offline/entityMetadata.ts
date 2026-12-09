import type {
  GlobalOfflineEntity,
  InternalGlobalOfflineEntity,
  ItemOfflineState,
} from './types';

const emptyGlobalEntityLookup: ReadonlyMap<string, GlobalOfflineEntity> =
  new Map();
const globalEntityLookupByEntities = new WeakMap<
  readonly GlobalOfflineEntity[],
  ReadonlyMap<string, GlobalOfflineEntity>
>();
const emptyActiveOfflineOverlays: Record<string, never> = {};

export function createOfflineEntityLookup(
  entities: readonly GlobalOfflineEntity[],
): ReadonlyMap<string, GlobalOfflineEntity> {
  if (entities.length === 0) return emptyGlobalEntityLookup;

  const cached = globalEntityLookupByEntities.get(entities);
  if (cached) return cached;

  const entitiesByKey = new Map<string, GlobalOfflineEntity>();

  for (const entity of entities) {
    entitiesByKey.set(entity.entityKey, entity);
  }

  globalEntityLookupByEntities.set(entities, entitiesByKey);
  return entitiesByKey;
}

const storeEntityLookupsBySessionEntities = new WeakMap<
  readonly InternalGlobalOfflineEntity[],
  Map<string, Map<string, InternalGlobalOfflineEntity>>
>();
const emptyEntityLookup: ReadonlyMap<string, InternalGlobalOfflineEntity> =
  new Map();

/**
 * Entities of one store keyed by entity key, for a snapshot of the session's
 * entities (all stores). The lookups are built once per snapshot and shared by
 * every reader, so per-item readers (one per rendered row) do a keyed read
 * instead of each scanning the whole session on every change.
 */
export function getOfflineStoreEntityLookup(
  sessionEntities: readonly InternalGlobalOfflineEntity[],
  storeName: string,
): ReadonlyMap<string, InternalGlobalOfflineEntity> {
  let lookupsByStoreName =
    storeEntityLookupsBySessionEntities.get(sessionEntities);

  if (!lookupsByStoreName) {
    lookupsByStoreName = new Map();

    for (const entity of sessionEntities) {
      let lookup = lookupsByStoreName.get(entity.storeName);

      if (!lookup) {
        lookup = new Map();
        lookupsByStoreName.set(entity.storeName, lookup);
      }

      lookup.set(entity.entityKey, entity);
    }

    storeEntityLookupsBySessionEntities.set(
      sessionEntities,
      lookupsByStoreName,
    );
  }

  return lookupsByStoreName.get(storeName) ?? emptyEntityLookup;
}

/**
 * @param attemptedCreationEntityIds - ids of the session's unsent creations
 * whose creation was already sent or waits for a manual resolution
 */
export function toItemOfflineState(
  entity: InternalGlobalOfflineEntity | undefined,
  attemptedCreationEntityIds: readonly string[],
): ItemOfflineState | null {
  if (entity?.entityKind !== 'item') return null;

  return buildItemOfflineState(entity, attemptedCreationEntityIds);
}

/**
 * {@link toItemOfflineState} for an entity already known to be an item.
 *
 * @param attemptedCreationEntityIds - ids of the session's (or the store's)
 * unsent creations whose creation was already sent or waits for a manual
 * resolution
 */
export function buildItemOfflineState(
  entity: InternalGlobalOfflineEntity,
  attemptedCreationEntityIds: readonly string[],
): ItemOfflineState {
  // A temp entity not reconciled to its server payload yet (the stores'
  // `unsentCreationItemKeys`), or an item with a client-generated id whose
  // creation the server has not confirmed yet.
  const isUnsentCreation =
    entity.tempId !== undefined || entity.isClientIdCreation === true;

  return {
    syncState: entity.syncState,
    pendingMutations: entity.pendingMutations,
    requiresResolution: entity.requiresResolution,
    isUnsentCreation,
    creationAttempted:
      isUnsentCreation && attemptedCreationEntityIds.includes(entity.id),
  };
}

export function getIsPendingOfflineSync(
  entity: GlobalOfflineEntity | null | undefined,
): boolean {
  return !!entity && !entity.requiresResolution;
}

export function hasPendingOfflineSync(
  entitiesByKey: ReadonlyMap<string, GlobalOfflineEntity>,
  entityKeys: readonly string[],
): boolean {
  // the common case, it skips checking every item of large queries
  if (entitiesByKey.size === 0) return false;

  for (const entityKey of entityKeys) {
    if (getIsPendingOfflineSync(entitiesByKey.get(entityKey))) {
      return true;
    }
  }

  return false;
}

/**
 * Batch-filters offline overlays to only include entries with a pending sync
 * (entity exists and does not require resolution). Use this instead of calling
 * {@link getActiveOfflineOverlay} per item when all active overlays are needed
 * at once.
 */
export function filterActiveOfflineOverlays<Overlay>(
  entitiesByKey: ReadonlyMap<string, GlobalOfflineEntity>,
  overlays: Readonly<Record<string, Overlay>>,
): Record<string, Overlay> {
  if (entitiesByKey.size === 0) return emptyActiveOfflineOverlays;

  let result: Record<string, Overlay> | undefined;

  for (const entityKey in overlays) {
    if (!Object.hasOwn(overlays, entityKey)) continue;
    if (getIsPendingOfflineSync(entitiesByKey.get(entityKey))) {
      result ??= {};
      const overlay = overlays[entityKey];
      if (overlay !== undefined) {
        result[entityKey] = overlay;
      }
    }
  }

  return result ?? emptyActiveOfflineOverlays;
}
