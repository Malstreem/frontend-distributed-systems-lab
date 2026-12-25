import {
  delay,
  drop,
  duplicate,
  formatComparison,
  parseTrace,
  runExperiment,
  type Invariant,
  type PlannedOp,
  type TraceEventType,
} from '@frontquake/core';
import type { NodeHost } from '@frontquake/core/host';
import { readFile } from 'node:fs/promises';
import { createPageHost } from '../src/host.js';
import { expect, test as base, type PageExperiment, type PageRunResult } from '../src/index.js';

const test = base.extend({ baseURL: 'http://frontquake.test' });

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
      context.route('http://frontquake.test/**', (route) =>
        new URL(route.request().url()).pathname === '/'
          ? route.fulfill({ contentType: 'text/html', body: html })
          : route.fulfill({ status: 404 }),
      ),
    ...overrides,
  };
}

const events = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);

test('drives real pages with clicks and records what happens', async ({ frontquake }) => {
  const result = await frontquake.run(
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
  frontquake,
}) => {
  const original = experiment(app(`channel.postMessage('x')`));
  const recorded = await frontquake.run(original);
  expect(parseTrace(await readFile(recorded.traceFile, 'utf8'))).toEqual(recorded.trace);

  const same = await frontquake.replay(original, recorded.traceFile);
  expect(same.comparison).toEqual({ identical: true });
  expect(same.result.traceFile).not.toBe(recorded.traceFile);

  const changed = await frontquake.replay(
    experiment(app(`channel.postMessage('y')`)),
    recorded.trace,
  );
  expect(formatComparison(changed.comparison)).toMatch(/recorded .*"x"[^]*replayed .*"y"/);
});

test('starts every run without storage from the last one', async ({ frontquake }) => {
  const counting = experiment(app(''), {
    observe: (page) =>
      page.evaluate(() => (localStorage['visits'] = `${Number(localStorage['visits'] ?? 0) + 1}`)),
    workload: () => [],
    allowStrays: true,
  });
  const [first, second] = [await frontquake.run(counting), await frontquake.run(counting)];
  expect(second.trace.hash).toBe(first.trace.hash);
});

test.describe('timers on real pages', () => {
  /** Tells the other tab how often it was clicked, but only after a pause of 300 ms. */
  const debounced = app(
    `clicks++; clearTimeout(timer); timer = setTimeout(() => channel.postMessage(clicks), 300);`,
    `let clicks = 0, timer;`,
  );

  test('run a debounce once, after the last click', async ({ frontquake }) => {
    const result = await frontquake.run(
      experiment(debounced, { workload: () => [go(0), go(200), go(450)] }),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [], waitingTimers: [] });
    expect(events(result, 'timer.fired').map(({ atMs }) => atMs)).toEqual([750]);
    expect(events(result, 'message.sent').map(({ data }) => data)).toMatchObject([{ preview: 3 }]);
    expect(events(result, 'state.changed').at(-1)).toMatchObject({
      node: 'b',
      data: { state: '3' },
    });
  });

  test('give the same trace every time, under faults', async ({ frontquake }) => {
    const both = experiment(debounced, {
      seed: 7,
      workload: (rng) => ['a', 'b', 'a', 'b'].map((node) => go(rng.int(0, 600), node)),
      faults: [
        { policy: delay({ minMs: 0, maxMs: 400 }) },
        { policy: duplicate({ probability: 0.5, gapMs: 100 }) },
      ],
    });
    const recorded = await frontquake.run(both);
    expect(events(recorded, 'timer.fired').length).toBeGreaterThan(1);
    for (let i = 0; i < 4; i++) {
      const { comparison } = await frontquake.replay(both, recorded.trace);
      expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    }
  });

  test('let a polling app finish, within the limits of the experiment', async ({ frontquake }) => {
    const polling = app('', `setInterval(() => channel.postMessage('.'), 1000);`);
    const result = await frontquake.run(
      experiment(polling, {
        nodes: ['a', 'b'],
        workload: () => [],
        timers: { runForMs: 3000, settleForMs: 1000 },
      }),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(events(result, 'timer.fired')).toHaveLength(8);
    expect(events(result, 'state.changed').at(-1)).toMatchObject({ data: { state: '....' } });
    expect(result.waitingTimers.map(({ node, dueMs }) => [node, dueMs])).toEqual([
      ['a', 5000],
      ['b', 5000],
    ]);
  });

  test('mention timers that never fired, even if the run passed', async ({
    frontquake,
  }, testInfo) => {
    const result = await frontquake.run(experiment(app(`setTimeout(() => {}, 60_000)`)));
    expect(result.verdict).toBe('passed');
    expect(testInfo.attachments.map(({ body }) => String(body))).toEqual([
      expect.stringContaining('The next one was due at 60000ms on a.'),
    ]);
  });

  test('show the time of the step, from a date that can be chosen', async ({ frontquake }) => {
    const clock = app(
      `const show = () => { output.textContent += new Date().toISOString().slice(0, -1) + ' '; };
       show(); setTimeout(show, 250);`,
    );
    const shown = async (overrides: Partial<PageExperiment>) => {
      const result = await frontquake.run(
        experiment(clock, { workload: () => [go(1500)], ...overrides }),
      );
      return events(result, 'state.changed').at(-1)!.data;
    };
    expect(await shown({})).toEqual({ state: '2025-01-01T00:00:01.500 2025-01-01T00:00:01.750 ' });
    expect(await shown({ startDate: '2030-06-01T12:00:00Z' })).toEqual({
      state: '2030-06-01T12:00:01.500 2030-06-01T12:00:01.750 ',
    });
    await expect(shown({ startDate: 'soon' })).rejects.toThrow(/startDate is not a date: soon/);
  });
});

test.describe('uncontrolled activity makes a run inconclusive', () => {
  const cases: [string, string, string][] = [
    [
      'a message sent after the step',
      app(`document.body.animate([], 250).onfinish = () => channel.postMessage('x')`),
      'a acted outside a controlled step (send)',
    ],
    [
      'state changed after the step',
      app(`document.body.animate([], 250).onfinish = () => { output.textContent = 'late'; }`),
      'a changed state outside a controlled step',
    ],
    [
      'a worker',
      app(`new Worker(URL.createObjectURL(new Blob([''])))`),
      'a: a Worker is not controlled',
    ],
  ];
  for (const [name, html, problem] of cases) {
    test(name, async ({ frontquake }) => {
      const result = await frontquake.run(experiment(html, { quietMs: 500 }));
      expect(result).toMatchObject({ verdict: 'inconclusive', problems: [problem] });
      const allowed = await frontquake.run(experiment(html, { allowStrays: true }));
      expect(allowed).toMatchObject({ verdict: 'passed', problems: [] });
    });
  }
});

test('records failed and timed-out operations without blaming the infrastructure', async ({
  frontquake,
}) => {
  const result = await frontquake.run(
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

test('refuses an operation with the name of a built-in one', async ({ frontquake }) => {
  const operations = { open: async () => {} };
  await expect(frontquake.run(experiment(app(''), { operations }))).rejects.toThrow(
    /open is built in/,
  );
});

test('check throws the report unless the run passed', async ({ frontquake }) => {
  const passes = await frontquake.check(experiment(app('')));
  expect(passes.verdict).toBe('passed');
  const never: Invariant = { name: 'never', when: 'final', check: () => 'broken' };
  const failing = experiment(app(''), { invariants: [never] });
  await expect(frontquake.check(failing)).rejects.toThrow(/^FAILED [^]* never: broken[^]*\.jsonl$/);
  // The report of a broken setup must reach the test as well.
  await expect(frontquake.check(experiment(app('location.reload()')))).rejects.toThrow(/^ERRORED/);
});

for (const [how, onClick] of [
  ['loads again', 'location.reload()'],
  ['goes to another page', "location.href = '/other'"],
  ['leaves the site', "location.href = 'about:blank'"],
]) {
  test(`says so if a page ${how} by itself`, async ({ frontquake }) => {
    const result = await frontquake.run(experiment(app(onClick!)));
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(
      /^The page loaded again or went to another one by itself.*use the built-in operations \(/,
    );
  });
}

test('says the same if Playwright notices first', async ({ frontquake }) => {
  // Which of them does is a matter of timing, so this repeats what Playwright says.
  const observe = () => Promise.reject(new Error('page.evaluate: Execution context was destroyed'));
  const result = await frontquake.run(experiment(app(''), { observe }));
  expect(result.problems[0]).toMatch(/^The page loaded again or went to another one by itself/);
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
    [
      'a page that waits for its clock to move',
      app(`setTimeout(() => { const start = Date.now(); while (Date.now() === start); })`),
      { timeoutMs: 500 },
      /fire on .* did not finish/,
    ],
    ['state that is not JSON', app(''), { observe: async () => NaN }, /Not valid JSON/],
  ];
  for (const [name, html, overrides, problem] of cases) {
    test(name, async ({ frontquake }) => {
      const result = await frontquake.run(
        experiment(html, { invariants: [failing], ...overrides }),
      );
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

test('drops messages without leaving them in the page', async ({ frontquake }) => {
  const result = await frontquake.run(
    experiment(app(`channel.postMessage('x')`), {
      faults: [{ policy: drop({ probability: 1 }) }],
    }),
  );
  expect(result.verdict).toBe('passed');
  expect(events(result, 'message.dropped')).toHaveLength(1);
  expect(events(result, 'message.received')).toHaveLength(0);
});
