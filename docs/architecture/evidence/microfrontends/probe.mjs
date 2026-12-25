// Throwaway architecture probe for microfrontends. NOT SDK code.
// Usage: npm install, npx webpack, then: node probe.mjs [chromium-executable] out
import { chromium } from 'playwright-core';
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';

const [, , executablePath, builds] = process.argv;
const files = {
  '/': '<!doctype html><script type="module" src="/shell.js"></script>',
  '/shell.js': `import '/shared/bus.js'; import('/catalogue/main.js'); import('/cart/main.js');`,
  '/shared/bus.js': `const l = new Set(); export const bus = { on: (f) => l.add(f), emit: (d) => l.forEach((f) => f(d)) };
    export const send = (d) => window.dispatchEvent(new CustomEvent('cart:add', { detail: d, cancelable: true }));`,
  '/catalogue/main.js': `import { send } from '/shared/bus.js'; import './part.js';
    const direct = (d) => window.dispatchEvent(new CustomEvent('cart:add', { detail: d }));
    window.loaded?.('catalogue');
    window.scenario = async () => {
      direct('direct'); send('through a shared library'); await null; direct('after await');
      Promise.resolve().then(() => direct('in then')); setTimeout(() => direct('in a timer'));
      Promise.resolve('passed as a callback').then(send); await fetch('/').then((r) => r.text()); direct('after fetch');
    };`,
  '/catalogue/part.js': '',
  '/cart/main.js': `import './part.js'; let n = 0;
    window.loaded?.('cart');
    window.addEventListener('cart:add', async (e) => { window.cartCount = ++n; e.preventDefault(); if (e.detail !== 'direct') return;
      window.dispatchEvent(new CustomEvent('cart:changed', { detail: 'in a listener' })); await null;
      window.dispatchEvent(new CustomEvent('cart:changed', { detail: 'in a listener, after await' })); });`,
  '/cart/part.js': '',
};
const server = http.createServer((request, response) => {
  const path = new URL(request.url, 'http://x').pathname;
  const file = builds && `${builds}${path}`;
  const mf = /^\/mf\/(\w+)$/.exec(path);
  const body = mf
    ? `<!doctype html><body><script src="/${mf[1]}/shell/main.js"></script>`
    : (files[path] ?? (file && existsSync(file) && readFileSync(file)));
  response.setHeader('content-type', /js$/.test(path) ? 'text/javascript' : 'text/html');
  response.statusCode = body === undefined || body === false ? 404 : 200;
  response.end(body || '');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath });
const out = (key, value) =>
  console.log(key.padEnd(56), typeof value === 'string' ? value : JSON.stringify(value));
out('browser', browser.version());

/** Who is calling: the first script on the stack that belongs to an app. */
function shim() {
  Error.stackTraceLimit = 100;
  const owner = (
    own = /(?:\/|webpack:\/\/)(cart|catalogue)(?:\/(?:main|part)|-app)\.js|webpack:\/\/(cart|catalogue)\/\.\/src/,
  ) => own.exec(new Error().stack)?.slice(1).find(Boolean) ?? null;
  window.log = [];
  const { dispatchEvent, addEventListener, removeEventListener } = EventTarget.prototype;
  const listeners = new Map();
  window.dispatchEvent = function (event) {
    if (event instanceof CustomEvent)
      window.log.push({
        what: event.detail,
        by: owner(),
        byFolder: owner(/\/(cart|catalogue)\//),
        heardBy: [...(listeners.get(event.type)?.values() ?? [])],
      });
    return dispatchEvent.call(this ?? window, event);
  };
  window.addEventListener = function (type, f, o) {
    if (!listeners.has(type)) listeners.set(type, new Map());
    listeners.get(type).set(f, owner());
    return addEventListener.call(this ?? window, type, f, o);
  };
  window.removeEventListener = function (type, f, o) {
    listeners.get(type)?.delete(f);
    return removeEventListener.call(this ?? window, type, f, o);
  };
}

// ---- A. Can the call stack tell which app is acting? ----
{
  const page = await browser.newPage();
  await page.addInitScript(shim);
  await page.goto(origin + '/');
  await page.waitForFunction(() => window.scenario);
  await page.evaluate(() => window.scenario());
  await page.waitForTimeout(100);
  for (const { what, by } of await page.evaluate(() => window.log)) out(`A  ${what}`, String(by));
  await page.evaluate(() => {
    const t = performance.now();
    for (let i = 0; i < 2000; i++) new Error().stack;
    window.cost = (performance.now() - t) / 2000;
  });
  out('A  reading one call stack, ms', (await page.evaluate(() => window.cost)).toFixed(4));
  await page.close();
}
for (const variant of builds ? ['prod', 'eval'] : []) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(shim);
  await page.goto(`${origin}/mf/${variant}?auto`);
  await page.locator('#add').waitFor();
  await page.locator('#cart').waitFor();
  await page.locator('#add').click();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    window.catalogueBus();
    window.cartBus();
  });
  const log = await page.evaluate(() => window.log);
  out(
    `A  Module Federation, ${variant}`,
    Object.fromEntries(log.map(({ what, by }) => [what, by])),
  );
  out(
    '   the same for the shared bus, going by folder',
    Object.fromEntries(
      log.filter(({ what }) => /bus/.test(what)).map(({ what, byFolder }) => [what, byFolder]),
    ),
  );
  if (errors.length) out('   errors', errors);
  await page.close();
}

// ---- B. Does load order lose events, and can we control it? ----
const HOLD = /\/(cart|catalogue)\//;
async function loads(page, path, release) {
  const held = new Map();
  let open = new Set();
  await page.route(HOLD, async (route) => {
    const app = HOLD.exec(route.request().url())[1];
    if (open.has(app)) return route.continue();
    held.set(app, [...(held.get(app) ?? []), route]);
  });
  await page.goto(origin + path, { waitUntil: 'commit' });
  return async (app) => {
    for (let i = 0; !held.has(app) && i < 200; i++) await new Promise((r) => setTimeout(r, 5));
    open.add(app);
    await Promise.all((held.get(app) ?? []).map((r) => r.continue()));
  };
}
{
  const natural = {};
  for (let i = 0; i < 30; i++) {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.order = [];
      window.loaded = (a) => window.order.push(a);
    });
    await page.route(HOLD, async (route) => {
      await new Promise((r) => setTimeout(r, Math.random() * 15));
      await route.continue();
    });
    await page.goto(origin + '/');
    await page.waitForFunction(() => window.order.length === 2);
    const order = (await page.evaluate(() => window.order)).join('>');
    natural[order] = (natural[order] ?? 0) + 1;
    await page.close();
  }
  out('B1 load order with up to 15 ms of network jitter, 30 runs', natural);
  let right = 0,
    early = 0;
  for (let i = 0; i < 30; i++) {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.order = [];
      window.loaded = (a) => window.order.push(a);
    });
    const release = await loads(page, '/');
    const wanted = i % 2 ? ['cart', 'catalogue'] : ['catalogue', 'cart'];
    for (const [n, app] of wanted.entries()) {
      await release(app);
      await page.waitForFunction((n) => window.order.length > n, n);
      if ((await page.evaluate(() => window.order)).length > n + 1) early++;
    }
    if ((await page.evaluate(() => window.order)).join() === wanted.join()) right++;
    await page.close();
  }
  out('B2 held scripts, released one by one: order as asked', `${right} of 30, ${early} ran early`);
}
// Which files can be held without blocking the other app?
const OWN = /\/(cart|catalogue)(?:\/main|-app)\.js/;
async function hold(page, path, pattern) {
  const [held, open] = [[], new Set()];
  await page.route(HOLD, (route) => {
    const app = pattern.exec(route.request().url())?.[1];
    if (!app || open.has(app)) return route.continue();
    held.push([app, route]);
  });
  await page.goto(origin + path, { waitUntil: 'commit' });
  return async (app) => {
    open.add(app);
    for (let i = 0; i < 100 && !held.some(([a]) => a === app); i++)
      await new Promise((r) => setTimeout(r, 5));
    await Promise.all(held.filter(([a]) => a === app).map(([, route]) => route.continue()));
  };
}
const running = (page) =>
  page.evaluate(() => ['cart', 'add'].filter((id) => document.getElementById(id)));
if (builds) {
  for (const [label, pattern] of [
    ['every file', HOLD],
    ['only its own code', OWN],
  ]) {
    for (const app of ['cart', 'catalogue']) {
      const page = await browser.newPage();
      const release = await hold(page, '/mf/prod?auto', pattern);
      await release(app);
      await page.waitForTimeout(300);
      out(`B3 Module Federation, hold ${label}, release ${app}`, { running: await running(page) });
      await page.close();
    }
  }
  const quiet = () => {
    const { port1, port2 } = new MessageChannel();
    return (async () => {
      for (let i = 0; i < 10; i++)
        await new Promise((r) => {
          port1.onmessage = r;
          port2.postMessage(0);
        });
    })();
  };
  const result = { 'after 10 quiet tasks': 0, 'after waiting for its element': 0 };
  for (let i = 0; i < 20; i++) {
    const page = await browser.newPage();
    const release = await hold(page, '/mf/prod?auto', OWN);
    const loaded = page.waitForEvent('requestfinished', (r) => /cart-app/.test(r.url()));
    await release('cart');
    await loaded;
    await page.evaluate(quiet);
    if ((await running(page)).includes('cart')) result['after 10 quiet tasks']++;
    await page.locator('#cart').waitFor();
    await page.evaluate(quiet);
    if ((await running(page)).join() === 'cart') result['after waiting for its element']++;
    await page.close();
  }
  out('B4 cart has started, and only cart, of 20', result);
  // The point of it all: an early click is lost, the same in every run.
  for (const order of [
    ['cart', 'catalogue'],
    ['catalogue', 'cart'],
  ]) {
    const totals = [];
    for (let i = 0; i < 10; i++) {
      const page = await browser.newPage();
      const release = await hold(page, '/mf/prod?auto', OWN);
      for (const app of order) {
        await release(app);
        await page.locator(app === 'cart' ? '#cart' : '#add').waitFor();
        await page.evaluate(quiet);
        if (app === 'catalogue') {
          await page.locator('#add').click();
          await page.waitForTimeout(50);
        }
      }
      totals.push(await page.locator('#cart').textContent());
      await page.close();
    }
    out(`B5 load ${order.join(', then ')}: items in cart, 10 runs`, totals.join(' '));
  }
}
// ---- C. What if delivery were delayed, as it is between tabs? ----
{
  const page = await browser.newPage();
  await page.goto(origin + '/');
  await page.waitForFunction(() => window.scenario);
  const ask = () =>
    page.evaluate(
      () => !window.dispatchEvent(new CustomEvent('cart:add', { detail: 'x', cancelable: true })),
    );
  out('C  sender learns that a listener handled it, native', String(await ask()));
  await page.evaluate(() => {
    const d = window.dispatchEvent.bind(window);
    window.dispatchEvent = (e) => {
      setTimeout(() => d(e));
      return true;
    };
  });
  out('C  the same, delivered later', String(await ask()));
}
await browser.close();
server.close();
