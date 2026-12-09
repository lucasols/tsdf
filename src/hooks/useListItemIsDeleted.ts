import { useEffect, useRef, useState } from 'react';

/** Detects when a list item has been deleted by tracking transitions from
 * existing to non-existing state. Does not trigger during initial loading —
 * only fires after the item was previously found and then disappears. */
export function useListItemIsDeleted({
  itemExists,
  listIsLoading,
  onDelete,
  itemId,
}: {
  /** Unique identifier of the item */
  itemId: string;
  /** Whether the item exists in the current data — if the list hasn't loaded yet, the item won't exist in memory */
  itemExists: boolean;
  /** Whether the parent list/collection is in the initial loading state */
  listIsLoading: boolean;
  /** Called once when the deletion is detected */
  onDelete?: () => void;
}): boolean {
  const [isDeleted, setIsDeleted] = useState<string | undefined>();
  const prevRef = useRef<{ itemExists: boolean; itemId: string } | null>(null);
  const latestRef = useRef({ listIsLoading, onDelete });
  latestRef.current.listIsLoading = listIsLoading;
  latestRef.current.onDelete = onDelete;

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { itemExists, itemId };

    if (latestRef.current.listIsLoading || !prev || prev.itemId !== itemId) {
      return;
    }

    if (!itemExists && prev.itemExists) {
      latestRef.current.onDelete?.();
      setIsDeleted(itemId);
    }
  }, [itemExists, itemId]);

  return isDeleted === itemId;
}
