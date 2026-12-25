// Throwaway architecture probe. NOT SDK code. Usage: node probe.mjs <chromium-executable>
import { chromium } from 'playwright-core';
import http from 'node:http';
import { createHash } from 'node:crypto';
const HTML = `<!doctype html><title>n</title><script>
  window.shimmedAtParse = !/native code/.test(Function.prototype.toString.call(BroadcastChannel));
  window.log = []; window.state = {};
  const ch = new BroadcastChannel('c');
  // state-based G-Counter; payload is a Map (not JSON-serialisable)
  ch.onmessage = e => { log.push(e.data.get('tag')); for (const [k,v] of e.data.get('s')) state[k]=Math.max(state[k]||0,v); };
  window.inc = (id) => { state[id]=(state[id]||0)+1; ch.postMessage(new Map([['tag',id+state[id]],['s',new Map(Object.entries(state))]])); };
  window.burst = (id,n) => { for (let i=0;i<n;i++) inc(id); };
</script>`;
const srv = http.createServer((q, r) => {
  if (q.url === '/w.js') {
    r.setHeader('content-type', 'text/javascript');
    return r.end(
      `postMessage(/native code/.test(Function.prototype.toString.call(BroadcastChannel)))`,
    );
  }
  r.setHeader('content-type', 'text/html');
  r.end(q.url === '/f' ? '<iframe src="/"></iframe>' : HTML);
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${srv.address().port}/`;
const browser = await chromium.launch({ executablePath: process.argv[2] });
const pct = (a, p) => a.sort((x, y) => x - y)[Math.floor(a.length * p)].toFixed(2);
const out = (k, v) => console.log(k.padEnd(46), typeof v === 'string' ? v : JSON.stringify(v));
out('browser', browser.version());

function shim() {
  // hold-at-receiver
  if (window.__s) return;
  const N = BroadcastChannel,
    eps = new Map(),
    inbox = new Map(),
    waiters = new Map();
  let n = 0,
    sends = [],
    inStep = false,
    off = 0;
  class B extends EventTarget {
    constructor(name) {
      super();
      this.name = name;
      this.id = 'e' + n++;
      this.on = null;
      this.n = new N('frontquake:' + name);
      eps.set(this.id, this);
      this.n.onmessage = (e) => {
        const k = e.data.id + '>' + this.id;
        inbox.set(k, e.data.p);
        waiters.get(k)?.();
      };
    }
    set onmessage(f) {
      this.on = f;
    }
    get onmessage() {
      return this.on;
    }
    postMessage(p) {
      const id = window.__nid + ':' + (this.c = (this.c || 0) + 1);
      this.n.postMessage({ id, p });
      if (inStep) sends.push(id);
      else off++;
    }
    close() {
      this.n.close();
      eps.delete(this.id);
    }
  }
  window.BroadcastChannel = B;
  const turn = () =>
    new Promise((r) => {
      const m = new MessageChannel();
      m.port1.onmessage = () => {
        m.port1.close();
        r();
      };
      m.port2.postMessage(0);
    });
  window.__s = {
    async invoke(f, ...a) {
      inStep = true;
      sends = [];
      window[f](...a);
      await turn();
      await turn();
      inStep = false;
      return { sends, state: { ...window.state } };
    },
    async deliver(id, ep, dup) {
      const k = id + '>' + ep;
      if (!inbox.has(k)) await new Promise((r) => waiters.set(k, r));
      inStep = true;
      sends = [];
      const E = eps.get(ep);
      const ev = new MessageEvent('message', { data: inbox.get(k) });
      E.on?.(ev);
      E.dispatchEvent(ev);
      await turn();
      await turn();
      inStep = false;
      if (!dup) inbox.delete(k);
      return { sends, state: { ...window.state } };
    },
  };
}
async function pages(ctx, n, sh) {
  const ps = [];
  for (let i = 0; i < n; i++) {
    const p = await ctx.newPage();
    if (sh) await p.addInitScript(`window.__nid='n${i}';(${shim})()`);
    await p.goto(URL_);
    ps.push(p);
  }
  return ps;
}

{
  // A isolation
  const c1 = await browser.newContext(),
    c2 = await browser.newContext();
  const [a, b] = await pages(c1, 2),
    [x] = await pages(c2, 1);
  await a.evaluate(() => inc('a'));
  await b.waitForFunction(() => log.length > 0);
  await new Promise((r) => setTimeout(r, 300));
  out('A same-context page received', await b.evaluate(() => log));
  out('A other-context page received', await x.evaluate(() => log));
  await c1.close();
  await c2.close();
}
{
  // B native ordering
  const orders = new Set();
  let fifoViolations = 0,
    disagree = 0;
  const T = 60;
  const ctx = await browser.newContext();
  const ps = await pages(ctx, 4);
  for (let t = 0; t < T; t++) {
    for (const p of ps)
      await p.evaluate(() => {
        log = [];
        state = {};
      });
    await Promise.all([0, 1].map((i) => ps[i].evaluate((i) => burst('s' + i + '-', 5), i)));
    const ls = [];
    for (const p of ps.slice(2)) {
      await p.waitForFunction(() => log.length === 10);
      ls.push(await p.evaluate(() => log));
    }
    for (const l of ls)
      for (const s of ['s0-', 's1-']) {
        const q = l.filter((m) => m.startsWith(s)).map((m) => +m.slice(3));
        if (q.some((v, i) => i && v < q[i - 1])) fifoViolations++;
      }
    if (ls[0].join() !== ls[1].join()) disagree++;
    orders.add(ls[0].join());
  }
  out(`B native: distinct orders in ${T} runs`, orders.size);
  out('B native: per-sender FIFO violations', fifoViolations);
  out('B native: receivers saw different orders', disagree);
  await ctx.close();
}
{
  // C reach
  const ctx = await browser.newContext();
  const [p] = await pages(ctx, 1, true);
  out('C shim active before app script', await p.evaluate(() => shimmedAtParse));
  await p.goto(URL_ + 'f');
  out('C shim active in iframe', await p.frames()[1].evaluate(() => shimmedAtParse));
  out(
    'C dedicated worker sees NATIVE channel',
    await p.evaluate(
      () =>
        new Promise((r) => {
          new Worker('/w.js').onmessage = (e) => r(e.data);
        }),
    ),
  );
  await ctx.close();
}
{
  // D latency, F ordering, G rAF in all pages
  const ctx = await browser.newContext();
  let hits = 0,
    late = 0;
  await ctx.exposeBinding('__up', () => {
    hits++;
  });
  const ps = await pages(ctx, 3, true);
  const a = [],
    s = [];
  for (let i = 0; i < 300; i++) {
    let t = performance.now();
    await ps[i % 3].evaluate(() => 1);
    a.push(performance.now() - t);
    t = performance.now();
    const r = await ps[0].evaluate(() => __s.invoke('inc', 'x'));
    await ps[1].evaluate((id) => __s.deliver(id, 'e0'), r.sends[0]);
    s.push((performance.now() - t) / 2);
  }
  out('D evaluate RTT ms p50/p95', pct(a, 0.5) + ' / ' + pct(a, 0.95));
  out('D full step (cmd+handler+drain) ms p50/p95', pct(s, 0.5) + ' / ' + pct(s, 0.95));
  for (let i = 0; i < 200; i++) {
    const h = hits;
    await ps[0].evaluate(() => {
      __up();
    });
    if (hits === h) late++;
  }
  out('F binding call not yet seen when evaluate resolves', late + '/200');
  out(
    'G rAF fires in each of 3 open pages',
    await Promise.all(
      ps.map((p) =>
        p.evaluate(() =>
          Promise.race([
            new Promise((r) => requestAnimationFrame(() => r(true))),
            new Promise((r) => setTimeout(() => r(false), 1000)),
          ]),
        ),
      ),
    ),
  );
  await ctx.close();
}
{
  // E coordinator-ordered determinism, including delay/drop/dup
  const rng = (s) => () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  async function run(seed) {
    const ctx = await browser.newContext();
    const ps = await pages(ctx, 3, true);
    const R = rng(seed),
      q = [];
    let seq = 0,
      now = 0;
    const tr = [];
    const push = (t, e) => q.push({ t, s: seq++, ...e });
    for (let i = 0; i < 12; i++) push(Math.floor(R() * 20), { k: 'op', n: i % 3 });
    while (q.length) {
      q.sort((x, y) => x.t - y.t || x.s - y.s);
      const e = q.shift();
      now = e.t;
      const r =
        e.k === 'op'
          ? await ps[e.n].evaluate((n) => __s.invoke('inc', 'n' + n), e.n)
          : await ps[e.n].evaluate(([m, d]) => __s.deliver(m, 'e0', d), [e.m, e.d]);
      tr.push([now, e.k, e.n, e.m, r.state]);
      for (const m of r.sends)
        for (let n = 0; n < 3; n++)
          if (n !== e.n) {
            const f = R(),
              d = Math.floor(R() * 50);
            if (f < 0.2) {
              tr.push(['drop', m, n]);
              continue;
            }
            push(now + d, { k: 'dl', n, m, d: f > 0.8 });
            if (f > 0.8) push(now + d + 7, { k: 'dl', n, m, d: true });
          }
    }
    await ctx.close();
    return (
      createHash('sha256').update(JSON.stringify(tr)).digest('hex').slice(0, 10) + ':' + tr.length
    );
  }
  const h = new Set();
  const t = performance.now();
  for (let i = 0; i < 20; i++) h.add(await run(42));
  const ms = (performance.now() - t) / 20;
  out('E distinct traces, seed 42 x20', h.size + '  ' + [...h].join());
  out('E mean run ms (3 pages, incl. startup)', ms.toFixed(0));
  const g = new Set();
  for (let i = 0; i < 10; i++) g.add(await run(i));
  out('E distinct traces, seeds 0..9', g.size);
}
await browser.close();
srv.close();
