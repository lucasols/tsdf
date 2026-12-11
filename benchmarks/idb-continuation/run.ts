/**
 * Profiles the work that runs in the main thread after an IndexedDB
 * transaction of the library completes.
 *
 * Loads the benchmark page in Chrome with CPU throttling, types in the search
 * filter that re-queries every block, and reports the long scripts that the
 * browser attributes to `IDBTransaction.oncomplete` (the same attribution of
 * the long animation frames API that field monitoring reports), with the
 * functions that ran inside them taken from a CPU profile.
 *
 * Usage: node benchmarks/idb-continuation/run.ts [--cpu 4] [--label name]
 *        [--json file] [--params "tables=4&pageSize=50"] [--detail 6]
 *        [--invoker TimerHandler:setTimeout]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type CDPSession, type Page } from '@playwright/test';
import { build, preview } from 'vite';

type LongScript = {
  duration: number;
  forcedStyleAndLayoutDuration: number;
  frameDuration: number;
  invoker: string;
  startTime: number;
};

type ProfileNode = {
  callFrame: { functionName: string; lineNumber: number; url: string };
  children?: number[];
  id: number;
};

type Profile = {
  nodes: ProfileNode[];
  samples?: number[];
  startTime: number;
  timeDeltas?: number[];
};

type PhaseResult = {
  /** The functions of the longest scripts, one entry per script */
  longestRuns: Array<{ duration: number; inclusive: Map<string, number> }>;
  idbScripts: LongScript[];
  inclusiveMsByFunction: Map<string, number>;
  msByBucket: Map<string, number>;
  name: string;
  otherLongScripts: LongScript[];
  selfMsByFunction: Map<string, number>;
};

function getArg(name: string, defaultValue: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1
    ? defaultValue
    : (process.argv[index + 1] ?? defaultValue);
}

const cpuThrottling = Number(getArg('cpu', '4'));
const label = getArg('label', 'run');
const jsonFile = getArg('json', '');
const pageParams = getArg('params', '');
const searchText = getArg('search', 'abcd');
const port = Number(getArg('port', '42174'));
const detailLimit = Number(getArg('detail', '0'));

const configFile = fileURLToPath(new URL('./vite.config.ts', import.meta.url));

// The scripts to break down: the continuation of an IndexedDB transaction by
// default, or e.g. `--invoker TimerHandler:setTimeout` to check that the work
// was not just moved to another task
const IDB_INVOKER = getArg('invoker', 'IDBTransaction.oncomplete');

function getChunkOrigin(url: string): string {
  if (url === '') return 'native';
  const fileName = url.split('/').at(-1)?.split('?')[0] ?? url;
  if (fileName.startsWith('tsdf')) return 'tsdf';
  if (fileName.startsWith('react')) return 'react';
  if (fileName.startsWith('vendor-')) {
    return fileName.slice('vendor-'.length, -'.js'.length);
  }
  return 'page';
}

const chunkLines = new Map<string, string[]>();

/** The code of an anonymous function, as it has no name to show */
function describeFrame(frame: ProfileNode['callFrame']): string {
  const origin = getChunkOrigin(frame.url);
  if (frame.functionName) {
    return `${frame.functionName} [${origin}:${frame.lineNumber + 1}]`;
  }
  if (origin === 'native') return '(anonymous) [native]';

  const fileName = frame.url.split('/').at(-1)?.split('?')[0] ?? '';
  let lines = chunkLines.get(fileName);
  if (!lines) {
    try {
      lines = readFileSync(
        fileURLToPath(new URL(`./dist/${fileName}`, import.meta.url)),
        'utf8',
      ).split('\n');
    } catch {
      lines = [];
    }
    chunkLines.set(fileName, lines);
  }
  const code = (lines[frame.lineNumber] ?? '').trim().slice(0, 70);
  return `(anonymous) [${origin}:${frame.lineNumber + 1}] ${code}`;
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ??
    0
  );
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function addTo(map: Map<string, number>, key: string, value: number): void {
  map.set(key, (map.get(key) ?? 0) + value);
}

async function waitUntilSettled(
  page: Page,
  extraWaitMs: number,
): Promise<void> {
  await page.waitForFunction(() => window.__bench.isSettled(), undefined, {
    timeout: 120_000,
  });
  // The persistence flush is debounced by 1s, and its maintenance runs after
  await page.waitForTimeout(extraWaitMs);
  await page.waitForFunction(() => window.__bench.isSettled(), undefined, {
    timeout: 120_000,
  });
}

/**
 * Runs `action` with the profiler on, then attributes the samples that fall
 * inside each long script that started in an IndexedDB transaction completion
 */
async function profilePhase(
  name: string,
  page: Page,
  cdp: CDPSession,
  action: () => Promise<void>,
): Promise<PhaseResult> {
  await cdp.send('Profiler.start');
  await action();
  const calibration = await page.evaluate(() => window.__bench.calibrate());
  const longScripts = await page.evaluate(() =>
    window.__bench.longScripts.splice(0),
  );
  const { profile }: { profile: Profile } = await cdp.send('Profiler.stop');

  const nodesById = new Map(profile.nodes.map((node) => [node.id, node]));
  const parentById = new Map<number, number>();
  for (const node of profile.nodes) {
    for (const childId of node.children ?? []) parentById.set(childId, node.id);
  }

  function getStack(nodeId: number): ProfileNode[] {
    const stack: ProfileNode[] = [];
    let currentId: number | undefined = nodeId;
    while (currentId !== undefined) {
      const node = nodesById.get(currentId);
      if (node) stack.push(node);
      currentId = parentById.get(currentId);
    }
    return stack;
  }

  const samples = profile.samples ?? [];
  const timeDeltas = profile.timeDeltas ?? [];
  const sampleTimes: number[] = [];
  let currentTime = profile.startTime;
  for (const delta of timeDeltas) {
    currentTime += delta;
    sampleTimes.push(currentTime);
  }

  // Profile timestamps use another clock than `performance.now()`: the
  // calibration spin, whose start is known in both, gives the offset
  let offsetMicros: number | null = null;
  for (const [index, nodeId] of samples.entries()) {
    if (
      getStack(nodeId).some(
        // The spin is inlined into its caller once it is optimized
        (node) =>
          node.callFrame.functionName === '__benchCalibrationSpin' ||
          node.callFrame.functionName === 'calibrate',
      )
    ) {
      offsetMicros = (sampleTimes[index] ?? 0) - calibration.start * 1000;
      break;
    }
  }
  if (offsetMicros === null) {
    const names = new Set(
      profile.nodes.map((node) => node.callFrame.functionName),
    );
    throw new Error(
      `Phase "${name}": calibration not found in the profile (${samples.length} samples, ${[...names].filter((fn) => /calib|bench/i.test(fn)).join(',')})`,
    );
  }

  const idbScripts = longScripts.filter((script) =>
    script.invoker.includes(IDB_INVOKER),
  );
  const windows = idbScripts.map((script) => ({
    duration: script.duration,
    end: (script.startTime + script.duration) * 1000 + offsetMicros,
    inclusive: new Map<string, number>(),
    start: script.startTime * 1000 + offsetMicros,
  }));

  const msByBucket = new Map<string, number>();
  const selfMsByFunction = new Map<string, number>();
  const inclusiveMsByFunction = new Map<string, number>();

  for (const [index, nodeId] of samples.entries()) {
    const time = sampleTimes[index] ?? 0;
    const scriptWindow = windows.find(
      ({ end, start }) => time >= start && time <= end,
    );
    if (!scriptWindow) continue;
    const durationMs = (timeDeltas[index + 1] ?? 0) / 1000;
    const stack = getStack(nodeId);
    const leaf = stack[0];
    if (!leaf) continue;

    const leafOrigin = getChunkOrigin(leaf.callFrame.url);
    const isInsideReact = stack.some(
      (node) => getChunkOrigin(node.callFrame.url) === 'react',
    );
    const leafName = leaf.callFrame.functionName || '(anonymous)';

    addTo(
      msByBucket,
      isInsideReact
        ? 'React render started by a store update'
        : leafName === '(garbage collector)'
          ? 'garbage collection'
          : leafOrigin === 'tsdf'
            ? 'tsdf code'
            : leafOrigin !== 'native' && leafOrigin !== 'page'
              ? 'tsdf dependencies (runcheck, immer, t-state...)'
              : leafOrigin === 'native'
                ? 'native code called by tsdf (JSON, structured clone...)'
                : 'benchmark page code',
      durationMs,
    );
    addTo(selfMsByFunction, describeFrame(leaf.callFrame), durationMs);
    const seen = new Set<string>();
    for (const node of stack) {
      const origin = getChunkOrigin(node.callFrame.url);
      if (origin === 'native' && node !== leaf) continue;
      const key = describeFrame(node.callFrame);
      if (seen.has(key)) continue;
      seen.add(key);
      addTo(scriptWindow.inclusive, key, durationMs);
      if (!isInsideReact && origin === 'tsdf') {
        addTo(inclusiveMsByFunction, key, durationMs);
      }
    }
  }

  return {
    longestRuns: windows
      .filter(({ duration }) => duration > 50)
      .sort((left, right) => right.duration - left.duration)
      .slice(0, 4),
    idbScripts,
    inclusiveMsByFunction,
    msByBucket,
    name,
    otherLongScripts: longScripts.filter(
      (script) => !script.invoker.includes(IDB_INVOKER),
    ),
    selfMsByFunction,
  };
}

function formatMs(value: number): string {
  return `${value.toFixed(0)}ms`;
}

function printTop(
  title: string,
  map: Map<string, number>,
  limit: number,
): void {
  console.info(`  ${title}`);
  const entries = [...map.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, limit);
  for (const [key, value] of entries) {
    console.info(`    ${formatMs(value).padStart(7)}  ${key}`);
  }
}

function printPhase(result: PhaseResult): void {
  const durations = result.idbScripts.map((script) => script.duration);
  console.info(`\n== ${result.name} ==`);
  console.info(
    `  long scripts from ${IDB_INVOKER}: ${durations.length} runs, total ${formatMs(sum(durations))}, max ${formatMs(Math.max(0, ...durations))}, p90 ${formatMs(percentile(durations, 0.9))}, over 50ms: ${durations.filter((duration) => duration > 50).length}`,
  );
  console.info(
    `  runs: ${durations.map((duration) => formatMs(duration)).join(', ') || 'none'}`,
  );
  const otherByInvoker = new Map<string, number>();
  for (const script of result.otherLongScripts) {
    addTo(otherByInvoker, script.invoker.slice(0, 60), script.duration);
  }
  printTop('what ran inside them', result.msByBucket, 10);
  printTop('tsdf functions, inclusive', result.inclusiveMsByFunction, 25);
  printTop('functions, self time', result.selfMsByFunction, 15);
  printTop('other long scripts, by invoker', otherByInvoker, 6);
  for (const run of result.longestRuns) {
    printTop(
      `the ${formatMs(run.duration)} run, inclusive`,
      run.inclusive,
      detailLimit,
    );
  }
}

await build({ configFile, logLevel: 'warn' });
const server = await preview({
  configFile,
  logLevel: 'warn',
  preview: { host: '127.0.0.1', port, strictPort: true },
});
const browser = await chromium.launch({ channel: 'chrome' });

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuThrottling });

  const url = `http://127.0.0.1:${port}/index.html?${pageParams}`;

  async function typeSearch(): Promise<void> {
    for (const char of searchText) {
      await page.keyboard.type(char);
      await page.waitForTimeout(900);
    }
    await waitUntilSettled(page, 4000);
  }

  const results: PhaseResult[] = [];

  results.push(
    await profilePhase('first load, empty storage', page, cdp, async () => {
      await page.goto(url);
      await waitUntilSettled(page, 5000);
    }),
  );
  results.push(
    await profilePhase('reload, restored from storage', page, cdp, async () => {
      await page.reload();
      await waitUntilSettled(page, 5000);
    }),
  );
  results.push(
    await profilePhase('typing in the search filter', page, cdp, async () => {
      await page.focus('[data-testid=search]');
      await typeSearch();
    }),
  );
  results.push(
    await profilePhase(
      'reload and type the same search again',
      page,
      cdp,
      async () => {
        await page.reload();
        await waitUntilSettled(page, 5000);
        await page.focus('[data-testid=search]');
        await typeSearch();
      },
    ),
  );

  console.info(
    `\n# ${label} (CPU ${cpuThrottling}x slower${pageParams ? `, ${pageParams}` : ''})`,
  );
  for (const result of results) printPhase(result);

  const allDurations = results.flatMap((result) =>
    result.idbScripts.map((script) => script.duration),
  );
  console.info(
    `\nTOTAL ${IDB_INVOKER}: ${allDurations.length} long scripts, ${formatMs(sum(allDurations))}, max ${formatMs(Math.max(0, ...allDurations))}, over 50ms: ${allDurations.filter((duration) => duration > 50).length}`,
  );

  if (jsonFile) {
    writeFileSync(
      jsonFile,
      JSON.stringify(
        {
          cpuThrottling,
          label,
          pageParams,
          phases: results.map((result) => ({
            idbScripts: result.idbScripts,
            inclusiveMsByFunction: Object.fromEntries(
              result.inclusiveMsByFunction,
            ),
            msByBucket: Object.fromEntries(result.msByBucket),
            name: result.name,
            otherLongScripts: result.otherLongScripts,
            selfMsByFunction: Object.fromEntries(result.selfMsByFunction),
          })),
        },
        null,
        2,
      ),
    );
  }
} finally {
  await browser.close();
  await new Promise<void>((resolve) => {
    server.httpServer.close(() => resolve());
  });
}
