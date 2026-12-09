# Invalidation

Invalidation marks data as stale, causing mounted hooks to refetch and future hook mounts to trigger fresh fetches. TSDF provides granular invalidation control across all store types.

## How Invalidation Works

When data is invalidated:

1. The `refetchOnMount` flag is set to the invalidation priority on the affected data
2. An invalidation event is emitted
3. Any currently mounted hooks listening for that event schedule a refetch at the specified priority
4. If no hooks are mounted, the `refetchOnMount` flag ensures the next mount triggers a fetch

Multiple invalidations are coalesced: if data already has a pending invalidation at the same or higher priority, the new invalidation is skipped.

## Document Store

```ts
// Invalidate with high priority (default)
store.invalidateData();

// Invalidate with specific priority
store.invalidateData('lowPriority');
store.invalidateData('realtimeUpdate');
```

## Collection Store

```ts
// Single item
store.invalidateItem('item-1');

// Multiple items
store.invalidateItem(['item-1', 'item-2']);

// By filter
store.invalidateItem((payload, data) => data?.category === 'electronics');

// With specific priority
store.invalidateItem('item-1', 'lowPriority');
```

## List Query Store

The List Query Store has the most flexible invalidation through `invalidateQueryAndItems`:

```ts
import { GET_ALL } from 'tsdf';

// Invalidate all queries and all items
store.invalidateQueryAndItems({ all: true });

// Invalidate specific queries only (skip items)
store.invalidateQueryAndItems({
  queryPayload: { projectId: 'proj-1' },
  itemPayload: false,
});

// Invalidate specific items only (skip queries)
store.invalidateQueryAndItems({
  queryPayload: false,
  itemPayload: ['task-1', 'task-2'],
});

// Invalidate by filter
store.invalidateQueryAndItems({
  queryPayload: (query) => query.status === 'active',
  itemPayload: (item, payload) => item.priority > 5,
  type: 'lowPriority',
});

// Reuse the all-payload predicate when only one side should match everything
store.invalidateQueryAndItems({ queryPayload: GET_ALL, itemPayload: false });
```

### Item-only invalidation

```ts
// Shorthand for invalidating only items (no queries)
store.invalidateItem('task-1');
store.invalidateItem(['task-1', 'task-2']);
store.invalidateItem((item, payload) => item.stale);
```

Note: `invalidateItem` requires `fetchItemFn` to be configured. Without it, item invalidation is a no-op.

### Per-field Invalidation

When [Partial Resources](./partial-resources.md) is enabled, you can invalidate specific fields:

```ts
store.invalidateQueryAndItems({
  queryPayload: false,
  itemPayload: 'task-1',
  fields: ['name', 'description'], // only these fields are refetched
});
```

This removes the specified fields from the item's loaded fields tracking, causing hooks requesting those fields to refetch them.

## Invalidation Priority

Invalidation respects the [fetch priority system](./fetch-scheduling.md):

| Priority         | Typical use                                   |
| ---------------- | --------------------------------------------- |
| `highPriority`   | User action, explicit refresh (default)       |
| `lowPriority`    | Window focus revalidation, background updates |
| `realtimeUpdate` | WebSocket push notifications                  |

If data already has a pending invalidation at equal or higher priority, a new invalidation at a lower priority is ignored.

## Interaction with Hooks

### disableRefetches

When a hook has `disableRefetches: true`, it ignores invalidation events **unless** the store status is `idle` or `error`. This means the hook only fetches on initial load or after errors.

### disableRefetchOnMount

When a hook has `disableRefetchOnMount: true`, it only fetches when:

- The data has never been loaded (`status === 'idle'`)
- The data was explicitly invalidated (`refetchOnMount` is set)

It skips the default low-priority fetch that normally occurs on every mount.

## Automatic Invalidation

TSDF automatically invalidates data in these scenarios:

- **Mutation error**: After a failed mutation, affected data is invalidated to revert optimistic updates
- **Mutation success with `revalidateOnSuccess`**: Affected data is invalidated to fetch the server's actual state
- **Window focus**: When `revalidateOnWindowFocus` is enabled, all data is invalidated with `lowPriority`
- **Transport reconnect**: When `onTransportReconnect()` is called, all data is invalidated with `realtimeUpdate` priority. See [Real-Time Updates](./real-time-updates.md)
- **Item dropped from a refetched list** (List Query Store, opt-in): When a `fetchListFn` response sets `invalidateDroppedItems` and its complete result no longer has an item that was in the query, that item is invalidated. See [below](#items-dropped-from-a-refetched-list)

### Items dropped from a refetched list

A list query result only writes the items it returns. An item that was in the query and is missing from the new result left the list on the server (for example, a deactivated user in a list of active users, or a deleted record), so its cached data is stale even though nothing invalidated it. An item hook with `disableRefetchOnMount` (the default when `usesRealTimeUpdates` is on) keeps serving that data as fresh.

By default the store leaves those items alone: keeping them fresh is up to the app. To make the store invalidate them, return `invalidateDroppedItems` from `fetchListFn`:

```ts
const usersStore = createListQueryStore<User, UsersQuery, string>({
  // ...
  fetchListFn: async (query, size, { signal }) => {
    const { users, hasMore } = await api.getUsers(query, size, signal);

    return {
      items: users.map((user) => ({ itemPayload: user.id, data: user })),
      hasMore,
      // invalidate every item this response dropped
      invalidateDroppedItems: true,
    };
  },
  fetchItemFn: (userId, { signal }) => api.getUser(userId, signal),
});
```

The value is read from each response, so the app can decide per query (for example, `invalidateDroppedItems: query.onlyActive`).

It also accepts a function, for when the cached data tells whether a dropped item is stale. It is called only for the dropped items, with the cached item and its payload, and only the items it returns `true` for are invalidated:

```ts
return {
  items,
  hasMore,
  // this query lists the active users: a dropped user still cached as
  // active is stale, one already cached as inactive (e.g. deactivated by a
  // mutation of this app) needs no refetch
  invalidateDroppedItems: (user) => user.active,
};
```

With [Partial Resources](./partial-resources.md) the cached item passed to the function may have only some of its fields.

The dropped items are invalidated as `store.invalidateItem(...)` would: mounted item hooks refetch them, later mounts fetch them even with `disableRefetchOnMount`, and `onInvalidateItem` is called. The priority is `realtimeUpdate` when `usesRealTimeUpdates` is on and `highPriority` otherwise. It requires a `fetchItemFn`. An item that no longer exists on the server ends in the `error` status of its failed `fetchItemFn` request, with its cached data kept.

An item is invalidated only when its absence proves a change:

- The result is the complete list (`hasMore: false`) and replaces the loaded one. A truncated result (`hasMore: true`) invalidates nothing, because a missing item may just be past the loaded window, and a page appended by `loadMore` in [offset mode](./offset-pagination.md) drops nothing. A refetch split in chunks needs `invalidateDroppedItems` in every chunk.
- The item was removed by the server response. Items removed locally (`deleteItemState`, [optimistic list updates](./optimistic-list-updates.md)) are already out of the query when the response arrives.
- The cached item is older than the list request. An item that has a mutation in progress, is being fetched, or was fetched after the list request started is left alone. An item request that started before the list request, is still in flight when the list result arrives and read the server before the change can still commit the old data: this narrow race is not covered. With partial resources only the mutation rule applies: a fetch may have loaded just some fields, so it does not vouch for the whole item.

The item is invalidated even when another loaded query still has it: the data shown by that query is the same stale data, and it is updated when the item is refetched. The other query itself is not invalidated.

With partial resources, all the loaded fields of the item are invalidated, and each hook refetches the fields it reads.

Tabs that receive the list result from another tab through [Browser Tabs Sync](./browser-tabs-sync.md) invalidate the same items, including tabs that cache an item without having that query loaded.

Use it for queries whose items are not invalidated in another way when they leave the list. A query whose items the app already invalidates (for example, from real-time events), or whose complete result changes without its items changing (for example, a "top 10" list that returns `hasMore: false`), only pays one extra item request for each dropped item that an item hook reads.
