import { createContext, use, type Context } from 'react';

/**
 * Context to set `isOffScreen` for all TSDF hooks within a subtree.
 *
 * When `true`, hooks wrapped by this context will not trigger data fetching or
 * respond to invalidation events, unless overridden by an explicit `isOffScreen`
 * option passed directly to the hook.
 *
 * @example
 * ```tsx
 * <IsOffScreenContext.Provider value={!isTabActive}>
 *   <MyComponent />
 * </IsOffScreenContext.Provider>
 * ```
 */
export const IsOffScreenContext: Context<boolean> =
  createContext<boolean>(false);

/**
 * Resolves the `isOffScreen` of the items that don't set their own. The context
 * is only read, and subscribed to, when an item needs it, so hooks with explicit
 * values don't re-render when it changes.
 */
export function useDefaultIsOffScreen(
  items: readonly { isOffScreen?: boolean }[],
  allItemsIsOffScreen: boolean | undefined,
): boolean {
  if (allItemsIsOffScreen !== undefined) return allItemsIsOffScreen;

  const someItemNeedsContext = items.some(
    (item) => item.isOffScreen === undefined,
  );

  return someItemNeedsContext ? use(IsOffScreenContext) : false;
}
