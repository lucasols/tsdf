import { rc_string } from 'runcheck';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createStoreManager } from '../../src/storeManager';
import { createOfflineNetworkMock } from '../../src/testing';
import { createListQueryStoreTestEnv } from '../mocks/listQueryStoreTestEnv';
import { TEST_INITIAL_TIME, normalizeError } from '../mocks/testEnvUtils';
import { flushAllTimers } from '../utils/genericTestUtils';
import {
  getOfflineQueueEntries,
  type PatchUserOperations,
  userPatchSchema,
  userRowSchema,
} from './offlineReplayTestShared';
import { listQueryQueryPayloadSchema } from './offlineTestShared';

// An online edit of an existing record (an offline-enabled mutation that runs
// directly, like a form save) while the app clears or switches its session
// key: a logout, another request finding the token invalid, another user
// logging in in another tab. The caller gets the outcome of the request
// itself: a save the server applied succeeds, and a rejected one fails with
// the server's error.

let network = createOfflineNetworkMock();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TEST_INITIAL_TIME);
  network = createOfflineNetworkMock();
  network.install();
  localStorage.clear();
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  localStorage.clear();
});

const storeName = 'records-session-change';
const orgASession = 'org-a:user-1';
const orgBSession = 'org-b:user-1';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createEnv() {
  let sessionKey: string | false = orgASession;
  let tokenIsValid = true;
  /** Writes the server applied, in order */
  const serverWrites: string[] = [];
  /** Errors passed to the store manager's `onMutationError` (the app's toast) */
  const reportedErrors: unknown[] = [];

  const env: ReturnType<
    typeof createListQueryStoreTestEnv<
      { id: number; name: string },
      false,
      false,
      PatchUserOperations
    >
  > = createListQueryStoreTestEnv<
    { id: number; name: string },
    false,
    false,
    PatchUserOperations
  >(
    { users: [{ id: 1, name: 'Ada' }] },
    {
      id: storeName,
      getSessionKey: () => sessionKey,
      storeManager: createStoreManager({
        errorNormalizer: normalizeError,
        getSessionKey: () => sessionKey,
        onMutationError: (error) => {
          reportedErrors.push(error);
        },
        // The session gate is open, so the edit runs through the offline
        // runtime and could fall back to the queue
        offlineSession: { network: network.config },
      }),
      testScenario: { loaded: { queries: [{ tableId: 'users' }] } },
      persistentStorage: {
        adapter: 'local-sync',
        schema: userRowSchema,
        itemPayloadSchema: rc_string,
        queryPayloadSchema: listQueryQueryPayloadSchema,
        offline: {
          operations: {
            patchUserName: {
              inputSchema: userPatchSchema,
              kind: 'update',
              getEntityRefs: ({ input }) => [input.itemId],
              // Counted as a server write, which none of these tests expect
              execute: ({ input }) => {
                serverWrites.push(`replay: ${input.name}`);
                return Promise.resolve();
              },
              onSuccessExecute: () => {},
            },
          },
        },
      },
    },
  );

  /**
   * The edit: the request reaches the server after 200ms, the server applies
   * it, and its response takes 600ms more. A request with a revoked token is
   * rejected without a write, and the app logs out (clears the session key)
   * while handling that error, before the mutation fails with it.
   */
  function saveName(name: string) {
    return env.apiStore.performMutation('users||1', {
      optimisticUpdate: () => {
        env.apiStore.updateItemState('users||1', (item) => ({ ...item, name }));
      },
      revalidateOnSuccess: false,
      mutation: async () => {
        await sleep(200);
        if (!tokenIsValid) {
          sessionKey = false;
          throw new Error('Invalid token');
        }
        env.serverTable.updateItem('users||1', { name });
        serverWrites.push(`direct: ${name}`);
        await sleep(600);
        return { name };
      },
      offline: {
        operation: 'patchUserName',
        input: { itemId: 'users||1', name },
      },
    });
  }

  function getOutcome(result: Awaited<ReturnType<typeof saveName>>) {
    return {
      result: result.ok
        ? { ok: true, value: result.value }
        : result.error.kind === 'skipped'
          ? { ok: false, error: 'skipped' }
          : {
              ok: false,
              error: {
                name: result.error.name,
                id: result.error.id,
                message: result.error.message,
              },
            },
      // What the UI shows for the record
      storeName: env.apiStore.getItemState('users||1')?.name,
      serverName: env.serverTable.get('users||1')?.name,
      serverWrites,
      reportedErrors: reportedErrors.length,
      queuedInOrgA: getOfflineQueueEntries(orgASession, storeName).length,
      queuedInOrgB: getOfflineQueueEntries(orgBSession, storeName).length,
    };
  }

  return {
    saveName,
    getOutcome,
    setSessionKey: (key: string | false) => {
      sessionKey = key;
    },
    revokeToken: () => {
      tokenIsValid = false;
    },
  };
}

test('with a stable session the edit succeeds and is written once', async () => {
  const { saveName, getOutcome } = createEnv();
  await flushAllTimers();

  const save = saveName('Grace');
  await flushAllTimers();

  expect(getOutcome(await save)).toMatchInlineSnapshot(`
    queuedInOrgA: 0
    queuedInOrgB: 0
    reportedErrors: 0
    result:
      ok: '✅'
      value:
        data: { name: 'Grace' }
        kind: 'online'

    serverName: 'Grace'
    serverWrites: ['direct: Grace']
    storeName: 'Grace'
  `);
});

for (const change of ['cleared', 'switched'] as const) {
  test(`session ${change} after the server applied the edit, before its response: the edit succeeds and keeps the saved value`, async () => {
    const { saveName, getOutcome, setSessionKey } = createEnv();
    await flushAllTimers();

    const save = saveName('Grace');
    // The server applies the edit at 200ms. At 400ms, while its response is
    // still on the way, the session is cleared (a logout) or another session
    // becomes the active one
    setTimeout(
      () => setSessionKey(change === 'cleared' ? false : orgBSession),
      400,
    );
    await flushAllTimers();

    // The caller is told the save succeeded and the UI keeps the saved value:
    // no error toast, no rollback of a change the server has, and nothing
    // queued that would send it again in either session
    expect(getOutcome(await save)).toMatchInlineSnapshot(`
      queuedInOrgA: 0
      queuedInOrgB: 0
      reportedErrors: 0
      result:
        ok: '✅'
        value:
          data: { name: 'Grace' }
          kind: 'online'

      serverName: 'Grace'
      serverWrites: ['direct: Grace']
      storeName: 'Grace'
    `);
  });
}

test('the server rejects the token and the app logs out while handling it: the edit fails with the server error', async () => {
  const { saveName, getOutcome, revokeToken } = createEnv();
  await flushAllTimers();

  // The token was revoked on the server, which the app learns from this
  // request: it clears the session while building the request error
  revokeToken();
  const save = saveName('Grace');
  await flushAllTimers();

  // The caller gets the server's error, not a session error that hides it,
  // and the optimistic value is rolled back since nothing was written
  expect(getOutcome(await save)).toMatchInlineSnapshot(`
    queuedInOrgA: 0
    queuedInOrgB: 0
    reportedErrors: 1

    result:
      error: { id: 'fetch-error', message: 'Invalid token', name: 'StoreMutationError' }
      ok: '❌'

    serverName: 'Ada'
    serverWrites: []
    storeName: 'Ada'
  `);
});

test('with the session cleared before the edit starts, it runs as a plain online mutation and fails with the server error', async () => {
  const { saveName, getOutcome, setSessionKey, revokeToken } = createEnv();
  await flushAllTimers();

  // Logged out before the save, so the request is sent without the offline
  // runtime and the server rejects its token
  setSessionKey(false);
  revokeToken();
  const save = saveName('Grace');
  await flushAllTimers();

  expect(getOutcome(await save)).toMatchInlineSnapshot(`
    queuedInOrgA: 0
    queuedInOrgB: 0
    reportedErrors: 1

    result:
      error: { id: 'fetch-error', message: 'Invalid token', name: 'StoreMutationError' }
      ok: '❌'

    serverName: 'Ada'
    serverWrites: []
    storeName: 'Ada'
  `);
});
