// Throwaway architecture probe. NOT SDK code.
// Can responses be held in the page and released in a chosen order, and what gets in the way?
// Usage: node fetch.mjs <path to a Chromium executable>   (needs playwright-core)
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const send = (body, type = 'application/json') => {
    response.setHeader('content-type', type);
    response.end(body);
  };
  if (url.pathname === '/') return send('<!doctype html><title>probe</title>', 'text/html');
  if (url.pathname === '/random') await sleep(Math.random() * 15);
  if (url.pathname === '/big') return send(JSON.stringify('x'.repeat(5_000_000)));
  if (url.pathname === '/slow-body') {
    response.setHeader('content-type', 'application/json');
    response.write('{"slow":');
    await sleep(200);
    return response.end('true}');
  }
  if (url.pathname === '/stream') {
    response.setHeader('content-type', 'text/event-stream');
    return response.write('data: 1\n\n'); // Never ends.
  }
  if (url.pathname === '/redirect') return response.writeHead(302, { location: '/end' }).end();
  if (url.pathname === '/missing') response.statusCode = 404;
  send(JSON.stringify(url.searchParams.get('q')));
});
await new Promise((resolve) => server.listen(0, resolve));
const origin = `http://localhost:${server.address().port}`;

const browser = await chromium.launch({ executablePath: process.argv[2] });

/** Holds responses until `release` is called. The page's own code sees nothing until then. */
function hold() {
  const held = new Map();
  const nativeFetch = window.fetch.bind(window);
  const { port1, port2 } = new MessageChannel();
  const wait = (key, value) => new Promise((resolve) => held.set(key, () => resolve(value)));

  window.fetch = async (input, init) => {
    const response = await nativeFetch(input, init);
    const key = new URL(response.url).search || response.url;
    const type = response.headers.get('content-type') ?? '';
    if (window.buffer && !type.includes('event-stream')) await response.clone().arrayBuffer();
    return wait(key, response);
  };

  const EVENTS = ['readystatechange', 'progress', 'load', 'error', 'timeout', 'loadend'];
  const NativeXhr = window.XMLHttpRequest;
  window.XMLHttpRequest = class extends NativeXhr {
    constructor() {
      super();
      const seen = [];
      let open = false;
      // Registered before any listener of the app, so it can keep events from them.
      for (const type of EVENTS) {
        super.addEventListener(type, (event) => {
          if (open || (type === 'readystatechange' && this.readyState === 1)) return;
          event.stopImmediatePropagation();
          seen.push(event);
          if (type !== 'loadend') return;
          held.set(new URL(this.responseURL).search, () => {
            open = true;
            // The request already looks finished, so earlier states would show it finished twice.
            const last = seen.findLast(({ type }) => type === 'readystatechange');
            for (const event of seen) {
              if (!window.everyState && event.type === last.type && event !== last) continue;
              const { type, loaded, total, lengthComputable } = event;
              this.dispatchEvent(new ProgressEvent(type, { loaded, total, lengthComputable }));
            }
          });
        });
      }
    }
  };

  window.release = async (key) => {
    while (!held.has(key)) await new Promise((resolve) => setTimeout(resolve));
    held.get(key)();
    held.delete(key);
  };
  window.tasks = async (count) => {
    for (let i = 0; i < count; i++) {
      await new Promise((resolve) => {
        port1.onmessage = resolve;
        port2.postMessage(null);
      });
    }
  };
}

async function open(controlled) {
  const context = await browser.newContext();
  const page = await context.newPage();
  if (controlled) await page.addInitScript(hold);
  await page.goto(origin);
  return page;
}

async function count(runs, once) {
  const results = {};
  for (let i = 0; i < runs; i++) {
    const key = JSON.stringify(await once(i));
    results[key] = (results[key] ?? 0) + 1;
  }
  return results;
}

const plain = await open(false);
const page = await open(true);

console.log(
  '1. two requests, last answer wins, uncontrolled:',
  await count(30, () =>
    plain.evaluate(async () => {
      let shown;
      const search = async (q) => (shown = await (await fetch(`/random?q=${q}`)).json());
      await Promise.all([search('old'), search('new')]);
      return shown;
    }),
  ),
);

const race = (how) =>
  count(30, (i) =>
    page.evaluate(
      async ([how, order]) => {
        const shown = [];
        const search = (q) => {
          if (how === 'fetch') {
            void fetch(`/random?q=${q}`).then(async (r) => shown.push(await r.json()));
            return;
          }
          const xhr = new XMLHttpRequest();
          xhr.open('GET', `/random?q=${q}`);
          xhr.responseType = 'json';
          if (how === 'onload') xhr.onload = () => shown.push(xhr.response);
          else
            xhr.onreadystatechange = () => {
              if (xhr.readyState === 4) shown.push(xhr.response);
            };
          xhr.send();
        };
        window.buffer = true;
        search('a');
        search('b');
        for (const q of order) {
          await window.release(`?q=${q}`);
          await window.tasks(10);
        }
        return shown.join() === order.join();
      },
      [how, i % 2 ? ['a', 'b'] : ['b', 'a']],
    ),
  );
console.log('2. fetch released in the asked order:', await race('fetch'));
console.log('   XMLHttpRequest, onload:', await race('onload'));
console.log('   XMLHttpRequest, onreadystatechange:', await race('readystate'));
await page.evaluate(() => (window.everyState = true));
console.log('   the same, passing on every state:', await race('readystate'));
await page.evaluate(() => (window.everyState = false));

for (const path of ['/slow-body', '/big']) {
  for (const buffer of [false, true]) {
    const result = await count(10, () =>
      page.evaluate(
        async ([path, buffer]) => {
          window.buffer = buffer;
          let done = false;
          void fetch(path)
            .then((r) => r.json())
            .then(() => (done = true));
          await window.release(location.origin + path);
          await window.tasks(10);
          const inTime = done;
          while (!done) await new Promise((resolve) => setTimeout(resolve, 5));
          return inTime;
        },
        [path, buffer],
      ),
    );
    console.log(`3. ${path}, body read ahead: ${buffer}, app done after 10 tasks:`, result);
  }
}

console.log(
  '4. what the app still sees:',
  await page.evaluate(async () => {
    window.buffer = true;
    const get = async (path, key) => {
      const response = fetch(path);
      await window.release(key);
      const { url, status, redirected, type } = await response;
      return [new URL(url).pathname, status, redirected, type].join(' ');
    };
    return [
      await get('/redirect', `${location.origin}/end`),
      await get('/missing', `${location.origin}/missing`),
    ];
  }),
);

console.log(
  '5. body of an endless stream read ahead:',
  await page.evaluate(async () => {
    const { body } = await new Promise((resolve) => {
      void fetch('/stream').then(resolve);
      void window.release(`${location.origin}/stream`);
    });
    const all = new Response(body).text().then(() => 'ended');
    return Promise.race([all, new Promise((r) => setTimeout(r, 1000, 'never ends'))]);
  }),
);

// An operation of a test cannot wait for a response that only the next step releases.
await page.evaluate(() => {
  window.buffer = true;
  document.body.innerHTML = '<button>Save</button><output></output>';
  document.querySelector('button').onclick = async () => {
    await fetch('/end?q=saved');
    document.querySelector('output').textContent = 'saved';
  };
});
await page.getByRole('button').click();
console.log(
  '6. waiting for the result within the operation:',
  await page
    .getByText('saved', { exact: true })
    .waitFor({ timeout: 500 })
    .then(
      () => 'works',
      () => 'times out',
    ),
);

// A mock server made with Playwright's routes, as many test suites have.
await page.route('**/mocked*', (route) => route.fulfill({ json: 'mock' }));
console.log(
  '7. mocked route, held and released:',
  await page.evaluate(async () => {
    const response = fetch('/mocked?q=m');
    await window.release('?q=m');
    return (await response).json();
  }),
);
const viaNode = await page.request.get(`${origin}/mocked?q=direct`);
console.log('   the same request sent from Node.js instead:', await viaNode.json());

await browser.close();
server.closeAllConnections();
server.close();
