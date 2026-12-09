import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RequireFreshData } from './storeShared';

type RequireFreshDataResultModifier = <
  T extends { isLoading: boolean; status: string },
>(
  result: T,
) => T;

export function useRequireFreshData(
  requireFreshData: RequireFreshData | undefined,
  enabled: boolean,
  targetKey: string,
  isRestoredFromStorage: boolean,
  /**
   * Schedules the fetch, or calls `skipRefresh` when there is nothing to fetch
   * (e.g. an item that only exists locally), so the result stops loading
   */
  forceFetch: (skipRefresh: () => void) => void,
): readonly [RequireFreshDataResultModifier, () => void] {
  // `true` requires one settled refresh per mount, while `'ifFromStorage'`
  // tracks it per target so switching to other restored data waits again
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const isWaitingForRefresh =
    requireFreshData === true ? settledKey === null : settledKey !== targetKey;
  const required =
    requireFreshData === true ||
    (requireFreshData === 'ifFromStorage' && isRestoredFromStorage);
  const waitsForRefresh = required && isWaitingForRefresh && enabled;

  const latestRef = useRef({ required, enabled, targetKey, forceFetch });
  latestRef.current.required = required;
  latestRef.current.enabled = enabled;
  latestRef.current.targetKey = targetKey;
  latestRef.current.forceFetch = forceFetch;

  const triggerValue = waitsForRefresh
    ? requireFreshData === true
      ? true
      : targetKey
    : false;

  useEffect(() => {
    if (triggerValue === false) return;

    // the skip can be reported after the target changed, so it settles
    // the target the fetch was scheduled for
    const scheduledKey = latestRef.current.targetKey;
    latestRef.current.forceFetch(() => setSettledKey(scheduledKey));
  }, [triggerValue]);

  const markRefreshSettled = useCallback(() => {
    const current = latestRef.current;
    if (current.required && current.enabled) {
      setSettledKey(current.targetKey);
    }
  }, []);

  function useModifyResult<T extends { isLoading: boolean; status: string }>(
    result: T,
  ): T {
    return useGetModifyResult<T>(
      result,
      required,
      enabled,
      isWaitingForRefresh,
    );
  }

  return [useModifyResult, markRefreshSettled] as const;
}

function useGetModifyResult<T extends { isLoading: boolean; status: string }>(
  result: T,
  required: boolean,
  enabled: boolean,
  isWaitingForRefresh: boolean,
) {
  return useMemo(() => {
    if (required) {
      const newStatus =
        enabled && isWaitingForRefresh ? 'loading' : result.status;

      return {
        ...result,
        isLoading: newStatus === 'loading',
        status: newStatus,
      };
    }

    return result;
  }, [required, isWaitingForRefresh, result, enabled]);
}
