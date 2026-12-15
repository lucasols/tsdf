import { isObject } from '@ls-stack/utils/typeGuards';
import {
  rc_array,
  rc_number,
  rc_object,
  rc_parse,
  rc_parse_json,
  rc_record,
  rc_string,
  rc_unknown,
  type RcType,
} from 'runcheck';
import { ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY } from './asyncStorageAdapter';
import {
  type CompactListQueryLocalStorageEntry,
  createCompactListQueryLocalStorageEntry,
  isCompactListQueryLocalStorageKey,
  parseCompactListQueryLocalStorageEntry,
} from './compactListQueryLocalStorageEntry';
import { parseCompactLocalStorageEntry } from './compactLocalStorageEntry';
import { DOCUMENT_PERSISTED_ENTRY_KEY } from './documentEntryKey';
import { isOfflineModeStatusValue } from './offline/types';
import {
  getSerializedStringSize,
  isQuotaExceededError,
} from './persistenceUtils';
import { getPersistentStorageResetError } from './persistentStorageResetState';
import type { IdleCleanupContext } from './scheduleIdleCleanup';
import {
  COLLECTION_STORAGE_ENTRY_PREFIX,
  getOfflineSessionStatusStorageKey,
  LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX,
  OFFLINE_CONFLICT_STORAGE_ENTRY_PREFIX,
  OFFLINE_ENTITY_STORAGE_ENTRY_PREFIX,
  OFFLINE_QUEUE_STORAGE_ENTRY_PREFIX,
  OFFLINE_ROOT_STORE_NAME,
  OFFLINE_SESSION_STATUS_STORE_NAME,
} from './storageEntryPrefixes';

const METADATA_KEY_PREFIX = 'tsdf._m.';
const GLOBAL_MAINTENANCE_KEY = `${METADATA_KEY_PREFIX}g`;
/** `removedStores` entries whose persisted data was already removed. */
const REMOVED_STORES_CLEANUP_KEY = `${METADATA_KEY_PREFIX}rs`;
const MANIFEST_KEY_PREFIX = `${METADATA_KEY_PREFIX}r.`;
const MANIFEST_KEY_SUFFIX = '.m';
const SINGLE_MANIFEST_KEY_PREFIX = `${MANIFEST_KEY_PREFIX}s:`;
const NAMESPACE_MANIFEST_KEY_PREFIX = `${MANIFEST_KEY_PREFIX}n:`;

const DEFAULT_LOCAL_STORAGE_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOCAL_STORAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MANAGED_LOCAL_STORAGE_MAINTENANCE_CHUNK_SIZE = 25;

type ManagedLocalStorageMaintenanceCallback = (
  context?: IdleCleanupContext,
) => Promise<void>;

const maintenanceCallbacks = new Map<
  string,
  ManagedLocalStorageMaintenanceCallback
>();

type ManagedLocalStorageRuntimeConfig = {
  cleanupIntervalMs: number;
  maxAgeMs: number;
};

const defaultManagedLocalStorageRuntimeConfig: ManagedLocalStorageRuntimeConfig =
  {
    cleanupIntervalMs: DEFAULT_LOCAL_STORAGE_CLEANUP_INTERVAL_MS,
    maxAgeMs: DEFAULT_LOCAL_STORAGE_MAX_AGE_MS,
  };

let managedLocalStorageRuntimeConfig = {
  ...defaultManagedLocalStorageRuntimeConfig,
};

const managedLocalStorageMutationListeners = new Set<(key: string) => void>();

export function addManagedLocalStorageMutationListener(
  listener: (key: string) => void,
): () => void {
  managedLocalStorageMutationListeners.add(listener);
  return () => managedLocalStorageMutationListeners.delete(listener);
}

function notifyManagedLocalStorageMutation(key: string): void {
  for (const listener of managedLocalStorageMutationListeners) listener(key);
}

export type ManagedLocalStorageIo = {
  invalidate?(key: string): void;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  listKeys(): string[];
  queueManifestWrite?(key: string, value: string | null): void;
};

export const directManagedLocalStorageIo: ManagedLocalStorageIo = {
  getItem(key) {
    return localStorage.getItem(key);
  },
  setItem(key, value) {
    if (
      setManagedLocalStorageItemWithQuotaRecovery(
        key,
        value,
        directManagedLocalStorageIo,
      )
    ) {
      notifyManagedLocalStorageMutation(key);
    }
  },
  removeItem(key) {
    localStorage.removeItem(key);
    notifyManagedLocalStorageMutation(key);
  },
  listKeys() {
    const keys: string[] = [];

    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key !== null) {
        keys.push(key);
      }
    }

    return keys;
  },
};

let managedLocalStorageQuotaWritesDisabled = false;
let managedLocalStorageQuotaRecoveryActive = false;

/**
 * True after a `QuotaExceededError` recovery failed even with all unprotected
 * TSDF entries evicted. Persistence writes are silently dropped for the rest
 * of the page lifetime so a full origin quota does not produce an error on
 * every subsequent flush.
 */
export function isLocalStorageQuotaWritesDisabled(): boolean {
  return (
    managedLocalStorageQuotaWritesDisabled ||
    getPersistentStorageResetError() !== null
  );
}

/**
 * Keys written by the currently running locked mutation. When a later write
 * of the same mutation hits the quota, these keys must not be evicted by the
 * recovery: a fresh payload is not referenced by any manifest until the
 * (possibly deferred) manifest write lands, so the orphan-eviction pass would
 * otherwise delete the very data the mutation just persisted.
 */
const inFlightMutationWrittenKeys = new Set<string>();
let inFlightMutationDepth = 0;

/**
 * Runs a locked `localStorage` mutation while tracking every key it writes,
 * so a quota recovery triggered mid-mutation never evicts them.
 */
export async function trackManagedLocalStorageMutationWrites<T>(
  callback: () => T | Promise<T>,
): Promise<T> {
  inFlightMutationDepth++;
  try {
    return await callback();
  } finally {
    inFlightMutationDepth--;
    if (inFlightMutationDepth === 0) inFlightMutationWrittenKeys.clear();
  }
}

/**
 * Terminal quota-disable error raised on a code path with no
 * `onPersistentStorageError` to report it to (e.g. a deferred manifest
 * flush). It is stashed here and delivered by the next persistence operation
 * that hits the quota-writes-disabled guard, preserving the "exactly one
 * error reaches the app" invariant.
 */
let pendingQuotaWritesDisabledError: unknown = null;

export function takePendingQuotaWritesDisabledError(): unknown {
  const error = pendingQuotaWritesDisabledError;
  pendingQuotaWritesDisabledError = null;
  return error;
}

/**
 * Error sink for background persistence work (idle flushes, scheduled
 * removals) that has no caller to propagate errors to. The terminal
 * quota-disable error is stashed for later delivery through
 * `onPersistentStorageError`; anything else is only logged, since a dropped
 * background write self-heals via maintenance sweeps.
 */
export function handleManagedLocalStorageBackgroundError(error: unknown): void {
  // while writes are disabled, `setManagedLocalStorageItemWithQuotaRecovery`
  // returns false without throwing, so an error caught with the flag set can
  // only be the terminal disable error itself
  if (managedLocalStorageQuotaWritesDisabled) {
    pendingQuotaWritesDisabledError = error;
    return;
  }

  console.error(error);
}

/**
 * Writes to `localStorage`, recovering from `QuotaExceededError` by evicting
 * TSDF-managed entries: first the least recently used half of the evictable
 * bytes, then everything unprotected. If the write still fails, persistence
 * writes are disabled for the rest of the page lifetime and a descriptive
 * error is thrown once so it reaches `onPersistentStorageError`.
 *
 * Returns whether the value was written (false when writes are disabled).
 */
export function setManagedLocalStorageItemWithQuotaRecovery(
  key: string,
  value: string,
  io: ManagedLocalStorageIo,
): boolean {
  if (isLocalStorageQuotaWritesDisabled()) return false;

  try {
    localStorage.setItem(key, value);
    if (inFlightMutationDepth > 0) inFlightMutationWrittenKeys.add(key);
    return true;
  } catch (error) {
    if (
      !isQuotaExceededError(error) ||
      managedLocalStorageQuotaRecoveryActive
    ) {
      throw error;
    }

    managedLocalStorageQuotaRecoveryActive = true;
    try {
      for (const evictAllUnprotected of [false, true]) {
        runManagedLocalStorageQuotaEviction(io, evictAllUnprotected);

        try {
          localStorage.setItem(key, value);
          if (inFlightMutationDepth > 0) inFlightMutationWrittenKeys.add(key);
          return true;
        } catch (retryError) {
          if (!isQuotaExceededError(retryError)) throw retryError;
        }
      }

      managedLocalStorageQuotaWritesDisabled = true;
      throw new Error(
        '[TSDF] localStorage quota exceeded and evicting stored entries did not free enough space; persistence writes are disabled until the next page load',
        { cause: error },
      );
    } finally {
      managedLocalStorageQuotaRecoveryActive = false;
    }
  }
}

function getRawSizeBytes(key: string, io: ManagedLocalStorageIo): number {
  const raw = io.getItem(key);
  return raw === null ? 0 : getSerializedStringSize(raw);
}

type QuotaEvictionCandidate = {
  payloadKey: string;
  lastAccessAt: number;
  sizeBytes: number;
  manifestKey: string | null;
  entryKey: string | undefined;
};

/**
 * Emergency cleanup for browser quota errors. Unlike the per-store `maxBytes`
 * budgets (which only bound TSDF's own usage), this runs when the shared
 * origin quota is exhausted, so it evicts across every TSDF session and store
 * at once. Offline queue/upload data and offline-protected entries are never
 * touched, and non-TSDF keys are left alone.
 */
function runManagedLocalStorageQuotaEviction(
  io: ManagedLocalStorageIo,
  evictAllUnprotected: boolean,
): void {
  const allKeys = io.listKeys();
  const candidates: QuotaEvictionCandidate[] = [];
  const manifestOwnedPayloadKeys = new Set<string>();
  const compactListQueryKeys: string[] = [];
  const manifestBackedPayloadKeys: string[] = [];

  for (const key of allKeys) {
    const classification = classifyTsdfLocalStorageKey(key);
    if (classification === null) continue;

    switch (classification.kind) {
      case 'manifest': {
        const manifestLocation = classification.manifestLocation;
        const manifest = readParsedManifest(key, io);
        if (!manifest) break;

        const isOfflineOwned = isOfflineOwnedManifestLocation(manifestLocation);

        for (const entry of manifest.entries.values()) {
          const payloadKey = getPayloadKeyForManifestEntry(
            manifestLocation,
            entry.entryKey,
          );
          if (payloadKey === null) continue;

          manifestOwnedPayloadKeys.add(payloadKey);

          if (isOfflineOwned || isOfflineRelatedPayloadKey(payloadKey)) {
            continue;
          }
          if (isManagedLocalStorageEntryOfflineProtected(entry.meta)) continue;
          // never evict what the current mutation just wrote
          if (inFlightMutationWrittenKeys.has(payloadKey)) continue;

          candidates.push({
            payloadKey,
            lastAccessAt: entry.lastAccessAt,
            sizeBytes: entry.sizeBytes ?? getRawSizeBytes(payloadKey, io),
            manifestKey: key,
            entryKey: entry.entryKey,
          });
        }
        break;
      }
      case 'compact-list-query': {
        compactListQueryKeys.push(key);
        break;
      }
      case 'manifest-backed-payload': {
        manifestBackedPayloadKeys.push(key);
        break;
      }
      default:
        break;
    }
  }

  for (const key of compactListQueryKeys) {
    if (manifestOwnedPayloadKeys.has(key) || isOfflineRelatedPayloadKey(key)) {
      continue;
    }
    // never evict what the current mutation just wrote
    if (inFlightMutationWrittenKeys.has(key)) continue;

    const entry = readCompactListQueryEntry(key, io);
    if (entry?.offlineProtected === true) continue;

    candidates.push({
      payloadKey: key,
      // unparseable entries are stale garbage: evict them first
      lastAccessAt: entry?.lastAccessAt ?? 0,
      sizeBytes: getRawSizeBytes(key, io),
      manifestKey: null,
      entryKey: undefined,
    });
  }

  for (const key of manifestBackedPayloadKeys) {
    if (manifestOwnedPayloadKeys.has(key) || isOfflineRelatedPayloadKey(key)) {
      continue;
    }
    // a freshly written payload looks like an orphan until its (possibly
    // deferred) manifest write lands — never evict the in-flight mutation's
    // own writes
    if (inFlightMutationWrittenKeys.has(key)) continue;

    // payloads not tracked by any manifest are orphans: evict them first
    candidates.push({
      payloadKey: key,
      lastAccessAt: 0,
      sizeBytes: getRawSizeBytes(key, io),
      manifestKey: null,
      entryKey: undefined,
    });
  }

  if (candidates.length === 0) return;

  candidates.sort((a, b) => a.lastAccessAt - b.lastAccessAt);

  let totalBytes = 0;
  for (const candidate of candidates) {
    totalBytes += candidate.sizeBytes;
  }

  const targetBytes = evictAllUnprotected ? totalBytes : totalBytes / 2;
  const removedEntryKeysByManifest = new Map<string, Set<string | undefined>>();
  let freedBytes = 0;

  for (const candidate of candidates) {
    if (!evictAllUnprotected && freedBytes >= targetBytes) break;

    io.removeItem(candidate.payloadKey);
    freedBytes += candidate.sizeBytes;

    if (candidate.manifestKey !== null) {
      let removedEntryKeys = removedEntryKeysByManifest.get(
        candidate.manifestKey,
      );
      if (!removedEntryKeys) {
        removedEntryKeys = new Set();
        removedEntryKeysByManifest.set(candidate.manifestKey, removedEntryKeys);
      }
      removedEntryKeys.add(candidate.entryKey);
    }
  }

  // Rewrite affected manifests only after the payload removals freed quota,
  // so the manifest writes themselves have room to succeed.
  for (const [manifestKey, removedEntryKeys] of removedEntryKeysByManifest) {
    const manifest = readParsedManifest(manifestKey, io);
    if (!manifest) continue;

    const nextEntries = new Map(manifest.entries);
    for (const entryKey of removedEntryKeys) {
      nextEntries.delete(entryKey);
    }
    try {
      writeManifest(manifestKey, { entries: nextEntries }, io);
    } catch (error) {
      // a stale manifest self-heals via maintenance sweeps; keep evicting
      if (!isQuotaExceededError(error)) throw error;
    }
  }
}

/** Matches every payload key under the reserved `tsdf.<sessionKey>._o_.*` root. */
const OFFLINE_ROOT_KEY_INFIX = `.${OFFLINE_ROOT_STORE_NAME}.`;
const OFFLINE_SESSION_STATUS_KEY_SUFFIX = `.${OFFLINE_SESSION_STATUS_STORE_NAME}`;

const OFFLINE_NAMESPACE_STORAGE_PREFIX_SUFFIXES = [
  `.${OFFLINE_QUEUE_STORAGE_ENTRY_PREFIX}.`,
  `.${OFFLINE_CONFLICT_STORAGE_ENTRY_PREFIX}.`,
  `.${OFFLINE_ENTITY_STORAGE_ENTRY_PREFIX}.`,
];

function isOfflineNamespaceStoragePrefix(storagePrefix: string): boolean {
  return OFFLINE_NAMESPACE_STORAGE_PREFIX_SUFFIXES.some((suffix) =>
    storagePrefix.endsWith(suffix),
  );
}

type ManagedLocalStorageManifestLocation =
  | { kind: 'single'; manifestKey: string; payloadKey: string }
  | { kind: 'namespace'; manifestKey: string; storagePrefix: string };

function isOfflineOwnedManifestLocation(
  manifestLocation: ManagedLocalStorageManifestLocation,
): boolean {
  if (manifestLocation.kind === 'single') {
    return manifestLocation.payloadKey.includes(OFFLINE_ROOT_KEY_INFIX);
  }

  return isOfflineNamespaceStoragePrefix(manifestLocation.storagePrefix);
}

function isOfflineRelatedPayloadKey(payloadKey: string): boolean {
  return payloadKey.includes(OFFLINE_ROOT_KEY_INFIX);
}

export function getManagedLocalStorageRuntimeConfig(): ManagedLocalStorageRuntimeConfig {
  return managedLocalStorageRuntimeConfig;
}

export function setManagedLocalStorageRuntimeConfigForTests(
  nextConfig: Partial<ManagedLocalStorageRuntimeConfig>,
): void {
  managedLocalStorageRuntimeConfig = {
    ...managedLocalStorageRuntimeConfig,
    ...nextConfig,
  };
}

const managedLocalStorageManifestSchema = rc_object({ e: rc_unknown });

const managedLocalStorageGlobalMaintenanceSchema = rc_object({
  lca: rc_number.orNull(),
});

/** Removed store ids already cleaned, keyed by the adapter's storage id. */
const removedStoresCleanupSchema = rc_record(rc_array(rc_string));

/**
 * Removes every `localStorage` entry TSDF owns, all under `tsdf.`: the data of
 * `'local-sync'` stores, offline queues and statuses, and their metadata, in
 * every session. Other keys of the origin are kept.
 */
export function removeAllManagedLocalStorageEntries(): void {
  try {
    for (const key of directManagedLocalStorageIo.listKeys()) {
      if (key.startsWith('tsdf.')) localStorage.removeItem(key);
    }
  } catch {
    // Unavailable `localStorage`: nothing is stored there either
  }
  parsedManifestCache.clear();
}

export type RemovedStoresCleanupMarker = Record<string, string[]>;

/**
 * Reads which removed stores were already cleaned from each adapter. Throws
 * when `localStorage` is unavailable.
 */
export function readRemovedStoresCleanupMarker(): RemovedStoresCleanupMarker {
  return (
    readParsedMetadataJson(
      REMOVED_STORES_CLEANUP_KEY,
      removedStoresCleanupSchema,
      directManagedLocalStorageIo,
    ) ?? {}
  );
}

/**
 * Losing this marker only makes the next startup check the removed stores
 * again, so the write skips quota recovery (which would evict other stores'
 * cached data) and ignores any failure.
 */
export function writeRemovedStoresCleanupMarker(
  marker: RemovedStoresCleanupMarker,
): void {
  // A cleanup that ran while the reset removed the data saw nothing to clean
  if (getPersistentStorageResetError() !== null) return;
  try {
    localStorage.setItem(REMOVED_STORES_CLEANUP_KEY, JSON.stringify(marker));
  } catch {
    return;
  }
  notifyManagedLocalStorageMutation(REMOVED_STORES_CLEANUP_KEY);
}

function readCompactListQueryEntry(
  payloadKey: string,
  io: ManagedLocalStorageIo,
) {
  return parseCompactListQueryLocalStorageEntry(io.getItem(payloadKey));
}

function writeCompactListQueryOfflineProtection(
  payloadKey: string,
  entry: CompactListQueryLocalStorageEntry,
  offlineProtected: boolean,
  io: ManagedLocalStorageIo,
): void {
  writeMetadataJson(
    payloadKey,
    createCompactListQueryLocalStorageEntry({ ...entry, offlineProtected }),
    io,
  );
}

function readParsedMetadataJson<T>(
  key: string,
  schema: RcType<T>,
  io: ManagedLocalStorageIo,
): T | null {
  const raw = io.getItem(key);
  if (raw === null) return null;

  const parsedRaw = rc_parse_json(raw, rc_unknown).unwrapOrNull();
  if (parsedRaw === null) return null;

  return rc_parse(parsedRaw, schema).unwrapOrNull();
}

function writeMetadataJson(
  key: string,
  value: unknown,
  io: ManagedLocalStorageIo,
): void {
  io.setItem(key, JSON.stringify(value));
}

function removeMetadataJson(key: string, io: ManagedLocalStorageIo): void {
  parsedManifestCache.delete(key);
  io.removeItem(key);
}

function writeManifestJson(
  manifestKey: string,
  value: unknown,
  io: ManagedLocalStorageIo,
): void {
  const rawValue = JSON.stringify(value);

  if (io.queueManifestWrite) {
    io.queueManifestWrite(manifestKey, rawValue);
    return;
  }

  io.setItem(manifestKey, rawValue);
}

function removeManifestJson(
  manifestKey: string,
  io: ManagedLocalStorageIo,
): void {
  parsedManifestCache.delete(manifestKey);
  if (io.queueManifestWrite) {
    io.queueManifestWrite(manifestKey, null);
    return;
  }

  io.removeItem(manifestKey);
}

function normalizeRootIdentityValue(value: string): string {
  return value.startsWith('tsdf.') ? value.slice('tsdf.'.length) : value;
}

const COMPRESSED_NAMESPACE_ROOT_SUFFIXES = [
  COLLECTION_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX,
  OFFLINE_QUEUE_STORAGE_ENTRY_PREFIX,
  OFFLINE_CONFLICT_STORAGE_ENTRY_PREFIX,
  OFFLINE_ENTITY_STORAGE_ENTRY_PREFIX,
].map((prefix) => [`.${prefix}.`, `.${prefix}`] as const);

function compactNamespaceRootIdentityValue(storagePrefix: string): string {
  const normalized = normalizeRootIdentityValue(storagePrefix);

  for (const [suffix, compactSuffix] of COMPRESSED_NAMESPACE_ROOT_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return `${normalized.slice(0, -suffix.length)}${compactSuffix}`;
    }
  }

  return normalized.endsWith('.') ? normalized.slice(0, -1) : normalized;
}

function expandNamespaceRootIdentityValue(compactIdentity: string): string {
  for (const [suffix, compactSuffix] of COMPRESSED_NAMESPACE_ROOT_SUFFIXES) {
    if (compactIdentity.endsWith(compactSuffix)) {
      return `tsdf.${compactIdentity.slice(0, -compactSuffix.length)}${suffix}`;
    }
  }

  return `tsdf.${compactIdentity}.`;
}

export function getManagedLocalStorageManifestKeyForSingle(
  storageKey: string,
): string {
  return `${SINGLE_MANIFEST_KEY_PREFIX}${normalizeRootIdentityValue(storageKey)}${MANIFEST_KEY_SUFFIX}`;
}

export function getManagedLocalStorageManifestKeyForPrefix(
  storagePrefix: string,
): string {
  return `${NAMESPACE_MANIFEST_KEY_PREFIX}${compactNamespaceRootIdentityValue(storagePrefix)}${MANIFEST_KEY_SUFFIX}`;
}

function parseManagedLocalStorageManifestKey(
  manifestKey: string,
): ManagedLocalStorageManifestLocation | null {
  if (
    manifestKey.startsWith(SINGLE_MANIFEST_KEY_PREFIX) &&
    manifestKey.endsWith(MANIFEST_KEY_SUFFIX)
  ) {
    const identity = manifestKey.slice(
      SINGLE_MANIFEST_KEY_PREFIX.length,
      -MANIFEST_KEY_SUFFIX.length,
    );

    return { kind: 'single', manifestKey, payloadKey: `tsdf.${identity}` };
  }

  if (
    manifestKey.startsWith(NAMESPACE_MANIFEST_KEY_PREFIX) &&
    manifestKey.endsWith(MANIFEST_KEY_SUFFIX)
  ) {
    const identity = manifestKey.slice(
      NAMESPACE_MANIFEST_KEY_PREFIX.length,
      -MANIFEST_KEY_SUFFIX.length,
    );

    return {
      kind: 'namespace',
      manifestKey,
      storagePrefix: expandNamespaceRootIdentityValue(identity),
    };
  }

  return null;
}

function isManagedLocalStorageManifestKey(key: string): boolean {
  return parseManagedLocalStorageManifestKey(key) !== null;
}

type TsdfLocalStorageKeyClassification =
  | { kind: 'global-maintenance' }
  | { kind: 'async-global-maintenance' }
  | { kind: 'removed-stores-cleanup' }
  | { kind: 'manifest'; manifestLocation: ManagedLocalStorageManifestLocation }
  | { kind: 'compact-list-query' }
  | { kind: 'manifest-backed-payload' }
  | { kind: 'unknown-tsdf' };

function classifyTsdfLocalStorageKey(
  key: string,
): TsdfLocalStorageKeyClassification | null {
  if (!key.startsWith('tsdf.')) return null;
  if (key === GLOBAL_MAINTENANCE_KEY) {
    return { kind: 'global-maintenance' };
  }

  if (key === ASYNC_MAINTENANCE_LOCAL_STORAGE_KEY) {
    return { kind: 'async-global-maintenance' };
  }

  if (key === REMOVED_STORES_CLEANUP_KEY) {
    return { kind: 'removed-stores-cleanup' };
  }

  const manifestLocation = parseManagedLocalStorageManifestKey(key);
  if (manifestLocation !== null) {
    return { kind: 'manifest', manifestLocation };
  }

  if (key.startsWith(METADATA_KEY_PREFIX)) {
    return { kind: 'unknown-tsdf' };
  }

  if (isCompactListQueryLocalStorageKey(key)) {
    return { kind: 'compact-list-query' };
  }

  return { kind: 'manifest-backed-payload' };
}

function readStoredManifestEntryMeta(entry: Record<string, unknown>): unknown {
  if ('m' in entry) {
    return entry.m;
  }

  const { a: _lastAccessAt, z: _sizeBytes, ...meta } = entry;
  return Object.keys(meta).length === 0 ? undefined : meta;
}

type StoredManagedLocalStorageManifestEntry = {
  entryKey: string | undefined;
  lastAccessAt: number;
  sizeBytes?: number;
  meta?: unknown;
};

function serializeStoredManifestEntry(
  entry: StoredManagedLocalStorageManifestEntry,
): Record<string, unknown> {
  const serializedEntry: Record<string, unknown> = {
    a: entry.lastAccessAt,
    ...(entry.sizeBytes !== undefined ? { z: entry.sizeBytes } : {}),
  };

  if (
    isObject(entry.meta) &&
    !('a' in entry.meta) &&
    !('m' in entry.meta) &&
    !('z' in entry.meta)
  ) {
    return { ...serializedEntry, ...entry.meta };
  }

  if (entry.meta !== undefined) {
    serializedEntry.m = entry.meta;
  }

  return serializedEntry;
}

type ManagedLocalStorageManifest = {
  entries: ReadonlyMap<
    string | undefined,
    StoredManagedLocalStorageManifestEntry
  >;
};

/**
 * Last parsed version of each manifest, keyed by manifest key and reused while
 * the stored raw string is unchanged. Hydration reads one manifest entry per
 * item, so parsing (and validating) the whole manifest on every read made it
 * quadratic. Matching on the raw content keeps it correct after writes from
 * any tab; parsed manifests are shared, so they are never mutated.
 */
const parsedManifestCache = new Map<
  string,
  { raw: string; manifest: ManagedLocalStorageManifest | null }
>();

function readParsedManifest(
  manifestKey: string,
  io: ManagedLocalStorageIo,
): ManagedLocalStorageManifest | null {
  const raw = io.getItem(manifestKey);
  if (raw === null) {
    parsedManifestCache.delete(manifestKey);
    return null;
  }

  const cached = parsedManifestCache.get(manifestKey);
  if (cached?.raw === raw) return cached.manifest;

  const manifest = parseManifest(manifestKey, raw);
  parsedManifestCache.set(manifestKey, { raw, manifest });
  return manifest;
}

function parseManifest(
  manifestKey: string,
  raw: string,
): ManagedLocalStorageManifest | null {
  const parsedRaw = rc_parse_json(raw, rc_unknown).unwrapOrNull();
  if (parsedRaw === null) return null;

  const parsedManifest = rc_parse(
    parsedRaw,
    managedLocalStorageManifestSchema,
  ).unwrapOrNull();
  if (!parsedManifest) return null;

  const manifestLocation = parseManagedLocalStorageManifestKey(manifestKey);
  const rawEntries = parsedManifest.e;
  if (!manifestLocation || !isObject(rawEntries)) {
    return null;
  }

  const entries = new Map<
    string | undefined,
    StoredManagedLocalStorageManifestEntry
  >();

  for (const [storedEntryKey, rawEntry] of Object.entries(rawEntries)) {
    if (
      !isObject(rawEntry) ||
      typeof rawEntry.a !== 'number' ||
      ('z' in rawEntry &&
        rawEntry.z !== undefined &&
        typeof rawEntry.z !== 'number')
    ) {
      return null;
    }

    const entryKey =
      manifestLocation.kind === 'single'
        ? storedEntryKey === DOCUMENT_PERSISTED_ENTRY_KEY
          ? undefined
          : null
        : storedEntryKey;
    if (entryKey === null) return null;

    entries.set(entryKey, {
      entryKey,
      lastAccessAt: rawEntry.a,
      ...(typeof rawEntry.z === 'number' ? { sizeBytes: rawEntry.z } : {}),
      meta: readStoredManifestEntryMeta(rawEntry),
    });
  }

  return { entries };
}

function readManifest(
  manifestKey: string,
  io: ManagedLocalStorageIo,
): ManagedLocalStorageManifest {
  return readParsedManifest(manifestKey, io) ?? { entries: new Map() };
}

function writeManifest(
  manifestKey: string,
  manifest: ManagedLocalStorageManifest,
  io: ManagedLocalStorageIo,
): void {
  if (manifest.entries.size === 0) {
    removeManifestJson(manifestKey, io);
    return;
  }

  const manifestLocation = parseManagedLocalStorageManifestKey(manifestKey);
  if (!manifestLocation) {
    removeManifestJson(manifestKey, io);
    return;
  }

  const serializedEntries = Object.fromEntries(
    [...manifest.entries.values()].map((entry) => {
      const storedEntryKey =
        manifestLocation.kind === 'single'
          ? entry.entryKey === undefined
            ? DOCUMENT_PERSISTED_ENTRY_KEY
            : null
          : entry.entryKey;

      if (storedEntryKey === null) {
        throw new Error(
          `[TSDF] Invalid sync manifest entry key for "${manifestKey}".`,
        );
      }

      return [storedEntryKey, serializeStoredManifestEntry(entry)];
    }),
  );

  writeManifestJson(manifestKey, { e: serializedEntries }, io);
}

function getPayloadKeyForManifestEntry(
  manifestLocation: ManagedLocalStorageManifestLocation,
  entryKey: string | undefined,
): string | null {
  if (manifestLocation.kind === 'single') {
    return manifestLocation.payloadKey;
  }

  return entryKey === undefined
    ? null
    : `${manifestLocation.storagePrefix}${entryKey}`;
}

type ManagedLocalStorageManifestEntry<TMeta = unknown> = {
  entryKey: string | undefined;
  payloadKey: string;
  lastAccessAt: number;
  sizeBytes?: number;
  meta?: TMeta;
};

function toManagedLocalStorageManifestEntry(
  manifestLocation: ManagedLocalStorageManifestLocation,
  entry: StoredManagedLocalStorageManifestEntry,
): ManagedLocalStorageManifestEntry | null {
  const payloadKey = getPayloadKeyForManifestEntry(
    manifestLocation,
    entry.entryKey,
  );
  if (payloadKey === null) return null;

  return { ...entry, payloadKey };
}

function readSingleManifestEntryByPayload(
  payloadKey: string,
  io: ManagedLocalStorageIo,
): { entry: ManagedLocalStorageManifestEntry; manifestKey: string } | null {
  const manifestKey = getManagedLocalStorageManifestKeyForSingle(payloadKey);
  const storedEntry = readManifest(manifestKey, io).entries.get(undefined);
  if (!storedEntry) return null;

  const entry = toManagedLocalStorageManifestEntry(
    { kind: 'single', manifestKey, payloadKey },
    storedEntry,
  );
  if (!entry) return null;

  return { entry, manifestKey };
}

function getNamespaceEntryKeyForPayload(
  payloadKey: string,
  storagePrefix: string,
): string | null {
  if (!payloadKey.startsWith(storagePrefix)) return null;
  return payloadKey.slice(storagePrefix.length);
}

function readNamespaceManifestEntryByPayload(
  payloadKey: string,
  storagePrefix: string,
  io: ManagedLocalStorageIo,
): { entry: ManagedLocalStorageManifestEntry; manifestKey: string } | null {
  const entryKey = getNamespaceEntryKeyForPayload(payloadKey, storagePrefix);
  if (entryKey === null) return null;

  const manifestKey = getManagedLocalStorageManifestKeyForPrefix(storagePrefix);
  const storedEntry = readManifest(manifestKey, io).entries.get(entryKey);
  if (!storedEntry) return null;

  const entry = toManagedLocalStorageManifestEntry(
    { kind: 'namespace', manifestKey, storagePrefix },
    storedEntry,
  );
  if (!entry) return null;

  return { entry, manifestKey };
}

export function listManagedLocalStorageKeysSync(
  prefix: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): string[] | null {
  const manifest = readParsedManifest(
    getManagedLocalStorageManifestKeyForPrefix(prefix),
    io,
  );
  if (!manifest) return null;

  return [...manifest.entries.values()].flatMap((entry) =>
    entry.entryKey === undefined ? [] : [`${prefix}${entry.entryKey}`],
  );
}

type ManagedLocalStorageNamespaceManifestEntry<TMeta = unknown> =
  ManagedLocalStorageManifestEntry<TMeta> & { entryKey: string };

export function readManagedLocalStorageManifestEntriesByPrefix(
  prefix: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): ManagedLocalStorageNamespaceManifestEntry[] {
  return [
    ...readManifest(
      getManagedLocalStorageManifestKeyForPrefix(prefix),
      io,
    ).entries.values(),
  ].flatMap((entry) => {
    if (entry.entryKey === undefined) return [];

    return [
      {
        ...entry,
        entryKey: entry.entryKey,
        payloadKey: `${prefix}${entry.entryKey}`,
      },
    ];
  });
}

export function readManagedLocalStorageSingleEntryByPayload(
  payloadKey: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): ManagedLocalStorageManifestEntry | null {
  return readSingleManifestEntryByPayload(payloadKey, io)?.entry ?? null;
}

export function readManagedLocalStorageNamespaceEntryByPayload(
  payloadKey: string,
  storagePrefix: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): ManagedLocalStorageManifestEntry | null {
  return (
    readNamespaceManifestEntryByPayload(payloadKey, storagePrefix, io)?.entry ??
    null
  );
}

export function isManagedLocalStorageEntryOfflineProtected(
  meta: unknown,
): boolean {
  return (
    typeof meta === 'object' &&
    meta !== null &&
    !Array.isArray(meta) &&
    'o' in meta &&
    meta.o === true
  );
}

export function setManagedLocalStorageEntryOfflineProtected(
  meta: unknown,
  offlineProtected: boolean,
): unknown {
  const baseMeta = Object.fromEntries(
    typeof meta === 'object' && meta !== null && !Array.isArray(meta)
      ? Object.entries(meta)
      : [],
  );

  if (offlineProtected) {
    return { ...baseMeta, o: true };
  }

  const { o: _ignored, ...nextMeta } = baseMeta;
  return Object.keys(nextMeta).length === 0 ? undefined : nextMeta;
}

export function readManagedLocalStorageProtectedKeys(
  sessionKey: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): Set<string> {
  const allKeys = io.listKeys();
  const knownKeys = new Set(allKeys);
  const protectedKeys = new Set<string>();

  for (const manifestKey of allKeys) {
    if (
      !isManagedLocalStorageManifestKey(manifestKey) ||
      !manifestBelongsToSession(manifestKey, sessionKey)
    ) {
      continue;
    }

    const manifestLocation = parseManagedLocalStorageManifestKey(manifestKey);
    const manifest = readParsedManifest(manifestKey, io);
    if (!manifestLocation || !manifest) continue;

    for (const entry of manifest.entries.values()) {
      if (!isManagedLocalStorageEntryOfflineProtected(entry.meta)) continue;

      const payloadKey = getPayloadKeyForManifestEntry(
        manifestLocation,
        entry.entryKey,
      );
      if (payloadKey === null || !knownKeys.has(payloadKey)) continue;

      protectedKeys.add(payloadKey);
    }
  }

  const payloadPrefix = `tsdf.${sessionKey}.`;
  for (const payloadKey of allKeys) {
    if (!payloadKey.startsWith(payloadPrefix)) continue;
    if (isManagedLocalStorageManifestKey(payloadKey)) continue;
    if (!isCompactListQueryLocalStorageKey(payloadKey)) continue;

    if (readCompactListQueryEntry(payloadKey, io)?.offlineProtected === true) {
      protectedKeys.add(payloadKey);
    }
  }

  return protectedKeys;
}

export function syncManagedLocalStorageSessionProtection(
  sessionKey: string,
  protectedKeys: Iterable<string>,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): void {
  const nextProtectedKeys = new Set(protectedKeys);
  const allKeys = io.listKeys();

  for (const manifestKey of allKeys) {
    if (
      !isManagedLocalStorageManifestKey(manifestKey) ||
      !manifestBelongsToSession(manifestKey, sessionKey)
    ) {
      continue;
    }

    const manifestLocation = parseManagedLocalStorageManifestKey(manifestKey);
    const manifest = readParsedManifest(manifestKey, io);
    if (!manifestLocation || !manifest) continue;

    let manifestChanged = false;
    const nextEntries = new Map(manifest.entries);

    for (const entry of manifest.entries.values()) {
      const payloadKey = getPayloadKeyForManifestEntry(
        manifestLocation,
        entry.entryKey,
      );
      if (payloadKey === null) continue;

      const shouldProtect =
        !isOfflinePayloadKey(payloadKey) && nextProtectedKeys.has(payloadKey);
      if (
        isManagedLocalStorageEntryOfflineProtected(entry.meta) === shouldProtect
      ) {
        continue;
      }

      manifestChanged = true;
      nextEntries.set(entry.entryKey, {
        ...entry,
        meta: setManagedLocalStorageEntryOfflineProtected(
          entry.meta,
          shouldProtect,
        ),
      });
    }

    if (manifestChanged) {
      writeManifest(manifestKey, { entries: nextEntries }, io);
    }
  }

  const payloadPrefix = `tsdf.${sessionKey}.`;
  for (const payloadKey of allKeys) {
    if (!payloadKey.startsWith(payloadPrefix)) continue;
    if (!isCompactListQueryLocalStorageKey(payloadKey)) continue;

    const entry = readCompactListQueryEntry(payloadKey, io);
    if (entry === null) continue;

    const shouldProtect =
      !isOfflinePayloadKey(payloadKey) && nextProtectedKeys.has(payloadKey);
    if (entry.offlineProtected === shouldProtect) continue;

    writeCompactListQueryOfflineProtection(
      payloadKey,
      entry,
      shouldProtect,
      io,
    );
  }
}

function upsertManifestEntry(
  manifestKey: string,
  entry: StoredManagedLocalStorageManifestEntry & {
    clearSizeBytes?: boolean;
    mergeMeta?: (
      currentMeta: StoredManagedLocalStorageManifestEntry['meta'],
    ) => unknown;
  },
  io: ManagedLocalStorageIo,
): void {
  const manifest = readManifest(manifestKey, io);
  const currentEntry = manifest.entries.get(entry.entryKey);
  const nextEntries = new Map(manifest.entries);
  nextEntries.set(entry.entryKey, {
    entryKey: entry.entryKey,
    lastAccessAt: entry.lastAccessAt,
    ...(entry.clearSizeBytes
      ? {}
      : { sizeBytes: entry.sizeBytes ?? currentEntry?.sizeBytes }),
    meta: entry.mergeMeta ? entry.mergeMeta(currentEntry?.meta) : entry.meta,
  });
  writeManifest(manifestKey, { entries: nextEntries }, io);
}

function removeManifestEntry(
  manifestKey: string,
  entryKey: string | undefined,
  io: ManagedLocalStorageIo,
): void {
  const manifest = readManifest(manifestKey, io);
  if (!manifest.entries.has(entryKey)) return;

  const nextEntries = new Map(manifest.entries);
  nextEntries.delete(entryKey);
  writeManifest(manifestKey, { entries: nextEntries }, io);
}

type UpsertSingleEntryParams = {
  storageKey: string;
  lastAccessAt?: number;
  clearSizeBytes?: boolean;
  sizeBytes?: number;
  mergeMeta?: (
    currentMeta: StoredManagedLocalStorageManifestEntry['meta'],
  ) => unknown;
  meta?: unknown;
};

export function upsertManagedLocalStorageSingleEntry(
  params: UpsertSingleEntryParams,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): string {
  const manifestKey = getManagedLocalStorageManifestKeyForSingle(
    params.storageKey,
  );

  upsertManifestEntry(
    manifestKey,
    {
      entryKey: undefined,
      lastAccessAt: params.lastAccessAt ?? Date.now(),
      clearSizeBytes: params.clearSizeBytes,
      sizeBytes: params.sizeBytes,
      mergeMeta: params.mergeMeta,
      meta: params.meta,
    },
    io,
  );

  return manifestKey;
}

type UpsertNamespaceEntryParams = {
  storagePrefix: string;
  entryKey: string;
  lastAccessAt?: number;
  sizeBytes?: number;
  mergeMeta?: (
    currentMeta: StoredManagedLocalStorageManifestEntry['meta'],
  ) => unknown;
  meta?: unknown;
};

export function upsertManagedLocalStorageNamespaceEntry(
  params: UpsertNamespaceEntryParams,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): string {
  const manifestKey = getManagedLocalStorageManifestKeyForPrefix(
    params.storagePrefix,
  );

  upsertManifestEntry(
    manifestKey,
    {
      entryKey: params.entryKey,
      lastAccessAt: params.lastAccessAt ?? Date.now(),
      sizeBytes: params.sizeBytes,
      mergeMeta: params.mergeMeta,
      meta: params.meta,
    },
    io,
  );

  return manifestKey;
}

export function touchManagedLocalStorageNamespacePayload(
  payloadKey: string,
  storagePrefix: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): boolean {
  const current = readNamespaceManifestEntryByPayload(
    payloadKey,
    storagePrefix,
    io,
  );
  if (!current) return false;

  upsertManifestEntry(
    current.manifestKey,
    {
      entryKey: current.entry.entryKey,
      lastAccessAt: Date.now(),
      sizeBytes: current.entry.sizeBytes,
      meta: current.entry.meta,
    },
    io,
  );

  return true;
}

export type ManagedLocalStorageNamespaceUpsert = {
  entryKey: string;
  lastAccessAt: number;
  sizeBytes: number;
  mergeMeta: (
    currentMeta: StoredManagedLocalStorageManifestEntry['meta'],
  ) => unknown;
};

/**
 * Applies the manifest side of a namespace commit (removed entries, upserted
 * entries, then touches of existing entries not upserted) with a single
 * manifest read and write, instead of one per entry. Payload writes and
 * removals are done by the caller. Returns the touched entry keys.
 */
export function applyManagedLocalStorageNamespaceChanges(
  storagePrefix: string,
  removes: readonly string[],
  upserts: readonly ManagedLocalStorageNamespaceUpsert[],
  touches: readonly string[],
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): string[] {
  const manifestKey = getManagedLocalStorageManifestKeyForPrefix(storagePrefix);
  const manifest = readManifest(manifestKey, io);
  const nextEntries = new Map(manifest.entries);
  let changed = false;

  for (const entryKey of removes) {
    if (nextEntries.delete(entryKey)) changed = true;
  }

  for (const upsert of upserts) {
    const currentEntry = nextEntries.get(upsert.entryKey);
    nextEntries.set(upsert.entryKey, {
      entryKey: upsert.entryKey,
      lastAccessAt: upsert.lastAccessAt,
      sizeBytes: upsert.sizeBytes,
      meta: upsert.mergeMeta(currentEntry?.meta),
    });
    changed = true;
  }

  const now = Date.now();
  const touchedEntryKeys: string[] = [];
  for (const entryKey of touches) {
    const currentEntry = nextEntries.get(entryKey);
    if (!currentEntry) continue;

    nextEntries.set(entryKey, { ...currentEntry, lastAccessAt: now });
    touchedEntryKeys.push(entryKey);
    changed = true;
  }

  if (changed) {
    writeManifest(manifestKey, { entries: nextEntries }, io);
  }

  return touchedEntryKeys;
}

/**
 * Touches several entries of one namespace with a single manifest read and
 * write. Returns the payload keys that have a manifest entry and were touched.
 */
export function touchManagedLocalStorageNamespacePayloads(
  payloadKeys: readonly string[],
  storagePrefix: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): string[] {
  const manifestKey = getManagedLocalStorageManifestKeyForPrefix(storagePrefix);
  const manifest = readParsedManifest(manifestKey, io);
  if (!manifest) return [];

  const now = Date.now();
  const nextEntries = new Map(manifest.entries);
  const touchedPayloadKeys: string[] = [];

  for (const payloadKey of payloadKeys) {
    const entryKey = getNamespaceEntryKeyForPayload(payloadKey, storagePrefix);
    if (entryKey === null) continue;

    const currentEntry = nextEntries.get(entryKey);
    if (!currentEntry) continue;

    nextEntries.set(entryKey, { ...currentEntry, lastAccessAt: now });
    touchedPayloadKeys.push(payloadKey);
  }

  if (touchedPayloadKeys.length > 0) {
    writeManifest(manifestKey, { entries: nextEntries }, io);
  }

  return touchedPayloadKeys;
}

export function touchManagedLocalStorageSinglePayload(
  payloadKey: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): boolean {
  const current = readSingleManifestEntryByPayload(payloadKey, io);
  if (!current) return false;

  upsertManifestEntry(
    current.manifestKey,
    {
      entryKey: current.entry.entryKey,
      lastAccessAt: Date.now(),
      clearSizeBytes: true,
      meta: current.entry.meta,
    },
    io,
  );

  return true;
}

export function removeManagedLocalStorageNamespacePayload(
  payloadKey: string,
  storagePrefix: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): boolean {
  const current = readNamespaceManifestEntryByPayload(
    payloadKey,
    storagePrefix,
    io,
  );
  if (!current) return false;

  removeManifestEntry(current.manifestKey, current.entry.entryKey, io);
  return true;
}

export type ManagedLocalStorageNamespaceRemovalCandidate = {
  entryKey: string;
  lastAccessAt: number;
  offlineProtected: boolean;
};

export type ManagedLocalStorageNamespaceRemovalResult = {
  processedCount: number;
  removedEntryKeys: string[];
  staleEntryKeys: string[];
};

/**
 * Removes a deadline-bounded batch from one namespace and rewrites its
 * manifest once. The access timestamp is an optimistic concurrency token: a
 * payload refreshed between maintenance slices is left untouched and can be
 * reconsidered by a later pass.
 */
export function removeManagedLocalStorageNamespaceEntriesIfUnchanged(
  storagePrefix: string,
  candidates: ManagedLocalStorageNamespaceRemovalCandidate[],
  candidateIndex: number,
  shouldYield: () => boolean,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): ManagedLocalStorageNamespaceRemovalResult {
  const manifestKey = getManagedLocalStorageManifestKeyForPrefix(storagePrefix);
  const manifest = readParsedManifest(manifestKey, io);
  if (manifest === null) {
    return {
      processedCount: candidates.length - candidateIndex,
      removedEntryKeys: [],
      staleEntryKeys: candidates
        .slice(candidateIndex)
        .map((candidate) => candidate.entryKey),
    };
  }

  const nextEntries = new Map(manifest.entries);
  const removedEntryKeys: string[] = [];
  const staleEntryKeys: string[] = [];
  let processedCount = 0;

  for (let index = candidateIndex; index < candidates.length; index++) {
    if (processedCount > 0 && shouldYield()) break;

    processedCount++;
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    const currentEntry = nextEntries.get(candidate.entryKey);
    if (
      currentEntry?.lastAccessAt !== candidate.lastAccessAt ||
      isManagedLocalStorageEntryOfflineProtected(currentEntry.meta) !==
        candidate.offlineProtected
    ) {
      staleEntryKeys.push(candidate.entryKey);
      continue;
    }

    io.removeItem(`${storagePrefix}${candidate.entryKey}`);
    nextEntries.delete(candidate.entryKey);
    removedEntryKeys.push(candidate.entryKey);
  }

  if (removedEntryKeys.length > 0) {
    writeManifest(manifestKey, { entries: nextEntries }, io);
  }

  return { processedCount, removedEntryKeys, staleEntryKeys };
}

export function removeManagedLocalStorageSinglePayload(
  payloadKey: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): boolean {
  const current = readSingleManifestEntryByPayload(payloadKey, io);
  if (!current) return false;

  removeManifestEntry(current.manifestKey, current.entry.entryKey, io);
  return true;
}

export function clearManagedLocalStorageManifest(
  manifestKey: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): void {
  const manifestLocation = parseManagedLocalStorageManifestKey(manifestKey);
  const manifest = readParsedManifest(manifestKey, io);

  if (manifestLocation && manifest) {
    for (const entry of manifest.entries.values()) {
      const payloadKey = getPayloadKeyForManifestEntry(
        manifestLocation,
        entry.entryKey,
      );
      if (payloadKey !== null) {
        io.removeItem(payloadKey);
      }
    }
  }

  removeMetadataJson(manifestKey, io);
  maintenanceCallbacks.delete(manifestKey);
}

function manifestBelongsToSession(
  manifestKey: string,
  sessionKey: string,
): boolean {
  const sessionPrefix = `${sessionKey}.`;

  return (
    manifestKey.startsWith(`${SINGLE_MANIFEST_KEY_PREFIX}${sessionPrefix}`) ||
    manifestKey.startsWith(`${NAMESPACE_MANIFEST_KEY_PREFIX}${sessionPrefix}`)
  );
}

/**
 * Returns the store owning a manifest key, as its `tsdf.<sessionKey>.<storeId>`
 * storage key and store id. Store ids never contain `.`, so both are read from
 * the end of the key, which keeps session keys containing `.` intact. Offline
 * runtime manifests (session status) have no owning store.
 */
export function parseManagedLocalStorageManifestOwner(
  manifestKey: string,
): { storageKey: string; storeName: string } | null {
  const location = parseManagedLocalStorageManifestKey(manifestKey);
  if (location === null) return null;

  let storageKey = location.kind === 'single' ? location.payloadKey : null;
  if (location.kind === 'namespace') {
    const namespaceRoot = location.storagePrefix.endsWith('.')
      ? location.storagePrefix.slice(0, -1)
      : location.storagePrefix;
    storageKey = namespaceRoot.slice(0, namespaceRoot.lastIndexOf('.'));
  }
  if (storageKey === null || isOfflineRelatedPayloadKey(storageKey)) {
    return null;
  }

  const storeNameStart = storageKey.lastIndexOf('.') + 1;
  // `tsdf.` plus the session key (which may be empty) and a `.` must come
  // before the store id
  if (storeNameStart <= 'tsdf.'.length) return null;

  return { storageKey, storeName: storageKey.slice(storeNameStart) };
}

function getSessionKeyFromStorageIdentity(identity: string): string | null {
  if (!identity.startsWith('tsdf.')) return null;

  const withoutPrefix = identity.slice('tsdf.'.length);
  const lastDotIndex = withoutPrefix.lastIndexOf('.');
  if (lastDotIndex <= 0) return null;

  return withoutPrefix.slice(0, lastDotIndex);
}

function getSessionKeyForManifestLocation(
  manifestLocation: ManagedLocalStorageManifestLocation,
): string | null {
  if (manifestLocation.kind === 'single') {
    return getSessionKeyFromStorageIdentity(manifestLocation.payloadKey);
  }

  const trimmedPrefix = manifestLocation.storagePrefix.endsWith('.')
    ? manifestLocation.storagePrefix.slice(0, -1)
    : manifestLocation.storagePrefix;
  const namespaceRootEnd = trimmedPrefix.lastIndexOf('.');
  if (namespaceRootEnd === -1) return null;

  return getSessionKeyFromStorageIdentity(
    trimmedPrefix.slice(0, namespaceRootEnd),
  );
}

function isSessionOfflineDuringManagedCleanup(
  sessionKey: string,
  io: ManagedLocalStorageIo,
): boolean {
  const statusEntry = parseCompactLocalStorageEntry(
    io.getItem(getOfflineSessionStatusStorageKey(sessionKey)),
  );
  const rawStatus: unknown = statusEntry?.value;
  const status =
    isObject(rawStatus) && isObject(rawStatus.d)
      ? rawStatus.d
      : (rawStatus ?? null);

  return isOfflineModeStatusValue(status);
}

function readOfflineStatus(
  sessionKey: string,
  io: ManagedLocalStorageIo,
): boolean {
  return isSessionOfflineDuringManagedCleanup(sessionKey, io);
}

export function clearManagedLocalStorageSession(
  sessionKey: string,
  io: ManagedLocalStorageIo = directManagedLocalStorageIo,
): void {
  const payloadPrefix = `tsdf.${sessionKey}.`;

  for (const key of io.listKeys()) {
    if (key.startsWith(payloadPrefix)) {
      io.removeItem(key);
      continue;
    }

    if (manifestBelongsToSession(key, sessionKey)) {
      removeMetadataJson(key, io);
      maintenanceCallbacks.delete(key);
    }
  }
}

export function registerManagedLocalStorageMaintenanceCallback(
  manifestKey: string,
  callback: ManagedLocalStorageMaintenanceCallback,
): void {
  maintenanceCallbacks.set(manifestKey, callback);
}

export function unregisterManagedLocalStorageMaintenanceCallback(
  manifestKey: string,
): void {
  maintenanceCallbacks.delete(manifestKey);
}

type ManagedLocalStorageGlobalMaintenance = { lastCleanupAt: number | null };

function readGlobalMaintenanceState(
  io: ManagedLocalStorageIo,
): ManagedLocalStorageGlobalMaintenance {
  const parsedState = readParsedMetadataJson(
    GLOBAL_MAINTENANCE_KEY,
    managedLocalStorageGlobalMaintenanceSchema,
    io,
  );

  if (parsedState === null) {
    return { lastCleanupAt: null };
  }

  return { lastCleanupAt: parsedState.lca };
}

function writeGlobalMaintenanceState(
  state: ManagedLocalStorageGlobalMaintenance,
  io: ManagedLocalStorageIo,
): void {
  writeMetadataJson(GLOBAL_MAINTENANCE_KEY, { lca: state.lastCleanupAt }, io);
}

function isMaintenanceDue(
  state: ManagedLocalStorageGlobalMaintenance,
): boolean {
  if (state.lastCleanupAt === null) return true;

  return (
    Date.now() - state.lastCleanupAt >=
    managedLocalStorageRuntimeConfig.cleanupIntervalMs
  );
}

const MANIFEST_NAMESPACE_ENTRY_PREFIXES = [
  COLLECTION_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_ITEM_STORAGE_ENTRY_PREFIX,
  LIST_QUERY_QUERY_STORAGE_ENTRY_PREFIX,
  OFFLINE_QUEUE_STORAGE_ENTRY_PREFIX,
  OFFLINE_CONFLICT_STORAGE_ENTRY_PREFIX,
  OFFLINE_ENTITY_STORAGE_ENTRY_PREFIX,
];

function isManifestBackedPayloadCurrentlyOwned(
  payloadKey: string,
  io: ManagedLocalStorageIo,
): boolean {
  for (const entryPrefix of MANIFEST_NAMESPACE_ENTRY_PREFIXES) {
    const namespaceMarker = `.${entryPrefix}.`;
    let markerIndex = payloadKey.indexOf(namespaceMarker);

    while (markerIndex !== -1) {
      const storagePrefix = payloadKey.slice(
        0,
        markerIndex + namespaceMarker.length,
      );
      const entryKey = payloadKey.slice(storagePrefix.length);
      const manifestKey =
        getManagedLocalStorageManifestKeyForPrefix(storagePrefix);
      const manifest = readParsedManifest(manifestKey, io);
      if (manifest?.entries.has(entryKey) === true) return true;

      markerIndex = payloadKey.indexOf(namespaceMarker, markerIndex + 1);
    }
  }

  const singleManifestKey =
    getManagedLocalStorageManifestKeyForSingle(payloadKey);
  const singleManifest = readParsedManifest(singleManifestKey, io);
  return singleManifest?.entries.has(undefined) === true;
}

function shouldRunGenericCleanupForManifestLocation(
  location: ManagedLocalStorageManifestLocation,
): boolean {
  if (location.kind === 'single') {
    return !isOfflinePayloadKey(location.payloadKey);
  }

  return !isOfflineNamespaceStoragePrefix(location.storagePrefix);
}

type RunManagedLocalStorageLocked = <T>(
  callback: (io: ManagedLocalStorageIo) => T | Promise<T>,
) => Promise<T>;

async function runGlobalTsdfLocalStorageCleanup(
  runLocked: RunManagedLocalStorageLocked,
  context: IdleCleanupContext,
): Promise<{ manifestKeys: string[] } | null> {
  // Classify keys first, but defer manifest parsing to the generic cleanup
  // traversal below. Validation, expiration, and the ownership snapshot then
  // share one authoritative read for each manifest lock slice.
  const allKeys = await runLocked((io) => io.listKeys());
  const tsdfKeys = allKeys.filter((key) => key.startsWith('tsdf.'));
  const knownKeys = new Set(allKeys);
  const manifestOwnedPayloadKeys = new Set<string>();
  const removedPayloadKeys = new Set<string>();
  const manifestBackedPayloadKeys: string[] = [];
  const manifestTargets: Array<{ cleanEntries: boolean; manifestKey: string }> =
    [];
  const manifestOwnershipSnapshots: Array<{
    entryKeys: Array<string | undefined>;
    location: ManagedLocalStorageManifestLocation;
  }> = [];
  let keyIndex = 0;

  while (keyIndex < tsdfKeys.length) {
    if (!(await context.yieldIfNeeded())) return null;

    await runLocked((io) => {
      let processedCount = 0;

      while (keyIndex < tsdfKeys.length) {
        if (processedCount > 0 && context.shouldYield()) break;

        const key = tsdfKeys[keyIndex];
        keyIndex++;
        processedCount++;
        if (key === undefined) continue;

        const classification = classifyTsdfLocalStorageKey(key);
        if (classification === null) continue;

        switch (classification.kind) {
          case 'global-maintenance': {
            if (
              readParsedMetadataJson(
                key,
                managedLocalStorageGlobalMaintenanceSchema,
                io,
              ) === null
            ) {
              removeMetadataJson(key, io);
            }
            break;
          }
          case 'async-global-maintenance': {
            if (
              readParsedMetadataJson(
                key,
                managedLocalStorageGlobalMaintenanceSchema,
                io,
              ) === null
            ) {
              removeMetadataJson(key, io);
            }
            break;
          }
          case 'removed-stores-cleanup': {
            if (
              readParsedMetadataJson(key, removedStoresCleanupSchema, io) ===
              null
            ) {
              removeMetadataJson(key, io);
            }
            break;
          }
          case 'manifest': {
            manifestTargets.push({
              cleanEntries: shouldRunGenericCleanupForManifestLocation(
                classification.manifestLocation,
              ),
              manifestKey: key,
            });
            break;
          }
          case 'compact-list-query': {
            if (readCompactListQueryEntry(key, io) === null) {
              io.removeItem(key);
            }
            break;
          }
          case 'manifest-backed-payload': {
            manifestBackedPayloadKeys.push(key);
            break;
          }
          case 'unknown-tsdf': {
            io.removeItem(key);
            break;
          }
        }
      }
    });
  }

  const manifestKeys: string[] = [];
  for (const { cleanEntries, manifestKey } of manifestTargets) {
    const completed = await runGenericCleanupForManifest(
      manifestKey,
      knownKeys,
      runLocked,
      context,
      cleanEntries,
      removedPayloadKeys,
      (location, entryKeys) => {
        manifestOwnershipSnapshots.push({ entryKeys, location });
        if (cleanEntries) manifestKeys.push(manifestKey);
      },
    );
    if (!completed) return null;
  }

  for (const snapshot of manifestOwnershipSnapshots) {
    for (const [entryIndex, entryKey] of snapshot.entryKeys.entries()) {
      if (
        entryIndex % MANAGED_LOCAL_STORAGE_MAINTENANCE_CHUNK_SIZE === 0 &&
        !(await context.yieldIfNeeded())
      ) {
        return null;
      }

      const payloadKey = getPayloadKeyForManifestEntry(
        snapshot.location,
        entryKey,
      );
      if (payloadKey !== null) {
        manifestOwnedPayloadKeys.add(payloadKey);
      }
    }
  }

  let orphanIndex = 0;
  while (orphanIndex < manifestBackedPayloadKeys.length) {
    if (!(await context.yieldIfNeeded())) return null;

    await runLocked((io) => {
      let processedCount = 0;

      while (orphanIndex < manifestBackedPayloadKeys.length) {
        if (processedCount > 0 && context.shouldYield()) break;

        const payloadKey = manifestBackedPayloadKeys[orphanIndex];
        orphanIndex++;
        processedCount++;
        if (payloadKey === undefined) continue;
        if (manifestOwnedPayloadKeys.has(payloadKey)) continue;
        if (removedPayloadKeys.has(payloadKey)) continue;

        // Recheck ownership under the slice lock. A payload and its manifest
        // may have been written after the initial key snapshot.
        if (!isManifestBackedPayloadCurrentlyOwned(payloadKey, io)) {
          io.removeItem(payloadKey);
        }
      }
    });
  }

  return { manifestKeys };
}

/**
 * Offline-owned payload keys, excluding the session status entry (which is
 * cleaned up like regular data so stale sessions do not pin it forever).
 */
function isOfflinePayloadKey(payloadKey: string): boolean {
  return (
    payloadKey.includes(OFFLINE_ROOT_KEY_INFIX) &&
    !payloadKey.endsWith(OFFLINE_SESSION_STATUS_KEY_SUFFIX)
  );
}

async function runGenericCleanupForManifest(
  manifestKey: string,
  knownKeys: Set<string> | null,
  runLocked: RunManagedLocalStorageLocked,
  context: IdleCleanupContext,
  cleanEntries = true,
  removedPayloadKeys?: Set<string>,
  onManifestCleaned?: (
    location: ManagedLocalStorageManifestLocation,
    entryKeys: Array<string | undefined>,
  ) => void,
): Promise<boolean> {
  const manifestLocation = parseManagedLocalStorageManifestKey(manifestKey);
  if (!manifestLocation) {
    await runLocked((io) => removeMetadataJson(manifestKey, io));
    return true;
  }

  const sessionKey = getSessionKeyForManifestLocation(manifestLocation);
  const manifestUsesOfflineStorageRoot =
    isOfflineOwnedManifestLocation(manifestLocation);
  let entryKeys: Array<string | undefined> = [];
  let manifestInitialized = false;
  let entryIndex = 0;

  do {
    if (!(await context.yieldIfNeeded())) return false;

    await runLocked((io) => {
      const manifest = readParsedManifest(manifestKey, io);
      if (manifest === null) {
        if (io.getItem(manifestKey) !== null) {
          removeMetadataJson(manifestKey, io);
        }
        manifestInitialized = true;
        entryIndex = entryKeys.length;
        return;
      }
      if (!manifestInitialized) {
        entryKeys = [...manifest.entries.keys()];
        manifestInitialized = true;
      }
      if (!cleanEntries) {
        entryIndex = entryKeys.length;
        onManifestCleaned?.(manifestLocation, entryKeys);
        return;
      }

      const nextEntries = new Map(manifest.entries);
      let skipExpiration: boolean | undefined;
      let manifestChanged = false;
      let processedCount = 0;

      while (entryIndex < entryKeys.length) {
        if (processedCount > 0 && context.shouldYield()) break;

        const entryKey = entryKeys[entryIndex];
        entryIndex++;
        processedCount++;
        const entry = nextEntries.get(entryKey);
        if (entry === undefined) continue;

        const payloadKey = getPayloadKeyForManifestEntry(
          manifestLocation,
          entry.entryKey,
        );
        if (payloadKey === null) {
          nextEntries.delete(entryKey);
          manifestChanged = true;
          continue;
        }

        const payloadMissing =
          knownKeys !== null &&
          !knownKeys.has(payloadKey) &&
          io.getItem(payloadKey) === null;
        const expirationCandidate =
          !payloadMissing &&
          !isOfflinePayloadKey(payloadKey) &&
          !isManagedLocalStorageEntryOfflineProtected(entry.meta) &&
          Date.now() - entry.lastAccessAt >
            managedLocalStorageRuntimeConfig.maxAgeMs;
        const expired =
          expirationCandidate &&
          !(skipExpiration ??=
            knownKeys !== null &&
            sessionKey !== null &&
            !manifestUsesOfflineStorageRoot &&
            readOfflineStatus(sessionKey, io));
        if (!payloadMissing && !expired) continue;

        if (expired) {
          io.removeItem(payloadKey);
          removedPayloadKeys?.add(payloadKey);
        }
        nextEntries.delete(entryKey);
        manifestChanged = true;
      }

      if (manifestChanged) {
        writeManifest(manifestKey, { entries: nextEntries }, io);
      }
      if (entryIndex >= entryKeys.length) {
        onManifestCleaned?.(manifestLocation, [...nextEntries.keys()]);
      }
    });
  } while (entryIndex < entryKeys.length);

  return true;
}

export async function runManagedLocalStorageMaintenance({
  context,
  forceManifestKeys = [],
  runLocked,
}: {
  context: IdleCleanupContext;
  forceManifestKeys?: Iterable<string>;
  runLocked: RunManagedLocalStorageLocked;
}): Promise<void> {
  const forcedManifestKeys = new Set(forceManifestKeys);
  const runGlobalSweep = forcedManifestKeys.size === 0;
  if (runGlobalSweep) {
    const maintenanceDue = await runLocked((io) =>
      isMaintenanceDue(readGlobalMaintenanceState(io)),
    );
    if (!maintenanceDue) return;
  }

  const globalCleanupResult = runGlobalSweep
    ? await runGlobalTsdfLocalStorageCleanup(runLocked, context)
    : null;
  if (runGlobalSweep && globalCleanupResult === null) return;

  const manifestKeys = runGlobalSweep
    ? (globalCleanupResult?.manifestKeys ?? [])
    : [...forcedManifestKeys];
  const invokedCallbacks = new Set<ManagedLocalStorageMaintenanceCallback>();

  for (const manifestKey of manifestKeys) {
    if (!runGlobalSweep) {
      const completed = await runGenericCleanupForManifest(
        manifestKey,
        null,
        runLocked,
        context,
      );
      if (!completed) return;
    }

    const callback = maintenanceCallbacks.get(manifestKey);
    if (!callback || invokedCallbacks.has(callback)) continue;

    invokedCallbacks.add(callback);
    await callback(context);
    if (context.isCanceled()) return;
  }

  if (runGlobalSweep) {
    for (const callback of maintenanceCallbacks.values()) {
      if (invokedCallbacks.has(callback)) continue;

      invokedCallbacks.add(callback);
      await callback(context);
      if (context.isCanceled()) return;
    }

    await runLocked((io) => {
      writeGlobalMaintenanceState({ lastCleanupAt: Date.now() }, io);
    });
  }
}

export function resetManagedLocalStorageState(): void {
  maintenanceCallbacks.clear();
  parsedManifestCache.clear();
  managedLocalStorageQuotaWritesDisabled = false;
  managedLocalStorageQuotaRecoveryActive = false;
  pendingQuotaWritesDisabledError = null;
  inFlightMutationWrittenKeys.clear();
  inFlightMutationDepth = 0;
  managedLocalStorageRuntimeConfig = {
    ...defaultManagedLocalStorageRuntimeConfig,
  };
}
