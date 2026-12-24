// Throwaway architecture probe for virtual timers. NOT SDK code. Usage: node timers.mjs [chromium-executable]
import { chromium } from 'playwright-core';
import http from 'node:http';
import { readFileSync } from 'node:fs';

const srv = http.createServer((q, r) => {
  r.setHeader('content-type', 'text/html');
  r.end('<!doctype html><button onclick="this.textContent=\'done\'">go</button><input>');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}/`;
const browser = await chromium.launch({ executablePath: process.argv[2] });
const out = (k, v) => console.log(k.padEnd(52), typeof v === 'string' ? v : JSON.stringify(v));
const attempt = (p) =>
  p.then(
    () => 'ok',
    (e) => `FAILS: ${e.message.split('\n')[0]}`,
  );
out('browser', browser.version());

// ---- A. Playwright's own clock ----
{
  const context = await browser.newContext();
  const log = [];
  await context.exposeFunction('note', (s) => void log.push(s));
  const [a, b] = [await context.newPage(), await context.newPage()];
  await a.clock.install({ time: 0 });
  await a.goto(url);
  await b.goto(url);
  await a.clock.pauseAt(10_000);
  out('A1 clock installed through page A, time in A and B', [
    await a.evaluate(() => Date.now()),
    await b.evaluate(() => Date.now()),
  ]);
  const orders = new Map();
  for (let i = 0; i < 20; i++) {
    log.length = 0;
    await a.evaluate(() => [10, 30].forEach((t) => setTimeout(() => note('a' + t), t)));
    await b.evaluate(() => [20, 40].forEach((t) => setTimeout(() => note('b' + t), t)));
    await a.clock.runFor(100);
    await new Promise((r) => setTimeout(r, 20));
    const order = log.join(' ');
    orders.set(order, (orders.get(order) ?? 0) + 1);
  }
  out('A2 runFor(100), due order is a10 b20 a30 b40', Object.fromEntries(orders));
  const t = performance.now();
  for (let i = 0; i < 100; i++) await a.clock.runFor(1);
  out('A3 100 x runFor(1), ms per virtual ms', ((performance.now() - t) / 100).toFixed(2));
  await context.close();
}

// ---- B. A minimal shim whose timers fire only on command ----
function shim({ virtualDate }) {
  const timers = new Map();
  let id = 0;
  let now = 0;
  const set = (fn, ms = 0, ...args) => (timers.set(++id, { due: now + ms, fn, args }), id);
  window.setTimeout = set;
  window.clearTimeout = (i) => void timers.delete(i);
  window.requestAnimationFrame = (fn) => set(fn, 16);
  if (virtualDate) {
    Date.now = () => now;
    performance.now = () => now;
  }
  window.vt = {
    pending: () => [...timers].map(([i, t]) => [i, t.due]),
    fire(i) {
      const t = timers.get(i);
      timers.delete(i);
      now = t.due;
      t.fn(...t.args);
    },
  };
}
const open = async (options) => {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(1500);
  await page.addInitScript(shim, options);
  await page.goto(url);
  return page;
};
{
  const page = await open({ virtualDate: true });
  out('B1 click with frozen timers and clock', await attempt(page.getByRole('button').click()));
  out('B2 fill', await attempt(page.locator('input').fill('x')));
  out('B3 locator.waitFor', await attempt(page.getByText('done').waitFor()));
  out('B4 waitForFunction', await attempt(page.waitForFunction(() => document.title === '')));
  out(
    'B5 waitForFunction, true only later',
    await attempt(
      Promise.all([
        page.waitForFunction(() => window.later),
        new Promise((r) => setTimeout(r, 200)).then(() => page.evaluate(() => (window.later = 1))),
      ]),
    ),
  );
  out('B6 screenshot', await attempt(page.screenshot()));
  await page.evaluate(() => {
    window.n = 0;
    const tick = () => (window.n++, setTimeout(tick, 1000));
    setTimeout(tick, 1000);
  });
  const t = performance.now();
  for (let i = 0; i < 500; i++) await page.evaluate(() => vt.fire(vt.pending()[0][0]));
  out('B7 cost of one fire command, ms', ((performance.now() - t) / 500).toFixed(2));
  out('B8 virtual seconds covered', await page.evaluate(() => Date.now() / 1000));
}

// ---- C. A debounce that also reads the clock, as lodash's does ----
for (const virtualDate of [false, true]) {
  const page = await open({ virtualDate });
  const result = await page.evaluate(() => {
    let calls = 0,
      last,
      timer;
    const wait = 300;
    const expired = () => {
      const left = wait - (Date.now() - last);
      if (left <= 0) calls++;
      else timer = setTimeout(expired, left);
    };
    last = Date.now();
    timer = setTimeout(expired, wait);
    let fired = 0;
    while (vt.pending().length && fired < 1000) (vt.fire(vt.pending()[0][0]), fired++);
    return { calls, timersFired: fired };
  });
  out(`C  debounce, ${virtualDate ? 'virtual' : 'real'} Date.now`, result);
}

// ---- D. What a shim of the window's timers does not reach ----
{
  const page = await open({ virtualDate: true });
  out(
    'D  still fires in real time',
    await page.evaluate(async () => {
      const seen = [];
      AbortSignal.timeout(5).onabort = () => seen.push('AbortSignal.timeout');
      globalThis.scheduler?.postTask(() => seen.push('scheduler.postTask with delay'), {
        delay: 5,
      });
      new Worker(URL.createObjectURL(new Blob(['setTimeout(()=>postMessage(1),5)']))).onmessage =
        () => seen.push('worker setTimeout');
      document.body.animate([{ opacity: 0 }, { opacity: 1 }], 5).onfinish = () =>
        seen.push('animation finish');
      const c = new MessageChannel();
      const end = performance.timeOrigin;
      for (let i = 0; i < 20000 && seen.length < 4; i++)
        await new Promise((r) => ((c.port1.onmessage = r), c.port2.postMessage(0)));
      return seen.sort();
    }),
  );
}

// ---- E. React with frozen timers and clock ----
if (process.argv[3]) {
  const page = await open({ virtualDate: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: readFileSync(process.argv[3], 'utf8') });
  await page.evaluate(() => new BroadcastChannel('c').postMessage({ ping: 7 }));
  await page.waitForTimeout(200);
  out('E  React app after an update, text / pending timers / errors', [
    await page.evaluate(() => document.body.innerText),
    await page.evaluate(() => vt.pending().length),
    errors,
  ]);
}
await browser.close();
srv.close();

// ---- F. When does a run end? Simulation of the proposed rule ----
function simulate({ everyMs, once, delayMax, runForMs, settleForMs, random }) {
  const queue = [];
  const lane = new Map();
  let seq = 0,
    now = 0,
    faults = true,
    steps = 0,
    late = 0;
  const push = (due, type, node) => queue.push({ due, seq: seq++, type, node });
  const send = (from) => {
    const due = Math.max(
      now + (faults ? Math.floor(random() * (delayMax + 1)) : 0),
      lane.get(from) ?? 0,
    );
    lane.set(from, due);
    push(due, 'delivery', 1 - from);
  };
  const deliveries = () => queue.some((e) => e.type !== 'timer');
  // Stops at the first timer after `until`. While settling, pending deliveries go first.
  const drain = (until, finish) => {
    while (queue.length) {
      queue.sort((a, b) => a.due - b.due || a.seq - b.seq);
      if (queue[0].type === 'timer' && queue[0].due > until && !(finish && deliveries()))
        return true;
      if (++steps > 10_000) return false;
      const e = queue.shift();
      if (e.due < now) late++;
      now = e.due;
      if (e.type === 'op') push(now + (once ?? everyMs), 'timer', e.node);
      if (e.type === 'timer') {
        send(e.node);
        if (!once) push(now + everyMs, 'timer', e.node);
      }
    }
    return true;
  };
  for (const node of [0, 1]) push(Math.floor(random() * 20), 'op', node);
  const last = Math.max(...queue.map((e) => e.due));
  let ended = drain(last + runForMs, false);
  faults = false;
  ended &&= drain(now + settleForMs, true);
  return { ended, undelivered: deliveries(), clockWentBack: late, endMs: now, steps };
}
for (const [name, options] of Object.entries({
  'debounce 300 ms': { once: 300, delayMax: 50 },
  'poll every 1000 ms': { everyMs: 1000, delayMax: 50 },
  'poll every 20 ms, messages up to 500 ms late': { everyMs: 20, delayMax: 500 },
  'animation loop every 16 ms': { everyMs: 16, delayMax: 50 },
})) {
  let x = 1;
  const random = () => (x = (x * 48271) % 2147483647) / 2147483647;
  const runs = Array.from({ length: 200 }, () =>
    simulate({ ...options, runForMs: 5000, settleForMs: 5000, random }),
  );
  out(`F  ${name}`, {
    runs: runs.length,
    ended: runs.filter((r) => r.ended).length,
    leftUndelivered: runs.filter((r) => r.undelivered).length,
    clockWentBack: runs.filter((r) => r.clockWentBack).length,
    maxEndMs: Math.max(...runs.map((r) => r.endMs)),
    maxSteps: Math.max(...runs.map((r) => r.steps)),
  });
}
