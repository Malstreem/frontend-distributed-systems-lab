import { delay, drop, duplicate, type PlannedOp, type TraceEventType } from '@frontquake/core';
import type { BrowserContext } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, type PageExperiment, type PageRunResult } from '../src/index.js';

type Way = 'fetch' | 'xhr';

/** `order()` buys something, shows the answer or the error, and tells the other tab. */
const shop = (way: Way, onClick = 'order()', extra = '') => `<!doctype html><title>shop</title>
<button>Order</button><output></output>
<script>
  const output = document.querySelector('output');
  const show = (text) => { output.textContent += text + ' '; };
  const channel = new BroadcastChannel('orders');
  channel.onmessage = ({ data }) => show('(' + data + ')');
  const done = (text) => { show(text); channel.postMessage(text); };
  const order = ${
    way === 'fetch'
      ? `() => fetch('/api/orders?secret=1', { method: 'POST' })
          .then((response) => response.text()).then(done, (error) => show(error.name));`
      : `() => {
          const xhr = new XMLHttpRequest();
          xhr.onload = () => done(xhr.responseText);
          xhr.onerror = () => show('TypeError');
          xhr.open('POST', '/api/orders?secret=1');
          xhr.send();
        };`
  }
  document.querySelector('button').onclick = () => { ${onClick} };
  ${extra}
</script>`;

const click = (atMs: number, node = 'a'): PlannedOp => ({ atMs, node, op: 'order' });

const experiment = (overrides: Partial<PageExperiment>): PageExperiment => ({
  name: 'orders',
  seed: 1,
  url: 'http://shop.test/',
  nodes: ['a', 'b'],
  operations: { order: (page) => page.getByRole('button').click() },
  observe: (page) => page.locator('output').textContent(),
  workload: () => [click(0)],
  faults: [],
  invariants: [],
  ...overrides,
});

/** A mock with a state of its own for every run. */
function mocked(html: string, overrides: Partial<PageExperiment> = {}) {
  const seen: string[] = [];
  const prepareContext = (context: BrowserContext) => {
    seen.length = 0;
    return context.route('http://shop.test/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      seen.push(pathname);
      return route.fulfill({ status: 201, body: `order${seen.length}` });
    });
  };
  return { seen, experiment: experiment({ prepareContext, ...overrides }) };
}

const events = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);
const states = (result: PageRunResult) =>
  ['a', 'b'].map((node) => {
    const last = events(result, 'state.changed').filter((event) => event.node === node);
    return (last[last.length - 1]!.data as { state: string }).state;
  });

for (const way of ['fetch', 'xhr'] as const) {
  test.describe(way, () => {
    test('answers from a mock and records both ways', async ({ frontquake }) => {
      const { experiment, seen } = mocked(shop(way));
      const result = await frontquake.run(experiment);
      expect(result).toMatchObject({ verdict: 'passed', problems: [] });
      expect(states(result)).toEqual(['order1 ', '(order1) ']);
      expect(seen).toEqual(['/api/orders']);
      const steps = result.trace.events.map(({ type }) => type);
      expect(steps.filter((type) => type.startsWith('request.'))).toEqual([
        'request.sent',
        'request.scheduled',
        'request.handled',
        'request.scheduled',
        'request.answered',
      ]);
      expect(JSON.stringify(result.trace)).not.toContain('secret');
    });

    test('a lost request never reaches the server', async ({ frontquake }) => {
      const faults = [{ policy: drop({ probability: 1 }), match: { leg: 'request' as const } }];
      const { experiment, seen } = mocked(shop(way), { network: { faults } });
      const result = await frontquake.run(experiment);
      expect(result.verdict).toBe('passed');
      expect(states(result)).toEqual(['TypeError ', '']);
      expect(seen).toEqual([]);
    });

    test('a lost answer looks the same, but the server has acted', async ({ frontquake }) => {
      const faults = [
        { policy: delay({ minMs: 40, maxMs: 40 }) },
        {
          policy: drop({ probability: 1 }),
          match: { leg: 'response' as const, method: 'POST', url: '**/api/orders' },
        },
      ];
      const { experiment, seen } = mocked(shop(way), { network: { faults } });
      const result = await frontquake.run(experiment);
      expect(states(result)).toEqual(['TypeError ', '']);
      expect(seen).toEqual(['/api/orders']);
      expect(events(result, 'request.failed')).toMatchObject([{ atMs: 80 }]);
    });
  });
}

test('answers requests that a page sends while it loads', async ({ frontquake }) => {
  const { experiment } = mocked(shop('fetch', '', 'order();'), { workload: () => [] });
  const result = await frontquake.run(experiment);
  expect(result).toMatchObject({ verdict: 'passed', problems: [] });
  expect(states(result)[0]).toContain('order1');
  expect(states(result)[1]).toContain('order2');
});

test('gives up on a request at a time limit in virtual time', async ({ frontquake }) => {
  const onClick = `fetch('/api/slow', { signal: AbortSignal.timeout(300) }).catch((error) => show(error.name));`;
  const { experiment } = mocked(shop('fetch', onClick), {
    network: { faults: [{ policy: delay({ minMs: 200, maxMs: 200 }) }] },
  });
  const result = await frontquake.run(experiment);
  expect(result).toMatchObject({ verdict: 'passed', problems: [] });
  expect(states(result)[0]).toBe('TimeoutError ');
  expect(events(result, 'request.aborted')).toMatchObject([{ atMs: 300 }]);
});

test('shows the time at which an answer arrives', async ({ frontquake }) => {
  const onClick = `fetch('/api/x').then(() => show(performance.now()));`;
  const { experiment } = mocked(shop('fetch', onClick), {
    network: { faults: [{ policy: delay({ minMs: 200, maxMs: 200 }) }] },
  });
  expect(states(await frontquake.run(experiment))[0]).toBe('400 ');
});

test('leaves uncontrolled URLs alone', async ({ frontquake }) => {
  const { experiment, seen } = mocked(shop('fetch'), {
    network: { faults: [], uncontrolled: ['**/never', '**/api/*'] },
    allowStrays: true,
  });
  const result = await frontquake.run(experiment);
  expect(result.problems).toEqual([]);
  expect(events(result, 'request.sent')).toEqual([]);
  expect(seen).toEqual(['/api/orders']);
});

test('refuses to send a request twice', async ({ frontquake }) => {
  const { experiment } = mocked(shop('fetch'), {
    network: { faults: [{ policy: duplicate({ probability: 1 }) }] },
  });
  const result = await frontquake.run(experiment).catch((error: Error) => error);
  const text = result instanceof Error ? result.message : result.problems.join();
  expect(text).toMatch(/browsers never send one twice/);
});

test('controls requests of several apps on one page', async ({ frontquake }) => {
  const script = (name: string) => `
    const button = document.createElement('button');
    button.textContent = '${name}';
    button.onclick = () => fetch('/api/${name}').then(async (response) => {
      document.querySelector('output').textContent += '${name}:' + (await response.text()) + ' ';
      if ('${name}' === 'x') void import('/later.js');
    });
    document.body.append(button);`;
  const files: Record<string, string> = {
    '/': '<!doctype html><output></output><script type="module" src="/x.js"></script><script type="module" src="/y.js"></script>',
    '/x.js': script('x'),
    '/y.js': script('y'),
    '/later.js': `document.querySelector('output').textContent += 'later ';`,
  };
  const result = await frontquake.run(
    experiment({
      nodes: ['page', 'x', 'y'],
      apps: { page: {}, x: { code: '**/x.js' }, y: { code: '**/y.js' } },
      operations: { order: (page, _args, node) => page.getByText(node, { exact: true }).click() },
      workload: () => [click(0, 'x'), click(10, 'y')],
      network: {
        faults: [{ policy: delay({ minMs: 50, maxMs: 50 }), match: { node: 'x' } }],
      },
      prepareContext: (context) =>
        context.route('http://shop.test/**', (route) => {
          const { pathname } = new URL(route.request().url());
          const contentType = pathname === '/' ? 'text/html' : 'text/javascript';
          return route.fulfill({ contentType, body: files[pathname] ?? 'ok' });
        }),
    }),
  );
  expect(result).toMatchObject({ verdict: 'passed', problems: [] });
  expect(events(result, 'request.answered')).toMatchObject([
    { node: 'y', atMs: 10 },
    { node: 'x', atMs: 100 },
  ]);
  const last = events(result, 'state.changed').pop()!;
  expect(last.data).toEqual({ state: 'y:ok x:ok later ' });
});

test.describe('with a real server', () => {
  let server: Server;
  let origin: string;
  let orders = 0;
  let slownessMs = 0;
  const html = shop('fetch', `order(); fetch('/api/log', { method: 'POST', body: 'x' });`);

  test.beforeEach(async () => {
    server = createServer((request, response) => {
      void (async () => {
        if (request.url === '/') {
          return response.setHeader('content-type', 'text/html').end(html);
        }
        if (request.url === '/api/never') return response.write('half');
        const order = ++orders;
        await sleep(Math.random() * slownessMs);
        return response.end(`order${order}`);
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  test.afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  test('gives the same trace in 20 of 20 runs, whatever its speed', async ({ frontquake }) => {
    test.setTimeout(60_000);
    const hashes = new Set<string>();
    const kinds = new Set<string>();
    for (let run = 0; run < 20; run++) {
      orders = 0;
      slownessMs = [0, 5, 30, 80][run % 4]!;
      const result = await frontquake.run(
        experiment({
          url: origin,
          seed: 7,
          workload: (rng) =>
            Array.from({ length: 6 }, (_, i) => click(i * 20, rng.next() < 0.5 ? 'a' : 'b')),
          faults: [{ policy: delay({ minMs: 0, maxMs: 50 }) }],
          network: {
            faults: [
              { policy: delay({ minMs: 0, maxMs: 100 }) },
              { policy: drop({ probability: 0.2 }) },
            ],
          },
        }),
      );
      expect(result).toMatchObject({ verdict: 'passed', problems: [] });
      hashes.add(result.trace.hash);
      for (const { type } of result.trace.events) kinds.add(type);
    }
    expect(hashes.size).toBe(1);
    // The runs would prove little if nothing had gone wrong in them.
    expect([...kinds]).toEqual(expect.arrayContaining(['request.failed', 'request.answered']));
  });

  test('names a request that is never answered completely', async ({ frontquake }) => {
    const result = await frontquake.run(
      experiment({
        url: origin,
        timeoutMs: 1000,
        operations: { order: (page) => page.evaluate(() => void fetch('/api/never')) },
      }),
    );
    expect(result.verdict).toBe('errored');
    expect(result.problems.join()).toContain(`GET ${origin}api/never was not answered completely`);
  });
});

test('shows invariants what the server knows', async ({ frontquake }, testInfo) => {
  const { experiment, seen } = mocked(shop('fetch'), {
    invariants: [
      {
        name: 'nothingOrdered',
        when: 'always',
        check: ({ server }) =>
          (server as { count: number }).count === 0 ? null : JSON.stringify(server),
      },
    ],
  });
  const result = await frontquake.run({
    ...experiment,
    observeServer: () => ({ count: seen.length }),
  });
  expect(result.violations).toMatchObject([{ message: '{"count":1}' }]);
  expect(events(result, 'server.changed').map(({ data }) => data)).toEqual([
    { state: { count: 0 } },
    { state: { count: 1 } },
  ]);
  // The attached report tells the whole story.
  const report = String(testInfo.attachments.at(-2)!.body);
  expect(report).toMatch(/a +opens\n/);
  expect(report).toMatch(/server +now has \{"count":1\}\n/);

  const broken = await frontquake.run({
    ...experiment,
    observeServer: () => Promise.reject(new Error('no server')),
  });
  expect(broken).toMatchObject({ verdict: 'errored', problems: ['no server'] });
});

test('gives up if the server state never comes', async ({ frontquake }) => {
  const { experiment } = mocked(shop('fetch'), { timeoutMs: 200 });
  const result = await frontquake.run({
    ...experiment,
    observeServer: () => new Promise(() => {}),
  });
  expect(result.verdict).toBe('errored');
  expect(result.problems[0]).toMatch(/observeServer\(\) did not finish within/);
});
