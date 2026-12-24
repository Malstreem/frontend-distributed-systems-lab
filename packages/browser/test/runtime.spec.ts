import type { BrowserContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { expect, openNode, serve, step, test, type Node } from './pages.js';

declare global {
  interface Window {
    channel: BroadcastChannel;
    received: unknown[];
  }
}

const APP = `<!doctype html><title>app</title><script>
  received = [];
  channel = new BroadcastChannel('c');
  channel.onmessage = (event) => received.push(event.data);
</script>`;

const received = ({ page }: Node) => page.evaluate(() => window.received);

async function openPair(context: BrowserContext, options = {}): Promise<[Node, Node]> {
  await serve(context, { '/': APP });
  const a = await openNode(context, 'a', options);
  await a.runtime.endStep(0);
  const b = await openNode(context, 'b', options);
  await b.runtime.endStep(0);
  return [a, b];
}

test('reports what a page did while loading as the boot step', async ({ context }) => {
  await serve(context, { '/': `${APP}<script>channel.postMessage({ hello: [1] })</script>` });
  const { runtime } = await openNode(context, 'a');
  expect(await runtime.endStep(0)).toEqual([
    { type: 'open', endpoint: { id: 'a/ep1', node: 'a', channel: 'c' } },
    {
      type: 'send',
      send: { msgId: 'a:1', from: 'a/ep1', channel: 'c', preview: { hello: [1] } },
    },
  ]);
});

test('holds messages between pages until told to deliver, in any order', async ({ context }) => {
  const [a, b] = await openPair(context);
  const effects = await step(a, 1, () => {
    for (const n of [1, 2, 3, 4]) window.channel.postMessage(new Map([[n, n]]));
  });
  expect(effects.map((action) => action.type)).toEqual(['send', 'send', 'send', 'send']);
  await b.page.waitForTimeout(100);
  expect(await received(b)).toEqual([]);

  await b.runtime.deliver(1, 'b/ep1', 'a:3', true, 0);
  await b.runtime.deliver(2, 'b/ep1', 'a:1', false, 0);
  await b.runtime.discard('b/ep1', 'a:2');
  await b.runtime.deliver(3, 'b/ep1', 'a:3', false, 0);
  expect(
    await b.page.evaluate(() => window.received.map((m) => [...(m as Map<1, 1>).keys()])),
  ).toEqual([[3], [1], [3]]);
  await expect(b.runtime.deliver(4, 'b/ep1', 'a:2', false, 0)).rejects.toThrow(/did not arrive/);
});

test('gives each copy of a duplicated message its own payload', async ({ context }) => {
  const [a, b] = await openPair(context);
  await step(a, 1, () => window.channel.postMessage({ n: 1 }));
  await b.page.evaluate(() => {
    window.channel.onmessage = ({ data }) => window.received.push(data.n++);
  });
  await b.runtime.deliver(1, 'b/ep1', 'a:1', true, 0);
  await b.runtime.deliver(2, 'b/ep1', 'a:1', false, 0);
  expect(await received(b)).toEqual([1, 1]);
});

test('reaches a channel opened in the step just before', async ({ context }) => {
  const [a, b] = await openPair(context);
  for (let i = 0; i < 50; i++) {
    const [open] = await step(b, 2 * i + 1, () => void new BroadcastChannel('late'));
    const [, send] = await step(a, i + 1, () => new BroadcastChannel('late').postMessage(1));
    expect([open?.type, send?.type]).toEqual(['open', 'send']);
    const to = open?.type === 'open' ? open.endpoint.id : '';
    const msgId = send?.type === 'send' ? send.send.msgId : '';
    await b.runtime.deliver(2 * i + 2, to, msgId, false, 0);
  }
});

test('rejects a message that never arrives', async ({ context }) => {
  const [, b] = await openPair(context, { arrivalTimeoutMs: 100 });
  await expect(b.runtime.deliver(1, 'b/ep1', 'a:9', false, 0)).rejects.toThrow(
    /a:9 did not arrive at b\/ep1 within 100 ms/,
  );
  // The page is still usable.
  expect(await step(b, 2, () => window.channel.postMessage(1))).toHaveLength(1);
});

test.describe('activity outside a step', () => {
  test('marks sends between steps as strays, in order', async ({ context }) => {
    const [a] = await openPair(context);
    await a.page.evaluate(() => {
      window.channel = new BroadcastChannel('new');
      window.channel.postMessage(1);
    });
    const effects = await step(a, 1, () => window.channel.postMessage(2));
    expect(effects).toMatchObject([
      { type: 'open', stray: true },
      { type: 'send', stray: true },
      { type: 'send', send: { msgId: 'a:2' } },
    ]);
    expect(effects[2]!.stray).toBeUndefined();
  });

  const callbacks: Record<string, () => void> = {
    setTimeout: () => void setTimeout(() => window.channel.postMessage(1)),
    'setTimeout with an await': () =>
      void setTimeout(async () => {
        for (let i = 0; i < 5; i++) await null;
        window.channel.postMessage(1);
      }),
    setInterval: () => {
      const timer = setInterval(() => {
        clearInterval(timer);
        window.channel.postMessage(1);
      });
    },
    requestAnimationFrame: () => void requestAnimationFrame(() => window.channel.postMessage(1)),
    requestIdleCallback: () => void requestIdleCallback(() => window.channel.postMessage(1)),
  };
  for (const [name, code] of Object.entries(callbacks)) {
    test(`marks sends from ${name} as strays, even during a step`, async ({ context }) => {
      const [a] = await openPair(context);
      await a.runtime.beginStep(1, 0);
      await a.page.evaluate(code);
      await a.page.waitForTimeout(100);
      await a.page.evaluate(() => window.channel.postMessage('in step'));
      const effects = await a.runtime.endStep(1);
      expect(effects.map(({ stray }) => stray ?? false)).toEqual([true, false]);
    });
  }

  test('passes timer arguments through', async ({ context }) => {
    const [a] = await openPair(context);
    const result = await a.page.evaluate(
      () => new Promise((resolve) => setTimeout((x, y) => resolve([x, y]), 1, 'x', 'y')),
    );
    expect(result).toEqual(['x', 'y']);
  });
});

test('includes promise chains and message tasks in a step', async ({ context }) => {
  const [a] = await openPair(context);
  const effects = await step(a, 1, () => {
    void (async () => {
      for (let i = 0; i < 20; i++) await null;
      window.channel.postMessage('promise');
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => window.channel.postMessage('task');
      port2.postMessage(0);
    })();
  });
  expect(effects).toMatchObject([{ send: { preview: 'promise' } }, { send: { preview: 'task' } }]);
  expect(effects.some(({ stray }) => stray)).toBe(false);
});

test('reports uncaught errors and rejections', async ({ context }) => {
  const [a, b] = await openPair(context);
  await step(a, 1, () => window.channel.postMessage(1));
  await b.page.evaluate(() => {
    window.channel.onmessage = () => {
      void Promise.reject(new Error('async'));
      throw new TypeError('sync');
    };
  });
  const effects = await b.runtime.deliver(1, 'b/ep1', 'a:1', false, 0);
  expect(effects).toEqual([
    { type: 'error', node: 'b', message: 'TypeError: sync' },
    { type: 'error', node: 'b', message: 'Unhandled rejection: Error: async' },
  ]);
});

test('reports a page that never goes quiet', async ({ context }) => {
  const [a] = await openPair(context);
  const effects = await step(a, 1, () => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      window.channel.postMessage(0);
      port2.postMessage(0);
    };
    port2.postMessage(0);
  });
  expect(effects.at(-1)).toMatchObject({
    type: 'unmanaged',
    what: 'a page that never goes quiet',
  });
});

test('reports workers and what they send, once', async ({ context }) => {
  await serve(context, {
    '/': APP,
    '/worker.js': `const c = new BroadcastChannel('c'); c.postMessage(1); c.postMessage(2); postMessage(0)`,
  });
  const a = await openNode(context, 'a');
  await a.runtime.endStep(0);
  await a.page.evaluate(
    () => new Promise((resolve) => (new Worker('/worker.js').onmessage = resolve)),
  );
  await expect.poll(async () => (await a.page.evaluate(() => window.received)).length).toBe(0);
  await a.page.waitForTimeout(100);
  expect(await a.runtime.takeActions()).toEqual([
    { type: 'unmanaged', node: 'a', what: 'a Worker', stray: true },
    { type: 'unmanaged', node: 'a', what: 'a sender on channel "c"', stray: true },
  ]);
});

test('reports channels in iframes', async ({ context }) => {
  await serve(context, {
    '/': '<!doctype html><iframe src="/frame"></iframe>',
    '/frame': `<script>new BroadcastChannel('c')</script>`,
  });
  const a = await openNode(context, 'a');
  expect(await a.runtime.endStep(0)).toEqual([
    { type: 'unmanaged', node: 'a', what: 'a BroadcastChannel in an iframe' },
  ]);
});

test('refuses to continue after a reload', async ({ context }) => {
  const [a] = await openPair(context);
  await a.page.reload();
  await expect(a.runtime.beginStep(1, 0)).rejects.toThrow(/reload/);
  await expect(a.runtime.deliver(1, 'a/ep1', 'b:1', false, 0)).rejects.toThrow(/reload/);
});

test('refuses to end a step it is not in', async ({ context }) => {
  const [a] = await openPair(context);
  await expect(a.runtime.endStep(3)).rejects.toThrow(/in step null, not 3/);
});

test('waits for React to render and run effects', async ({ context }) => {
  await serve(context, {
    '/': '<!doctype html><div id="root"></div><script src="/app.js"></script>',
    '/app.js': readFileSync(new URL('./.build/react-app.global.js', import.meta.url), 'utf8'),
  });
  const a = await openNode(context, 'a');
  expect(await a.runtime.endStep(0)).toMatchObject([{ type: 'open' }]);
  const b = await openNode(context, 'b');
  await b.runtime.endStep(0);

  // Each delivery sets state, renders, and acknowledges from an effect.
  for (let i = 1; i <= 50; i++) {
    const sent = await step(a, i, () => document.querySelector('button')!.click());
    expect(sent).toMatchObject([{ type: 'send', send: { preview: { ping: i } } }]);
    const { msgId } = (sent[0] as Extract<(typeof sent)[0], { type: 'send' }>).send;
    const acknowledged = await b.runtime.deliver(i, 'b/ep1', msgId, false, 0);
    expect(acknowledged).toMatchObject([{ type: 'send', send: { preview: { ack: i } } }]);
    expect(acknowledged[0]!.stray).toBeUndefined();
    expect(await b.page.locator('output').textContent()).toBe(String(i));
  }
});
