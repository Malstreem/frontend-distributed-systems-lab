import type { NodeEffects, RuntimeConfig } from '@frontquake/core/protocol';
import type { BrowserContext } from '@playwright/test';
import { expect, openNode, ORIGIN, serve, step, type Node } from './pages.js';
import { test, type Server } from './server.js';

declare global {
  interface Window {
    log: unknown[];
    get: (path: string, how: 'fetch' | 'xhr') => void;
    stop: () => void;
  }
}

/** Sends in either way, and logs what the app gets. */
const HELPERS = `
  log = [];
  get = (path, how) => {
    if (how === 'fetch') {
      const controller = new AbortController();
      stop = () => controller.abort();
      fetch(path, { signal: controller.signal })
        .then((response) => response.text())
        .then((text) => log.push(text), (error) => log.push(error.name));
      return;
    }
    const xhr = new XMLHttpRequest();
    stop = () => xhr.abort();
    xhr.onload = () => log.push(xhr.responseText);
    xhr.onerror = () => log.push('TypeError');
    xhr.onabort = () => log.push('AbortError');
    xhr.open('GET', path);
    xhr.send();
  };`;

async function open(
  context: BrowserContext,
  server: Server,
  options: Partial<RuntimeConfig> = {},
): Promise<Node> {
  const node = await openNode(context, 'a', { network: {}, ...options }, server.origin);
  await node.page.evaluate(HELPERS);
  await node.runtime.endStep(0);
  return node;
}

const log = ({ page }: Node) => page.evaluate(() => window.log);
const types = (effects: NodeEffects) => effects.map(({ type }) => type);
const handled = (request: string, status: number | null) => ({
  type: 'request-handled',
  request,
  status,
});

const ways = [
  { how: 'fetch', text: () => window.get('/text?q', 'fetch') },
  { how: 'xhr', text: () => window.get('/text?q', 'xhr') },
] as const;

for (const { how, text } of ways) {
  test(`${how}: moves only when told to`, async ({ context, server }) => {
    const node = await open(context, server);
    const url = `${server.origin}/text?q`;
    expect(await step(node, 1, text)).toEqual([
      { type: 'request', request: { id: 'a/r1', node: 'a', method: 'GET', url } },
    ]);
    await node.page.waitForTimeout(100);
    expect(server.seen).toEqual([]);

    expect(await node.runtime.send(2, 'a/r1', 10)).toEqual([handled('a/r1', 200)]);
    expect(server.seen).toEqual(['GET /text?q']);
    await node.page.waitForTimeout(100);
    expect(await log(node)).toEqual([]);

    expect(await node.runtime.answer(3, 'a/r1', 20)).toEqual([]);
    expect(await log(node)).toEqual(['text']);
  });

  test(`${how}: fails if the request is lost`, async ({ context, server }) => {
    const node = await open(context, server);
    await step(node, 1, text);
    expect(await node.runtime.fail(2, 'a/r1', 10)).toEqual([]);
    expect(await log(node)).toEqual(['TypeError']);
    expect(server.seen).toEqual([]);
  });

  test(`${how}: fails if the answer is lost`, async ({ context, server }) => {
    const node = await open(context, server);
    await step(node, 1, text);
    await node.runtime.send(2, 'a/r1', 10);
    await node.runtime.fail(3, 'a/r1', 20);
    expect(await log(node)).toEqual(['TypeError']);
    expect(server.seen).toEqual(['GET /text?q']);
  });

  test(`${how}: can be aborted on the way there and back`, async ({ context, server }) => {
    const node = await open(context, server);
    const abort = { type: 'request-abort', request: 'a/r1' };
    await step(node, 1, text);
    expect(await step(node, 2, () => window.stop())).toEqual([abort]);
    expect(server.seen).toEqual([]);

    await step(node, 3, text);
    await node.runtime.send(4, 'a/r2', 0);
    expect(await step(node, 5, () => window.stop())).toEqual([{ ...abort, request: 'a/r2' }]);
    expect(await log(node)).toEqual(['AbortError', 'AbortError']);

    await step(node, 6, text);
    await node.runtime.send(7, 'a/r3', 0);
    await node.runtime.answer(8, 'a/r3', 0);
    expect(await step(node, 9, () => window.stop())).toEqual([]);
  });

  test(`${how}: is not sent after a stray abort`, async ({ context, server }) => {
    const node = await open(context, server);
    await step(node, 1, text);
    await node.page.evaluate(() => window.stop());
    const abort = { type: 'request-abort', request: 'a/r1', stray: true };
    expect(await node.runtime.send(2, 'a/r1', 0)).toEqual([abort]);
    expect(server.seen).toEqual([]);
  });

  test(`${how}: names the server that never finishes`, async ({ context, server }) => {
    const node = await open(context, server, { arrivalTimeoutMs: 200 });
    await step(
      node,
      1,
      how === 'fetch'
        ? () => window.get('/slow?ms=1500', 'fetch')
        : () => window.get('/slow?ms=1500', 'xhr'),
    );
    await expect(node.runtime.send(2, 'a/r1', 0)).rejects.toThrow(
      `GET ${server.origin}/slow was not answered completely`,
    );
  });

  test(`${how}: leaves other URLs alone`, async ({ context, server }) => {
    const node = await open(context, server, { network: { uncontrolled: '/text$' } });
    expect(await step(node, 1, text)).toEqual([]);
    await expect.poll(() => log(node)).toEqual(['text']);
  });

  test(`${how}: is not controlled unless asked for`, async ({ context, server }) => {
    const node = await openNode(context, 'a', {}, server.origin);
    await node.page.evaluate(HELPERS);
    await node.runtime.endStep(0);
    expect(await step(node, 1, text)).toEqual([]);
    await expect.poll(() => log(node)).toEqual(['text']);
  });
}

for (const how of ['fetch', 'xhr'] as const) {
  test(`${how}: passes an event stream on and reports it`, async ({ context, server }) => {
    const apps = [{ node: 'a' }, { node: 'b', code: '/never$' }];
    const node = await open(context, server, { apps });
    await step(
      node,
      1,
      how === 'fetch'
        ? () => {
            void fetch('/stream').then(async ({ body }) => {
              const { value } = await body!.getReader().read();
              window.log.push(new TextDecoder().decode(value));
            });
          }
        : () => {
            const xhr = new XMLHttpRequest();
            xhr.onreadystatechange = () => {
              if (xhr.responseText) window.log.push(xhr.responseText);
            };
            xhr.open('GET', '/stream');
            xhr.send();
          },
    );
    expect(await node.runtime.send(2, 'a/r1', 0)).toEqual([
      handled('a/r1', 200),
      expect.objectContaining({ type: 'unmanaged', node: 'a' }),
    ]);
    expect(await log(node)).toEqual([]);
    await node.runtime.answer(3, 'a/r1', 0);
    await expect.poll(async () => (await log(node))[0]).toBe('data: 1\n\n');
  });
}

test('reports a synchronous XMLHttpRequest, which cannot wait', async ({ context, server }) => {
  const node = await open(context, server);
  const effects = await step(node, 1, () => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/text', false);
    xhr.send();
    window.log.push(xhr.responseText);
  });
  expect(types(effects)).toEqual(['unmanaged']);
  expect(await log(node)).toEqual(['text']);
});

test('counts reading a large answer as part of the step', async ({ context, server }) => {
  const node = await open(context, server);
  await step(node, 1, () => {
    void fetch('/big').then(async (response) => {
      await response.clone().blob();
      await response.blob();
      await fetch('/text');
    });
  });
  await node.runtime.send(2, 'a/r1', 0);
  expect(types(await node.runtime.answer(3, 'a/r1', 0))).toEqual(['request']);
});

test('ends an XMLHttpRequest at its limit in virtual time', async ({ context, server }) => {
  const node = await open(context, server);
  const effects = await step(node, 1, () => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/text');
    xhr.timeout = 50;
    xhr.ontimeout = () => window.log.push('timeout');
    xhr.send();
  });
  expect(effects).toMatchObject([{ type: 'request' }, { timer: { id: 'a/t1', delayMs: 50 } }]);
  await node.page.waitForTimeout(120);
  expect(await log(node)).toEqual([]);
  expect(types(await node.runtime.fire(2, 'a/t1', 50))).toEqual(['request-abort']);
  expect(await log(node)).toEqual(['timeout']);
});

test('reports errors nobody handles', async ({ context, server }) => {
  const node = await open(context, server);
  await step(node, 1, () => {
    void fetch('/text').then((response) => void response.json());
    const xhr = new XMLHttpRequest();
    xhr.onload = () => {
      throw new Error('in a handler');
    };
    xhr.open('GET', '/text');
    xhr.send();
  });
  for (const [i, id] of ['a/r1', 'a/r2'].entries()) {
    await node.runtime.send(2 * i + 2, id, 0);
    expect(types(await node.runtime.answer(2 * i + 3, id, 0))).toEqual(['error']);
  }
});

test('works with mocked answers', async ({ context, server }) => {
  await context.route('**/mocked', (route) => route.fulfill({ status: 201, body: 'mock' }));
  const node = await open(context, server);
  await step(node, 1, () => window.get('/mocked', 'fetch'));
  expect(await node.runtime.send(2, 'a/r1', 0)).toEqual([handled('a/r1', 201)]);
  await node.runtime.answer(3, 'a/r1', 0);
  expect(await log(node)).toEqual(['mock']);
});

test('tells which app sent a request, also from its handlers', async ({ context }) => {
  const app = (name: string) => `
    fetch('/${name}/fetch');
    const xhr = new XMLHttpRequest();
    xhr.onload = fetch.bind(null, '/${name}/again');
    xhr.open('GET', '/${name}/xhr');
    xhr.send();`;
  await serve(context, {
    '/': '<!doctype html><script type="module" src="/x.js"></script><script type="module" src="/y.js"></script>',
    '/x.js': app('x'),
    '/y.js': app('y'),
    '/x/xhr': '',
    '/y/xhr': '',
  });
  const apps = [
    { node: 'x', code: '/x\\.js$' },
    { node: 'y', code: '/y\\.js$' },
  ];
  const { runtime } = await openNode(context, 'x', { apps, network: {} });
  const sent = (effects: NodeEffects) =>
    effects.flatMap((action) =>
      action.type === 'request'
        ? [`${action.request.id} ${action.request.url.slice(ORIGIN.length)}`]
        : [],
    );
  const boot = sent(await runtime.endStep(0));
  expect(boot.map((line) => line.split(' ')[1])).toEqual([
    '/x/fetch',
    '/x/xhr',
    '/y/fetch',
    '/y/xhr',
  ]);
  const id = boot[3]!.split(' ')[0]!;
  expect(id).toMatch(/^y\/r/);
  expect(boot[1]).toMatch(/^x\/r/);
  await runtime.send(1, id, 0);
  expect(sent(await runtime.answer(2, id, 0))).toEqual([
    expect.stringMatching(/^y\/r\d+ \/y\/again$/),
  ]);
});

test('blames a stream on the app that asked for it', async ({ context, server }) => {
  const apps = [{ node: 'a' }, { node: 'b', code: '/b\\.js$' }];
  const node = await open(context, server, { apps });
  await step(node, 1, () => {
    const globalEval = eval;
    globalEval("void fetch('/stream');\n//# sourceURL=http://frontquake.test/b.js");
  });
  expect(await node.runtime.send(2, 'b/r1', 0)).toMatchObject([
    { type: 'request-handled' },
    { type: 'unmanaged', node: 'b' },
  ]);
});

test('does not report a request whose signal was aborted before', async ({ context, server }) => {
  const node = await open(context, server);
  const effects = await step(node, 1, () => {
    fetch('/text', { signal: AbortSignal.abort('no') }).catch((why) => window.log.push(why));
  });
  expect(effects).toEqual([]);
  expect(await log(node)).toEqual(['no']);
});

test('counts reading a blob URL as part of the step', async ({ context, server }) => {
  const node = await open(context, server);
  const effects = await step(node, 1, () => {
    const url = URL.createObjectURL(new Blob(['x'.repeat(60_000_000)]));
    void fetch(url)
      .then((response) => response.text())
      .then(() => fetch('/text'));
  });
  expect(types(effects)).toEqual(['request']);
});

for (const { how, slow } of [
  { how: 'fetch', slow: () => window.get('/slow?ms=300', 'fetch') },
  { how: 'xhr', slow: () => window.get('/slow?ms=300', 'xhr') },
]) {
  test(`${how}: can be aborted while the server works`, async ({ context, server }) => {
    const node = await open(context, server);
    await step(node, 1, slow);
    const sending = node.runtime.send(2, 'a/r1', 0);
    await expect.poll(() => server.seen).toHaveLength(1);
    await node.page.evaluate(() => window.stop());
    expect(await sending).toEqual([{ type: 'request-abort', request: 'a/r1', stray: true }]);
    expect(await log(node)).toEqual(['AbortError']);
  });
}

test('hides an answer that is held, however long it took', async ({ context, server }) => {
  const node = await open(context, server);
  await step(node, 1, () => {
    const xhr = new XMLHttpRequest();
    window.stop = () => {
      const { readyState, status, statusText, responseText, responseURL } = xhr;
      const headers = [xhr.getResponseHeader('x-extra'), xhr.getAllResponseHeaders()];
      window.log.push([readyState, status, statusText, responseText, responseURL, ...headers]);
    };
    xhr.open('GET', '/slow?ms=200');
    // Real time does not count.
    xhr.timeout = 50;
    xhr.send();
  });
  expect(await node.runtime.send(2, 'a/r1', 0)).toEqual([handled('a/r1', 200)]);
  await step(node, 3, () => window.stop());
  expect(await log(node)).toEqual([[1, 0, '', '', '', null, '']]);
});

test('does not make the browser ask for permission first', async ({ context, server }) => {
  const node = await open(context, server);
  await step(node, 1, () => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `http://localhost:${location.port}/text`);
    xhr.send('body');
  });
  await node.runtime.send(2, 'a/r1', 0);
  expect(server.seen).toEqual(['POST /text']);
});

// Chromium mixes both answers here, so there is nothing to compare with.
test('starts cleanly when restarted as the headers arrive', async ({ context, server }) => {
  const node = await open(context, server);
  await step(node, 1, () => {
    const xhr = new XMLHttpRequest();
    let isFirst = true;
    xhr.onreadystatechange = () => {
      window.log.push(xhr.readyState);
      if (xhr.readyState !== 2 || !isFirst) return;
      isFirst = false;
      xhr.open('GET', '/json');
      xhr.send();
    };
    xhr.onload = () => window.log.push(xhr.responseText);
    xhr.open('GET', '/text');
    xhr.send();
  });
  await node.runtime.send(2, 'a/r1', 0);
  expect(types(await node.runtime.answer(3, 'a/r1', 0))).toEqual(['request']);
  await node.runtime.send(4, 'a/r2', 0);
  await node.runtime.answer(5, 'a/r2', 0);
  expect(await log(node)).toEqual([1, 2, 1, 2, 3, 4, '{"a":[1]}']);
});

test('does not announce a change nobody could see', async ({ context, server }) => {
  const node = await open(context, server);
  await step(node, 1, () => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/text');
    xhr.send();
    xhr.onreadystatechange = () => window.log.push(xhr.readyState);
    window.stop = () => xhr.open('GET', '/json');
  });
  await node.runtime.send(2, 'a/r1', 0);
  expect(types(await step(node, 3, () => window.stop()))).toEqual(['request-abort']);
  expect(await log(node)).toEqual([]);
});
