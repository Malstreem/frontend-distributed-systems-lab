// Throwaway architecture probe. NOT SDK code.
// What happens to messages, storage, requests and handlers when a tab goes away or comes back?
// Usage: node crashes.mjs <path to a Chromium executable>   (needs playwright-core)
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const RUNS = 20;
const seen = [];
const server = createServer((request, response) => {
  if (request.url.startsWith('/log')) seen.push(request.url);
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>probe</title>');
});
await new Promise((resolve) => server.listen(0, resolve));
const url = `http://localhost:${server.address().port}/`;
const browser = await chromium.launch({ executablePath: process.argv[2] });

/** Ways for a tab to go away. */
const leave = {
  'page.close()': (page) => page.close(),
  'close with beforeunload': async (page) => {
    const closed = page.waitForEvent('close');
    await page.close({ runBeforeUnload: true });
    await closed;
  },
  reload: (page) => page.reload(),
  'renderer crash': async (page) => {
    const crashed = page.waitForEvent('crash');
    const session = await page.context().newCDPSession(page);
    session.send('Page.crash').catch(() => {});
    await crashed;
  },
};

/** Runs `act` in a tab that goes away right after, while another tab listens. */
async function lose(how, act) {
  const context = await browser.newContext();
  const [page, other] = [await context.newPage(), await context.newPage()];
  await Promise.all([page.goto(url), other.goto(url)]);
  await other.evaluate(() => {
    window.got = [];
    new BroadcastChannel('c').onmessage = ({ data }) => window.got.push(data);
  });
  await page.evaluate(act);
  await leave[how](page);
  await sleep(100);
  const alive = await Promise.race([other.evaluate(() => true).catch(() => false), sleep(2000)]);
  const got = alive ? await other.evaluate(() => window.got) : null;
  const next = await context.newPage();
  await next.goto(url);
  const stored = await next.evaluate(async () => {
    const db = await new Promise((resolve) => {
      const open = indexedDB.open('db', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('s');
      open.onsuccess = () => resolve(open.result);
    });
    const value = await new Promise((resolve) => {
      const get = db.transaction('s').objectStore('s').get('k');
      get.onsuccess = () => resolve(get.result);
    });
    return { local: localStorage.k, session: sessionStorage.k, indexed: value };
  });
  await context.close();
  return { alive: Boolean(alive), got, stored };
}

const count = async (how, act, test) => {
  let hits = 0;
  let left = RUNS;
  // A few at a time, which also puts the browser under some load.
  const worker = async () => {
    while (left-- > 0) if (test(await lose(how, act))) hits++;
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return `${hits} of ${RUNS}`;
};

const table = {};
const row = (name, how, value) => ((table[name] ??= {})[how] = value);

for (const how of Object.keys(leave)) {
  row(
    'the other tab survives',
    how,
    await count(
      how,
      () => {},
      (r) => r.alive,
    ),
  );
  row(
    'a message sent just before arrives',
    how,
    await count(
      how,
      () => new BroadcastChannel('c').postMessage(1),
      (r) => r.got?.includes(1),
    ),
  );
  row(
    'localStorage written just before is kept',
    how,
    await count(
      how,
      () => void (localStorage.k = 'v'),
      (r) => r.stored.local === 'v',
    ),
  );
  row(
    'IndexedDB written just before is kept',
    how,
    await count(
      how,
      () =>
        new Promise((resolve) => {
          const open = indexedDB.open('db', 1);
          open.onupgradeneeded = () => open.result.createObjectStore('s');
          open.onsuccess = () => {
            open.result.transaction('s', 'readwrite').objectStore('s').put('v', 'k');
            resolve(); // Without waiting for the transaction.
          };
        }),
      (r) => r.stored.indexed === 'v',
    ),
  );
  // Which handlers run, in which order, and what still works in them.
  const { got } = await lose(how, () => {
    const channel = new BroadcastChannel('c');
    for (const type of ['beforeunload', 'pagehide', 'unload']) {
      addEventListener(type, () => {
        channel.postMessage(`${type} (${document.visibilityState})`);
        if (type !== 'pagehide') return;
        fetch('/log-fetch');
        fetch('/log-keepalive', { method: 'POST', keepalive: true });
        navigator.sendBeacon('/log-beacon');
        Promise.resolve().then(() => channel.postMessage('microtask'));
        setTimeout(() => channel.postMessage('task'));
      });
    }
    document.addEventListener('visibilitychange', () => channel.postMessage('visibilitychange'));
  });
  await sleep(100);
  row('handlers that run', how, got?.join(', ') || 'none');
  row('requests from pagehide that arrive', how, seen.splice(0).join(', ') || 'none');
}
for (const [name, cells] of Object.entries(table)) {
  console.log(`\n${name}`);
  for (const [how, value] of Object.entries(cells)) console.log(`  ${how.padEnd(26)}${value}`);
}

// Can a controlled step stand in for the browser's own events, and can those be kept away?
{
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    const TYPES = ['beforeunload', 'pagehide', 'unload', 'visibilitychange'];
    let ours = false;
    // Registered before any listener of the app, so it can keep the native events from them.
    const guard = (event) => ours || event.stopImmediatePropagation();
    for (const type of TYPES) addEventListener(type, guard, { capture: true });
    window.leaveNow = () => {
      ours = true;
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      ours = false;
    };
  });
  const other = await context.newPage();
  await Promise.all([page.goto(url), other.goto(url)]);
  await other.evaluate(() => {
    window.got = [];
    new BroadcastChannel('c').onmessage = ({ data }) => window.got.push(data);
  });
  await page.evaluate(() => {
    const channel = new BroadcastChannel('c');
    for (const type of ['beforeunload', 'pagehide', 'unload'])
      addEventListener(type, () => channel.postMessage(type));
    onpagehide = () => channel.postMessage('onpagehide');
    document.addEventListener('visibilitychange', () => channel.postMessage('visibilitychange'));
  });
  await page.reload();
  await sleep(100);
  const native = await other.evaluate(() => window.got.splice(0));
  await page.evaluate(() => {
    const channel = new BroadcastChannel('c');
    addEventListener('pagehide', () => channel.postMessage('pagehide'));
    window.leaveNow();
  });
  await page.close();
  await sleep(100);
  const own = await other.evaluate(() => window.got);
  console.log(`\nwith a guard: native events seen by the app ${native.length}, own ${own.join()}`);

  // A lock is handed on by the browser, whenever it likes.
  const holder = await context.newPage();
  await holder.goto(url);
  await holder.evaluate(
    () => new Promise((got) => navigator.locks.request('l', () => (got(), new Promise(() => {})))),
  );
  await other.evaluate(() => {
    window.leader = false;
    navigator.locks.request('l', () => ((window.leader = true), new Promise(() => {})));
  });
  await sleep(50);
  const before = await other.evaluate(() => window.leader);
  await holder.close();
  await sleep(100);
  const after = await other.evaluate(() => window.leader);
  console.log(`a waiting tab holds the lock before the holder closed: ${before}, after: ${after}`);
  await context.close();
}

// What does a tab find in its own session storage, and what does closing and opening cost?
{
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(() => void (sessionStorage.k = 'v'));
  await page.reload();
  const reloaded = await page.evaluate(() => sessionStorage.k ?? null);
  await page.close();
  const next = await context.newPage();
  await next.goto(url);
  const reopened = await next.evaluate(() => sessionStorage.k ?? null);
  console.log(`session storage after a reload: ${reloaded}, in a new tab: ${reopened}`);

  let tab = next;
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    const startedAt = performance.now();
    await tab.close();
    tab = await context.newPage();
    await tab.goto(url);
    times.push(performance.now() - startedAt);
  }
  times.sort((a, b) => a - b);
  console.log(`closing and opening a tab: median ${times[RUNS / 2].toFixed()} ms`);
  await context.close();
}
await browser.close();
server.close();
