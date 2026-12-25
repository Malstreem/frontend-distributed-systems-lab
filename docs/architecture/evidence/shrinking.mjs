// Throwaway prototype: how small do failures get, and after how many runs? In memory, no browser.
// Usage: pnpm build, then node docs/architecture/evidence/shrinking.mjs [seeds]
import {
  converged,
  delay,
  drop,
  duplicate,
  reorder,
  runExperiment,
} from '../../../packages/core/dist/index.js';
import { createMemoryHost } from '../../../packages/core/dist/testing.js';
import { pathToFileURL } from 'node:url';

/** Lets single decisions of the rules through. `isKept` gets `<rule>/<link>/<message index>`. */
function filtered(experiment, plan, isKept, effective) {
  const wrap = (group) => (rule, i) => ({
    ...rule,
    policy: {
      ...rule.policy,
      apply(current, context, rng) {
        const next = rule.policy.apply(current, context, rng);
        if (JSON.stringify(next) === JSON.stringify(current)) return current;
        const { from, to, channel } = context.link;
        const key = `${group}${i}:${rule.policy.kind} ${from}>${to} ${channel} #${context.index}`;
        if (!isKept(key)) return current;
        effective.push(key);
        return next;
      },
    },
  });
  return {
    ...experiment,
    workload: () => plan,
    faults: experiment.faults.map(wrap('m')),
    ...(experiment.network && {
      network: { ...experiment.network, faults: experiment.network.faults.map(wrap('n')) },
    }),
  };
}

/** Delta debugging: removes chunks, then smaller ones, until no single item can go. */
async function ddmin(items, fails) {
  if (items.length === 0 || (await fails([]))) return [];
  let parts = 2;
  while (items.length > 1) {
    const size = Math.ceil(items.length / parts);
    let smaller;
    for (let i = 0; i < items.length && !smaller; i += size) {
      const rest = [...items.slice(0, i), ...items.slice(i + size)];
      if (rest.length > 0 && (await fails(rest))) smaller = rest;
    }
    if (smaller) {
      items = smaller;
      parts = Math.max(parts - 1, 2);
    } else if (size === 1) break;
    else parts = Math.min(parts * 2, items.length);
  }
  return items;
}

export async function shrink(experiment, run, strategy, accepts = 'any broken invariant') {
  const all = () => true;
  let runs = 0;
  const cache = new Map();
  const attempt = async (plan, keep) => {
    const id = JSON.stringify([plan, keep && [...keep].sort()]);
    if (cache.has(id)) return cache.get(id);
    runs++;
    const faults = [];
    const isKept = keep ? (key) => keep.includes(key) : all;
    const result = await run(filtered(experiment, plan, isKept, faults));
    cache.set(id, { result, faults });
    return { result, faults };
  };
  // The expanded plan is part of the trace.
  const first = await run(experiment);
  if (first.verdict !== 'failed') return null;
  let plan = first.trace.header.config.plan.map((op) => ({ ...op }));
  const broken = first.violations.map(({ invariant }) => invariant);
  const targets = accepts === 'the first one only' ? broken.slice(0, 1) : broken;
  const isSame = ({ result }) =>
    result.verdict === 'failed' &&
    result.violations.some(({ invariant }) => targets.includes(invariant));
  const whole = await attempt(plan);
  const before = {
    operations: plan.length,
    faults: whole.faults.length,
    events: first.trace.events.length,
  };
  const sameTrace =
    JSON.stringify((await attempt(plan, whole.faults)).result.trace.events) ===
    JSON.stringify(whole.result.trace.events);

  let faults = whole.faults;
  if (strategy === 'rules only') {
    const names = [...new Set(faults.map((f) => f.split(' ')[0]))];
    const kept = await ddmin(names, async (some) => {
      const outcome = await attempt(
        plan,
        faults.filter((f) => some.includes(f.split(' ')[0])),
      );
      return isSame(outcome);
    });
    faults = faults.filter((f) => kept.includes(f.split(' ')[0]));
  }
  const shrinkFaults = async () => {
    faults = await ddmin(faults, async (some) => isSame(await attempt(plan, some)));
  };
  const shrinkOps = async (live) => {
    plan = await ddmin(plan, async (some) =>
      isSame(await attempt(some, live ? undefined : faults)),
    );
    if (live) ({ faults } = await attempt(plan));
  };
  if (strategy === 'faults only') await shrinkFaults();
  if (strategy === 'new faults allowed') {
    // Only forbids what was removed, so messages that did not exist before can get new faults.
    const removed = [];
    for (let again = true; again;) {
      again = false;
      for (const fault of faults) {
        const without = [];
        const result = await run(
          filtered(experiment, plan, (key) => ![...removed, fault].includes(key), without),
        );
        runs++;
        if (!isSame({ result })) continue;
        removed.push(fault);
        faults = without;
        again = runs < 2000;
        break;
      }
    }
  }
  if (strategy === 'faults, operations') {
    for (let size; size !== plan.length + faults.length;) {
      size = plan.length + faults.length;
      await shrinkFaults();
      await shrinkOps(false);
    }
  }
  const isFaultless =
    strategy === 'no faults first' && faults.length > 0 && isSame(await attempt(plan, []));
  if (isFaultless) faults = [];
  if (strategy === 'operations, faults' || strategy === 'no faults first') {
    if (!isFaultless) await shrinkOps(true);
    for (let size; size !== plan.length + faults.length;) {
      size = plan.length + faults.length;
      await shrinkFaults();
      await shrinkOps(false);
    }
  }
  const { result, faults: used } = await attempt(plan, faults);
  return {
    before,
    after: { operations: plan.length, faults: used.length, events: result.trace.events.length },
    runs,
    sameTrace,
    plan,
    faults: used,
    result,
    isSame: isSame({ result }),
  };
}

// ---- The example apps, in memory ---------------------------------------------------------

const everyMessageFault = (ms) =>
  [
    delay({ minMs: 0, maxMs: ms }),
    drop({ probability: 0.2 }),
    duplicate({ probability: 0.2, gapMs: 7 }),
    reorder({ probability: 0.3, maxDelayMs: ms }),
  ].map((policy) => ({ policy }));

const counter =
  (receive) =>
  ({ open }) => {
    let total = 0;
    const channel = open(
      'counter',
      (message) => (total = receive(total, message.by, message.total)),
    );
    return {
      operations: { increment: () => channel.post({ by: 1, total: ++total }), sync: () => {} },
      observe: () => total,
    };
  };
const draft = ({ open, setTimer }) => {
  let lines = [];
  let timer;
  const channel = open('draft', (received) => (lines = received));
  return {
    operations: {
      write(text) {
        lines = [...lines, text];
        timer?.clear();
        timer = setTimer(() => channel.post(lines), 300);
      },
    },
    observe: () => lines,
  };
};
const orderForm =
  (book) =>
  ({ node, request, setTimer }) => {
    const place = (item) => {
      let isDone = false;
      const again = () => {
        if (isDone) return;
        isDone = true;
        setTimer(() => place(item), 1000);
      };
      const sent = request(
        { method: 'POST', url: 'http://shop.test/orders', body: { node, item } },
        () => (isDone = true),
        again,
      );
      setTimer(() => {
        if (isDone) return;
        sent.abort();
        again();
      }, 1000);
    };
    return {
      operations: { order: place },
      observe: () => book.filter((o) => o.node === node).length,
    };
  };
const shop = ({ node, listen, emit }) => {
  const items = [];
  if (node === 'cart') listen('cart:add', (item) => items.push(item));
  return {
    operations: { add: (item) => emit('cart:add', item) },
    observe: () => items.length,
  };
};
const words = ['one', 'two', 'three', 'four', 'five', 'six'];
const spread = (op, count, maxMs) => (rng, nodes) =>
  Array.from({ length: count }, (_, i) => ({
    atMs: rng.int(0, maxMs),
    node: nodes[i % nodes.length],
    op,
    args: words[i % 6],
  }));
const expects = (name, check) => ({
  name,
  when: 'final',
  check: ({ states, operations }) => (check(states, operations) ? null : 'does not hold'),
});
const allCounted = expects('allCounted', (states, operations) => {
  const clicks = operations.filter(({ op }) => op === 'increment').length;
  return [...states.values()].every((total) => total === clicks);
});
const apps = {
  'counter, sends totals': (seed) => ({
    app: counter((_, __, total) => total),
    experiment: {
      name: 'x',
      seed,
      nodes: ['a', 'b', 'c'],
      workload: spread('increment', 12, 19),
      faults: everyMessageFault(50),
      settle: { op: 'sync', rounds: 1 },
      invariants: [converged(), allCounted],
    },
  }),
  'counter, sends changes': (seed) => ({
    app: counter((total, by) => total + by),
    experiment: {
      name: 'x',
      seed,
      nodes: ['a', 'b', 'c'],
      workload: spread('increment', 12, 19),
      faults: everyMessageFault(50),
      settle: { op: 'sync', rounds: 1 },
      invariants: [converged(), allCounted],
    },
  }),
  'shared draft': (seed) => ({
    app: draft,
    experiment: {
      name: 'x',
      seed,
      nodes: ['a', 'b', 'c'],
      workload: spread('write', 6, 1000),
      faults: everyMessageFault(400),
      invariants: [
        converged(),
        expects('everyLine', (states, operations) =>
          [...states.values()].every((lines) =>
            operations.every(({ args }) => lines.includes(args)),
          ),
        ),
      ],
    },
  }),
  'order form': (seed) => {
    const book = [];
    return {
      app: orderForm(book),
      server: ({ body }) => (book.push(body), { status: 201 }),
      reset: () => (book.length = 0),
      experiment: {
        name: 'x',
        seed,
        nodes: ['ann', 'bob'],
        workload: spread('order', 4, 1000),
        faults: [],
        network: {
          faults: [delay({ minMs: 0, maxMs: 800 }), drop({ probability: 0.3 })].map((policy) => ({
            policy,
          })),
        },
        invariants: [
          expects('oneOrderPerClick', (states, operations) =>
            [...states].every(
              ([node, n]) => n === operations.filter((o) => o.node === node).length,
            ),
          ),
        ],
      },
    };
  },
  microfrontends: (seed) => ({
    app: shop,
    sharedPage: true,
    experiment: {
      name: 'x',
      seed,
      nodes: ['cart', 'catalogue'],
      faults: [],
      workload: (rng) => [
        { atMs: rng.int(0, 1000), node: 'cart', op: 'load' },
        { atMs: rng.int(0, 1000), node: 'catalogue', op: 'load' },
        ...words.map((args) => ({ atMs: rng.int(0, 1500), node: 'catalogue', op: 'add', args })),
      ],
      invariants: [
        expects(
          'everyItem',
          (states, operations) =>
            states.get('cart') ===
            operations.filter((o) => o.op === 'add' && o.outcome.status === 'ok').length,
        ),
      ],
    },
  }),
};

async function main(seeds) {
  const strategies = [
    ['rules only'],
    ['faults only'],
    ['new faults allowed'],
    ['faults, operations'],
    ['operations, faults'],
    ['no faults first'],
    ['no faults first', 'the first one only'],
  ];
  for (const [name, create] of Object.entries(apps)) {
    console.log(`\n${name}`);
    for (const [strategy, accepts] of strategies) {
      const done = [];
      for (let seed = 1; seed <= seeds; seed++) {
        const { app, server, reset, sharedPage, experiment } = create(seed);
        const run = (e) => {
          reset?.();
          return runExperiment(e, createMemoryHost(app, { server, sharedPage }));
        };
        const outcome = await shrink(experiment, run, strategy, accepts);
        if (outcome) done.push(outcome);
      }
      const mean = (pick) => (done.reduce((sum, d) => sum + pick(d), 0) / done.length).toFixed(1);
      const runs = done.map((d) => d.runs).sort((a, b) => a - b);
      console.log(
        `  ${(accepts ?? strategy).padEnd(20)} ${done.length} failures` +
          `  operations ${mean((d) => d.before.operations)} > ${mean((d) => d.after.operations)}` +
          `  faults ${mean((d) => d.before.faults)} > ${mean((d) => d.after.faults)}` +
          `  events ${mean((d) => d.before.events)} > ${mean((d) => d.after.events)}` +
          `  runs ${runs[runs.length >> 1]}, at most ${runs.at(-1)}` +
          `  without faults ${done.filter((d) => d.after.faults === 0).length}` +
          (done.every((d) => d.isSame) ? '' : '  LOST THE FAILURE') +
          (done.every((d) => d.sameTrace)
            ? ''
            : `  kept list differs in ${done.filter((d) => !d.sameTrace).length}`),
      );
      if (strategy === 'no faults first' && !accepts) {
        const { plan, faults } = done[0];
        console.log(
          `    e.g. ${plan.map((o) => `${o.atMs}ms ${o.node} ${o.op}`).join(', ')} | ${faults.join(', ') || 'no faults'}`,
        );
      }
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(Number(process.argv[2] ?? 30));
