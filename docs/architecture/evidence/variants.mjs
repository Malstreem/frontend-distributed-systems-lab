// Throwaway model: which counter designs survive which faults? In-memory, no browser. Usage: node variants.mjs
const rng = (s) => () => {
  s |= 0;
  s = (s + 0x6d2b79f5) | 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const apps = {
  absolute: { init: () => 0, inc: (s) => [s + 1, s + 1], recv: (s, m) => m, val: (s) => s },
  delta: { init: () => 0, inc: (s) => [s + 1, 1], recv: (s, m) => s + m, val: (s) => s },
  gcounter: {
    init: () => [0, 0, 0],
    inc: (s, n) => {
      s = [...s];
      s[n]++;
      return [s, s];
    },
    recv: (s, m) => s.map((v, i) => Math.max(v, m[i])),
    val: (s) => s[0] + s[1] + s[2],
    sync: true,
  },
};
const OPS = 12;
function run(app, fault, seed, settle) {
  const A = apps[app],
    R = rng(seed),
    st = [0, 1, 2].map(A.init),
    q = [],
    last = {};
  let seq = 0,
    now = 0,
    healed = false;
  const push = (t, e) => q.push({ t, s: seq++, ...e });
  for (let i = 0; i < OPS; i++) push(Math.floor(R() * 20), { k: 'op', n: i % 3 });
  const send = (from, m) => {
    for (let n = 0; n < 3; n++)
      if (n !== from) {
        let ds = [0],
          ov = false;
        if (!healed) {
          const p = R() < 0.2,
            d = Math.floor(R() * 50);
          if (fault === 'delay') ds = [d];
          if (fault === 'drop' && p) ds = [];
          if (fault === 'duplicate' && p) ds = [0, 7];
          if (fault === 'reorder') {
            ds = [d];
            ov = true;
          }
        }
        for (const d of ds) {
          const l = from + '>' + n;
          let t = now + d;
          if (!ov) t = Math.max(t, last[l] || 0);
          last[l] = Math.max(t, last[l] || 0);
          push(t, { k: 'dl', n, m });
        }
      }
  };
  const drain = () => {
    while (q.length) {
      q.sort((x, y) => x.t - y.t || x.s - y.s);
      const e = q.shift();
      now = e.t;
      if (e.k === 'op') {
        const [s, m] = A.inc(st[e.n], e.n);
        st[e.n] = s;
        send(e.n, m);
      } else st[e.n] = A.recv(st[e.n], e.m);
    }
  };
  drain();
  healed = true;
  if (settle && A.sync) {
    for (let n = 0; n < 3; n++) send(n, st[n]);
    drain();
  }
  const v = st.map(A.val);
  return { conv: v.every((x) => x === v[0]), exact: v.every((x) => x === OPS) };
}
const N = 2000;
console.log(`${N} seeds per cell, ${OPS} increments, 3 nodes: % diverged / % wrong total`);
for (const settle of [false, true])
  for (const a in apps) {
    if (settle && a !== 'gcounter') continue;
    console.log(
      (a + (settle ? '+settle' : '')).padEnd(17),
      ['none', 'delay', 'drop', 'duplicate', 'reorder']
        .map((f) => {
          let d = 0,
            w = 0;
          for (let s = 0; s < N; s++) {
            const r = run(a, f, s, settle);
            d += !r.conv;
            w += !r.exact;
          }
          return `${f} ${((100 * d) / N).toFixed(1)}/${((100 * w) / N).toFixed(1)}`;
        })
        .join('  | '),
    );
  }
