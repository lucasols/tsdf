import { debounce, type DebounceOptions } from '@ls-stack/utils/debounce';
import { deepEqual } from '@ls-stack/utils/deepEqual';
import { useEffect, useRef, useState } from 'react';
import type { PayloadDebounce, RequireFreshData } from './storeShared';

export function shouldDebouncePayload(
  debouncePayload: PayloadDebounce | undefined,
): boolean {
  return !!debouncePayload && debouncePayload.ms > 0;
}

export function getPayloadDebounceOptions(
  debouncePayload: PayloadDebounce | undefined,
): DebounceOptions | undefined {
  if (!debouncePayload) return undefined;
  const { leading, maxWait } = debouncePayload;

  if (leading === undefined && maxWait === undefined) {
    return undefined;
  }

  return { leading, maxWait, trailing: true };
}

/**
 * Lightweight payload debounce hook. When `debouncePayload` is disabled (the
 * common case across hooks), avoids allocating a debounce controller, running
 * `deepEqual` on every render, or mounting extra effects.
 */
export function useDebouncedFetchQueries<T>(
  value: T,
  debouncePayload: PayloadDebounce | undefined,
): T {
  const enabled = shouldDebouncePayload(debouncePayload);
  const ms = enabled ? (debouncePayload?.ms ?? 0) : 0;
  const leading = debouncePayload?.leading;
  const maxWait = debouncePayload?.maxWait;

  const [debouncedValue, setDebouncedValue] = useState(value);
  const prevValueRef = useRef(value);
  const prevEnabledRef = useRef(enabled);
  const prevParamsRef = useRef<{
    ms: number;
    leading: boolean | undefined;
    maxWait: number | undefined;
  } | null>(null);
  const debouncedSetterRef = useRef<ReturnType<
    typeof debounce<(newValue: T) => void>
  > | null>(null);

  useEffect(() => {
    if (!enabled) {
      if (prevEnabledRef.current) {
        debouncedSetterRef.current?.cancel();
      }
      prevEnabledRef.current = false;
      prevValueRef.current = value;
      return;
    }

    if (!debouncedSetterRef.current) {
      debouncedSetterRef.current = debounce(
        (newValue: T) => {
          setDebouncedValue(() => newValue);
        },
        ms,
        leading === undefined && maxWait === undefined
          ? undefined
          : { leading, maxWait, trailing: true },
      );
      prevParamsRef.current = { ms, leading, maxWait };
    } else if (
      prevParamsRef.current &&
      (prevParamsRef.current.ms !== ms ||
        prevParamsRef.current.leading !== leading ||
        prevParamsRef.current.maxWait !== maxWait)
    ) {
      debouncedSetterRef.current.updateParams(
        ms,
        leading === undefined && maxWait === undefined
          ? undefined
          : { leading, maxWait, trailing: true },
      );
      prevParamsRef.current = { ms, leading, maxWait };
    }

    if (!prevEnabledRef.current) {
      prevEnabledRef.current = true;
      prevValueRef.current = value;
      setDebouncedValue(() => value);
      return;
    }

    if (!deepEqual(prevValueRef.current, value)) {
      prevValueRef.current = value;
      debouncedSetterRef.current(value);
    }
  }, [enabled, leading, maxWait, ms, value]);

  useEffect(() => {
    return () => {
      debouncedSetterRef.current?.cancel();
    };
  }, []);

  return enabled ? debouncedValue : value;
}

export function assertNoRequireFreshDataWithDebouncePayload(
  hookName: string,
  requireFreshData: RequireFreshData | undefined,
  debouncePayload: PayloadDebounce | undefined,
): void {
  if (
    !import.meta.env.PROD &&
    requireFreshData &&
    shouldDebouncePayload(debouncePayload)
  ) {
    throw new Error(
      `${hookName} does not support using requireFreshData together with debouncePayload.`,
    );
  }
}
