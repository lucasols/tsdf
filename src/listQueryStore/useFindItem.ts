import { deepEqual } from '@ls-stack/utils/deepEqual';
import { __LEGIT_CAST__ } from '@ls-stack/utils/saferTyping';
import { useCallback, useMemo } from 'react';
import { Store } from 't-state';
import { useRegisterActiveKeys } from '../cacheLimits/useRegisterActiveKeys';
import { ValidPayload, ValidStoreState } from '../utils/storeShared';
import type { TSFDListQueryState } from './types';

const emptyActiveKeys: string[] = [];

export function useFindItem<
  ItemState extends ValidStoreState,
  QueryPayload extends ValidPayload,
  ItemPayload extends ValidPayload,
  SelectedItem = ItemState | null,
>(
  findItemFn: (item: ItemState, itemPayload: ItemPayload) => boolean,
  {
    selector,
  }: {
    /** Maps the matched item before it is returned from the hook. */
    selector?: (data: ItemState, id: ItemPayload) => SelectedItem;
  },
  store: Store<TSFDListQueryState<ItemState, QueryPayload, ItemPayload>>,
  registerActiveItems: (itemKeys: string[]) => () => void,
  touchItems: (itemKeys: string[]) => void,
): SelectedItem | null {
  const selectedItemSelector = useCallback(
    (state: TSFDListQueryState<ItemState, QueryPayload, ItemPayload>) => {
      for (const itemKey in state.items) {
        if (!Object.hasOwn(state.items, itemKey)) continue;

        const item = state.items[itemKey];
        if (!item) continue;

        const itemQuery = state.itemQueries[itemKey];
        if (!itemQuery) continue;

        if (findItemFn(item, itemQuery.payload)) {
          return {
            itemKey,
            value: selector
              ? selector(item, itemQuery.payload)
              : // WORKAROUND: Runtime selector presence does not narrow SelectedItem, so the default branch must forward the matched raw item through the generic.
                __LEGIT_CAST__<SelectedItem, ItemState>(item),
          };
        }
      }

      return null;
    },
    [findItemFn, selector],
  );
  const selectedItem = store.useSelector(selectedItemSelector, {
    equalityFn: deepEqual,
  });

  const matchedItemKey = selectedItem?.itemKey;
  const activeItemKeys = useMemo(
    () => (matchedItemKey ? [matchedItemKey] : emptyActiveKeys),
    [matchedItemKey],
  );

  useRegisterActiveKeys(activeItemKeys, registerActiveItems, touchItems);

  return selectedItem?.value ?? null;
}
