import {
  delay,
  drop,
  formatComparison,
  isolate,
  type Invariant,
  type Json,
  type PlannedOp,
  type TraceEventType,
} from '@frontquake/core';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, type PageExperiment, type PageRunResult } from '../src/index.js';

/**
 * Writes lines and saves them after a pause, or when the page is hidden. Shares them with other
 * tabs, and can place an order.
 */
const HTML = `<!doctype html><title>notes</title><output></output>
<script>
  const node = new URLSearchParams(location.search).get('tab');
  const output = document.querySelector('output');
  const state = { lines: JSON.parse(localStorage[node] ?? '[]'), heard: [], orders: [] };
  state.session = sessionStorage.visits = Number(sessionStorage.visits ?? 0) + 1;
  const show = () => { output.textContent = JSON.stringify(state); };
  const channel = new BroadcastChannel('notes');
  channel.onmessage = ({ data }) => { state.heard.push(data); show(); };
  const save = () => { localStorage[node] = JSON.stringify(state.lines); };
  let timer;
  window.write = (line) => {
    state.lines.push(line);
    show();
    channel.postMessage(line);
    clearTimeout(timer);
    timer = setTimeout(save, 300);
  };
  window.order = () => fetch('/order', { method: 'POST', body: node }).then(
    ({ status }) => { state.orders.push(status); show(); },
    () => { state.orders.push('failed'); show(); },
  );
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    save();
    channel.postMessage(node + ' left');
    navigator.sendBeacon('/left', node);
  });
  channel.postMessage(node + ' came');
  show();
</script>`;

const op = (atMs: number, node: string, name: string, args?: Json): PlannedOp => ({
  atMs,
  node,
  op: name,
  ...(args !== undefined && { args }),
});

interface State {
  readonly lines: readonly string[];
  readonly heard: readonly string[];
  readonly orders: readonly (number | string)[];
  readonly session: number;
}

function experiment(
  plan: readonly PlannedOp[],
  overrides: Partial<PageExperiment> = {},
  seen: string[] = [],
): PageExperiment {
  return {
    name: 'tabs',
    seed: 1,
    url: (node) => `http://tabs.test/?tab=${node}`,
    nodes: ['a', 'b'],
    operations: {
      write: (page, line) => page.evaluate((text) => window.write(text), line as string),
      order: (page) => page.evaluate(() => void window.order()),
      move: (page) => page.evaluate(() => history.pushState(null, '', '/elsewhere?tab=a')),
      late: (page) =>
        page.evaluate(() => {
          document.body.animate([], 100).onfinish = () => window.write('late');
        }),
    },
    observe: async (page) => JSON.parse((await page.locator('output').textContent())!) as Json,
    prepareContext: async (context) => {
      seen.length = 0;
      await context.route('http://tabs.test/**', async (route) => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        if (request.method() !== 'POST') {
          return route.fulfill({ contentType: 'text/html', body: HTML });
        }
        seen.push(`${pathname} ${request.postData()}`);
        // However long the server takes, the run must stay the same.
        await sleep(Math.random() * 30);
        return route.fulfill({ status: 201 });
      });
    },
    workload: () => plan,
    faults: [],
    invariants: [],
    ...overrides,
  };
}

declare global {
  interface Window {
    write(line: string): void;
    order(): void;
  }
}

const events = ({ trace }: PageRunResult, type: TraceEventType, node?: string) =>
  trace.events.filter((event) => event.type === type && (!node || event.node === node));

const lastState = (result: PageRunResult, node: string) =>
  (events(result, 'state.changed', node).at(-1)!.data as unknown as { state: State }).state;

for (const how of ['close', 'reload', 'crash'] as const) {
  test(`${how}: what the app notices, and what is left of the tab`, async ({ frontquake }) => {
    const seen: string[] = [];
    const plan = [op(0, 'a', 'write', 'x'), op(100, 'a', how), op(1000, 'a', 'open')];
    const result = await frontquake.run(experiment(plan, {}, seen));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    const isTold = how !== 'crash';
    expect(seen).toEqual(isTold ? ['/left a'] : []);
    expect(lastState(result, 'b').heard).toEqual(['x', ...(isTold ? ['a left'] : []), 'a came']);
    expect(lastState(result, 'a')).toMatchObject({
      lines: isTold ? ['x'] : [],
      session: how === 'reload' ? 2 : 1,
    });
    // It would have saved the line.
    expect(events(result, 'timer.fired')).toHaveLength(0);
    expect(events(result, 'node.closed').map(({ data }) => data)).toEqual([{ how }]);
    expect(events(result, 'node.opened').map(({ atMs }) => atMs)).toEqual([
      how === 'reload' ? 100 : 1000,
    ]);
    expect(events(result, 'endpoint.opened', 'a').map(({ data }) => data)).toMatchObject([
      { endpoint: 'a/ep1' },
      { endpoint: 'a/2.ep1' },
    ]);
  });
}

test('a tab can come and go many times, and still works', async ({ frontquake }) => {
  const plan = [
    op(0, 'a', 'reload'),
    op(10, 'a', 'reload'),
    op(20, 'a', 'crash'),
    op(30, 'a', 'open'),
    op(40, 'a', 'reload'),
    op(50, 'a', 'write', 'x'),
    op(60, 'b', 'write', 'y'),
    op(70, 'a', 'order'),
  ];
  const result = await frontquake.run(experiment(plan));
  expect(result).toMatchObject({ verdict: 'passed', problems: [] });
  expect(lastState(result, 'a')).toMatchObject({
    lines: ['x'],
    heard: ['y'],
    orders: [201],
    session: 2,
  });
  expect(events(result, 'timer.fired', 'a').map(({ data, atMs }) => [data, atMs])).toEqual([
    [{ timer: 'a/5.t1' }, 350],
  ]);
});

test('a reload stays on the page the app has moved to', async ({ frontquake }) => {
  const urls: string[] = [];
  const result = await frontquake.run(
    experiment([op(0, 'a', 'move'), op(5, 'a', 'reload')], {
      nodes: ['a'],
      ready: async (page) => void urls.push(new URL(page.url()).pathname),
    }),
  );
  expect(result.verdict).toBe('passed');
  expect(urls).toEqual(['/', '/elsewhere']);
});

test('the clock goes on while a tab is away', async ({ frontquake }) => {
  const html = `<!doctype html><output></output><script>
    const log = (what) => { localStorage.log = (localStorage.log ?? '') + what + Date.now() % 100000 + ' '; };
    log('opened ');
    addEventListener('pagehide', () => log('left '));
    document.querySelector('output').textContent = localStorage.log;
  </script>`;
  const result = await frontquake.run(
    experiment([op(100, 'a', 'close'), op(700, 'a', 'open')], {
      nodes: ['a'],
      observe: (page) => page.locator('output').textContent(),
      prepareContext: (context) =>
        context.route('http://tabs.test/**', (route) =>
          route.fulfill({ contentType: 'text/html', body: html }),
        ),
    }),
  );
  expect(events(result, 'state.changed').at(-1)!.data).toEqual({
    state: 'opened 0 left 100 opened 700 ',
  });
});

test('a tab that is gone leaves no page behind', async ({ frontquake }) => {
  const plan = [op(0, 'a', 'crash'), op(5, 'c', 'close'), op(10, 'b', 'reload')];
  const result = await frontquake.run(
    experiment(plan, {
      nodes: ['a', 'b', 'c'],
      observe: async (page) => page.context().pages().length,
      allowStrays: true,
    }),
  );
  expect(events(result, 'state.changed', 'b').at(-1)!.data).toEqual({ state: 1 });
});

test('a tab can open late', async ({ frontquake }) => {
  const plan = [op(5, 'a', 'write', 'early'), op(50, 'b', 'open'), op(60, 'a', 'write', 'late')];
  const result = await frontquake.run(experiment(plan));
  expect(result.verdict).toBe('passed');
  expect(lastState(result, 'b').heard).toEqual(['late']);
  expect(events(result, 'endpoint.opened', 'b')[0]!.data).toMatchObject({ endpoint: 'b/ep1' });
});

test('a crash does not hide what the app did outside a step', async ({ frontquake }) => {
  const plan = [op(0, 'a', 'late'), op(5, 'b', 'order'), op(10, 'a', 'crash')];
  const waiting = experiment(plan, {
    prepareContext: async (context) => {
      await context.route('http://tabs.test/**', async (route) => {
        const isOrder = route.request().method() === 'POST';
        // Long enough for the animation of the other tab to end.
        if (isOrder) await sleep(500);
        await route.fulfill({ contentType: 'text/html', body: isOrder ? '' : HTML });
      });
    },
  });
  const result = await frontquake.run(waiting);
  expect(result.verdict).toBe('inconclusive');
  expect(result.problems).toContain('a acted outside a controlled step (send)');
});

test('an order may or may not have reached the server when its tab crashes', async ({
  frontquake,
}) => {
  const network = { faults: [{ policy: delay({ minMs: 100, maxMs: 100 }) }] };
  for (const [crashMs, expected] of [
    [50, []],
    [150, ['/order a']],
  ] as const) {
    const seen: string[] = [];
    const plan = [op(0, 'a', 'order'), op(crashMs, 'a', 'crash'), op(500, 'a', 'open')];
    const result = await frontquake.run(experiment(plan, { network }, seen));
    expect(result.verdict).toBe('passed');
    expect(seen).toEqual(expected);
    expect(lastState(result, 'a').orders).toEqual([]);
  }
});

test('isolate cuts a tab off for a while', async ({ frontquake }) => {
  const plan = [0, 100, 200].flatMap((atMs) =>
    ['a', 'b'].map((node) => op(atMs, node, 'write', `${node}${atMs}`)),
  );
  const faults = isolate('a', { fromMs: 50, untilMs: 150 });
  const result = await frontquake.run(experiment(plan, { faults }));
  expect(lastState(result, 'a').heard).toEqual(['b came', 'b0', 'b200']);
  expect(lastState(result, 'b').heard).toEqual(['a0', 'a200']);
});

test('is refused for apps that share a page', async ({ frontquake }) => {
  for (const nodes of [['a'], ['a', 'b']]) {
    const apps = Object.fromEntries(
      nodes.map((node, i) => [node, i === 0 ? {} : { code: `**/${node}.js` }]),
    );
    const result = await frontquake.run(experiment([op(0, 'a', 'crash')], { nodes, apps }));
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(/operation crash is not supported/);
  }
});

const everyLineKept: Invariant = {
  name: 'everyLineKept',
  when: 'final',
  check: ({ states, operations }) =>
    operations.every(({ node, op: name, args, outcome }) => {
      const state = states.get(node) as unknown as State | undefined;
      return (
        name !== 'write' || outcome.status !== 'ok' || !state || state.lines.includes(String(args))
      );
    })
      ? null
      : 'a line is missing',
};

const random = (seed: number) =>
  experiment([], {
    seed,
    nodes: ['a', 'b', 'c'],
    workload: (rng, nodes) => [
      ...nodes.flatMap((node) => [
        op(rng.int(0, 1000), node, 'write', `${node}1`),
        op(rng.int(0, 1000), node, 'write', `${node}2`),
        op(rng.int(0, 1000), node, 'order'),
      ]),
      ...nodes.flatMap((node) => {
        const atMs = rng.int(0, 1000);
        const how = ['close', 'crash', 'reload'][rng.int(0, 2)]!;
        return [op(atMs, node, how), op(atMs + rng.int(1, 300), node, 'open')];
      }),
    ],
    faults: [{ policy: delay({ minMs: 0, maxMs: 200 }) }, { policy: drop({ probability: 0.2 }) }],
    network: { faults: [{ policy: delay({ minMs: 0, maxMs: 300 }) }] },
    invariants: [everyLineKept],
  });

test.describe('three tabs that go away and come back, under faults', () => {
  for (const seed of [1, 2, 3, 4]) {
    test(`give the same trace every time, seed ${seed}`, async ({ frontquake }) => {
      const recorded = await frontquake.run(random(seed));
      expect(recorded.problems).toEqual([]);
      expect(events(recorded, 'node.closed')).toHaveLength(3);
      for (let i = 0; i < 5; i++) {
        const { comparison } = await frontquake.replay(random(seed), recorded.trace);
        expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
      }
    });
  }
});

test('a line lost in a crash shrinks to the write, the crash and the return', async ({
  frontquake,
}) => {
  const plan = [
    op(0, 'b', 'write', 'b1'),
    op(100, 'a', 'write', 'a1'),
    op(500, 'b', 'reload'),
    op(600, 'a', 'write', 'a2'),
    op(700, 'a', 'crash'),
    op(900, 'a', 'open'),
  ];
  const failing = experiment(plan, { invariants: [everyLineKept] });
  const { smallest, only } = await frontquake.shrink(failing);
  expect(only.operations.map(({ op: name }) => name)).toEqual(['write', 'crash', 'open']);
  const { comparison } = await frontquake.replay(failing, smallest.traceFile);
  expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
});
