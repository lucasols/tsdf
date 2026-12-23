import { createLoggerStore } from '@ls-stack/utils/testUtils';
import { act, cleanup, renderHook } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { Store } from 't-state';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { IsOffScreenContext } from '../../src/isOffScreenContext';
import { createCollectionStoreTestEnv } from '../mocks/collectionStoreTestEnv';
import { createDocumentStoreTestEnv } from '../mocks/documentStoreTestEnv';
import {
  createListQueryStoreTestEnv,
  type Tables,
} from '../mocks/listQueryStoreTestEnv';
import { TEST_INITIAL_TIME } from '../mocks/testEnvUtils';
import { flushAllTimers, range } from '../utils/genericTestUtils';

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

type Todo = { title: string; completed: boolean };
const defaultTodo: Todo = { title: 'todo', completed: false };

const initialServerData: Tables = {
  users: range(1, 5).map((id) => ({ id, name: `User ${id}` })),
  products: range(1, 3).map((id) => ({ id, name: `Product ${id}` })),
};

function createWrapper(isOffScreen: boolean) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <IsOffScreenContext.Provider value={isOffScreen}>
        {children}
      </IsOffScreenContext.Provider>
    );
  };
}

type StoreValue = { hello: string };

describe('document store', () => {
  test('context isOffScreen=true prevents fetching', async () => {
    const env = createDocumentStoreTestEnv<StoreValue>({ hello: 'world' });

    const renders = createLoggerStore();

    renderHook(
      () => {
        const result = env.apiStore.useDocument({ returnIdleStatus: true });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: idle
      "
    `);
    expect(env.serverMock.numOfFinishedFetches).toBe(0);
  });

  test('explicit isOffScreen: false overrides context isOffScreen=true', async () => {
    const env = createDocumentStoreTestEnv<StoreValue>({ hello: 'world' });

    const renders = createLoggerStore();

    renderHook(
      () => {
        const result = env.apiStore.useDocument({ isOffScreen: false });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: loading
      -> data: {hello:world} ⋅ status: success
      "
    `);
    expect(env.serverMock.numOfFinishedFetches).toBe(1);
  });

  test('context isOffScreen=true skips invalidation events', async () => {
    const env = createDocumentStoreTestEnv<StoreValue>(
      { hello: 'world' },
      { testScenario: 'loaded', usesRealTimeUpdates: true },
    );

    const renders = createLoggerStore();

    renderHook(
      () => {
        const result = env.apiStore.useDocument({
          returnRefetchingStatus: true,
          disableRefetchOnMount: true,
        });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    renders.addMark('server update (should be ignored)');

    act(() => {
      env.emulateExternalRTU({ hello: 'updated' });
    });

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: {hello:world} ⋅ status: success

      >>> server update (should be ignored)
      "
    `);
    expect(env.serverMock.numOfFinishedFetches).toBe(0);
  });
});

describe('collection store', () => {
  test('context isOffScreen=true prevents fetching', async () => {
    const env = createCollectionStoreTestEnv<Todo>({ '1': defaultTodo });

    const renders = createLoggerStore({ rejectKeys: ['queryMetadata'] });

    renderHook(
      () => {
        const result = env.apiStore.useItem('1', { returnIdleStatus: true });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: idle
      "
    `);
    expect(env.serverTable.numOfFinishedFetches).toBe(0);
  });

  test('explicit isOffScreen: false overrides context isOffScreen=true', async () => {
    const env = createCollectionStoreTestEnv<Todo>({ '1': defaultTodo });

    const renders = createLoggerStore({ rejectKeys: ['queryMetadata'] });

    renderHook(
      () => {
        const result = env.apiStore.useItem('1', { isOffScreen: false });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: loading
      -> data: {title:todo, completed:❌} ⋅ status: success
      "
    `);
    expect(env.serverTable.numOfFinishedFetches).toBe(1);
  });

  test('context isOffScreen=true skips invalidation events', async () => {
    const env = createCollectionStoreTestEnv<Todo>(
      { '1': defaultTodo },
      { testScenario: 'loaded', usesRealTimeUpdates: true },
    );

    const renders = createLoggerStore({ rejectKeys: ['queryMetadata'] });

    renderHook(
      () => {
        const result = env.apiStore.useItem('1', {
          returnRefetchingStatus: true,
          disableRefetchOnMount: true,
        });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    renders.addMark('server update (should be ignored)');

    act(() => {
      env.serverTable.setItem(
        '1',
        { title: '✅', completed: true },
        { triggerRTUEvent: true },
      );
    });

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: {title:todo, completed:❌} ⋅ status: success

      >>> server update (should be ignored)
      "
    `);
    expect(env.serverTable.numOfFinishedFetches).toBe(0);
  });
});

describe('list query store', () => {
  test('context isOffScreen=true prevents useListQuery fetching', async () => {
    const env = createListQueryStoreTestEnv(initialServerData);

    const renders = createLoggerStore({ rejectKeys: ['queryMetadata'] });

    renderHook(
      () => {
        const result = env.apiStore.useListQuery(
          { tableId: 'users' },
          { returnIdleStatus: true },
        );
        renders.add({ items: result.items.length, status: result.status });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> items: 0 ⋅ status: idle
      "
    `);
    expect(env.serverTable.numOfFinishedFetches).toBe(0);
  });

  test('explicit isOffScreen: false overrides context for useListQuery', async () => {
    const env = createListQueryStoreTestEnv(initialServerData);

    const renders = createLoggerStore({ rejectKeys: ['queryMetadata'] });

    renderHook(
      () => {
        const result = env.apiStore.useListQuery(
          { tableId: 'users' },
          { isOffScreen: false },
        );
        renders.add({ items: result.items.length, status: result.status });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> items: 0 ⋅ status: loading
      -> items: 5 ⋅ status: success
      "
    `);
    expect(env.serverTable.numOfFinishedFetches).toBe(1);
  });

  test('context isOffScreen=true prevents useItem fetching', async () => {
    const env = createListQueryStoreTestEnv(initialServerData);

    const renders = createLoggerStore({ rejectKeys: ['queryMetadata'] });

    renderHook(
      () => {
        const result = env.apiStore.useItem('users||1', {
          returnIdleStatus: true,
        });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: idle
      "
    `);
    expect(env.serverTable.numOfFinishedFetches).toBe(0);
  });
});

describe('dynamic toggle', () => {
  test('switching context from true to false resumes fetching', async () => {
    const env = createDocumentStoreTestEnv<StoreValue>({ hello: 'world' });

    const renders = createLoggerStore();

    renderHook(
      () => {
        const result = env.apiStore.useDocument({ returnIdleStatus: true });
        renders.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(true) },
    );

    await flushAllTimers();

    renders.addMark('enable fetching');

    // We need to re-render with a new wrapper that provides false
    cleanup();

    const renders2 = createLoggerStore();

    renderHook(
      () => {
        const result = env.apiStore.useDocument();
        renders2.add({
          data: result.data?.value ?? null,
          status: result.status,
        });
      },
      { wrapper: createWrapper(false) },
    );

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: idle

      >>> enable fetching
      "
    `);

    expect(renders2.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: loading
      -> data: {hello:world} ⋅ status: success
      "
    `);
  });
});

describe('no provider', () => {
  test('hooks work normally without context provider (backward compatibility)', async () => {
    const env = createDocumentStoreTestEnv<StoreValue>({ hello: 'world' });

    const renders = createLoggerStore();

    renderHook(() => {
      const result = env.apiStore.useDocument();
      renders.add({ data: result.data?.value ?? null, status: result.status });
    });

    await flushAllTimers();

    expect(renders.changesSnapshot).toMatchInlineSnapshot(`
      "
      -> data: null ⋅ status: loading
      -> data: {hello:world} ⋅ status: success
      "
    `);
    expect(env.serverMock.numOfFinishedFetches).toBe(1);
  });
});

/**
 * Provider whose value changes without re-rendering its children, so a consumer
 * only re-renders on a change if it is subscribed to the context.
 */
function createToggleableContext(initialIsOffScreen: boolean) {
  const contextStore = new Store({ state: initialIsOffScreen });

  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <IsOffScreenContext.Provider value={contextStore.useState()}>
        {children}
      </IsOffScreenContext.Provider>
    );
  }

  return {
    Wrapper,
    setIsOffScreen: (isOffScreen: boolean) => {
      act(() => {
        contextStore.setState(isOffScreen);
      });
    },
  };
}

function createLoadedDocumentEnv() {
  const env = createDocumentStoreTestEnv<StoreValue>(
    { hello: 'world' },
    { testScenario: 'loaded' },
  );
  return {
    apiStore: env.apiStore,
    invalidateAll: () => env.apiStore.invalidateData(),
    getFetchCount: () => env.serverMock.numOfFinishedFetches,
  };
}

function createLoadedCollectionEnv() {
  const env = createCollectionStoreTestEnv<Todo>(
    { '1': defaultTodo, '2': defaultTodo },
    { testScenario: 'loaded' },
  );
  return {
    apiStore: env.apiStore,
    serverTable: env.serverTable,
    invalidateAll: () => env.apiStore.invalidateItem(() => true),
    getFetchCount: () => env.serverTable.numOfFinishedFetches,
  };
}

function createLoadedListQueryEnv() {
  const env = createListQueryStoreTestEnv(initialServerData, {
    testScenario: { loaded: { tables: ['users', 'products'] } },
  });
  return {
    apiStore: env.apiStore,
    serverTable: env.serverTable,
    invalidateAll: () =>
      env.apiStore.invalidateQueryAndItems({
        itemPayload: () => true,
        queryPayload: () => true,
      }),
    getFetchCount: () => env.serverTable.numOfFinishedFetches,
  };
}

type HookSetup = {
  /** Reads one loaded resource, so each refetch is a single request. */
  useStoreHook: (isOffScreen: boolean | undefined) => void;
  invalidateAll: () => void;
  getFetchCount: () => number;
};

const hookCases: { name: string; setup: () => HookSetup }[] = [
  {
    name: 'document useDocument',
    setup: () => {
      const env = createLoadedDocumentEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useDocument({ isOffScreen });
        },
      };
    },
  },
  {
    name: 'collection useItem',
    setup: () => {
      const env = createLoadedCollectionEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useItem('1', { isOffScreen });
        },
      };
    },
  },
  {
    name: 'collection useMultipleItems (hook option)',
    setup: () => {
      const env = createLoadedCollectionEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useMultipleItems([{ payload: '1' }], { isOffScreen });
        },
      };
    },
  },
  {
    name: 'collection useMultipleItems (item option)',
    setup: () => {
      const env = createLoadedCollectionEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useMultipleItems([{ payload: '1', isOffScreen }]);
        },
      };
    },
  },
  {
    name: 'list query useItem',
    setup: () => {
      const env = createLoadedListQueryEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useItem('users||1', { isOffScreen });
        },
      };
    },
  },
  {
    name: 'list query useMultipleItems (hook option)',
    setup: () => {
      const env = createLoadedListQueryEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useMultipleItems([{ payload: 'users||1' }], {
            isOffScreen,
          });
        },
      };
    },
  },
  {
    name: 'list query useMultipleItems (item option)',
    setup: () => {
      const env = createLoadedListQueryEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useMultipleItems([{ payload: 'users||1', isOffScreen }]);
        },
      };
    },
  },
  {
    name: 'list query useListQuery',
    setup: () => {
      const env = createLoadedListQueryEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useListQuery({ tableId: 'users' }, { isOffScreen });
        },
      };
    },
  },
  {
    name: 'list query useMultipleListQueries (hook option)',
    setup: () => {
      const env = createLoadedListQueryEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useMultipleListQueries(
            [{ payload: { tableId: 'users' } }],
            { isOffScreen },
          );
        },
      };
    },
  },
  {
    name: 'list query useMultipleListQueries (item option)',
    setup: () => {
      const env = createLoadedListQueryEnv();
      return {
        ...env,
        useStoreHook: (isOffScreen) => {
          env.apiStore.useMultipleListQueries([
            { payload: { tableId: 'users' }, isOffScreen },
          ]);
        },
      };
    },
  },
];

describe.each(hookCases)('context changes: $name', ({ setup }) => {
  /** Renders the hook and settles the mount refetch of the loaded data. */
  async function renderStoreHook(
    contextIsOffScreen: boolean,
    initialIsOffScreen: boolean | undefined,
  ) {
    const { useStoreHook, invalidateAll, getFetchCount } = setup();
    const { Wrapper, setIsOffScreen } =
      createToggleableContext(contextIsOffScreen);
    let renderCount = 0;

    const { rerender } = renderHook(
      ({ isOffScreen }: { isOffScreen: boolean | undefined }) => {
        renderCount++;
        useStoreHook(isOffScreen);
      },
      { wrapper: Wrapper, initialProps: { isOffScreen: initialIsOffScreen } },
    );
    await flushAllTimers();

    return {
      setContext: setIsOffScreen,
      setOption: (isOffScreen: boolean | undefined) =>
        rerender({ isOffScreen }),
      /** Renders caused by `action`. */
      countRenders: (action: () => void) => {
        const before = renderCount;
        action();
        return renderCount - before;
      },
      /** Requests caused by `action`. */
      countFetches: async (action: () => void) => {
        const before = getFetchCount();
        act(action);
        await flushAllTimers();
        return getFetchCount() - before;
      },
      invalidateAll,
    };
  }

  test.each([true, false])(
    'explicit isOffScreen: %s does not re-render when the context changes',
    async (isOffScreen) => {
      const hook = await renderStoreHook(false, isOffScreen);

      expect(hook.countRenders(() => hook.setContext(true))).toBe(0);
      expect(hook.countRenders(() => hook.setContext(false))).toBe(0);
    },
  );

  test('without an explicit isOffScreen the hook follows the context', async () => {
    const hook = await renderStoreHook(false, undefined);

    // Off-screen: the invalidation is not fetched yet
    expect(hook.countRenders(() => hook.setContext(true))).toBe(1);
    expect(await hook.countFetches(hook.invalidateAll)).toBe(0);

    // Back on-screen: the pending invalidation is fetched
    expect(await hook.countFetches(() => hook.setContext(false))).toBe(1);
  });

  test('switching between explicit and undefined starts and stops following the context', async () => {
    const hook = await renderStoreHook(true, false);

    // Explicit `false` wins over the off-screen context
    expect(await hook.countFetches(hook.invalidateAll)).toBe(1);

    // Explicit -> undefined: the off-screen context applies right away
    hook.setOption(undefined);
    expect(await hook.countFetches(hook.invalidateAll)).toBe(0);

    // The hook is now subscribed, so the context change resumes fetching
    expect(await hook.countFetches(() => hook.setContext(false))).toBe(1);

    // Undefined -> explicit: context changes are ignored again
    hook.setOption(false);
    expect(hook.countRenders(() => hook.setContext(true))).toBe(0);
    expect(await hook.countFetches(hook.invalidateAll)).toBe(1);
  });
});

type FetchHistoryEntry =
  | { type: 'fetch'; itemId: string }
  | { type: 'list'; results: { itemId: string }[] | 'aborted' };

/** Returns a function that gives the resources requested since its last call. */
function createRequestReader(serverTable: {
  fetchHistory: readonly FetchHistoryEntry[];
}) {
  let readCount = 0;

  return () => {
    const entries = serverTable.fetchHistory.slice(readCount);
    readCount = serverTable.fetchHistory.length;

    return entries.map((entry) => {
      if (entry.type === 'fetch') return entry.itemId;
      // Lists are identified by the table of the items they returned
      if (entry.results === 'aborted') return 'aborted';
      return entry.results[0]?.itemId.split('||')[0];
    });
  };
}

describe('only some items have an explicit isOffScreen', () => {
  const cases: {
    name: string;
    setup: () => {
      /** The first item is explicitly on-screen, the second has no value. */
      useStoreHook: () => void;
      invalidateAll: () => void;
      takeRequests: () => (string | undefined)[];
    };
    explicitItem: string;
    contextItem: string;
  }[] = [
    {
      name: 'collection useMultipleItems',
      explicitItem: '1',
      contextItem: '2',
      setup: () => {
        const env = createLoadedCollectionEnv();
        return {
          invalidateAll: env.invalidateAll,
          useStoreHook: () => {
            env.apiStore.useMultipleItems([
              { payload: '1', isOffScreen: false },
              { payload: '2' },
            ]);
          },
          takeRequests: createRequestReader(env.serverTable),
        };
      },
    },
    {
      name: 'list query useMultipleItems',
      explicitItem: 'users||1',
      contextItem: 'users||2',
      setup: () => {
        const env = createLoadedListQueryEnv();
        return {
          invalidateAll: env.invalidateAll,
          useStoreHook: () => {
            env.apiStore.useMultipleItems([
              { payload: 'users||1', isOffScreen: false },
              { payload: 'users||2' },
            ]);
          },
          takeRequests: createRequestReader(env.serverTable),
        };
      },
    },
    {
      name: 'list query useMultipleListQueries',
      explicitItem: 'users',
      contextItem: 'products',
      setup: () => {
        const env = createLoadedListQueryEnv();
        return {
          invalidateAll: env.invalidateAll,
          useStoreHook: () => {
            env.apiStore.useMultipleListQueries([
              { payload: { tableId: 'users' }, isOffScreen: false },
              { payload: { tableId: 'products' } },
            ]);
          },
          takeRequests: createRequestReader(env.serverTable),
        };
      },
    },
  ];

  test.each(cases)(
    '$name: only the items without a value follow the context',
    async ({ setup, explicitItem, contextItem }) => {
      const { useStoreHook, invalidateAll, takeRequests } = setup();
      // Named by role, so all the cases share the same snapshots
      const takeRequestedItems = () =>
        takeRequests().map((request) => {
          if (request === explicitItem) return 'explicit item';
          if (request === contextItem) return 'context item';
          return request;
        });
      const { Wrapper, setIsOffScreen } = createToggleableContext(false);

      renderHook(() => useStoreHook(), { wrapper: Wrapper });
      await flushAllTimers();
      takeRequestedItems();

      // Both items are on-screen
      act(invalidateAll);
      await flushAllTimers();
      expect(takeRequestedItems()).toMatchInlineSnapshot(
        `['explicit item', 'context item']`,
      );

      // Off-screen context: only the explicitly on-screen item is refetched
      setIsOffScreen(true);
      act(invalidateAll);
      await flushAllTimers();
      expect(takeRequestedItems()).toMatchInlineSnapshot(`['explicit item']`);

      // Back on-screen: the other item catches up
      setIsOffScreen(false);
      await flushAllTimers();
      expect(takeRequestedItems()).toMatchInlineSnapshot(`['context item']`);
    },
  );
});
