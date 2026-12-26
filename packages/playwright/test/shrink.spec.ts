import { delay, drop, type Invariant } from '@frontquake/core';
import { readdir, readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, type PageExperiment } from '../src/index.js';

/** Counts clicks in all tabs, and never makes up for a lost message. */
const html = `<!doctype html><title>counter</title><button>Add</button><output>0</output>
<script>
  const output = document.querySelector('output');
  const add = () => { output.textContent = Number(output.textContent) + 1; };
  const channel = new BroadcastChannel('c');
  channel.onmessage = add;
  document.querySelector('button').onclick = () => { add(); channel.postMessage(1); };
</script>`;

const allCounted: Invariant = {
  name: 'allCounted',
  when: 'final',
  check: ({ states, operations }) =>
    [...states.values()].every((total) => total === String(operations.length))
      ? null
      : 'missed a click',
};

const experiment = (overrides: Partial<PageExperiment> = {}): PageExperiment => ({
  name: 'clicks',
  seed: 1,
  url: 'http://shrink.test/',
  nodes: ['a', 'b'],
  prepareContext: (context) =>
    context.route('http://shrink.test/', (route) =>
      route.fulfill({ contentType: 'text/html', body: html }),
    ),
  operations: { add: (page) => page.getByRole('button').click() },
  observe: (page) => page.locator('output').textContent(),
  workload: (_rng, nodes) =>
    [0, 1, 2, 3, 4, 5].map((i) => ({ atMs: i * 10, node: nodes[i % 2]!, op: 'add' })),
  faults: [
    { policy: delay({ minMs: 0, maxMs: 30 }) },
    { policy: drop({ probability: 1 }), match: { to: 'b' } },
  ],
  invariants: [allCounted],
  ...overrides,
});

test('shrinks a failure and saves only the smallest run', async ({ frontquake }, testInfo) => {
  const { original, smallest, only } = await frontquake.shrink(experiment());
  expect(original.faults.length).toBeGreaterThan(3);
  expect(smallest).toMatchObject({ verdict: 'failed', shrunkFrom: { operations: 6 } });
  expect(only.operations).toHaveLength(1);
  expect(only.faults).toEqual(['messages/1:drop/a>b/ep1/0']);

  // The trace, and the page that shows it.
  expect((await readdir(testInfo.outputDir)).map((name) => extname(name)).sort()).toEqual([
    '.html',
    '.jsonl',
  ]);
  expect(testInfo.attachments).toHaveLength(2);
  expect(String(testInfo.attachments[0]!.body)).toMatch(/Shrunk in \d+ runs: operations 6 → 1/);
  expect(await readFile(smallest.traceFile, 'utf8')).toContain('"only"');
});

test('replays a small run from its trace, and keeps it as a test', async ({ frontquake }) => {
  const { smallest, only } = await frontquake.shrink(experiment());
  for (const recorded of [smallest.traceFile, smallest.trace]) {
    const { result, comparison } = await frontquake.replay(experiment(), recorded);
    expect(comparison).toEqual({ identical: true });
    expect(result.verdict).toBe('failed');
  }
  const kept = await frontquake.run(experiment({ only }));
  expect(kept.trace.hash).toBe(smallest.trace.hash);
});

test('replays a run whose configuration was broken', async ({ frontquake }) => {
  const broken = experiment({ nodes: [] });
  const { verdict, traceFile } = await frontquake.run(broken);
  expect(verdict).toBe('errored');
  const { comparison } = await frontquake.replay(broken, traceFile);
  expect(comparison).toEqual({ identical: true });
});

test('does not count the time towards the timeout of the test', async ({
  frontquake,
}, testInfo) => {
  const limits: number[] = [];
  const slow = experiment({
    prepareContext: async (context) => {
      limits.push(testInfo.timeout);
      await sleep(400);
      await experiment().prepareContext!(context);
    },
  });
  testInfo.setTimeout(2500);
  const startedAt = Date.now();
  await frontquake.shrink(slow);
  const tookMs = Date.now() - startedAt;
  expect(tookMs).toBeGreaterThan(2500);
  expect(testInfo.timeout).toBeGreaterThan(tookMs + 2000);
  expect(testInfo.timeout).toBeLessThan(tookMs + 3000);
  // A stuck run must still end the test.
  expect(Math.min(...limits)).toBeGreaterThanOrEqual(2500);
  expect(Math.max(...limits)).toBeLessThan(tookMs + 3000);

  testInfo.setTimeout(0);
  await frontquake.shrink(experiment(), { maxRuns: 1 });
  expect(testInfo.timeout).toBe(0);
  testInfo.setTimeout(30_000);
});

test('passes maxRuns on, and restores the timeout after an error', async ({
  frontquake,
}, testInfo) => {
  const { smallest } = await frontquake.shrink(experiment(), { maxRuns: 2 });
  expect(smallest.shrunkFrom).toMatchObject({ runs: 3, stoppedEarly: true });
  await expect(frontquake.shrink(experiment({ faults: [] }))).rejects.toThrow(
    /did not fail\.\nPASSED/,
  );
  expect(testInfo.timeout).toBeGreaterThan(0);
});

test('mentions a fault in only that never happened, even if the run passed', async ({
  frontquake,
}, testInfo) => {
  const operations = [{ atMs: 0, node: 'b', op: 'add' }];
  const run = (faults: string[]) => frontquake.run(experiment({ only: { operations, faults } }));
  expect((await run([])).verdict).toBe('passed');
  expect(testInfo.attachments).toHaveLength(0);
  expect((await run(['messages/1:drop/a>b/ep1/0'])).verdict).toBe('passed');
  expect(String(testInfo.attachments[0]!.body)).toContain(
    'never happened: messages/1:drop/a>b/ep1/0',
  );
});
