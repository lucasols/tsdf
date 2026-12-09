import { createLoggerStore } from '@ls-stack/utils/testUtils';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import {
  createInMemoryBrowserTabsTransportFactory,
  getNextStoreId,
} from '../mocks/browserTabsTestUtils';
import {
  createListQueryStoreTestEnv,
  createSharedListQueryServerTableState,
  type ListQueryParams,
  type Row,
  type Tables,
} from '../mocks/listQueryStoreTestEnv';
import { TEST_INITIAL_TIME } from '../mocks/testEnvUtils';
import { advanceTime, flushAllTimers, range } from '../utils/genericTestUtils';
import { listInferFieldsConfig } from './listQueryPartialResourcesRegressionsShared';

beforeAll(() => {
  vi.useFakeTimers();
});

beforeEach(() => {
  vi.setSystemTime(TEST_INITIAL_TIME);
});

afterEach(() => {
  cleanup();
  vi.runOnlyPendingTimers();
});

function createUsers(): Tables {
  return {
    users: range(1, 4).map((id) => ({ id, name: `User ${id}`, active: true })),
  };
}

/** The list the app shows: the server returns only the active users. */
const activeUsersQuery: ListQueryParams = {
  tableId: 'users',
  filters: [{ op: 'eq', field: 'active', value: true }],
};

const allUsersQuery: ListQueryParams = { tableId: 'users' };

type Env = ReturnType<typeof createListQueryStoreTestEnv>;
type EnvOptions = NonNullable<
  Parameters<typeof createListQueryStoreTestEnv>[1]
>;

/** A users store whose `fetchListFn` returns `invalidateDroppedItems: true`. */
function createUsersEnv(options: EnvOptions = {}): Env {
  return createListQueryStoreTestEnv(createUsers(), {
    invalidateDroppedItems: true,
    ...options,
  });
}

/** Another person deactivates the user: the server changes without the app doing anything. */
function deactivateUserOnServer(env: Env, userId: number) {
  env.serverTable.updateItem(`users||${userId}`, { active: false });
}

function describeUser(user: Row | null | undefined): string | null {
  if (!user) return null;
  return `${user.name} (${user.active === true ? 'active' : 'inactive'})`;
}

function getUsersInQuery(env: Env, query: ListQueryParams) {
  return (env.apiStore.getQueryState(query)?.items ?? []).map((itemKey) =>
    describeUser(env.store.state.items[itemKey]),
  );
}

function getItemRequests(env: Env) {
  return env.serverTable
    .getRequestHistory('item', { includeTime: false })
    .map(({ payload }) => payload);
}

/**
 * Mounts a component that reads one user by id and trusts the cache: with
 * `disableRefetchOnMount` it fetches only what is missing or flagged as stale.
 */
function renderUserHook(env: Env, itemId: string) {
  const renders = createLoggerStore();

  renderHook(() => {
    const { data, status } = env.apiStore.useItem(itemId, {
      disableRefetchOnMount: true,
      returnRefetchingStatus: true,
    });

    renders.add({ status, user: describeUser(data) });
  });

  return renders;
}

test('only the queries whose response asks for it invalidate the items they drop', async () => {
  const activeProductsQuery: ListQueryParams = {
    tableId: 'products',
    filters: [{ op: 'eq', field: 'active', value: true }],
  };

  const tables: Tables = {
    ...createUsers(),
    products: range(1, 3).map((id) => ({
      id,
      name: `Product ${id}`,
      active: true,
    })),
  };

  const env = createListQueryStoreTestEnv(tables, {
    testScenario: {
      loaded: { queries: [activeUsersQuery, activeProductsQuery] },
    },
    // The app decides per query: only the users lists return the flag
    invalidateDroppedItems: (query) => query.tableId === 'users',
  });

  // A user and a product are deactivated, and both lists are refetched
  deactivateUserOnServer(env, 2);
  env.serverTable.updateItem('products||2', { active: false });
  env.scheduleFetch('highPriority', activeUsersQuery);
  env.scheduleFetch('highPriority', activeProductsQuery);
  await flushAllTimers();

  // Both left their list
  expect(getUsersInQuery(env, activeUsersQuery)).toMatchInlineSnapshot(
    `['User 1 (active)', 'User 3 (active)', 'User 4 (active)']`,
  );
  expect(getUsersInQuery(env, activeProductsQuery)).toMatchInlineSnapshot(
    `['Product 1 (active)', 'Product 3 (active)']`,
  );

  const userRenders = renderUserHook(env, 'users||2');
  const productRenders = renderUserHook(env, 'products||2');
  await flushAllTimers();

  // The user is refetched
  expect(userRenders.changesSnapshot).toMatchInlineSnapshot(`
    "
    -> status: success ⋅ user: User 2 (active)
    -> status: refetching ⋅ user: User 2 (active)
    -> status: success ⋅ user: User 2 (inactive)
    "
  `);
  // The products list did not return `invalidateDroppedItems`, so the cached
  // product is left alone: keeping it fresh is up to the app
  expect(productRenders.changesSnapshot).toMatchInlineSnapshot(`
    "
    -> status: success ⋅ user: Product 2 (active)
    "
  `);
  expect(getItemRequests(env)).toMatchInlineSnapshot(`- itemId: 'users||2'`);
});

describe('items dropped by a complete list refetch', () => {
  test('a user who left the list is refetched by an item hook that mounts later', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
      // Real-time stores trust the cache: hooks don't refetch on mount
      usesRealTimeUpdates: true,
    });

    // User 2 is deactivated and the app refetches the active users list
    deactivateUserOnServer(env, 2);
    env.scheduleFetch('highPriority', activeUsersQuery);
    await flushAllTimers();

    // The complete list came back without User 2
    expect(getUsersInQuery(env, activeUsersQuery)).toMatchInlineSnapshot(
      `['User 1 (active)', 'User 3 (active)', 'User 4 (active)']`,
    );
    // Nothing reads User 2 yet, so no item request was made for them: the
    // cached user is flagged as stale, like a realtime push would do
    expect(getItemRequests(env)).toMatchInlineSnapshot(`[]`);
    expect(env.getItemQueryState('users||2')?.refetchOnMount).toBe(
      'realtimeUpdate',
    );

    // A component that reads users missing from the list by id mounts, like a
    // "users map" that also shows who is not in the active list anymore
    const renders = createLoggerStore();
    renderHook(() => {
      const [user] = env.apiStore.useMultipleItems([{ payload: 'users||2' }], {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      });

      renders.add({ status: user?.status, user: describeUser(user?.data) });
    });
    await flushAllTimers();

    // The cached user is shown while it is refetched, instead of being served
    // as fresh forever
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (active)
      -> status: refetching ⋅ user: User 2 (active)
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`- itemId: 'users||2'`);
  });

  test('a mounted item hook refetches as soon as the list refetch drops its item', async () => {
    const env = createUsersEnv({
      // The user is also in a second loaded list, which is not refetched
      testScenario: { loaded: { queries: [activeUsersQuery, allUsersQuery] } },
    });

    const renders = renderUserHook(env, 'users||2');
    await flushAllTimers();
    expect(getItemRequests(env)).toMatchInlineSnapshot(`[]`);

    renders.addMark('User 2 deactivated on the server, active list refetched');
    deactivateUserOnServer(env, 2);
    act(() => {
      env.scheduleFetch('highPriority', activeUsersQuery);
    });
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (active)

      >>> User 2 deactivated on the server, active list refetched

      -> status: success ⋅ user: User 2 (active)
      -> status: refetching ⋅ user: User 2 (active)
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`- itemId: 'users||2'`);

    // The other list was not refetched, but its row shows the refetched user
    expect(getUsersInQuery(env, allUsersQuery)).toMatchInlineSnapshot(
      `['User 1 (active)', 'User 2 (inactive)', 'User 3 (active)', 'User 4 (active)']`,
    );
  });

  test('a hook of a partial resources store refetches the fields it reads of a dropped item', async () => {
    const env = createUsersEnv({ partialResources: listInferFieldsConfig });

    // The list is loaded with the fields its rows show
    const { unmount: unmountList } = renderHook(() =>
      env.apiStore.useListQuery(activeUsersQuery, {
        fields: ['name', 'active'],
      }),
    );
    await flushAllTimers();
    env.serverTable.clearFetchHistory();

    deactivateUserOnServer(env, 2);
    act(() => {
      env.apiStore.invalidateQueryAndItems({
        queryPayload: activeUsersQuery,
        itemPayload: false,
      });
    });
    await flushAllTimers();
    unmountList();

    // A component reading one of the fields the list had loaded mounts
    const renders = createLoggerStore();
    renderHook(() => {
      const { data, status } = env.apiStore.useItem('users||2', {
        fields: ['active'],
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      });

      renders.add({ status, active: data?.active });
    });
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ active: ✅
      -> status: refetching ⋅ active: ✅
      -> status: success ⋅ active: ❌
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`
      - fields: ['active']
        itemId: 'users||2'
    `);
  });

  test('another list that reloads only some fields of the dropped item does not keep its other fields fresh', async () => {
    const env = createUsersEnv({ partialResources: listInferFieldsConfig });

    // Two lists of the same table, each loading the fields its rows show
    renderHook(() => {
      env.apiStore.useListQuery(allUsersQuery, { fields: ['name'] });
      env.apiStore.useListQuery(activeUsersQuery, {
        fields: ['name', 'active'],
      });
    });
    await flushAllTimers();
    env.serverTable.clearFetchHistory();

    // Both lists are refetched at the same time: the list of all users
    // reloads only the name of User 2, and then the active users list comes
    // back without them
    deactivateUserOnServer(env, 2);
    act(() => {
      env.apiStore.invalidateQueryAndItems({
        queryPayload: (query) => query.tableId === 'users',
        itemPayload: false,
      });
    });
    await flushAllTimers();

    const renders = createLoggerStore();
    renderHook(() => {
      const { data, status } = env.apiStore.useItem('users||2', {
        fields: ['active'],
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      });

      renders.add({ status, active: data?.active });
    });
    await flushAllTimers();

    // The name reloaded by the other list says nothing about `active`
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ active: ✅
      -> status: refetching ⋅ active: ✅
      -> status: success ⋅ active: ❌
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`
      - fields: ['active']
        itemId: 'users||2'
    `);
  });

  test('a complete refetch split in chunks also invalidates the item it no longer has', async () => {
    const env = createUsersEnv({
      // Refetches of more than 2 items are split in parallel requests
      offsetPagination: { maxInvalidationLimit: 2 },
    });

    // The 4 active users are loaded in two pages
    env.scheduleFetch('highPriority', activeUsersQuery, 2);
    await flushAllTimers();
    env.apiStore.loadMore(activeUsersQuery, 2);
    await flushAllTimers();
    env.serverTable.clearFetchHistory();

    deactivateUserOnServer(env, 2);
    env.scheduleFetch('highPriority', activeUsersQuery, 4);
    await flushAllTimers();

    // The 4 loaded positions were refetched in two requests, and the last
    // one reports that the list is complete
    expect(
      env.serverTable
        .getRequestHistory('list', { includeTime: false })
        .map(({ returned_items }) => returned_items),
    ).toMatchInlineSnapshot(`[2, 1]`);
    expect(getUsersInQuery(env, activeUsersQuery)).toMatchInlineSnapshot(
      `['User 1 (active)', 'User 3 (active)', 'User 4 (active)']`,
    );

    const renders = renderUserHook(env, 'users||2');
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (active)
      -> status: refetching ⋅ user: User 2 (active)
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
  });

  test('an item deleted on the server stops being shown as successfully loaded', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
    });

    const renders = createLoggerStore();
    renderHook(() => {
      const { data, status, error } = env.apiStore.useItem('users||3', {
        disableRefetchOnMount: true,
        returnRefetchingStatus: true,
      });

      renders.add({ status, user: describeUser(data), error: error?.message });
    });
    await flushAllTimers();

    // Someone else deletes User 3, and the app only refetches the list
    renders.addMark('User 3 deleted on the server, list refetched');
    env.serverTable.removeItem('users||3');
    act(() => {
      env.scheduleFetch('highPriority', activeUsersQuery);
    });
    await flushAllTimers();

    // The refetch of the dropped item fails, as the item no longer exists
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 3 (active) ⋅ error: undefined

      >>> User 3 deleted on the server, list refetched

      -> status: success ⋅ user: User 3 (active) ⋅ error: undefined
      -> status: refetching ⋅ user: User 3 (active) ⋅ error: undefined
      -> status: error ⋅ user: User 3 (active) ⋅ error: Item not found: users||3
      "
    `);
  });
});

describe('items missing from a list for other reasons are not flagged', () => {
  test('a truncated result does not prove that a missing item changed', async () => {
    const env = createUsersEnv();

    // Only the first 2 of the 4 active users are loaded
    env.scheduleFetch('highPriority', activeUsersQuery, 2);
    await flushAllTimers();
    expect(env.apiStore.getQueryState(activeUsersQuery)?.hasMore).toBe(true);

    deactivateUserOnServer(env, 1);
    env.scheduleFetch('highPriority', activeUsersQuery, 2);
    await flushAllTimers();

    // User 1 left the loaded window, but the list has more items: an item
    // missing from a truncated result may just be past the window
    expect(getUsersInQuery(env, activeUsersQuery)).toMatchInlineSnapshot(
      `['User 2 (active)', 'User 3 (active)']`,
    );

    const renders = renderUserHook(env, 'users||1');
    await flushAllTimers();

    // The cached user is served as is, without an item request
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 1 (active)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`[]`);
  });

  test('loading the last page with load more does not flag the items of the previous pages', async () => {
    const env = createUsersEnv({
      offsetPagination: { maxInvalidationLimit: 100 },
    });

    // Page 1: users 1 and 2
    env.scheduleFetch('highPriority', activeUsersQuery, 2);
    await flushAllTimers();

    // Page 2 is the last one: its response has only users 3 and 4 and reports
    // that there are no more items
    env.apiStore.loadMore(activeUsersQuery, 2);
    await flushAllTimers();

    expect(env.apiStore.getQueryState(activeUsersQuery)?.hasMore).toBe(false);
    expect(getUsersInQuery(env, activeUsersQuery)).toMatchInlineSnapshot(
      `['User 1 (active)', 'User 2 (active)', 'User 3 (active)', 'User 4 (active)']`,
    );

    const renders = renderUserHook(env, 'users||1');
    await flushAllTimers();

    // Page 1 users are not in the page 2 response, and are still fresh
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 1 (active)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`[]`);
  });

  test('a predicate keeps the item that already has the change and refetches the others', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
      // A user that left the active list and is still cached as active is
      // the stale one; a user already cached as inactive needs no refetch
      invalidateDroppedItems: () => (user) => user.active === true,
    });

    // The user deactivates User 2 in this app: the mutation writes the final
    // state to the cached item, but the list is only updated by its refetch
    const mutation = env.performClientItemUpdateAction(
      'users||2',
      { active: false },
      { withOptimisticUpdate: true },
    );
    await flushAllTimers();
    await mutation;

    // Meanwhile someone else deactivated User 3
    deactivateUserOnServer(env, 3);

    // The list is revalidated and comes back without both users
    env.scheduleFetch('highPriority', activeUsersQuery);
    await flushAllTimers();
    expect(getUsersInQuery(env, activeUsersQuery)).toMatchInlineSnapshot(
      `['User 1 (active)', 'User 4 (active)']`,
    );

    const user2Renders = renderUserHook(env, 'users||2');
    const user3Renders = renderUserHook(env, 'users||3');
    await flushAllTimers();

    // User 2 already has the change: no request
    expect(user2Renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    // User 3 was cached as active: refetched
    expect(user3Renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 3 (active)
      -> status: refetching ⋅ user: User 3 (active)
      -> status: success ⋅ user: User 3 (inactive)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`- itemId: 'users||3'`);
  });

  test('an item removed from the list by an optimistic update keeps the data of its mutation', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
      optimisticListUpdates: [
        {
          queries: activeUsersQuery,
          filterItem: (user) => user.active === true,
        },
      ],
    });

    // The user deactivates User 2 in this app: the optimistic update removes
    // them from the active list before the server answers
    const mutation = env.performClientItemUpdateAction(
      'users||2',
      { active: false },
      { withOptimisticUpdate: true },
    );
    expect(getUsersInQuery(env, activeUsersQuery)).toMatchInlineSnapshot(
      `['User 1 (active)', 'User 3 (active)', 'User 4 (active)']`,
    );
    await flushAllTimers();
    await mutation;

    // The list refetch confirms the removal: User 2 was already out of the
    // list, so the response drops nothing
    env.scheduleFetch('highPriority', activeUsersQuery);
    await flushAllTimers();

    const renders = renderUserHook(env, 'users||2');
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`[]`);
  });

  test('an item deleted from the state stays deleted after the list refetch', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
    });

    // The app learns that User 3 was deleted (e.g. from a realtime event)
    env.serverTable.removeItem('users||3');
    act(() => {
      env.apiStore.deleteItemState('users||3');
    });

    env.scheduleFetch('highPriority', activeUsersQuery);
    await flushAllTimers();

    const renders = renderUserHook(env, 'users||3');
    await flushAllTimers();

    // The deleted item is not brought back by a refetch
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: deleted ⋅ user: null
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`[]`);
  });
});

describe('items fetched while the list request was in flight', () => {
  test('a realtime event that refetches the item and its list fetches the item once', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
      usesRealTimeUpdates: true,
    });

    renderHook(() => env.apiStore.useListQuery(activeUsersQuery));
    const renders = renderUserHook(env, 'users||2');
    await flushAllTimers();
    env.serverTable.clearFetchHistory();

    // The realtime event of the deactivation invalidates both the user and the
    // lists of the table, so the item is already being refetched when the list
    // comes back without it
    renders.addMark('realtime event: User 2 deactivated');
    act(() => {
      env.serverTable.setItem(
        'users||2',
        { id: 2, name: 'User 2', active: false },
        { triggerRTUEvent: true },
      );
    });
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (active)

      >>> realtime event: User 2 deactivated

      -> status: success ⋅ user: User 2 (active)
      -> status: refetching ⋅ user: User 2 (active)
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    // One list request and one item request: the dropped item is not fetched
    // a second time
    expect(
      env.serverTable
        .getRequestHistory('all', { includeTime: false })
        .map(({ _type }) => _type),
    ).toMatchInlineSnapshot(`['list', 'item']`);
  });

  test('an item whose request is still in flight when the list drops it is not fetched again', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
    });

    // A slow request of User 2 starts before the list request
    env.serverTable.setFetchDurations('users||2', 2_000);
    env.scheduleItemFetch('highPriority', 'users||2');
    await advanceTime(100);

    deactivateUserOnServer(env, 2);
    env.scheduleFetch('highPriority', activeUsersQuery);
    await flushAllTimers();

    // The list came back without User 2 while their request was in flight:
    // the item is left to that request, so no second one is made. Here the
    // request answers with the data the server has when it finishes; a server
    // that read the user before the change would answer with the old data,
    // a rare race the store does not cover
    expect(env.timelineString).toMatchInlineSnapshot(`
      "
      time  |
      0     | scheduled-fetch-triggered
      10ms  | 🔴 >fetch-started
      100ms | server-data-changed (value: {"active":false})
      .     | scheduled-fetch-triggered
      110ms | 🟠 >list-fetch-started
      910ms | 🟠 <list-fetch-finished (value: {"count":3})
      2.01s | 🔴 <fetch-finished (value: {"id":2,"name":"User 2","active":false})
      "
    `);

    const renders = renderUserHook(env, 'users||2');
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`- itemId: 'users||2'`);
  });

  test('an item fetched after the list request started is not flagged', async () => {
    const env = createUsersEnv({
      testScenario: { loaded: { queries: [activeUsersQuery] } },
    });

    deactivateUserOnServer(env, 2);

    // The list request starts first and takes 800ms
    env.scheduleFetch('highPriority', activeUsersQuery);
    await advanceTime(100);

    // While it is in flight, User 2 is fetched and comes back deactivated
    env.serverTable.setFetchDurations('users||2', 200);
    env.scheduleItemFetch('highPriority', 'users||2');
    await flushAllTimers();

    expect(env.timelineString).toMatchInlineSnapshot(`
      "
      time  |
      0     | server-data-changed (value: {"active":false})
      .     | scheduled-fetch-triggered
      10ms  | 🔴 >list-fetch-started
      100ms | scheduled-fetch-triggered
      110ms | 🟠 >fetch-started
      310ms | 🟠 <fetch-finished (value: {"id":2,"name":"User 2","active":false})
      810ms | 🔴 <list-fetch-finished (value: {"count":3})
      "
    `);

    // The list dropped User 2, but their data is newer than the list request
    const renders = renderUserHook(env, 'users||2');
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    expect(getItemRequests(env)).toMatchInlineSnapshot(`
      - itemId: 'users||2'
    `);
  });
});

describe('browser tabs', () => {
  test('a tab that receives the refetched list from another tab also refetches the dropped item', async () => {
    const transportFactory = createInMemoryBrowserTabsTransportFactory();
    const id = getNextStoreId('list-query-dropped-items');
    const sharedServerTableState =
      createSharedListQueryServerTableState(createUsers());

    const envA = createUsersEnv({
      id,
      sharedServerTableState,
      browserTabsTransportFactory: transportFactory,
      testScenario: { loaded: { queries: [activeUsersQuery] } },
    });
    const envB = createUsersEnv({
      id,
      sharedServerTableState,
      browserTabsTransportFactory: transportFactory,
      testScenario: { loaded: { queries: [activeUsersQuery] } },
    });

    // Tab A refetches the list after User 2 was deactivated. Tab B makes no
    // list request: it receives the result of tab A
    deactivateUserOnServer(envA, 2);
    envA.scheduleFetch('highPriority', activeUsersQuery);
    await flushAllTimers();

    expect(getUsersInQuery(envB, activeUsersQuery)).toMatchInlineSnapshot(
      `['User 1 (active)', 'User 3 (active)', 'User 4 (active)']`,
    );
    expect(envB.serverTable.getRequestHistory('all')).toMatchInlineSnapshot(
      `[]`,
    );
    // Tab B flags its own cached User 2, with the priority of an explicit
    // invalidation as this store has no real-time updates
    expect(envB.getItemQueryState('users||2')?.refetchOnMount).toBe(
      'highPriority',
    );

    // A component of tab B reads User 2 by id
    const renders = renderUserHook(envB, 'users||2');
    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (active)
      -> status: refetching ⋅ user: User 2 (active)
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    expect(getItemRequests(envB)).toMatchInlineSnapshot(`- itemId: 'users||2'`);
  });

  test('a tab that shows the dropped item without having its list loaded refetches it too', async () => {
    const transportFactory = createInMemoryBrowserTabsTransportFactory();
    const id = getNextStoreId('list-query-dropped-items-detail-tab');
    const sharedServerTableState =
      createSharedListQueryServerTableState(createUsers());

    const envA = createUsersEnv({
      id,
      sharedServerTableState,
      browserTabsTransportFactory: transportFactory,
      testScenario: { loaded: { queries: [activeUsersQuery] } },
    });
    // Tab B only has User 2 cached, e.g. it is on the page of that user
    const envB = createUsersEnv({
      id,
      sharedServerTableState,
      browserTabsTransportFactory: transportFactory,
      testScenario: { loaded: { items: ['users||2'] } },
    });

    const renders = renderUserHook(envB, 'users||2');
    await flushAllTimers();

    renders.addMark('tab A refetches the list after User 2 was deactivated');
    deactivateUserOnServer(envA, 2);
    act(() => {
      envA.scheduleFetch('highPriority', activeUsersQuery);
    });
    await flushAllTimers();

    // Tab B has no use for the list, but it learns that User 2 changed
    expect(envB.apiStore.getQueryState(activeUsersQuery)).toBeUndefined();
    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> status: success ⋅ user: User 2 (active)

      >>> tab A refetches the list after User 2 was deactivated

      -> status: success ⋅ user: User 2 (active)
      -> status: refetching ⋅ user: User 2 (active)
      -> status: success ⋅ user: User 2 (inactive)
      "
    `);
    expect(getItemRequests(envB)).toMatchInlineSnapshot(`- itemId: 'users||2'`);
  });
});
