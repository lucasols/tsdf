import { fetchTypePriority } from './utils/storeShared';

export type FetchContext = {
  shouldAbort: () => boolean;
  getStartTime: () => number;
  signal: AbortSignal;
};

export type RequestSchedulerEvents =
  | 'scheduled-fetch-started'
  | 'rt-fetch-scheduled'
  | 'rt-fetch-cancelled'
  | 'scheduled-rt-fetch-started'
  | 'medium-priority-scheduled'
  | 'medium-priority-fetch-started'
  | 'medium-priority-cancelled'
  | 'batch-size-triggered';

export type RequestSchedulerEventData = {
  /** Delay in ms for scheduled events (medium-priority-scheduled, rt-fetch-scheduled) */
  delayMs?: number;
};

export type ScheduleFetchResults =
  | 'skipped'
  | 'started'
  | 'scheduled'
  | 'rt-scheduled'
  | 'triggered'
  | 'coalesced'
  | 'medium-scheduled'
  | 'added-to-batch'
  | 'batch-triggered';

type TimeoutId = ReturnType<typeof setTimeout>;

export type FetchType =
  | 'lowPriority'
  | 'mediumPriority'
  | 'highPriority'
  | 'realtimeUpdate';

/** Per-request pending state for batch coalescing */
type PendingRequest<T> = {
  payload: T;
  priority: FetchType;
  addedAt: number;
  awaitCallbacks: Array<(wasAborted: boolean) => void>;
  remoteStartCancelable: boolean;
};

/** Request with ID for batch fetching */
export type BatchRequest<T> = { requestId: string; payload: T };

type QueuedRequest<T> = {
  requestId: string;
  payload: T;
  priority: FetchType;
  addedAt: number;
  remoteStartCancelable: boolean;
};

/** Primary scheduler phase - exactly one is active at a time */
type SchedulerPhase<T> =
  | { type: 'idle' }
  | {
      type: 'coalescing';
      timeoutId: TimeoutId;
      pendingRequests: Map<string, PendingRequest<T>>;
    }
  | {
      type: 'fetching';
      fetchId: number;
      startTime: number;
      /** Requests being fetched with their await callbacks */
      fetchingRequests: Map<string, PendingRequest<T>>;
      /** Realtime updates received during the fetch, keyed by requestId, to
       * be rescheduled after it completes */
      rtuAfterFetch: Map<string, QueuedRequest<T>>;
    };

type PendingRequestMatcher<T> = (request: {
  requestId: string;
  payload: T;
  priority: FetchType;
  addedAt: number;
}) => boolean;

function matchesShouldCancel<T>(
  shouldCancel: PendingRequestMatcher<T> | undefined,
  requestId: string,
  request: { payload: T; priority: FetchType; addedAt: number },
): boolean {
  if (!shouldCancel) return true;
  return shouldCancel({
    requestId,
    payload: request.payload,
    priority: request.priority,
    addedAt: request.addedAt,
  });
}

type DelayedRequest<T> = QueuedRequest<T> & { timeoutId: TimeoutId };

/** Absolute fire time is kept so the delay can be re-evaluated when the
 * dynamic throttle changes (e.g. window regains focus) */
type RtuDelayedRequest<T> = DelayedRequest<T> & { fireAt: number };

/** Pending states that can coexist with any phase */
type PendingStates<T> = {
  /** Requests scheduled for after current fetch completes */
  scheduledRequests: Map<string, PendingRequest<T>>;
  /** Delayed realtime update requests keyed by requestId — per request for
   * the same reason as mediumPriorityDelayed */
  rtuDelayed: Map<string, RtuDelayedRequest<T>>;
  /** Delayed medium priority requests keyed by requestId. Schedulers can be
   * shared by multiple requests (batch schedulers), so each request needs its
   * own delayed slot — otherwise concurrent invalidations would drop all but
   * the last one. */
  mediumPriorityDelayed: Map<string, DelayedRequest<T>>;
  /** Request IDs with active mutations (value = count of active mutations) */
  mutationsInProgress: Map<string, number>;
};

/** Timing data for throttling decisions */
type TimingState = {
  lastFetchStartTime: number;
  lastFetchDuration: number;
  /** Per-request timing for low priority throttling */
  lastFetchStartTimePerRequest: Map<string, number>;
};

/** Abort tracking state */
type AbortState = {
  lastFetchId: number;
  abortBoundary: number;
  controller: AbortController | null;
};

/** Complete scheduler state */
type SchedulerState<T> = {
  phase: SchedulerPhase<T>;
  pending: PendingStates<T>;
  timing: TimingState;
  abort: AbortState;
  lastFetchWasAborted: boolean;
  /** Per-request abort tracking */
  lastAbortedRequests: Set<string>;
};

type RequestSchedulerOptions<T> = {
  /** Fetch function receives array of requests (even for single request) */
  fetchFn: (
    requests: BatchRequest<T>[],
    fetchContext: FetchContext,
  ) => Promise<Map<string, boolean>>;
  on?: (
    event: RequestSchedulerEvents,
    data?: RequestSchedulerEventData,
  ) => void;
  lowPriorityThrottleMs: number;
  getCoalescingWindowMs: () => number;
  dynamicRealtimeThrottleMs?: (lastFetchDuration: number) => number;
  mediumPriorityDelayMs?: number;
  /** Max batch size - triggers immediate fetch when reached */
  maxBatchSize?: number;
  /** Initial last fetch start time for throttling (e.g., from a query that already loaded this item) */
  initialLastFetchStartTime?: number;
  /** Coalesce payloads when the same requestId is scheduled multiple times.
   * Called with (existing, incoming) and should return the merged payload. */
  coalescePayload?: (existing: T, incoming: T) => T;
  /** for validation of realtimeUpdate fetch type */
  usesRealTimeUpdates: boolean;
};

export type ScheduleFetchOptions = { mediumPriorityDelayMs?: number };

let autoIncrementId = 0;
export function getAutoIncrementId(): number {
  return ++autoIncrementId;
}

function getHigherPriorityFetchType(
  current: FetchType,
  incoming: FetchType,
): FetchType {
  return fetchTypePriority[current] >= fetchTypePriority[incoming]
    ? current
    : incoming;
}

export class RequestScheduler<T> {
  readonly #fetchFn: (
    requests: BatchRequest<T>[],
    fetchContext: FetchContext,
  ) => Promise<Map<string, boolean>>;
  readonly #onEvent:
    | ((
        event: RequestSchedulerEvents,
        data?: RequestSchedulerEventData,
      ) => void)
    | undefined;
  readonly #lowPriorityThrottleMs: number;
  readonly #getCoalescingWindowMs: () => number;
  readonly #dynamicRealtimeThrottleMs:
    | ((lastFetchDuration: number) => number)
    | undefined;
  readonly #mediumPriorityDelayMs: number | undefined;
  readonly #maxBatchSize: number | undefined;
  readonly #coalescePayload: ((existing: T, incoming: T) => T) | undefined;
  readonly #usesRealTimeUpdates: boolean;

  #state: SchedulerState<T>;

  constructor(options: RequestSchedulerOptions<T>) {
    this.#fetchFn = options.fetchFn;
    this.#onEvent = options.on;
    this.#lowPriorityThrottleMs = options.lowPriorityThrottleMs;
    this.#getCoalescingWindowMs = options.getCoalescingWindowMs;
    this.#dynamicRealtimeThrottleMs = options.dynamicRealtimeThrottleMs;
    this.#mediumPriorityDelayMs = options.mediumPriorityDelayMs;
    this.#maxBatchSize = options.maxBatchSize;
    this.#coalescePayload = options.coalescePayload;
    this.#usesRealTimeUpdates = options.usesRealTimeUpdates;

    this.#state = this.#createInitialState();

    if (options.initialLastFetchStartTime !== undefined) {
      this.#state.timing.lastFetchStartTime = options.initialLastFetchStartTime;
    }
  }

  #createInitialState(): SchedulerState<T> {
    return {
      phase: { type: 'idle' },
      pending: {
        scheduledRequests: new Map(),
        rtuDelayed: new Map(),
        mediumPriorityDelayed: new Map(),
        mutationsInProgress: new Map(),
      },
      timing: {
        lastFetchStartTime: 0,
        lastFetchDuration: 0,
        lastFetchStartTimePerRequest: new Map(),
      },
      abort: { lastFetchId: 0, abortBoundary: 0, controller: null },
      lastFetchWasAborted: false,
      lastAbortedRequests: new Set(),
    };
  }

  get hasPendingFetch(): boolean {
    const { phase, pending } = this.#state;
    return (
      phase.type !== 'idle' ||
      pending.scheduledRequests.size > 0 ||
      pending.rtuDelayed.size > 0 ||
      pending.mediumPriorityDelayed.size > 0
    );
  }

  /** Whether the request has a fetch in flight, queued or delayed */
  hasPendingRequest(requestId: string): boolean {
    const { phase, pending } = this.#state;
    return (
      pending.scheduledRequests.has(requestId) ||
      pending.rtuDelayed.has(requestId) ||
      pending.mediumPriorityDelayed.has(requestId) ||
      (phase.type === 'coalescing' && phase.pendingRequests.has(requestId)) ||
      (phase.type === 'fetching' &&
        (phase.fetchingRequests.has(requestId) ||
          phase.rtuAfterFetch.has(requestId)))
    );
  }

  get fetchIsInProgress(): boolean {
    return this.#state.phase.type === 'fetching';
  }

  get mutationIsInProgress(): boolean {
    for (const count of this.#state.pending.mutationsInProgress.values()) {
      if (count > 0) return true;
    }
    return false;
  }

  isMutationInProgress(requestId: string): boolean {
    const count = this.#state.pending.mutationsInProgress.get(requestId);
    return count !== undefined && count > 0;
  }

  setLastFetchDuration(duration: number): void {
    this.#state.timing.lastFetchDuration = duration;
  }

  setLastFetchStartTime(startTime: number): void {
    this.#state.timing.lastFetchStartTime = startTime;
  }

  setLastFetchStartTimeForRequest(requestId: string, startTime: number): void {
    const currentStartTime =
      this.#state.timing.lastFetchStartTimePerRequest.get(requestId);

    if (currentStartTime === undefined || startTime > currentStartTime) {
      this.#state.timing.lastFetchStartTimePerRequest.set(requestId, startTime);
    }

    if (startTime > this.#state.timing.lastFetchStartTime) {
      this.#state.timing.lastFetchStartTime = startTime;
    }
  }

  /** When the last fetch that included the request started, if there was one. */
  getLastFetchStartTimeForRequest(requestId: string): number | undefined {
    return this.#state.timing.lastFetchStartTimePerRequest.get(requestId);
  }

  syncExternalFetchStart(requestIds: string[], startedAt: number): void {
    for (const requestId of requestIds) {
      // The mutation lock ignores the sibling fetch's confirmed snapshot, so
      // its start must not supersede the requests queued until the lock ends
      if (this.#state.pending.mutationsInProgress.has(requestId)) continue;

      this.setLastFetchStartTimeForRequest(requestId, startedAt);
    }
  }

  syncExternalFetchSuccess(
    requestIds: string[],
    startedAt: number,
    duration: number,
  ): void {
    const previousStartTime = this.#state.timing.lastFetchStartTime;
    this.syncExternalFetchStart(requestIds, startedAt);

    if (startedAt > previousStartTime) {
      this.#state.timing.lastFetchStartTime = startedAt;
      this.#state.timing.lastFetchDuration = duration;
      return;
    }

    if (startedAt === this.#state.timing.lastFetchStartTime) {
      this.#state.timing.lastFetchDuration = Math.max(
        this.#state.timing.lastFetchDuration,
        duration,
      );
    }
  }

  getFetchIsInProgress(): boolean {
    return this.#state.phase.type === 'fetching';
  }

  getCurrentBatchSize(): number {
    const { phase } = this.#state;
    if (phase.type === 'coalescing') {
      return phase.pendingRequests.size;
    }
    return 0;
  }

  scheduleFetch(
    requestId: string,
    fetchType: FetchType,
    payload: T,
    options?: ScheduleFetchOptions,
  ): ScheduleFetchResults {
    return this.#scheduleRequest(
      requestId,
      fetchType,
      payload,
      options,
      this.#hasKnownRequest(requestId),
    );
  }

  async awaitFetch(
    requestId: string,
    payload: T,
    options: { timeoutMs?: number } = {},
  ): Promise<boolean | 'timeout'> {
    const { timeoutMs = 30_000 } = options;

    this.#scheduleRequest(requestId, 'highPriority', payload, undefined, false);

    const fetchPromise = this.#waitForRequest(requestId);

    let timeoutId: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutId = setTimeout(() => resolve('timeout'), timeoutMs);
    });

    return Promise.race([fetchPromise, timeoutPromise]).then((result) => {
      clearTimeout(timeoutId);
      return result;
    });
  }

  async #waitForRequest(requestId: string): Promise<boolean> {
    const { phase, pending } = this.#state;

    const scheduledRequest = pending.scheduledRequests.get(requestId);
    if (scheduledRequest) {
      await new Promise<void>((resolve) => {
        scheduledRequest.awaitCallbacks.push(() => resolve());
      });
    }

    if (phase.type === 'coalescing') {
      const request = phase.pendingRequests.get(requestId);
      if (request) {
        await new Promise<void>((resolve) => {
          request.awaitCallbacks.push(() => resolve());
        });
      }
    }

    // A fetch already aborted by a mutation commits nothing, and its waiters
    // were moved to its retry, so there is nothing left to wait for on it
    if (
      this.#state.phase.type === 'fetching' &&
      this.#state.phase.fetchId > this.#state.abort.abortBoundary
    ) {
      const fetchingRequest = this.#state.phase.fetchingRequests.get(requestId);
      if (fetchingRequest) {
        await new Promise<void>((resolve) => {
          fetchingRequest.awaitCallbacks.push(() => resolve());
        });
      }
    }

    return this.#state.lastAbortedRequests.has(requestId);
  }

  startMutation(requestId: string): () => boolean {
    const { phase, pending, abort } = this.#state;

    const currentCount = pending.mutationsInProgress.get(requestId) ?? 0;
    pending.mutationsInProgress.set(requestId, currentCount + 1);

    if (phase.type === 'coalescing') {
      const request = phase.pendingRequests.get(requestId);
      if (request) {
        phase.pendingRequests.delete(requestId);
        this.#state.pending.scheduledRequests.set(requestId, request);
      }

      if (phase.pendingRequests.size === 0) {
        clearTimeout(phase.timeoutId);
        this.#state.phase = { type: 'idle' };
      }
    }

    // Only a fetch that includes the mutated request can commit stale data.
    // Batch schedulers share one fetch across requests, so a fetch of other
    // requests must keep running. A fetch already aborted by an earlier
    // mutation has all its requests queued for retry already.
    if (
      phase.type === 'fetching' &&
      phase.fetchId > abort.abortBoundary &&
      phase.fetchingRequests.has(requestId)
    ) {
      abort.abortBoundary = phase.fetchId;
      abort.controller?.abort();
      abort.controller = null;

      // The aborted fetch commits nothing for any of its requests, so all of
      // them are retried: the mutated ones when their mutation ends and the
      // others as soon as the aborted fetch settles. Retries can't be
      // cancelled by another tab's fetch start: their status already shows a
      // fetch, and that tab publishes nothing if its fetch fails
      const addedAt = Date.now();
      for (const [fetchingRequestId, request] of phase.fetchingRequests) {
        this.#state.lastAbortedRequests.add(fetchingRequestId);

        // A request queued during the aborted fetch is newer than the retried
        // one, so its payload takes precedence
        let retry = pending.scheduledRequests.get(fetchingRequestId);
        if (retry) {
          if (this.#coalescePayload) {
            retry.payload = this.#coalescePayload(
              request.payload,
              retry.payload,
            );
          }
          retry.priority = getHigherPriorityFetchType(
            retry.priority,
            request.priority,
          );
          retry.remoteStartCancelable = false;
        } else {
          retry = {
            payload: request.payload,
            priority: request.priority,
            addedAt,
            awaitCallbacks: [],
            remoteStartCancelable: false,
          };
          pending.scheduledRequests.set(fetchingRequestId, retry);
        }

        // Callers awaiting the aborted fetch resolve with the retry's result
        retry.awaitCallbacks.push(...request.awaitCallbacks);
        request.awaitCallbacks.length = 0;
      }
    }

    // Each mutation releases its lock once, even if its ender is called again,
    // so it never releases the lock of a concurrent mutation. A reset drops
    // the lock, so ending it afterwards must not release a newer one.
    const lockState = this.#state;
    let ended = false;
    return () => {
      if (ended || this.#state !== lockState) return false;
      ended = true;
      return this.#endMutation(requestId);
    };
  }

  /** `markWaitersAborted` resolves callers awaiting the discarded requests as
   * aborted, for store resets where the cleared state says nothing about the
   * resource. Without it they read the store's current state, e.g. not found
   * for a deleted item. */
  reset(markWaitersAborted = false): void {
    const { phase, pending, abort } = this.#state;

    if (phase.type === 'coalescing') {
      clearTimeout(phase.timeoutId);
    }
    for (const rtu of pending.rtuDelayed.values()) {
      clearTimeout(rtu.timeoutId);
    }
    for (const delayed of pending.mediumPriorityDelayed.values()) {
      clearTimeout(delayed.timeoutId);
    }

    if (abort.controller) {
      abort.controller.abort();
    }

    const discardedRequests = [...pending.scheduledRequests];
    if (phase.type === 'coalescing') {
      discardedRequests.push(...phase.pendingRequests);
    } else if (phase.type === 'fetching') {
      discardedRequests.push(...phase.fetchingRequests);
    }

    this.#state = this.#createInitialState();

    // Callers awaiting the discarded requests resolve now instead of waiting
    // for their timeout
    for (const [requestId, request] of discardedRequests) {
      if (markWaitersAborted) this.#state.lastAbortedRequests.add(requestId);
      this.#finalizePendingRequestCallbacks(request, true);
    }
  }

  /** Re-evaluates the pending delayed realtime update fetch against the
   * current dynamic throttle, rescheduling it sooner (or firing it right away
   * when the recomputed interval has already elapsed). Used when the window
   * regains focus so a refetch priced with the background throttle doesn't
   * keep the tab stale. Never extends the pending delay. */
  reevaluateDelayedRTU(): void {
    if (!this.#dynamicRealtimeThrottleMs) return;
    if (this.#state.pending.rtuDelayed.size === 0) return;

    const { timing } = this.#state;
    const newFireAt =
      timing.lastFetchStartTime +
      timing.lastFetchDuration +
      this.#dynamicRealtimeThrottleMs(timing.lastFetchDuration);

    // Snapshot the entries since rescheduling mutates the map
    for (const rtu of Array.from(this.#state.pending.rtuDelayed.values())) {
      if (newFireAt >= rtu.fireAt) continue;

      clearTimeout(rtu.timeoutId);
      this.#state.pending.rtuDelayed.delete(rtu.requestId);

      const wasDelayed = this.#scheduleDelayedRTU(
        Date.now(),
        rtu.requestId,
        rtu.payload,
        rtu.remoteStartCancelable,
      );

      if (!wasDelayed) {
        this.#onEvent?.('scheduled-rt-fetch-started');
        this.#scheduleRequest(
          rtu.requestId,
          'highPriority',
          rtu.payload,
          undefined,
          rtu.remoteStartCancelable,
        );
      }
    }
  }

  cancelCoalescingRequests(requestIds: string[]): boolean {
    return this.#cancelCoalescingRequests(requestIds, false, undefined);
  }

  cancelPendingRequests(
    requestIds: string[],
    shouldCancel?: PendingRequestMatcher<T>,
  ): boolean {
    if (requestIds.length === 0 || !this.hasPendingFetch) return false;

    let wasCancelled = this.#cancelCoalescingRequests(
      requestIds,
      true,
      shouldCancel,
    );

    for (const requestId of requestIds) {
      const scheduledRequest =
        this.#state.pending.scheduledRequests.get(requestId);
      if (
        !scheduledRequest ||
        !matchesShouldCancel(shouldCancel, requestId, scheduledRequest)
      ) {
        continue;
      }

      this.#state.pending.scheduledRequests.delete(requestId);
      // Waiters of a cancelled request read the store's current state, even
      // when it is the retry of a fetch aborted by a mutation
      this.#state.lastAbortedRequests.delete(requestId);
      this.#finalizePendingRequestCallbacks(scheduledRequest, false);
      wasCancelled = true;
    }

    for (const requestId of requestIds) {
      const rtuDelayed = this.#state.pending.rtuDelayed.get(requestId);
      if (
        rtuDelayed &&
        matchesShouldCancel(shouldCancel, requestId, rtuDelayed)
      ) {
        this.#clearRtuDelayed(requestId);
        wasCancelled = true;
      }
    }

    for (const requestId of requestIds) {
      const mediumDelayed =
        this.#state.pending.mediumPriorityDelayed.get(requestId);
      if (
        mediumDelayed &&
        matchesShouldCancel(shouldCancel, requestId, mediumDelayed)
      ) {
        this.#cancelMediumPriority(requestId);
        wasCancelled = true;
      }
    }

    if (this.#state.phase.type === 'fetching') {
      for (const requestId of requestIds) {
        const rtuAfterFetch = this.#state.phase.rtuAfterFetch.get(requestId);
        if (
          rtuAfterFetch &&
          matchesShouldCancel(shouldCancel, requestId, rtuAfterFetch)
        ) {
          this.#state.phase.rtuAfterFetch.delete(requestId);
          wasCancelled = true;
        }
      }
    }

    return wasCancelled;
  }

  #cancelCoalescingRequests(
    requestIds: string[],
    isExplicitCancel: boolean,
    shouldCancel: PendingRequestMatcher<T> | undefined,
  ): boolean {
    if (requestIds.length === 0) return false;
    if (this.#state.phase.type !== 'coalescing') return false;

    let wasCancelled = false;

    for (const requestId of requestIds) {
      const request = this.#state.phase.pendingRequests.get(requestId);
      if (!request) continue;
      if (!isExplicitCancel && !this.#isRemoteStartCancelable(request)) {
        continue;
      }
      if (!matchesShouldCancel(shouldCancel, requestId, request)) continue;

      this.#state.phase.pendingRequests.delete(requestId);
      if (isExplicitCancel) this.#state.lastAbortedRequests.delete(requestId);
      this.#finalizePendingRequestCallbacks(request, !isExplicitCancel);
      wasCancelled = true;
    }

    if (this.#state.phase.pendingRequests.size === 0) {
      clearTimeout(this.#state.phase.timeoutId);
      this.#state.phase = { type: 'idle' };
    }

    return wasCancelled;
  }

  #scheduleRequest(
    requestId: string,
    fetchType: FetchType,
    payload: T,
    options: ScheduleFetchOptions | undefined,
    remoteStartCancelable: boolean,
  ): ScheduleFetchResults {
    if (fetchType === 'realtimeUpdate' && !this.#usesRealTimeUpdates) {
      throw new Error(
        'realtimeUpdate fetch type cannot be used if usesRealTimeUpdates is not enabled',
      );
    }

    const startTime = Date.now();

    if (fetchType === 'mediumPriority') {
      return this.#handleMediumPriority(
        requestId,
        payload,
        startTime,
        options?.mediumPriorityDelayMs,
        remoteStartCancelable,
      );
    }

    if (this.#dynamicRealtimeThrottleMs && fetchType === 'realtimeUpdate') {
      if (
        this.#handleRealtimeUpdate(
          startTime,
          requestId,
          payload,
          remoteStartCancelable,
        )
      ) {
        return 'rt-scheduled';
      }
    }

    if (
      remoteStartCancelable &&
      this.#shouldSkipFetch(requestId, fetchType, startTime)
    ) {
      return 'skipped';
    }

    if (this.#state.pending.mutationsInProgress.has(requestId)) {
      this.#addToScheduledRequests(
        requestId,
        payload,
        fetchType,
        startTime,
        remoteStartCancelable,
      );
      return 'scheduled';
    }

    if (
      this.#state.phase.type === 'fetching' &&
      this.#shouldCurrentFetchBeAborted()
    ) {
      this.#forceAbortCurrentFetch();
    }

    // Force-aborting starts the work queued behind the aborted fetch, which
    // can start a new fetch right away when it fills a batch
    if (this.#state.phase.type === 'fetching') {
      this.#addToScheduledRequests(
        requestId,
        payload,
        fetchType,
        startTime,
        remoteStartCancelable,
      );
      return 'scheduled';
    }

    if (this.#state.phase.type === 'coalescing') {
      return this.#addToCoalescingBatch(
        requestId,
        payload,
        fetchType,
        startTime,
        remoteStartCancelable,
      );
    }

    this.#transitionToCoalescing(
      requestId,
      payload,
      fetchType,
      startTime,
      remoteStartCancelable,
    );
    return 'triggered';
  }

  #transitionToCoalescing(
    requestId: string,
    payload: T,
    priority: FetchType,
    addedAt: number,
    remoteStartCancelable: boolean,
  ): void {
    this.#assertPhase('idle', 'transitionToCoalescing');

    const pendingRequests = new Map<string, PendingRequest<T>>();
    pendingRequests.set(requestId, {
      payload,
      priority,
      addedAt,
      awaitCallbacks: [],
      remoteStartCancelable,
    });

    const timeoutId = setTimeout(() => {
      this.#onCoalescingTimeout();
    }, this.#getCoalescingWindowMs());

    this.#state.phase = { type: 'coalescing', timeoutId, pendingRequests };
  }

  #addToCoalescingBatch(
    requestId: string,
    payload: T,
    priority: FetchType,
    addedAt: number,
    remoteStartCancelable: boolean,
  ): ScheduleFetchResults {
    const phase = this.#state.phase;
    if (phase.type !== 'coalescing') {
      throw new Error('[tsdf] Expected coalescing phase');
    }

    const existing = phase.pendingRequests.get(requestId);
    if (existing) {
      existing.payload = this.#coalescePayload
        ? this.#coalescePayload(existing.payload, payload)
        : payload;
      existing.priority = getHigherPriorityFetchType(
        existing.priority,
        priority,
      );
      existing.remoteStartCancelable =
        existing.remoteStartCancelable && remoteStartCancelable;
      return 'coalesced';
    }

    phase.pendingRequests.set(requestId, {
      payload,
      priority,
      addedAt,
      awaitCallbacks: [],
      remoteStartCancelable,
    });

    if (
      this.#maxBatchSize &&
      phase.pendingRequests.size >= this.#maxBatchSize
    ) {
      this.#onEvent?.('batch-size-triggered');
      clearTimeout(phase.timeoutId);
      this.#onCoalescingTimeout();
      return 'batch-triggered';
    }

    return 'added-to-batch';
  }

  #addToScheduledRequests(
    requestId: string,
    payload: T,
    priority: FetchType,
    addedAt: number,
    remoteStartCancelable: boolean,
  ): void {
    const existing = this.#state.pending.scheduledRequests.get(requestId);
    if (existing) {
      existing.payload = this.#coalescePayload
        ? this.#coalescePayload(existing.payload, payload)
        : payload;
      existing.priority = getHigherPriorityFetchType(
        existing.priority,
        priority,
      );
      existing.remoteStartCancelable =
        existing.remoteStartCancelable && remoteStartCancelable;
      return;
    }

    this.#state.pending.scheduledRequests.set(requestId, {
      payload,
      priority,
      addedAt,
      awaitCallbacks: [],
      remoteStartCancelable,
    });
  }

  #onCoalescingTimeout(): void {
    const { phase, pending } = this.#state;

    if (phase.type !== 'coalescing') return;

    const { pendingRequests } = phase;

    const requestsToFetch = new Map<string, PendingRequest<T>>();
    for (const [requestId, request] of pendingRequests) {
      if (pending.mutationsInProgress.has(requestId)) {
        pending.scheduledRequests.set(requestId, request);
      } else {
        requestsToFetch.set(requestId, request);
      }
    }

    this.#state.phase = { type: 'idle' };

    for (const [requestId, request] of pendingRequests) {
      if (!requestsToFetch.has(requestId)) {
        this.#finalizePendingRequestCallbacks(request, true);
      }
    }

    if (requestsToFetch.size === 0) return;

    void this.#transitionToFetching(requestsToFetch, Date.now());
  }

  async #transitionToFetching(
    requests: Map<string, PendingRequest<T>>,
    startTime: number,
  ): Promise<boolean> {
    this.#assertPhase('idle', 'transitionToFetching');

    const fetchId = getAutoIncrementId();
    const abortController = new AbortController();

    this.#state.abort.lastFetchId = fetchId;
    this.#state.abort.controller = abortController;
    this.#state.lastFetchWasAborted = false;
    this.#state.lastAbortedRequests.clear();

    const prevFetchStartTime = this.#state.timing.lastFetchStartTime;
    this.#state.timing.lastFetchStartTime = startTime;

    for (const requestId of requests.keys()) {
      this.setLastFetchStartTimeForRequest(requestId, startTime);
    }

    // A starting fetch only supersedes the delayed refetches of the requests
    // it includes — other requests sharing this scheduler keep their pending
    // delayed refetch. A delayed refetch can cover more than the starting
    // fetch (e.g. other fields), so its payload is merged in first.
    const { rtuDelayed, mediumPriorityDelayed } = this.#state.pending;
    for (const [requestId, request] of requests) {
      if (this.#coalescePayload) {
        const delayedRtu = rtuDelayed.get(requestId);
        if (delayedRtu) {
          request.payload = this.#coalescePayload(
            delayedRtu.payload,
            request.payload,
          );
        }

        const delayedMedium = mediumPriorityDelayed.get(requestId);
        if (delayedMedium) {
          request.payload = this.#coalescePayload(
            delayedMedium.payload,
            request.payload,
          );
        }
      }

      this.#clearRtuDelayed(requestId);
      this.#cancelMediumPriority(requestId);
    }

    const fetchingRequests = new Map<string, PendingRequest<T>>();
    for (const [requestId, request] of requests) {
      fetchingRequests.set(requestId, {
        ...request,
        awaitCallbacks: [...request.awaitCallbacks],
      });
    }

    this.#state.phase = {
      type: 'fetching',
      fetchId,
      startTime,
      fetchingRequests,
      rtuAfterFetch: new Map(),
    };

    const shouldAbort = this.#createShouldAbort(
      fetchId,
      requests,
      abortController,
    );

    const batchRequests: BatchRequest<T>[] = Array.from(requests.entries()).map(
      ([requestId, request]) => ({ requestId, payload: request.payload }),
    );

    let results: Map<string, boolean>;
    try {
      results = await this.#fetchFn(batchRequests, {
        shouldAbort,
        getStartTime: () => startTime,
        signal: abortController.signal,
      });
    } catch {
      results = new Map();
      for (const requestId of requests.keys()) {
        results.set(requestId, false);
      }
    }

    // A fetch replaced before it settled must not touch the state of the fetch
    // that replaced it
    if (this.#state.abort.controller === abortController) {
      this.#state.abort.controller = null;
    }

    if (!this.#isCurrentFetch(fetchId)) {
      if (this.#state.abort.lastFetchId === fetchId) {
        this.#state.timing.lastFetchStartTime = prevFetchStartTime;
      }
      return false;
    }

    const anySuccess = Array.from(results.values()).some((value) => value);
    if (anySuccess) {
      this.#state.timing.lastFetchDuration = Date.now() - startTime;
    }

    const { fetchingRequests: callbacks, rtuAfterFetch } = this.#state.phase;

    this.#state.phase = { type: 'idle' };

    for (const [requestId, { awaitCallbacks }] of callbacks) {
      const wasAborted = this.#state.lastAbortedRequests.has(requestId);
      for (const callback of awaitCallbacks) {
        callback(wasAborted);
      }
    }

    this.#rescheduleRtuAfterFetch(rtuAfterFetch);

    this.#flushScheduledRequests();

    return true;
  }

  #rescheduleRtuAfterFetch(rtuAfterFetch: Map<string, QueuedRequest<T>>): void {
    for (const rtu of rtuAfterFetch.values()) {
      const wasDelayed = this.#scheduleDelayedRTU(
        Date.now(),
        rtu.requestId,
        rtu.payload,
        rtu.remoteStartCancelable,
      );
      if (!wasDelayed) {
        this.#onEvent?.('scheduled-rt-fetch-started');
        this.#scheduleRequest(
          rtu.requestId,
          'highPriority',
          rtu.payload,
          undefined,
          rtu.remoteStartCancelable,
        );
      }
    }
  }

  #endMutation(requestId: string): boolean {
    const currentCount = this.#state.pending.mutationsInProgress.get(requestId);
    if (!currentCount) return false;

    if (currentCount <= 1) {
      this.#state.pending.mutationsInProgress.delete(requestId);
    } else {
      this.#state.pending.mutationsInProgress.set(requestId, currentCount - 1);
    }

    if (!this.#state.pending.mutationsInProgress.has(requestId)) {
      this.#flushScheduledRequests();
    }

    return true;
  }

  #flushScheduledRequests(): void {
    const { pending, phase } = this.#state;

    if (pending.scheduledRequests.size === 0) return;

    if (phase.type === 'fetching') return;

    const requestsToFlush = new Map<string, PendingRequest<T>>();
    const rtuRequestsToFlush: Array<{
      requestId: string;
      payload: T;
      remoteStartCancelable: boolean;
    }> = [];

    for (const [requestId, request] of pending.scheduledRequests) {
      if (!pending.mutationsInProgress.has(requestId)) {
        pending.scheduledRequests.delete(requestId);

        if (this.#wasSupersededAfterBeingScheduled(requestId, request)) {
          this.#finalizePendingRequestCallbacks(request, true);
          continue;
        }

        if (
          request.priority === 'realtimeUpdate' &&
          this.#dynamicRealtimeThrottleMs
        ) {
          rtuRequestsToFlush.push({
            requestId,
            payload: request.payload,
            remoteStartCancelable: request.remoteStartCancelable,
          });
        } else {
          requestsToFlush.set(requestId, request);
        }
      }
    }

    for (const request of rtuRequestsToFlush) {
      const wasDelayed = this.#scheduleDelayedRTU(
        Date.now(),
        request.requestId,
        request.payload,
        request.remoteStartCancelable,
      );
      if (!wasDelayed) {
        this.#onEvent?.('scheduled-rt-fetch-started');
        requestsToFlush.set(request.requestId, {
          payload: request.payload,
          priority: 'highPriority',
          addedAt: Date.now(),
          awaitCallbacks: [],
          remoteStartCancelable: request.remoteStartCancelable,
        });
      }
    }

    if (requestsToFlush.size === 0) return;

    this.#onEvent?.('scheduled-fetch-started');

    if (this.#state.phase.type === 'coalescing') {
      for (const [requestId, request] of requestsToFlush) {
        const existing = this.#state.phase.pendingRequests.get(requestId);
        if (existing) {
          existing.payload = this.#coalescePayload
            ? this.#coalescePayload(existing.payload, request.payload)
            : request.payload;
          existing.priority = getHigherPriorityFetchType(
            existing.priority,
            request.priority,
          );
          existing.remoteStartCancelable =
            existing.remoteStartCancelable && request.remoteStartCancelable;
          existing.awaitCallbacks.push(...request.awaitCallbacks);
        } else {
          this.#state.phase.pendingRequests.set(requestId, request);
        }
      }
      return;
    }

    const timeoutId = setTimeout(() => {
      this.#onCoalescingTimeout();
    }, this.#getCoalescingWindowMs());

    this.#state.phase = {
      type: 'coalescing',
      timeoutId,
      pendingRequests: requestsToFlush,
    };
  }

  #shouldSkipFetch(
    requestId: string,
    fetchType: FetchType,
    startTime: number,
  ): boolean {
    if (fetchType !== 'lowPriority') return false;

    const { phase, pending } = this.#state;

    if (phase.type === 'fetching') return true;

    if (phase.type === 'coalescing') {
      return !phase.pendingRequests.has(requestId);
    }

    if (pending.scheduledRequests.size > 0) {
      return !pending.scheduledRequests.has(requestId);
    }

    const isWithinThrottleWindow = this.#isWithinThrottleWindow(
      requestId,
      startTime,
    );

    if (pending.mutationsInProgress.has(requestId)) {
      return isWithinThrottleWindow;
    }

    return isWithinThrottleWindow;
  }

  #isWithinThrottleWindow(requestId: string, startTime: number): boolean {
    const lastFetchTime =
      this.#state.timing.lastFetchStartTimePerRequest.get(requestId);
    if (lastFetchTime !== undefined) {
      const timeSinceLastFetch = startTime - lastFetchTime;
      if (timeSinceLastFetch < this.#lowPriorityThrottleMs) {
        return true;
      }
    }

    if (this.#state.timing.lastFetchStartTime) {
      const timeSinceLastFetch =
        startTime - this.#state.timing.lastFetchStartTime;
      if (timeSinceLastFetch < this.#lowPriorityThrottleMs) {
        return true;
      }
    }

    return false;
  }

  #clearRtuDelayed(requestId: string): void {
    const rtu = this.#state.pending.rtuDelayed.get(requestId);
    if (rtu) {
      clearTimeout(rtu.timeoutId);
      this.#state.pending.rtuDelayed.delete(requestId);
      this.#onEvent?.('rt-fetch-cancelled');
    }
  }

  #handleRealtimeUpdate(
    startTime: number,
    requestId: string,
    payload: T,
    remoteStartCancelable: boolean,
  ): boolean {
    const { timing, phase, pending } = this.#state;

    if (
      !timing.lastFetchDuration ||
      !timing.lastFetchStartTime ||
      !this.#dynamicRealtimeThrottleMs
    ) {
      return false;
    }

    const existingDelayed = pending.rtuDelayed.get(requestId);
    if (existingDelayed) {
      existingDelayed.payload = this.#coalescePayload
        ? this.#coalescePayload(existingDelayed.payload, payload)
        : payload;
      existingDelayed.remoteStartCancelable =
        existingDelayed.remoteStartCancelable && remoteStartCancelable;
      return true;
    }

    if (phase.type === 'fetching') {
      const existing = phase.rtuAfterFetch.get(requestId);
      if (existing) {
        existing.payload = this.#coalescePayload
          ? this.#coalescePayload(existing.payload, payload)
          : payload;
        existing.remoteStartCancelable =
          existing.remoteStartCancelable && remoteStartCancelable;
      } else {
        phase.rtuAfterFetch.set(requestId, {
          requestId,
          payload,
          priority: 'realtimeUpdate',
          addedAt: startTime,
          remoteStartCancelable,
        });
      }
      return true;
    }

    if (pending.mutationsInProgress.has(requestId)) {
      this.#addToScheduledRequests(
        requestId,
        payload,
        'realtimeUpdate',
        startTime,
        remoteStartCancelable,
      );
      return true;
    }

    return this.#scheduleDelayedRTU(
      startTime,
      requestId,
      payload,
      remoteStartCancelable,
    );
  }

  #scheduleDelayedRTU(
    startTime: number,
    requestId: string,
    payload: T,
    remoteStartCancelable: boolean,
  ): boolean {
    if (!this.#dynamicRealtimeThrottleMs) return false;

    const { timing } = this.#state;
    const timeSinceLastFetch =
      startTime - (timing.lastFetchStartTime + timing.lastFetchDuration);

    const minimumRealtimeInterval = this.#dynamicRealtimeThrottleMs(
      timing.lastFetchDuration,
    );

    if (timeSinceLastFetch >= minimumRealtimeInterval) {
      return false;
    }

    const delay = minimumRealtimeInterval - timeSinceLastFetch;

    const existing = this.#state.pending.rtuDelayed.get(requestId);
    if (existing) {
      clearTimeout(existing.timeoutId);
    }

    this.#state.pending.rtuDelayed.set(requestId, {
      timeoutId: setTimeout(() => {
        this.#executeDelayedRTUFetch(requestId);
      }, delay),
      requestId,
      payload,
      priority: 'realtimeUpdate',
      addedAt: startTime,
      remoteStartCancelable,
      fireAt: startTime + delay,
    });

    this.#onEvent?.('rt-fetch-scheduled', { delayMs: delay });

    return true;
  }

  /** Executes from the current delayed entry, not from the args captured when
   * the timeout was created — realtime updates arriving during the delay
   * coalesce their payloads into the entry. */
  #executeDelayedRTUFetch(requestId: string): void {
    const delayedRequest = this.#state.pending.rtuDelayed.get(requestId);
    if (!delayedRequest) return;

    this.#state.pending.rtuDelayed.delete(requestId);
    this.#onEvent?.('scheduled-rt-fetch-started');
    this.#scheduleRequest(
      requestId,
      'highPriority',
      delayedRequest.payload,
      undefined,
      delayedRequest.remoteStartCancelable,
    );
  }

  #handleMediumPriority(
    requestId: string,
    payload: T,
    startTime: number,
    customDelayMs: number | undefined,
    remoteStartCancelable: boolean,
  ): ScheduleFetchResults {
    const delayMs = customDelayMs ?? this.#mediumPriorityDelayMs;

    if (delayMs === undefined) {
      throw new Error(
        '[tsdf] mediumPriorityDelayMs must be configured to use mediumPriority fetch type',
      );
    }

    if (!this.#state.timing.lastFetchStartTime) {
      return this.#scheduleRequest(
        requestId,
        'highPriority',
        payload,
        undefined,
        remoteStartCancelable,
      );
    }

    const existing = this.#state.pending.mediumPriorityDelayed.get(requestId);
    let mergedPayload = payload;
    let mergedRemoteStartCancelable = remoteStartCancelable;
    if (existing) {
      // Rescheduling the same request resets its timer and coalesces payloads
      clearTimeout(existing.timeoutId);
      mergedPayload = this.#coalescePayload
        ? this.#coalescePayload(existing.payload, payload)
        : payload;
      mergedRemoteStartCancelable =
        existing.remoteStartCancelable && remoteStartCancelable;
    }

    this.#state.pending.mediumPriorityDelayed.set(requestId, {
      timeoutId: setTimeout(() => {
        this.#executeMediumPriorityFetch(requestId);
      }, delayMs),
      requestId,
      payload: mergedPayload,
      priority: 'mediumPriority',
      addedAt: startTime,
      remoteStartCancelable: mergedRemoteStartCancelable,
    });

    this.#onEvent?.('medium-priority-scheduled', { delayMs });

    return 'medium-scheduled';
  }

  #executeMediumPriorityFetch(requestId: string): void {
    const delayedRequest =
      this.#state.pending.mediumPriorityDelayed.get(requestId);
    if (!delayedRequest) return;

    this.#state.pending.mediumPriorityDelayed.delete(requestId);

    this.#onEvent?.('medium-priority-fetch-started');

    if (this.#state.phase.type === 'fetching') {
      // Wait for the in-flight fetch to finish instead of joining it — the
      // running fetch started before this invalidation, so its response may
      // not include the change that triggered it
      this.#addToScheduledRequests(
        requestId,
        delayedRequest.payload,
        'mediumPriority',
        Date.now(),
        delayedRequest.remoteStartCancelable,
      );
      return;
    }

    // Handles the remaining cases: joins an open coalescing window, waits for
    // an in-progress mutation, or starts a new coalescing window when idle
    this.#scheduleRequest(
      requestId,
      'highPriority',
      delayedRequest.payload,
      undefined,
      delayedRequest.remoteStartCancelable,
    );
  }

  #cancelMediumPriority(requestId: string): void {
    const delayed = this.#state.pending.mediumPriorityDelayed.get(requestId);
    if (delayed) {
      clearTimeout(delayed.timeoutId);
      this.#state.pending.mediumPriorityDelayed.delete(requestId);
      this.#onEvent?.('medium-priority-cancelled');
    }
  }

  #isRemoteStartCancelable(request: PendingRequest<T>): boolean {
    return request.remoteStartCancelable;
  }

  #wasSupersededAfterBeingScheduled(
    requestId: string,
    request: PendingRequest<T>,
  ): boolean {
    if (!request.remoteStartCancelable) return false;

    const lastFetchStartTime =
      this.#state.timing.lastFetchStartTimePerRequest.get(requestId);

    return (
      lastFetchStartTime !== undefined && lastFetchStartTime > request.addedAt
    );
  }

  #hasKnownRequest(requestId: string): boolean {
    return this.#state.timing.lastFetchStartTimePerRequest.has(requestId);
  }

  #finalizePendingRequestCallbacks(
    request: PendingRequest<T>,
    wasAborted: boolean,
  ): void {
    for (const callback of request.awaitCallbacks) {
      callback(wasAborted);
    }
    request.awaitCallbacks.length = 0;
  }

  #isCurrentFetch(fetchId: number): boolean {
    const { phase } = this.#state;
    return phase.type === 'fetching' && phase.fetchId === fetchId;
  }

  #shouldCurrentFetchBeAborted(): boolean {
    const { phase, abort, pending } = this.#state;

    if (phase.type !== 'fetching') return false;

    if (phase.fetchId <= abort.abortBoundary) return true;

    for (const requestId of phase.fetchingRequests.keys()) {
      if (pending.mutationsInProgress.has(requestId)) return true;
    }

    return false;
  }

  #forceAbortCurrentFetch(): void {
    const { phase, abort } = this.#state;

    if (phase.type !== 'fetching') return;

    if (abort.controller) {
      abort.controller.abort();
      abort.controller = null;
    }

    this.#state.lastFetchWasAborted = true;
    for (const requestId of phase.fetchingRequests.keys()) {
      this.#state.lastAbortedRequests.add(requestId);
    }

    for (const [, { awaitCallbacks }] of phase.fetchingRequests) {
      for (const callback of awaitCallbacks) {
        callback(true);
      }
    }

    this.#state.phase = { type: 'idle' };

    // The aborted fetch's late settle is ignored, so the work it would have
    // started is started now: realtime updates received during it and requests
    // queued behind it, like the retries of a fetch aborted by a mutation
    this.#rescheduleRtuAfterFetch(phase.rtuAfterFetch);
    this.#flushScheduledRequests();
  }

  #createShouldAbort(
    fetchId: number,
    requests: Map<string, PendingRequest<T>>,
    abortController: AbortController,
  ): () => boolean {
    return function shouldAbort(this: RequestScheduler<T>): boolean {
      const { abort, pending } = this.#state;
      const shouldAbortFetch =
        fetchId !== abort.lastFetchId || fetchId <= abort.abortBoundary;

      const anyMutation = Array.from(requests.keys()).some((reqId) =>
        pending.mutationsInProgress.has(reqId),
      );

      const shouldAbortNow = shouldAbortFetch || anyMutation;

      if (shouldAbortNow) {
        // Only the current fetch records its aborted requests: a replaced
        // fetch settling late would mark the requests of the fetch that
        // replaced it, e.g. retries, as aborted
        if (this.#isCurrentFetch(fetchId)) {
          this.#state.lastFetchWasAborted = true;
          for (const requestId of requests.keys()) {
            this.#state.lastAbortedRequests.add(requestId);
          }
        }
        abortController.abort();
      }

      return shouldAbortNow;
    }.bind(this);
  }

  #assertPhase(expected: SchedulerPhase<T>['type'], operation: string): void {
    if (this.#state.phase.type !== expected) {
      throw new Error(
        `[tsdf] Invalid phase for ${operation}: expected '${expected}', got '${this.#state.phase.type}'`,
      );
    }
  }
}
