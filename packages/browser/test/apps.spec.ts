import type { AppConfig, NodeAction, NodeEffects } from '@frontquake/core/protocol';
import type { BrowserContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { expect, openNode, ORIGIN, serve, step, test, type Node } from './pages.js';

const SHELL: AppConfig = { node: 'shell' };
const CATALOGUE: AppConfig = { node: 'catalogue', code: '/catalogue/' };
const CART: AppConfig = { node: 'cart', code: 'frontquake.test/cart/|^webpack://cart/.*js$' };

declare global {
  interface Window {
    run: (() => unknown) | undefined;
    send: (name: string, detail?: unknown) => void;
    lib: { later(work: () => void): void; debounce(work: () => void): () => void };
  }
}

/** Code that several apps use, so it must never count as one of them. */
const SHARED = `
  window.send = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
  window.lib = {
    later: async (work) => { await null; work(); },
    // Sets its timer again from its own callback, as lodash does.
    debounce: (work) => () => setTimeout(() => setTimeout(work, 5), 10),
  };`;

/** Opens a page where each app is a script of its own. The boot step has ended. */
async function openApps(
  context: BrowserContext,
  scripts: Record<string, string>,
  apps: readonly AppConfig[] = [SHELL, CATALOGUE, CART],
): Promise<Node & { boot: NodeEffects }> {
  const files = { '/shared/lib.js': SHARED, ...scripts };
  const tags = Object.keys(files).map((path) => `<script src="${path}"></script>`);
  await serve(context, { '/': `<!doctype html>${tags.join('')}`, ...files });
  const node = await openNode(context, 'unused', { apps, events: '^cart:' });
  return { ...node, boot: await node.runtime.endStep(0) };
}

type Of<T extends NodeAction['type']> = Extract<NodeAction, { type: T }>;
const only = <T extends NodeAction['type']>(effects: NodeEffects, type: T) =>
  effects.filter((action): action is Of<T> => action.type === type);
const senders = (effects: NodeEffects) =>
  only(effects, 'event').map(({ event }) => `${event.name} by ${event.node}`);

test.describe('the app that is acting', () => {
  const inCatalogue: Record<string, string> = {
    'in its own code': `window.run = () => window.dispatchEvent(new CustomEvent('cart:x'))`,
    'through shared code': `window.run = () => send('cart:x')`,
    'after await': `window.run = async () => { await null; send('cart:x'); }`,
    'in then': `window.run = () => { Promise.resolve().then(() => send('cart:x')); }`,
    'in a callback that shared code calls later': `window.run = () => lib.later(() => send('cart:x'))`,
    'in a message task': `window.run = () => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => send('cart:x');
      port2.postMessage(0);
    }`,
    'after fetch': `window.run = async () => { await (await fetch('/')).text(); send('cart:x'); }`,
    'in code from eval with a name': `eval("window.run = () => send('cart:x')\\n//# sourceURL=http://frontquake.test/catalogue/a.js?1")`,
    'deep in a recursion': `const down = (n) => (n ? down(n - 1) : send('cart:x')); window.run = () => down(500)`,
  };
  for (const [name, code] of Object.entries(inCatalogue)) {
    test(name, async ({ context }) => {
      const node = await openApps(context, { '/catalogue/main.js': code });
      const effects = await step(node, 1, () => window.run!());
      expect(senders(effects)).toEqual(['cart:x by catalogue']);
    });
  }

  test('is found by the source name a development build gives', async ({ context }) => {
    const code = `eval("window.run = () => send('cart:x')\\n//# sourceURL=webpack://cart/./src/app.js?")`;
    const node = await openApps(context, { '/chunks/1.js': code });
    expect(senders(await step(node, 1, () => window.run!()))).toEqual(['cart:x by cart']);
  });

  test('owns the timers, channels and errors it causes', async ({ context }) => {
    const { boot, runtime } = await openApps(context, {
      '/cart/main.js': `
        const channel = new BroadcastChannel('c');
        setTimeout(() => { channel.postMessage(1); throw new Error('late'); }, 5);
        Promise.reject(new Error('async'));
        throw new Error('sync');`,
      '/catalogue/main.js': `new BroadcastChannel('c').onmessage = () => setTimeout(() => {});`,
    });
    // The browser reports a rejection some time later.
    const late = { type: 'error', node: 'cart', message: 'Unhandled rejection: Error: async' };
    expect(boot).toContainEqual(late);
    expect(
      boot.filter((action) => !('message' in action && action.message === late.message)),
    ).toEqual([
      { type: 'open', endpoint: { id: 'cart/ep1', node: 'cart', channel: 'c' } },
      { type: 'timer-set', timer: { id: 'cart/t1', node: 'cart', delayMs: 5 } },
      { type: 'error', node: 'cart', message: 'Error: sync' },
      { type: 'open', endpoint: { id: 'catalogue/ep1', node: 'catalogue', channel: 'c' } },
    ]);
    expect(await runtime.fire(1, 'cart/t1', 5)).toMatchObject([
      { type: 'send', send: { msgId: 'cart:1', from: 'cart/ep1' } },
      { type: 'error', node: 'cart', message: 'Error: late' },
    ]);
    expect(await runtime.deliver(2, 'catalogue/ep1', 'cart:1', false, 5)).toMatchObject([
      { type: 'timer-set', timer: { id: 'catalogue/t1', node: 'catalogue' } },
    ]);
  });

  test('keeps owning what shared code does in its callbacks', async ({ context }) => {
    const { boot, runtime } = await openApps(context, {
      '/cart/main.js': `lib.debounce(() => send('cart:x'))(); setInterval(lib.later, 50, () => {});`,
    });
    expect(only(boot, 'timer-set').map(({ timer }) => timer.id)).toEqual(['cart/t1', 'cart/t2']);
    const again = await runtime.fire(1, 'cart/t1', 10);
    expect(again).toMatchObject([{ timer: { id: 'cart/t3', node: 'cart' } }]);
    expect(senders(await runtime.fire(2, 'cart/t3', 15))).toEqual(['cart:x by cart']);
    // An interval is set again before its callback runs.
    expect(await runtime.fire(3, 'cart/t2', 50)).toMatchObject([{ timer: { node: 'cart' } }]);
  });

  test('owns what shared code does with a message', async ({ context }) => {
    const { runtime } = await openApps(context, {
      '/shared/on.js': `window.onSaved = () => setTimeout(() => {});`,
      '/cart/main.js': `
        new BroadcastChannel('c').onmessage = onSaved;
        new BroadcastChannel('c').postMessage(1);`,
    });
    expect(await runtime.deliver(1, 'cart/ep1', 'cart:1', false, 0)).toMatchObject([
      { type: 'timer-set', timer: { node: 'cart' } },
    ]);
  });

  const nobody = () => void Promise.resolve('cart:x').then(window.send);

  test('is the one without code when no other matches', async ({ context }) => {
    const node = await openApps(context, {
      '/main.js': `window.run = () => send('cart:x')`,
    });
    expect(senders(await step(node, 1, () => window.run!()))).toEqual(['cart:x by shell']);
    expect(senders(await step(node, 2, nobody))).toEqual(['cart:x by shell']);
  });

  test('is unknown when every app has code and none matches', async ({ context }) => {
    const node = await openApps(context, {}, [{ ...SHELL, code: '/shell/' }, CART]);
    expect(await step(node, 1, nobody)).toMatchObject([
      { type: 'event', event: { id: 'unknown/e1', node: 'unknown' } },
    ]);
  });

  test('is found even if the page changes how errors look', async ({ context }) => {
    const node = await openApps(context, {
      '/shared/errors.js': `Error.stackTraceLimit = 0; Error.prepareStackTrace = () => 'mine';`,
      '/cart/main.js': `window.run = () => send('cart:x')`,
    });
    expect(senders(await step(node, 1, () => window.run!()))).toEqual(['cart:x by cart']);
    const settings = () => [Error.stackTraceLimit, new Error().stack];
    expect(await node.page.evaluate(settings)).toEqual([0, 'mine']);
  });

  test('cannot be ambiguous', async ({ context }) => {
    await serve(context, {});
    const page = await openNode(context, 'x', { apps: [{ node: 'a' }, { node: 'b' }] });
    await expect(page.runtime.endStep(0)).rejects.toThrow();
  });
});

test.describe('events', () => {
  const CART_LISTENS = `
    window.addEventListener('cart:add', async () => {
      send('cart:changed', 'at once');
      setTimeout(() => {});
      await null;
      send('cart:changed', 'later');
    });`;
  const CATALOGUE_ADDS = `window.run = () => { send('cart:add', { id: 1 }); send('cart:done'); }`;

  test('tell who sent, who listened, and what happened because of it', async ({ context }) => {
    const node = await openApps(context, {
      '/cart/main.js': CART_LISTENS,
      '/catalogue/main.js': CATALOGUE_ADDS,
    });
    expect(node.boot).toEqual([{ type: 'listen', node: 'cart', name: 'cart:add' }]);
    const event = (id: string, node: string, name: string, preview: unknown) => ({
      type: 'event',
      event: { id, node, name, preview },
    });
    const within = 'catalogue/e1';
    expect(await step(node, 1, () => window.run!())).toEqual([
      event('catalogue/e1', 'catalogue', 'cart:add', { id: 1 }),
      { type: 'event-received', event: 'catalogue/e1', node: 'cart' },
      { ...event('cart/e1', 'cart', 'cart:changed', 'at once'), within },
      { type: 'timer-set', timer: { id: 'cart/t1', node: 'cart', delayMs: 0 }, within },
      event('catalogue/e2', 'catalogue', 'cart:done', null),
      // Still by the cart, but no longer part of the event.
      event('cart/e2', 'cart', 'cart:changed', 'later'),
    ]);
  });

  test('do not mistake the listener for the sender', async ({ context }) => {
    // The shell has no code of its own, so only the listener's owner can name it.
    const node = await openApps(context, {
      '/main.js': `window.addEventListener('cart:add', () => send('cart:logged'))`,
      '/catalogue/main.js': CATALOGUE_ADDS,
    });
    const effects = await step(node, 1, () => window.run!());
    expect(senders(effects)).toEqual([
      'cart:add by catalogue',
      'cart:logged by shell',
      'cart:done by catalogue',
    ]);
  });

  test('blame the listener that throws', async ({ context }) => {
    const node = await openApps(context, {
      '/main.js': `window.addEventListener('cart:add', () => { throw 'no stack'; })`,
      '/cart/main.js': `window.addEventListener('cart:add', () => { throw new Error('full'); })`,
      '/catalogue/main.js': CATALOGUE_ADDS,
    });
    const within = 'catalogue/e1';
    expect(only(await step(node, 1, () => window.run!()), 'error')).toEqual([
      { type: 'error', node: 'shell', message: 'no stack', within },
      { type: 'error', node: 'cart', message: 'Error: full', within },
    ]);
  });

  test('count every listener, but not those that are gone', async ({ context }) => {
    const node = await openApps(context, {
      '/cart/main.js': `
        const mount = () => {
          const listener = () => {};
          window.addEventListener('cart:add', listener);
          return () => window.removeEventListener('cart:add', listener);
        };
        mount(); mount()(); mount();`,
      '/catalogue/main.js': CATALOGUE_ADDS,
    });
    expect(only(await step(node, 1, () => window.run!()), 'event-received')).toHaveLength(2);
  });

  test('name the right owner when apps share a listener', async ({ context }) => {
    const node = await openApps(context, {
      '/shared/listener.js': `window.log = () => {}; window.bus = new EventTarget();`,
      '/cart/main.js': `window.addEventListener('cart:x', log);`,
      '/catalogue/main.js': `bus.addEventListener('cart:x', log); bus.addEventListener('cart:y', log);`,
    });
    const effects = await step(node, 1, () => {
      const { bus } = window as unknown as { bus: EventTarget };
      window.dispatchEvent(new CustomEvent('cart:x'));
      for (const name of ['cart:x', 'cart:y']) bus.dispatchEvent(new CustomEvent(name));
    });
    expect(only(effects, 'event-received').map(({ node }) => node)).toEqual([
      'cart',
      'catalogue',
      'catalogue',
    ]);
  });

  test('are recorded only if their type matches', async ({ context }) => {
    const node = await openApps(context, {
      '/cart/main.js': `
        window.addEventListener('other', () => send('other'), { once: true });
        window.addEventListener('cart:x', () => {}, { signal: AbortSignal.abort() });
        window.run = () => { send('other'); document.body.click(); };`,
    });
    expect(node.boot).toEqual([]);
    expect(await step(node, 1, () => window.run!())).toEqual([]);
  });

  test('are not recorded when the browser refuses them', async ({ context }) => {
    const node = await openApps(context, {
      '/cart/main.js': `
        const event = new CustomEvent('cart:x');
        window.addEventListener('cart:x', () => { try { window.dispatchEvent(event); } catch {} });
        window.run = () => window.dispatchEvent(event);`,
    });
    expect(senders(await step(node, 1, () => window.run!()))).toHaveLength(1);
  });

  test('from the browser itself reach listeners without being recorded', async ({ context }) => {
    await serve(context, {});
    const { page, runtime } = await openNode(context, 'a', { events: 'click' });
    await page.evaluate(() => {
      document.body.innerHTML = '<button>Go</button>';
      document.body.addEventListener('click', () => {
        document.body.dataset['clicked'] = 'yes';
        setTimeout(() => {});
      });
    });
    await page.getByRole('button').click();
    expect(await runtime.endStep(0)).toMatchObject([{ type: 'listen' }, { type: 'timer-set' }]);
    expect(await page.evaluate(() => document.body.dataset['clicked'])).toBe('yes');
  });

  test('leave messages between tabs alone', async ({ context }) => {
    await serve(context, {});
    const { page, runtime } = await openNode(context, 'a', { events: '.' });
    await page.evaluate(() => {
      const [from, to] = [new BroadcastChannel('c'), new BroadcastChannel('c')];
      to.onmessage = ({ data }) => from.postMessage(`re: ${data}`);
      from.postMessage('hi');
    });
    await runtime.endStep(0);
    const effects = await runtime.deliver(1, 'a/ep2', 'a:1', false, 0);
    expect(effects).toMatchObject([{ type: 'send', send: { preview: 're: hi' } }]);
  });

  test('have a preview that is the same in every run', async ({ context }) => {
    await serve(context, {});
    const { page, runtime } = await openNode(context, 'a', { events: 'x' });
    await page.evaluate(() => {
      const element = Object.assign(document.createElement('p'), { [`k${Math.random()}`]: 1 });
      const detail = { element, onDone: function done() {} };
      window.dispatchEvent(new CustomEvent('x', { detail }));
    });
    const [sent] = only(await runtime.endStep(0), 'event');
    expect(sent!.event.preview).toEqual({ element: '<p>', onDone: 'function done' });
  });
});

for (const framework of ['react', 'vue']) {
  test(`${framework} works with all of its listeners recorded`, async ({ context }) => {
    const app = readFileSync(
      new URL(`./.build/${framework}-app.global.js`, import.meta.url),
      'utf8',
    );
    await serve(context, {
      '/': '<!doctype html><div id="root"></div><script src="/app/main.js"></script>',
      '/app/main.js': app,
    });
    const node = await openNode(context, 'x', {
      apps: [{ node: 'app', code: '/app/' }],
      events: '.',
    });
    const boot = await node.runtime.endStep(0);
    expect(only(boot, 'listen').length).toBeGreaterThan(0);
    expect(new Set(only(boot, 'listen').map((action) => action.node))).toEqual(new Set(['app']));
    for (let i = 1; i <= 2; i++) {
      await node.runtime.beginStep(i, 0);
      await node.page.getByRole('button').click();
      const effects = await node.runtime.endStep(i);
      expect(only(effects, 'error')).toEqual([]);
      if (framework === 'react') expect(effects).toMatchObject([{ send: { msgId: `app:${i}` } }]);
    }
    if (framework === 'vue') await expect(node.page.locator('output')).toHaveText('2 2');
    expect(node.page.url()).toBe(`${ORIGIN}/`);
  });
}
