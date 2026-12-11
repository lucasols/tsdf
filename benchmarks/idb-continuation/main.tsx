/**
 * Page of the IndexedDB continuation benchmark, see `run.ts`.
 *
 * It mirrors how a large app uses a list query store: one store of table
 * records persisted in IndexedDB with large byte budgets, an `ignoreItems`
 * filter and partial resources, an app page with several blocks (tables and a
 * kanban) that all re-query when the search filter changes, and thousands of
 * records of other tables already loaded.
 */
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { rc_object, rc_record, rc_string, rc_unknown } from 'runcheck';
import { indexedDbPersistentStorage } from '../../src/indexed-db-storage';
import {
  createListQueryStore,
  createStoreManager,
  type StoreError,
} from '../../src/main';

type TableRecord = { id: string; values: Record<string, unknown> };

type RecordsQueryPayload = {
  tableId: string;
  search?: string;
  kanbanColumn?: string;
};

type RecordPayload = { tableId: string; recordId: string };

type BenchLongScript = {
  duration: number;
  forcedStyleAndLayoutDuration: number;
  frameDuration: number;
  invoker: string;
  startTime: number;
};

declare global {
  interface Window {
    __bench: {
      longScripts: BenchLongScript[];
      /** Spins the CPU in a named function, to align profile timestamps */
      calibrate: () => { end: number; start: number };
      isSettled: () => boolean;
      marks: Array<{ name: string; time: number }>;
    };
  }
}

const params = new URLSearchParams(window.location.search);

function getNumberParam(name: string, defaultValue: number): number {
  const value = params.get(name);
  return value === null ? defaultValue : Number(value);
}

const TABLE_BLOCKS = getNumberParam('tables', 4);
const KANBAN_COLUMNS = getNumberParam('kanbanColumns', 6);
const TABLE_PAGE_SIZE = getNumberParam('pageSize', 50);
const KANBAN_PAGE_SIZE = getNumberParam('kanbanPageSize', 20);
const BACKGROUND_TABLES = getNumberParam('backgroundTables', 10);
const BACKGROUND_TABLE_SIZE = getNumberParam('backgroundTableSize', 400);
const RECORD_FIELDS = getNumberParam('fields', 40);
const ROWS_PER_TABLE = 2000;
const SEARCH_DEBOUNCE_MS = 300;

function hash(value: string): number {
  let result = 2166136261;
  for (let index = 0; index < value.length; index++) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16777619);
  }
  return result >>> 0;
}

function createRecord(tableId: string, rowIndex: number): TableRecord {
  const recordId = String(rowIndex + 1);
  const values: Record<string, unknown> = {
    [`id_${tableId}`]: rowIndex + 1,
    jestor_object_label: `Record ${recordId} of ${tableId}`,
  };

  for (let fieldIndex = 0; fieldIndex < RECORD_FIELDS; fieldIndex++) {
    const seed = hash(`${tableId}:${rowIndex}:${fieldIndex}`);
    switch (fieldIndex % 5) {
      case 0:
        values[`text_${fieldIndex}`] =
          `Lorem ipsum dolor sit amet ${seed.toString(36)} consectetur`;
        break;
      case 1:
        values[`number_${fieldIndex}`] = seed % 100_000;
        break;
      case 2:
        values[`date_${fieldIndex}`] = new Date(
          1_700_000_000_000 + (seed % 10_000_000) * 1000,
        ).toISOString();
        break;
      case 3:
        values[`ref_${fieldIndex}`] = {
          id: seed % 5000,
          label: `Connected ${seed % 5000}`,
          table: `table_${fieldIndex}`,
        };
        break;
      default:
        values[`tags_${fieldIndex}`] = [
          `tag-${seed % 7}`,
          `tag-${seed % 11}`,
          `tag-${seed % 13}`,
        ];
    }
  }

  return { id: recordId, values };
}

const recordsCache = new Map<string, TableRecord[]>();

function getTableRecords(tableId: string): TableRecord[] {
  let records = recordsCache.get(tableId);
  if (!records) {
    records = Array.from({ length: ROWS_PER_TABLE }, (_, rowIndex) =>
      createRecord(tableId, rowIndex),
    );
    recordsCache.set(tableId, records);
  }
  return records;
}

function getQueryRecords(payload: RecordsQueryPayload): TableRecord[] {
  let records = getTableRecords(payload.tableId);
  const { kanbanColumn, search } = payload;

  if (kanbanColumn !== undefined) {
    records = records.filter(
      (record) =>
        hash(`${record.id}:column`) % KANBAN_COLUMNS === Number(kanbanColumn),
    );
  }

  // Each typed character narrows the results, like a real search
  if (search) {
    records = records.filter(
      (record) => hash(`${record.id}:${search.length}`) % 3 !== 0,
    );
  }

  return records;
}

/** Waits for a response of the server, like a request to a real API */
async function apiLatency(ms: number): Promise<void> {
  await (await fetch(`/api/delay?ms=${ms}`)).json();
}

function normalizeError(error: Error): StoreError {
  return { code: 500, id: 'bench-error', message: error.message };
}

const recordsStore = createListQueryStore<
  TableRecord,
  RecordsQueryPayload,
  RecordPayload,
  true,
  true
>({
  id: 'benchRecords',
  storeManager: createStoreManager({
    getSessionKey: () => 'bench-session',
    errorNormalizer: normalizeError,
  }),
  async fetchListFn(payload, { limit, offset }) {
    // Each block answers at its own time, like separate API requests
    await apiLatency(80 + (hash(JSON.stringify(payload)) % 160));

    const records = getQueryRecords(payload);

    return {
      items: records.slice(offset, offset + limit).map((record) => ({
        itemPayload: { tableId: payload.tableId, recordId: record.id },
        // The API returns new objects in every response
        data: { id: record.id, values: { ...record.values } },
      })),
      hasMore: offset + limit < records.length,
    };
  },
  async fetchItemFn(payload) {
    await apiLatency(80);
    const record = getTableRecords(payload.tableId)[
      Number(payload.recordId) - 1
    ];
    if (!record) throw new Error('Record not found');
    return { id: record.id, values: { ...record.values } };
  },
  usesRealTimeUpdates: true,
  lowPriorityThrottleMs: 60_000,
  defaultQuerySize: 20,
  offsetPagination: { maxInvalidationLimit: 400 },
  partialResources: {
    mergeItems: (prev, fetched) => ({
      id: fetched.id,
      values: { ...prev?.values, ...fetched.values },
    }),
    selectFields: (_fields, item) => item,
    inferFields: (item) => Object.keys(item.values),
  },
  persistentStorage: {
    adapter: indexedDbPersistentStorage,
    schema: rc_object({ id: rc_string, values: rc_record(rc_unknown) }),
    itemPayloadSchema: rc_object({ tableId: rc_string, recordId: rc_string }),
    queryPayloadSchema: rc_object({
      tableId: rc_string,
      search: rc_string.optionalKey(),
      kanbanColumn: rc_string.optionalKey(),
    }),
    maxItemBytes: 32 * 1024 * 1024,
    maxQueryBytes: 4 * 1024 * 1024,
    maxQuerySize: 400,
    ignoreItems: () => false,
  },
});

const ALL_FIELDS = ['*'];

function Rows({ items }: { items: readonly TableRecord[] }) {
  // Rendering is kept cheap on purpose: the benchmark measures the work of
  // the library, not of the app components
  return (
    <ul>
      {items.map((item) => (
        <li key={item.id}>{String(item.values.jestor_object_label)}</li>
      ))}
    </ul>
  );
}

function TableBlock({ search, tableId }: { search: string; tableId: string }) {
  const payload = useMemo(
    () => ({ tableId, ...(search ? { search } : {}) }),
    [search, tableId],
  );
  const query = recordsStore.useListQuery(payload, {
    fields: ALL_FIELDS,
    loadSize: TABLE_PAGE_SIZE,
    returnRefetchingStatus: true,
  });

  return (
    <section data-status={query.status}>
      <h2>
        {tableId}: {query.status} ({query.items.length})
      </h2>
      <Rows items={query.items} />
    </section>
  );
}

function KanbanBlock({ search, tableId }: { search: string; tableId: string }) {
  const queries = useMemo(
    () =>
      Array.from({ length: KANBAN_COLUMNS }, (_, column) => ({
        payload: {
          tableId,
          kanbanColumn: String(column),
          ...(search ? { search } : {}),
        },
        fields: ALL_FIELDS,
        loadSize: KANBAN_PAGE_SIZE,
        returnRefetchingStatus: true,
      })),
    [search, tableId],
  );
  const results = recordsStore.useMultipleListQueries(queries);

  return (
    <section>
      {results.map((query, column) => (
        <div
          key={column}
          data-status={query.status}
        >
          <h2>
            {tableId} column {column}: {query.status} ({query.items.length})
          </h2>
          <Rows items={query.items} />
        </div>
      ))}
    </section>
  );
}

/** Tables the user opened before: their records stay loaded in the store */
function BackgroundTable({ tableId }: { tableId: string }) {
  const payload = useMemo(() => ({ tableId }), [tableId]);
  const query = recordsStore.useListQuery(payload, {
    fields: ALL_FIELDS,
    loadSize: BACKGROUND_TABLE_SIZE,
    itemSelector: (item) => item.id,
    returnRefetchingStatus: true,
  });

  return (
    <div data-status={query.status}>
      background {tableId}: {query.status} ({query.items.length})
    </div>
  );
}

function App() {
  const [inputValue, setInputValue] = useState('');
  const [search, setSearch] = useState('');

  useEffect(() => {
    const timeout = setTimeout(() => {
      setSearch(inputValue);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timeout);
  }, [inputValue]);

  return (
    <main>
      <input
        data-testid="search"
        onChange={(event) => setInputValue(event.target.value)}
        value={inputValue}
      />
      {Array.from({ length: BACKGROUND_TABLES }, (_, index) => (
        <BackgroundTable
          key={index}
          tableId={`background_${index}`}
        />
      ))}
      {Array.from({ length: TABLE_BLOCKS }, (_, index) => (
        <TableBlock
          key={index}
          search={search}
          tableId={`table_${index}`}
        />
      ))}
      {KANBAN_COLUMNS > 0 ? (
        <KanbanBlock
          search={search}
          tableId="kanban"
        />
      ) : null}
    </main>
  );
}

function __benchCalibrationSpin(durationMs: number): number {
  const end = performance.now() + durationMs;
  let iterations = 0;
  while (performance.now() < end) iterations++;
  return iterations;
}

const longScripts: BenchLongScript[] = [];

new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    // The DOM types don't have the long animation frame entries yet
    const scripts: unknown = Reflect.get(entry, 'scripts');
    if (!Array.isArray(scripts)) continue;

    for (const script of scripts) {
      longScripts.push({
        duration: Number(Reflect.get(script, 'duration')),
        forcedStyleAndLayoutDuration: Number(
          Reflect.get(script, 'forcedStyleAndLayoutDuration'),
        ),
        frameDuration: entry.duration,
        invoker: String(Reflect.get(script, 'invoker')),
        startTime: Number(Reflect.get(script, 'startTime')),
      });
    }
  }
}).observe({ type: 'long-animation-frame', buffered: true });

window.__bench = {
  longScripts,
  marks: [],
  calibrate() {
    const start = performance.now();
    __benchCalibrationSpin(40);
    return { start, end: performance.now() };
  },
  isSettled() {
    const blocks = [...document.querySelectorAll('[data-status]')];
    return (
      blocks.length > 0 &&
      blocks.every((block) => block.getAttribute('data-status') === 'success')
    );
  },
};

const rootElement = document.getElementById('root');
if (rootElement) createRoot(rootElement).render(<App />);
