import {
  drop,
  formatComparison,
  parseTrace,
  runExperiment,
  type NodeHost,
  type PlannedOp,
  type TraceEventType,
} from '@fds/core';
import { readFile } from 'node:fs/promises';
import {
  createPageHost,
  expect,
  test as base,
  type PageExperiment,
  type PageRunResult,
} from '../src/index.js';

const test = base.extend({ baseURL: 'http://fds.test' });

/** An app that lists what it receives and has one button. */
const app = (onClick: string, extra = '') => `<!doctype html><title>app</title>
<button>Go</button><output></output>
<script>
  const output = document.querySelector('output');
  const channel = new BroadcastChannel('c');
  channel.onmessage = ({ data }) => { output.textContent += data; };
  document.querySelector('button').onclick = () => { ${onClick} };
  ${extra}
</script>`;

const go = (atMs: number, node = 'a'): PlannedOp => ({ atMs, node, op: 'go' });

function experiment(html: string, overrides: Partial<PageExperiment> = {}): PageExperiment {
  return {
    name: 'host test',
    seed: 1,
    // Relative, so this also checks that the project's baseURL reaches the new context.
    url: '/',
    nodes: ['a', 'b'],
    operations: { go: (page) => page.getByRole('button').click() },
    observe: (page) => page.locator('output').textContent(),
    workload: () => [go(0)],
    faults: [],
    invariants: [],
    prepareContext: (context) =>
      context.route('http://fds.test/**', (route) =>
        new URL(route.request().url()).pathname === '/'
          ? route.fulfill({ contentType: 'text/html', body: html })
          : route.fulfill({ status: 404 }),
      ),
    ...overrides,
  };
}

const events = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);

test('drives real pages with clicks and records what happens', async ({ fds }) => {
  const result = await fds.run(
    experiment(app(`channel.postMessage('x')`), {
      workload: () => [go(0), go(5, 'b')],
    }),
  );
  expect(result).toMatchObject({ verdict: 'passed', problems: [] });
  expect(events(result, 'node.registered').map(({ node }) => node)).toEqual(['a', 'b']);
  expect(events(result, 'endpoint.opened')).toHaveLength(2);
  expect(events(result, 'state.changed').map(({ node, data }) => [node, data])).toEqual([
    ['a', { state: '' }],
    ['b', { state: '' }],
    ['b', { state: 'x' }],
    ['a', { state: 'x' }],
  ]);
  expect(result.trace.header.environment).toMatchObject({
    host: { host: 'playwright', browser: expect.stringMatching(/^chromium \d+/) },
  });
});

test('saves a trace that replays identically, or shows where a changed app diverges', async ({
  fds,
}) => {
  const original = experiment(app(`channel.postMessage('x')`));
  const recorded = await fds.run(original);
  expect(parseTrace(await readFile(recorded.traceFile, 'utf8'))).toEqual(recorded.trace);

  const same = await fds.replay(original, recorded.traceFile);
  expect(same.comparison).toEqual({ identical: true });
  expect(same.result.traceFile).not.toBe(recorded.traceFile);

  const changed = await fds.replay(experiment(app(`channel.postMessage('y')`)), recorded.trace);
  expect(formatComparison(changed.comparison)).toMatch(/recorded .*"x"[^]*replayed .*"y"/);
});

test('starts every run without storage from the last one', async ({ fds }) => {
  const counting = experiment(app(''), {
    observe: (page) =>
      page.evaluate(() => (localStorage['visits'] = `${Number(localStorage['visits'] ?? 0) + 1}`)),
    workload: () => [],
    allowStrays: true,
  });
  const [first, second] = [await fds.run(counting), await fds.run(counting)];
  expect(second.trace.hash).toBe(first.trace.hash);
});

test.describe('uncontrolled activity makes a run inconclusive', () => {
  const cases: [string, string, string][] = [
    [
      'a message sent from setTimeout',
      app(`setTimeout(() => channel.postMessage('x'))`),
      'a acted outside a controlled step (send)',
    ],
    [
      'a message sent well after the step',
      app(`setTimeout(() => channel.postMessage('x'), 30)`),
      'a acted outside a controlled step (send)',
    ],
    [
      'state changed by a timer',
      app(`setTimeout(() => { output.textContent = 'late'; }, 250)`),
      'a changed state outside a controlled step',
    ],
    [
      'a worker',
      app(`new Worker(URL.createObjectURL(new Blob([''])))`),
      'a: a Worker is not controlled',
    ],
  ];
  for (const [name, html, problem] of cases) {
    test(name, async ({ fds }) => {
      const result = await fds.run(experiment(html, { quietMs: 500 }));
      expect(result).toMatchObject({ verdict: 'inconclusive', problems: [problem] });
      const allowed = await fds.run(experiment(html, { allowStrays: true }));
      expect(allowed).toMatchObject({ verdict: 'passed', problems: [] });
    });
  }
});

test('records failed and timed-out operations without blaming the infrastructure', async ({
  fds,
}) => {
  const result = await fds.run(
    experiment(app(''), {
      timeoutMs: 300,
      operations: {
        fail: async () => {
          throw new Error('refused\nwith details');
        },
        hang: (page) => page.getByText('Missing').click(),
        read: (page) => page.title(),
      },
      workload: () => ['fail', 'hang', 'read'].map((op, atMs) => ({ atMs, node: 'a', op })),
    }),
  );
  expect(result.verdict).toBe('passed');
  expect(events(result, 'op.completed').map(({ data }) => data)).toEqual([
    { op: 'fail', outcome: { status: 'failed', reason: 'refused' } },
    {
      op: 'hang',
      outcome: { status: 'unknown', reason: expect.stringMatching(/Timeout 300ms exceeded/) },
    },
    { op: 'read', outcome: { status: 'ok', value: 'app' } },
  ]);
});

test.describe('broken infrastructure is an error, not a failure', () => {
  const failing = { name: 'never evaluated', when: 'final', check: () => 'bad' } as const;
  const cases: [string, string, Partial<PageExperiment>, RegExp][] = [
    ['a missing page', '', { url: '/missing' }, /status 404/],
    ['an unknown operation', app(''), { operations: {} }, /Unknown operation: go/],
    ['a page that closes', app(''), { operations: { go: (p) => p.close() } }, /closed/],
    ['a page that reloads', app(''), { operations: { go: (p) => p.reload() } }, /reload/],
    [
      'a page that hangs',
      app(`channel.postMessage('x')`, `channel.onmessage = () => { for (;;); };`),
      { timeoutMs: 500 },
      /deliver on .* did not finish/,
    ],
    ['state that is not JSON', app(''), { observe: async () => NaN }, /Not valid JSON/],
  ];
  for (const [name, html, overrides, problem] of cases) {
    test(name, async ({ fds }) => {
      const result = await fds.run(experiment(html, { invariants: [failing], ...overrides }));
      expect(result.verdict).toBe('errored');
      expect(result.problems[0]).toMatch(problem);
      expect(result.violations).toEqual([]);
    });
  }

  test('a message that never arrives natively', async ({ context }) => {
    const setup = experiment(app(`channel.postMessage('x')`), { timeoutMs: 300 });
    await setup.prepareContext!(context);
    const real = createPageHost(context, setup);
    const host: NodeHost = {
      ...real,
      // Claims a message the browser never carried.
      invoke: async (...args) => {
        const { outcome, effects } = await real.invoke(...args);
        return {
          outcome,
          effects: effects.map((action) =>
            action.type === 'send'
              ? { ...action, send: { ...action.send, msgId: 'a:99' } }
              : action,
          ),
        };
      },
    };
    const result = await runExperiment(setup, host);
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(/a:99 did not arrive at b\/ep1/);
  });
});

test('drops messages without leaving them in the page', async ({ fds }) => {
  const result = await fds.run(
    experiment(app(`channel.postMessage('x')`), {
      faults: [{ policy: drop({ probability: 1 }) }],
    }),
  );
  expect(result.verdict).toBe('passed');
  expect(events(result, 'message.dropped')).toHaveLength(1);
  expect(events(result, 'message.received')).toHaveLength(0);
});
