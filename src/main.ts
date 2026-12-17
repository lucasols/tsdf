/* fast-lint-disable no-reexport -- this is needed for the lib */
// Store creation functions
export { createCollectionStore } from './collectionStore/collectionStore';
export { createDocumentStore } from './documentStore';
export { createListQueryStore } from './listQueryStore/listQueryStore';

export {
  fetchTypePriority,
  mutationSkipped,
  StoreFetchError,
  StoreMutationError,
} from './utils/storeShared';
export { GET_ALL } from './invalidationUtils';
export { IsOffScreenContext } from './isOffScreenContext';
export {
  createStoreManager,
  type CreateStoreManagerOptions,
  type DynamicRealtimeThrottleMs,
  type StoreManager,
  type StoreManagerUploadRef,
} from './storeManager';
export type { RemovedStore } from './persistentStorage/removedStoresCleanup';
export type {
  TSDFFocusDebugOperation,
  TSDFDebugLogArea,
  TSDFDebugLogger,
  TSDFDebugLogEntry,
  TSDFDebugLogLevel,
  TSDFLoggerOptions,
} from './debug';

// Document Store types
export * from './documentStore';

// Collection Store types
export * from './collectionStore/collectionStore';

// List Query Store types
export type {
  ListQueryStore,
  ListQueryStoreEvents,
  ListQueryStoreOptions,
} from './listQueryStore/listQueryStore';

export type {
  DerivedQueryContext,
  DerivedQueriesConfig,
  FetchListFnReturn,
  FetchListFnReturnItem,
  FieldsInput,
  FieldsOption,
  DerivedQuerySource,
  ItemLoadedFields,
  ListQueryAddItemToQueries,
  ListQueryUseMultipleItemsQuery,
  ListQueryUseMultipleListQueriesQuery,
  OffsetPaginationConfig,
  OnListQueryInvalidate,
  OnListQueryItemInvalidate,
  OptimisticListUpdate,
  PartialResourcesConfig,
  QueryFetchPayload,
  QueryStatus,
  TSDFItemQuery,
  TSFDListQuery,
  TSFDListQueryState,
  TSFDUseListItemReturn,
  TSFDUseListQueryReturn,
  TSFDUsePendingOfflineItemsReturn,
} from './listQueryStore/types';

// Shared types
export type {
  MaybeTSDFResult,
  MutationSkipped,
  PayloadDebounce,
  RequireFreshData,
  StoreError,
  StoreMutationErrorOptions,
  TSDFStatus,
  ValidPayload,
  ValidStoreState,
} from './utils/storeShared';

// Mutation types
export type {
  BlockWindowCloseHandler,
  MutationDebounce,
  MutationDebounceKey,
} from './utils/performMutation';

// Persistent Storage types
export type {
  AsyncStorageAdapter,
  AsyncStorageDiscoveredScope,
  AsyncStorageDriver,
  AsyncStorageDriverSetEntry,
  AsyncStorageMetadataOrder,
  AsyncStorageNamespaceCommitArgs,
  AsyncStorageNamespaceCommitTouch,
  AsyncStorageNamespaceCommitUpsert,
  AsyncStorageNamespaceGetResult,
  AsyncStorageNamespaceHandle,
  AsyncStorageNamespaceKind,
  AsyncStorageNamespaceScope,
  AsyncStorageReadOptions,
  PersistentStorageSchema,
  PersistentStorageDataSchema,
  ConvertedPersistentStorageDataSchema,
  PersistentStorageBaseConfig,
  PersistentStoragePreloadResult,
  PersistentStorageStoreInfo,
  DocumentPersistentStorageConfig,
  CollectionPersistentStorageConfig,
  ListQueryPersistentStorageConfig,
  StorageAdapter,
} from './persistentStorage/types';

export type {
  OfflineDirectMutationContext,
  OfflineDirectMutationUploadsContext,
  OfflineMutationUploadsInput,
  OfflineOperationUploadsContext,
  OfflineSessionUploadsConfig,
  OfflineStoredUploadRecord,
  OfflineUpload,
  OfflineUploadAdapter,
  OfflineUploadDependency,
  OfflineUploadFile,
  OfflineUploadProgress,
  OfflineUploadRefSchema,
  OfflineUploadSource,
  OfflineUploadState,
  OfflineUploadTransportContext,
  ReplaceOfflineUploadArgs,
  SaveOfflineUploadArgs,
} from './persistentStorage/offlineUploadTypes';

export type {
  OfflineAccumulationConfig,
  OfflineAccumulationMergeContext,
  CollectionOfflineOperationDefinition,
  CollectionOfflineEntityRef,
  DefineCollectionOfflineOperations,
  DefineOfflineOperation,
  DefineDocumentOfflineOperations,
  DefineListQueryOfflineOperations,
  DocumentOfflineOperationDefinition,
  OfflineConflictResolutionAction,
  OfflineEntityMutationKind,
  OfflineFailureClassification,
  OfflineAppFailureContext,
  OfflineFailureContext,
  OfflineFailurePhase,
  OfflineStoreFailureContext,
  ReportOfflineFailureOptions,
  GlobalOfflineEntity,
  GlobalOfflineStatus,
  ItemOfflineState,
  OfflineHealthCheckConfig,
  OfflineHealthCheckContext,
  OfflineHealthCheckResult,
  OfflineMutationInput,
  OfflineOperationKind,
  OfflineRuntimeConfig,
  OfflineRuntimeConfigUpdate,
  OfflineMutationQueueingConfig,
  OfflineMutationQueueingCause,
  OfflineMutationQueueingPolicy,
  OfflineSession,
  OfflineSessionConfig,
  OfflineReplayRetryConfig,
  OfflineResolutionAction,
  OfflineResolutionActionError,
  OfflineResolutionActionErrorCode,
  OfflineResolutionActionForOperation,
  OfflineResolutionGenericAction,
  OfflineResolutionConflictParseErrorCode,
  OfflineResolutionConflictParseError,
  OfflineResolutionRecordForStore,
  OfflineResolutionRecordForOperation,
  OfflineSupersedeConfig,
  OfflineExternalEntityRef,
  ListQueryOfflineEntityRef,
  ListQueryOfflineOperationDefinition,
  OfflineResolutionRecord,
  OfflineRetryExhaustedResolutionAction,
  OfflineMutationDescriptor,
  OfflineQueueEntry,
  OperationConflict,
  OperationResult,
  ParsedOfflineResolutionConflictResultForOperation,
  OfflineSyncState,
  OfflineTempEntitiesConfig,
  OfflineTempEntitiesReconciliation,
  OfflineTempEntityConfig,
  OfflineTempEntityPendingEntry,
} from './persistentStorage/offline/types';

export { defaultOfflineRuntimeConfig } from './persistentStorage/offline/types';

export type { OfflineMutationResult } from './persistentStorage/offline/mutationRuntime';

export { isOfflineStoreError } from './persistentStorage/offline/offlineStoreError.typeGuards';
export type { OfflineStoreError } from './persistentStorage/offline/fetchRuntime';

export {
  getGlobalOfflineEntities,
  getGlobalOfflineResolutions,
  getGlobalOfflineStatus,
  useGlobalOfflineEntities,
  useGlobalOfflineResolutions,
  useGlobalOfflineStatus,
} from './persistentStorage/offline/sessionCoordinator';

// Persistent Storage utilities
export {
  clearSessionStorage,
  clearAllSessionStorage,
  resetPersistentStorage,
} from './persistentStorage/persistentStorageManager';

export { localPersistentStorage } from './persistentStorage/storageAdapter';
export { opfsOfflineUploadAdapter } from './persistentStorage/opfsOfflineUploadAdapter';
