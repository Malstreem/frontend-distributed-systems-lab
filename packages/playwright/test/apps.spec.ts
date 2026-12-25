import {
  converged,
  formatComparison,
  formatReport,
  type Json,
  type PlannedOp,
  type TraceEventType,
} from '@frontquake/core';
import { expect, test as base, type PageExperiment, type PageRunResult } from '../src/index.js';

const test = base.extend({ baseURL: 'http://frontquake.test' });

const op = (atMs: number, node: string, name: string): PlannedOp => ({ atMs, node, op: name });

/**
 * A small shop. The shell loads both apps, which share a library that lies in the folder of the
 * catalogue. Each app has a second file, so loading it takes more than one request.
 */
const SHOP: Readonly<Record<string, string>> = {
  '/': '<!doctype html><main></main><script type="module" src="/shell.js"></script>',
  '/shell.js': `
    window.addEventListener('cart:add', () => {});
    import('/catalogue/app.js');
    import('/cart/app.js');`,
  '/catalogue/shared.js': `
    export const send = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
    export const add = (tag, id) => document.querySelector('main').appendChild(
      Object.assign(document.createElement(tag), { id, textContent: id }));`,
  '/catalogue/app.js': `
    import { add, send } from '/catalogue/shared.js';
    await import('/catalogue/part.js');
    add('button', 'add').onclick = () => send('cart:item', 'tea');`,
  '/catalogue/part.js': '',
  '/cart/app.js': `
    import { add } from '/catalogue/shared.js';
    await import('/cart/part.js');
    const output = add('output', 'cart');
    output.textContent = '';
    window.addEventListener('cart:item', ({ detail }) => { output.textContent += detail; });`,
  '/cart/part.js': '',
};

function shop(overrides: Partial<PageExperiment> = {}, files = SHOP): PageExperiment {
  return {
    name: 'shop',
    seed: 1,
    url: '/',
    nodes: ['shell', 'catalogue', 'cart'],
    apps: {
      shell: {},
      catalogue: { code: ['**/catalogue/app.js', '**/catalogue/part.js'] },
      cart: { code: '**/cart/*.js' },
    },
    events: ['cart:*'],
    operations: { add: (page) => page.locator('#add').click() },
    observe: (page, node) =>
      node === 'cart' ? page.locator('#cart').textContent() : Promise.resolve(`${node} is there`),
    workload: () => [op(1000, 'catalogue', 'add')],
    faults: [],
    invariants: [],
    prepareContext: (context) =>
      context.route('http://frontquake.test/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        const body = files[path];
        if (body === undefined) return route.fulfill({ status: 404 });
        const contentType = path.endsWith('.js') ? 'text/javascript' : 'text/html';
        return route.fulfill({ contentType, body });
      }),
    ...overrides,
  };
}

const events = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);
const states = (result: PageRunResult, node: string) =>
  events(result, 'state.changed')
    .filter((event) => event.node === node)
    .map(({ atMs, data }) => [atMs, (data as { state: Json }).state]);
const outcomes = (result: PageRunResult) =>
  events(result, 'op.completed').map(({ data }) => (data as { outcome: Json }).outcome);

test.describe('several apps on one page', () => {
  test('hear each other, and each has a state of its own', async ({ frontquake }) => {
    const result = await frontquake.run(shop());
    expect(result).toMatchObject({ verdict: 'passed', problems: [], unheardEvents: [] });
    expect(states(result, 'cart')).toEqual([
      [0, ''],
      [1000, 'tea'],
    ]);
    expect(states(result, 'shell')).toEqual([[0, 'shell is there']]);
    expect(events(result, 'event.sent')).toMatchObject([
      { atMs: 1000, node: 'catalogue', data: { name: 'cart:item', preview: 'tea' } },
    ]);
    expect(events(result, 'event.received').map(({ node }) => node)).toEqual(['cart']);
    expect(events(result, 'listener.added').map(({ node }) => node)).toEqual(['shell', 'cart']);
  });

  test('load at the start in the order of nodes', async ({ frontquake }) => {
    const nodes = ['cart', 'shell', 'catalogue'];
    const result = await frontquake.run(shop({ nodes }));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    // Each is there before the next one is registered.
    const story = result.trace.events
      .filter(({ type }) => type === 'node.registered' || type === 'state.changed')
      .map(({ type, node }) => `${type} ${node}`);
    expect(story.slice(0, 6)).toEqual(
      nodes.flatMap((node) => [`node.registered ${node}`, `state.changed ${node}`]),
    );
  });

  test('load when the workload says so, and miss what came before', async ({ frontquake }) => {
    const late = shop({
      workload: () => [op(1000, 'catalogue', 'add'), op(1420, 'cart', 'load')],
    });
    const result = await frontquake.run(late);
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [1420, ''],
    ]);
    expect(result.unheardEvents).toMatchObject([
      { atMs: 1000, node: 'catalogue', nextListener: { node: 'cart', atMs: 1420 } },
    ]);
    // Mentioned although the run passed.
    expect(test.info().attachments.map(({ body }) => String(body))).toEqual([
      expect.stringContaining('cart started to listen at 1420ms'),
    ]);
  });

  test('give the same trace every time, for any load order', async ({ frontquake }) => {
    const random = shop({
      seed: 3,
      workload: (rng) => [
        op(rng.int(0, 1000), 'cart', 'load'),
        op(rng.int(0, 1000), 'catalogue', 'load'),
        ...[1, 2, 3].map(() => op(rng.int(0, 2000), 'catalogue', 'add')),
      ],
    });
    const recorded = await frontquake.run(random);
    expect(recorded.verdict).toBe('passed');
    for (let i = 0; i < 4; i++) {
      const { comparison } = await frontquake.replay(random, recorded.trace);
      expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    }
  });

  test('need to load before they can do anything, and only once', async ({ frontquake }) => {
    const workload = () => [op(1, 'catalogue', 'add'), op(2, 'catalogue', 'load')];
    const early = await frontquake.run(shop({ workload }));
    expect(outcomes(early)).toEqual([
      { status: 'failed', reason: 'catalogue is not loaded' },
      { status: 'ok' },
    ]);
    const twice = await frontquake.run(
      shop({ workload: () => [op(1, 'cart', 'load'), op(2, 'cart', 'load')] }),
    );
    expect(twice).toMatchObject({ verdict: 'errored', problems: ['cart is already loaded'] });
  });

  test('can come with the page, as scripts that would block it', async ({ frontquake }) => {
    const files = {
      '/': `<!doctype html><button id="add">Add</button><output id="cart"></output>
        <script src="/cart/app.js"></script><script src="/catalogue/app.js"></script>`,
      '/cart/app.js': `addEventListener('cart:item', () => { cart.textContent += 'x'; })`,
      '/catalogue/app.js': `add.onclick = () => dispatchEvent(new CustomEvent('cart:item'))`,
    };
    const result = await frontquake.run(shop({ workload: () => [op(5, 'cart', 'load')] }, files));
    // The browser runs these in order, so the catalogue has to wait for the cart.
    expect(result.verdict).toBe('passed');
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [5, ''],
    ]);
  });

  test('can load when an operation needs them', async ({ frontquake }) => {
    const files = {
      ...SHOP,
      '/shell.js': `
        const link = document.createElement('a');
        link.textContent = 'Cart';
        link.onclick = () => import('/cart/app.js');
        document.body.append(link);
        import('/catalogue/app.js');`,
    };
    const visiting = shop(
      {
        apps: { ...shop().apps, cart: { code: '**/cart/*.js', ready } },
        operations: { visit: (page) => page.getByText('Cart').click() },
        workload: () => [op(10, 'shell', 'visit')],
      },
      files,
    );
    const calls: string[] = [];
    async function ready() {
      calls.push('ready');
    }
    const result = await frontquake.run(visiting);
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [10, ''],
    ]);
    expect(calls).toEqual(['ready']);
  });

  test('can load because of a timer', async ({ frontquake }) => {
    const files = {
      ...SHOP,
      '/shell.js': `import('/catalogue/app.js'); setTimeout(() => import('/cart/app.js'), 70);`,
    };
    const result = await frontquake.run(shop({}, files));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [70, ''],
      [1000, 'tea'],
    ]);
  });

  test('can load because of a message', async ({ frontquake }) => {
    const files = {
      ...SHOP,
      '/shell.js': `
        import('/catalogue/app.js');
        new BroadcastChannel('c').onmessage = () => import('/cart/app.js');`,
      '/catalogue/part.js': `setTimeout(() => new BroadcastChannel('c').postMessage(''), 70);`,
    };
    const result = await frontquake.run(shop({}, files));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart').slice(0, 2)).toEqual([
      [0, null],
      [70, ''],
    ]);
  });

  test('are held back when the page preloads them', async ({ frontquake }) => {
    const files = {
      ...SHOP,
      '/': `<!doctype html><main></main><link rel="modulepreload" href="/cart/app.js">
        <link rel="preload" as="script" href="/cart/part.js" crossorigin>
        <script type="module" src="/shell.js"></script>`,
    };
    const result = await frontquake.run(shop({ workload: () => [op(40, 'cart', 'load')] }, files));
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [40, ''],
    ]);
  });

  test('do not depend on which file is faster', async ({ frontquake }) => {
    const names = ['a', 'b', 'c'];
    const files: Record<string, string> = {
      '/': '<!doctype html><script src="/shell.js"></script>',
      '/shell.js': names
        .map(
          (name) => `document.head.append(Object.assign(document.createElement('script'),
          { src: '/${name}.js' }));`,
        )
        .join('\n'),
    };
    for (const name of names) files[`/${name}.js`] = `document.title += '${name}';`;
    const slow = shop({ nodes: ['shell'], apps: { shell: {} }, workload: () => [] }, files);
    const result = await frontquake.run({
      ...slow,
      observe: (page) => page.title(),
      prepareContext: async (context) => {
        await slow.prepareContext!(context);
        // The first one takes longest.
        await context.route('**/a.js', async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          await route.fallback();
        });
      },
    });
    expect(states(result, 'shell')).toEqual([[0, 'abc']]);
  });

  test('need a page that may reach the coordinator', async ({ frontquake }) => {
    const files = {
      '/': `<!doctype html><meta http-equiv="content-security-policy" content="connect-src 'none'">`,
    };
    const result = await frontquake.run(shop({}, files));
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toContain("policy allow connect-src 'self'?");
  });

  test('are ready when they say so', async ({ frontquake }) => {
    const slow = shop({
      apps: {
        ...shop().apps,
        cart: { code: '**/cart/*.js', ready: (page) => page.locator('#never').waitFor() },
      },
      timeoutMs: 300,
    });
    const result = await frontquake.run(slow);
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toContain('Timeout 300ms');
  });

  test('can be the unknown owner of shared code', async ({ frontquake }) => {
    const files = {
      ...SHOP,
      '/shell.js': `${SHOP['/shell.js']}
        import('/catalogue/shared.js').then(({ send }) => {
          setTimeout(() => Promise.resolve('cart:item').then(send), 50);
        });`,
    };
    const apps = { ...shop().apps, shell: { code: '**/shell.js' } };
    const strict = shop({ apps, workload: () => [] }, files);
    const result = await frontquake.run(strict);
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(events(result, 'event.sent')).toMatchObject([{ atMs: 50, node: 'unknown' }]);
  });

  test('can share the page with timers that nobody owns', async ({ frontquake }) => {
    const files = {
      ...SHOP,
      '/': `${SHOP['/']}<script>setTimeout(() => { document.title = 'late'; }, 30);</script>`,
    };
    const apps = { ...shop().apps, shell: { code: '**/shell.js' } };
    const result = await frontquake.run(
      shop({ apps, workload: () => [], observe: (page) => page.title() }, files),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(events(result, 'timer.fired')).toMatchObject([{ atMs: 30, node: 'unknown' }]);
    expect(states(result, 'cart').at(-1)).toEqual([30, 'late']);
  });

  test('can own timers and exchange messages', async ({ frontquake }) => {
    const channel = (send: string) => `
      const channel = new BroadcastChannel('c');
      ${send}
      channel.onmessage = ({ data }) => { document.title += data; };`;
    const files = {
      ...SHOP,
      '/catalogue/part.js': channel(`setTimeout(() => channel.postMessage('hi'), 300);`),
      '/cart/part.js': channel(''),
    };
    const talking = shop({ workload: () => [], observe: (page) => page.title() }, files);
    const result = await frontquake.run({ ...talking, invariants: [converged()] });
    expect(result, formatReport(result)).toMatchObject({ verdict: 'passed', problems: [] });
    expect(events(result, 'timer.fired')).toMatchObject([{ atMs: 300, node: 'catalogue' }]);
    expect(events(result, 'message.received')).toMatchObject([{ atMs: 300, node: 'cart' }]);
    expect(states(result, 'shell').at(-1)).toEqual([300, 'hi']);
  });

  test('may be described by regular expressions, in production and development', async ({
    frontquake,
  }) => {
    const files = {
      ...SHOP,
      '/cart/app.js': `eval(${JSON.stringify(
        `window.addEventListener('cart:item', () => {});\n//# sourceURL=webpack://cart/./src/app.js?`,
      )})`,
    };
    const apps = {
      ...shop().apps,
      cart: { code: [/\/cart\/app\.js$/, 'webpack://cart/./src/**'] },
    };
    const result = await frontquake.run(shop({ apps, observe: async () => null }, files));
    expect(result.verdict).toBe('passed');
    expect(events(result, 'event.received').map(({ node }) => node)).toEqual(['cart']);
  });
  const load = () => [op(9, 'cart', 'load')];

  test('own a file whatever its query, but not one in a deeper folder', async ({ frontquake }) => {
    const files = {
      ...SHOP,
      '/shell.js': `import('/cart/app.js?v=1'); import('/cart/deep/app.js');`,
      '/cart/app.js': `document.body.append(
        Object.assign(document.createElement('output'), { id: 'cart' }));`,
      '/cart/deep/app.js': `dispatchEvent(new CustomEvent('cart:deep'));`,
    };
    const apps = { shell: {}, cart: { code: 'http://frontquake.test/cart/*.js' } };
    const result = await frontquake.run(
      shop({ nodes: ['shell', 'cart'], apps, workload: load }, files),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(states(result, 'cart')).toEqual([
      [0, null],
      [9, ''],
    ]);
    expect(events(result, 'event.sent')).toMatchObject([{ atMs: 0, node: 'shell' }]);
  });

  test('record only the events that were asked for', async ({ frontquake }) => {
    const names = ['cart.add', 'cartXadd', 'my cart.add', 'cart.', 'other'];
    const files = {
      ...SHOP,
      '/shell.js': names.map((name) => `dispatchEvent(new CustomEvent('${name}'));`).join('\n'),
    };
    const only = shop({ nodes: ['shell'], apps: { shell: {} }, workload: () => [] }, files);
    const result = await frontquake.run({ ...only, events: ['cart.*', 'oth'] });
    expect(result.unheardEvents.map(({ name }) => name)).toEqual(['cart.add', 'cart.']);
  });
});

test('an optional app may stay away', async ({ frontquake }) => {
  const files = { ...SHOP, '/shell.js': "import('/catalogue/app.js');" };
  const cart = { code: '**/cart/*.js', optional: true };
  const apps = { ...shop().apps, cart };
  const without = await frontquake.run(shop({ apps }, files));
  expect(without).toMatchObject({ verdict: 'passed', problems: [] });
  expect(states(without, 'cart')).toEqual([[0, null]]);
  // If it comes, nothing is different.
  const [optional, usual] = [await frontquake.run(shop({ apps })), await frontquake.run(shop())];
  expect(optional.verdict).toBe('passed');
  expect(optional.trace.hash).toBe(usual.trace.hash);
});

test.describe('mistakes in the description of apps', () => {
  const cases: Record<string, [Partial<PageExperiment>, RegExp]> = {
    'a pattern that no file matches': [
      { apps: { ...shop().apps, cart: { code: '**/basket/*.js' } } },
      /Stopping cart failed: The page never asked for its code: \*\*\/basket\/\*\.js/,
    ],
    'a file that two apps claim': [
      { apps: { ...shop().apps, cart: { code: '**/app.js' } } },
      /http:\/\/frontquake\.test\/catalogue\/app\.js matches the code of several apps: catalogue, cart/,
    ],
    'a node without a description': [
      { nodes: ['shell', 'catalogue', 'cart', 'header'] },
      /apps does not describe header/,
    ],
    'loading an app that comes with the page': [
      { workload: () => [op(1, 'shell', 'load')] },
      /shell comes with the page, so it cannot be loaded/,
    ],
    'an unknown operation': [
      { workload: () => [op(1, 'cart', 'paint')] },
      /Unknown operation: paint/,
    ],
  };
  for (const [name, [overrides, problem]] of Object.entries(cases)) {
    test(`${name} makes the run errored`, async ({ frontquake }) => {
      const result = await frontquake.run(shop(overrides));
      expect(result.verdict).toBe('errored');
      expect(result.problems.join('\n')).toMatch(problem);
    });
  }

  const refused: Record<string, [Partial<PageExperiment>, RegExp]> = {
    'an app that is not a node': [
      { nodes: ['shell', 'cart'] },
      /describes catalogue, which is not/,
    ],
    'a ready for the whole page': [{ ready: async () => {} }, /give each app its own ready/],
    'an operation called load': [
      { operations: { load: async () => {} } },
      /the operation load is built in/,
    ],
    'an app without patterns': [
      { apps: { ...shop().apps, cart: { code: [] } } },
      /code of cart has no patterns/,
    ],
    'a pattern with flags': [
      { apps: { ...shop().apps, cart: { code: /cart/i } } },
      /URL pattern cannot use flags: \/cart\/i/,
    ],
  };
  for (const [name, [overrides, problem]] of Object.entries(refused)) {
    test(`${name} is refused`, async ({ frontquake }) => {
      await expect(frontquake.run(shop(overrides))).rejects.toThrow(problem);
    });
  }
});
