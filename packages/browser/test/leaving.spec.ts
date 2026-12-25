import type { NodeEffects, RuntimeConfig } from '@frontquake/core/protocol';
import type { BrowserContext, Page } from '@playwright/test';
import { expect, openNode, ORIGIN, serve, START_DATE_MS, step, type Node } from './pages.js';
import { test } from './server.js';

/** Logs to storage, which is still there when the page is gone. */
declare const log: (...values: unknown[]) => void;
const HELPERS = `window.log = (...values) => {
  localStorage.log = JSON.stringify([...JSON.parse(localStorage.log ?? '[]'), values]);
};`;

type Code = () => void;

/** Reads the log from another page of the same origin, and empties it. */
async function takeLog(context: BrowserContext, origin: string): Promise<unknown[]> {
  const page = await context.newPage();
  await page.goto(origin);
  const entries = await page.evaluate(() => {
    const text = localStorage['log'] as string | undefined;
    localStorage.clear();
    return JSON.parse(text ?? '[]') as unknown[];
  });
  await page.close();
  return entries;
}

async function openNative(context: BrowserContext, origin: string, code: Code): Promise<Page> {
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(HELPERS);
  await page.evaluate(code);
  return page;
}

async function openControlled(
  context: BrowserContext,
  origin: string,
  code: Code,
  options: Partial<RuntimeConfig> = {},
): Promise<Node> {
  const node = await openNode(context, 'a', { network: {}, ...options }, origin);
  await node.page.evaluate(HELPERS);
  await node.page.evaluate(code);
  await node.runtime.endStep(0);
  return node;
}

const eventCases: Record<string, Code> = {
  'the events, in order': () => {
    for (const type of ['beforeunload', 'pagehide', 'unload']) {
      window.addEventListener(type, () => log(type, document.visibilityState, document.hidden));
    }
    document.addEventListener('visibilitychange', () =>
      log('visibilitychange', document.visibilityState, document.hidden),
    );
  },
  'what an event looks like': () => {
    const describe = (event: Event) =>
      log(event.type, event.constructor.name, event.bubbles, event.cancelable);
    window.addEventListener('pagehide', (event) => {
      describe(event);
      log(event.persisted, event.currentTarget === window);
    });
    document.addEventListener('visibilitychange', describe);
  },
  'handler properties, and listeners on the window': () => {
    window.onpagehide = () => log('onpagehide');
    document.onvisibilitychange = () => log('onvisibilitychange');
    window.addEventListener('visibilitychange', () => log('bubbled'));
    window.addEventListener('visibilitychange', () => log('captured'), true);
  },
  'work left for later': () => {
    window.addEventListener('pagehide', () => {
      void Promise.resolve()
        .then(() => log('first'))
        .then(() => log('second'));
      queueMicrotask(() => log('third'));
    });
    document.addEventListener('visibilitychange', () => {
      log('visibilitychange');
      void Promise.resolve().then(() => log('last'));
    });
  },
  'a listener that throws does not stop the others': () => {
    window.addEventListener('pagehide', () => {
      throw new Error('no');
    });
    window.addEventListener('pagehide', () => log('still here'));
  },
};

test.describe('the app notices the same as in a real tab', () => {
  for (const [name, code] of Object.entries(eventCases)) {
    test(name, async ({ context, server }) => {
      const native = await openNative(context, server.origin, code);
      await native.close();
      const expected = await takeLog(context, server.origin);
      expect(expected).not.toEqual([]);

      const { page, runtime } = await openControlled(context, server.origin, code);
      await runtime.leave(1, 0);
      expect(await takeLog(context, server.origin)).toEqual(expected);
      await page.close();
      expect(await takeLog(context, server.origin)).toEqual([]);
    });
  }
});

const beaconCases: Record<string, Code> = {
  nothing: () => window.addEventListener('pagehide', () => log(navigator.sendBeacon('/echo'))),
  text: () => window.addEventListener('pagehide', () => log(navigator.sendBeacon('/echo', 'hi'))),
  'a blob of JSON': () =>
    window.addEventListener('pagehide', () => {
      log(navigator.sendBeacon('/echo', new Blob(['{}'], { type: 'application/json' })));
    }),
  'a blob without a type': () =>
    window.addEventListener('pagehide', () => log(navigator.sendBeacon('/echo', new Blob(['x'])))),
  bytes: () =>
    window.addEventListener('pagehide', () => {
      log(navigator.sendBeacon('/echo', new Uint8Array([97, 98])));
    }),
  'a form': () =>
    window.addEventListener('pagehide', () => {
      const form = new FormData();
      form.append('a', '1');
      log(navigator.sendBeacon('/echo', form));
    }),
  parameters: () =>
    window.addEventListener('pagehide', () => {
      log(navigator.sendBeacon('/echo', new URLSearchParams({ a: 'ü' })));
    }),
  'as much as fits': () =>
    window.addEventListener('pagehide', () => {
      log(navigator.sendBeacon('/echo', 'x'.repeat(65_536)));
    }),
  'too much': () =>
    window.addEventListener('pagehide', () => {
      log(navigator.sendBeacon('/echo', 'x'.repeat(65_537)));
      log(navigator.sendBeacon('/echo', new Blob(['x'.repeat(65_537)])));
      log(navigator.sendBeacon('/echo', new Uint8Array(65_537)));
    }),
  'invalid calls': () =>
    window.addEventListener('pagehide', () => {
      const attempt = (...args: unknown[]) => {
        try {
          log((navigator.sendBeacon as (...all: unknown[]) => boolean)(...args));
        } catch (error) {
          log((error as Error).name, (error as Error).message);
        }
      };
      attempt();
      attempt('http://');
      attempt('ftp://x.test/');
      attempt('/echo', new ReadableStream());
      log(navigator.sendBeacon.name, navigator.sendBeacon.length);
    }),
  'a request with keepalive': () =>
    document.addEventListener('visibilitychange', () => {
      void fetch('/echo', {
        method: 'PUT',
        body: 'x',
        headers: { 'x-mine': '1' },
        keepalive: true,
      });
      log('sent');
    }),
};

test.describe('the server gets the same as from a real tab', () => {
  for (const [name, code] of Object.entries(beaconCases)) {
    test(name, async ({ context, server }) => {
      const native = await openNative(context, server.origin, code);
      await native.close();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const expected = await takeLog(context, server.origin);
      const echoed = server.echoed.splice(0);
      expect(expected).not.toEqual([]);

      const { runtime } = await openControlled(context, server.origin, code);
      const effects = await runtime.leave(1, 0);
      // Already here, although the page is still open.
      expect(server.echoed).toEqual(echoed);
      expect(effects.filter(({ type }) => type === 'request-handled')).toHaveLength(echoed.length);
      expect(await takeLog(context, server.origin)).toEqual(expected);
    });
  }
});

const types = (effects: NodeEffects) => effects.map(({ type }) => type);

test('is one step, which reports all that the app does', async ({ context, server }) => {
  const { page, runtime } = await openControlled(context, server.origin, () => {
    const channel = new BroadcastChannel('c');
    window.addEventListener('pagehide', () => {
      channel.postMessage('bye');
      setTimeout(() => log('never'), 0);
    });
    document.addEventListener('visibilitychange', () => {
      void fetch('/text');
      void fetch('/slow?ms=200', { keepalive: true });
      navigator.sendBeacon('/broken');
    });
  });
  expect(await runtime.leave(1, 5)).toEqual([
    expect.objectContaining({ type: 'send' }),
    expect.objectContaining({ type: 'timer-set' }),
    { type: 'request', request: expect.objectContaining({ id: 'a/r1', method: 'GET' }) },
    { type: 'request', request: expect.objectContaining({ id: 'a/r2', method: 'GET' }) },
    { type: 'request', request: expect.objectContaining({ id: 'a/r3', method: 'POST' }) },
    { type: 'request-handled', request: 'a/r3', status: null },
    { type: 'request-handled', request: 'a/r2', status: 200 },
  ]);
  // An ordinary request ends with its page.
  expect(server.seen.sort()).toEqual(['GET /slow?ms=200', 'POST /broken']);
  await page.close();
  expect(await takeLog(context, server.origin)).toEqual([]);
});

test('does not let the app take back a request that outlives it', async ({ context, server }) => {
  const { runtime } = await openControlled(context, server.origin, () =>
    window.addEventListener('pagehide', () => {
      const controller = new AbortController();
      fetch('/text', { keepalive: true, signal: controller.signal }).catch(() => {});
      setTimeout(() => {}, 0);
      controller.abort();
    }),
  );
  expect(types(await runtime.leave(1, 0))).toEqual(['request', 'timer-set', 'request-handled']);
});

test('holds a request with keepalive like any other as long as the page stays', async ({
  context,
  server,
}) => {
  const node = await openControlled(context, server.origin, () => {});
  const send = () => void fetch('/text', { keepalive: true });
  expect(types(await step(node, 1, send))).toEqual(['request']);
  expect(server.seen).toEqual([]);
  expect(types(await node.runtime.send(2, 'a/r1', 0))).toEqual(['request-handled']);
  expect(server.seen).toEqual(['GET /text']);
});

test('leaves beacons alone as long as the page stays, and those not to control', async ({
  context,
  server,
}) => {
  const node = await openControlled(
    context,
    server.origin,
    () => window.addEventListener('pagehide', () => void navigator.sendBeacon('/log/x')),
    { network: { uncontrolled: '/log/' } },
  );
  expect(await step(node, 1, () => void navigator.sendBeacon('/text'))).toEqual([]);
  await expect.poll(() => server.seen).toEqual(['POST /text']);
  expect(await node.runtime.leave(2, 0)).toEqual([]);
  await expect.poll(() => server.seen).toEqual(['POST /text', 'POST /log/x']);
});

test('keeps the events of the browser from an app that is supposed to crash', async ({
  context,
  server,
}) => {
  const code = () => {
    for (const type of ['beforeunload', 'pagehide', 'unload', 'visibilitychange']) {
      window.addEventListener(type, () => log(type));
      window.addEventListener(type, () => log(type), true);
    }
    window.onpagehide = window.onbeforeunload = () => log('property');
  };
  for (const leave of [
    (page: Page) => page.close(),
    (page: Page) => page.reload(),
    async (page: Page) => {
      const closed = page.waitForEvent('close');
      await page.close({ runBeforeUnload: true });
      await closed;
    },
  ]) {
    const native = await openNative(context, server.origin, code);
    await leave(native);
    await native.close();
    expect(await takeLog(context, server.origin)).not.toEqual([]);
    const { page } = await openControlled(context, server.origin, code);
    await leave(page);
    await page.close();
    expect(await takeLog(context, server.origin)).toEqual([]);
  }
});

test('lets events through that a test or the app creates', async ({ context, server }) => {
  const { page } = await openControlled(context, server.origin, () => {
    for (const type of ['pagehide', 'visibilitychange']) {
      window.addEventListener(type, () => log(type));
      window.dispatchEvent(new Event(type));
    }
  });
  await page.close();
  expect(await takeLog(context, server.origin)).toEqual([['pagehide'], ['visibilitychange']]);
});

test('does not record its own events, even if the app listens for all', async ({
  context,
  server,
}) => {
  const code = () => window.addEventListener('pagehide', () => log('told'));
  const options = { events: '.*' };
  const { runtime } = await openControlled(context, server.origin, code, options);
  expect(await runtime.leave(1, 0)).toEqual([]);
  expect(await takeLog(context, server.origin)).toEqual([['told']]);
});

test('reports an error of the app', async ({ context, server }) => {
  const { runtime } = await openControlled(context, server.origin, () =>
    window.addEventListener('pagehide', () => {
      throw new Error('no');
    }),
  );
  expect(await runtime.leave(1, 0)).toEqual([{ type: 'error', node: 'a', message: 'Error: no' }]);
});

test('a page that was reopened has new ids and goes on with the time', async ({ context }) => {
  await serve(context, {
    '/': `<!doctype html><script>
      opened = [Date.now(), performance.now(), performance.timeOrigin];
      channel = new BroadcastChannel('c');
      channel.postMessage(1);
      setTimeout(() => {}, 5);
      requestAnimationFrame((time) => { frame = [time, performance.now()]; });
      fetch('/');
      dispatchEvent(new Event('x'));
    </script>`,
  });
  const options = { network: {}, events: 'x', startMs: 1000, life: 3 };
  const { page, runtime } = await openNode(context, 'a', options, ORIGIN);
  const effects = await runtime.endStep(0);
  expect(effects).toEqual([
    expect.objectContaining({ endpoint: { id: 'a/3.ep1', node: 'a', channel: 'c' } }),
    expect.objectContaining({ send: expect.objectContaining({ msgId: 'a:3.1', from: 'a/3.ep1' }) }),
    expect.objectContaining({ timer: { id: 'a/3.t1', node: 'a', delayMs: 5 } }),
    // The next multiple of 16 ms.
    expect.objectContaining({ timer: { id: 'a/3.t2', node: 'a', delayMs: 8 } }),
    expect.objectContaining({ request: expect.objectContaining({ id: 'a/3.r1' }) }),
    expect.objectContaining({ event: expect.objectContaining({ id: 'a/3.e1' }) }),
  ]);
  const start = START_DATE_MS + 1000;
  expect(await page.evaluate('opened')).toEqual([start, 0, start]);
  await runtime.fire(1, 'a/3.t2', 1008);
  expect(await page.evaluate('frame')).toEqual([8, 8]);
});
