// Throwaway architecture simulation. NOT SDK code.
// Do tabs that close, crash and come back find bugs that message and network faults do not?
// First run with the operations wrapped around the in-memory host, now with the built-in ones.
// Usage: node restarts.mjs   (needs `pnpm build` first)
import * as core from '../../../packages/core/dist/index.js';
import { createMemoryHost } from '../../../packages/core/dist/testing.js';

const { delay, drop, runExperiment, shrinkExperiment } = core;
const SEEDS = 100;

// ---- Apps -----------------------------------------------------------------------------

/** Keeps a text. Saves it after a pause, also when the tab closes, or at once. */
const note =
  (variant) =>
  ({ node, setTimer, storage }) => {
    let lines = storage.get(node) ?? [];
    let timer;
    const save = () => storage.set(node, lines);
    return {
      operations: {
        write(line) {
          lines = [...lines, line];
          timer?.clear();
          if (variant === 'at once') save();
          else timer = setTimer(save, 300);
        },
      },
      leave: () => variant === 'pause, and on pagehide' && save(),
      observe: () => lines,
    };
  };
const everyLineKept = {
  name: 'everyLineKept',
  when: 'final',
  // A tab that is still closed says nothing about what it kept.
  check: ({ states, operations }) =>
    operations.every(
      ({ node, op, args, outcome }) =>
        op !== 'write' ||
        !states.has(node) ||
        outcome.status !== 'ok' ||
        states.get(node)?.includes(args),
    )
      ? null
      : 'a line is missing',
};

/** Places orders. After a restart it forgets them, sends them again, or does so with a key. */
const form =
  (variant) =>
  ({ node, request, setTimer, storage }) => {
    const open = () => storage.get(node) ?? [];
    const send = (item) => {
      const body =
        variant === 'sends again, with a key' ? { item, key: `${node}-${item}` } : { item };
      request(
        { method: 'POST', url: 'http://shop.test/orders', body },
        () =>
          storage.set(
            node,
            open().filter((other) => other !== item),
          ),
        // The server recognises a repeated key, so only then is another attempt safe.
        () => variant === 'sends again, with a key' && setTimer(() => send(item), 500),
      );
    };
    if (variant !== 'forgets') for (const item of open()) send(item);
    return {
      operations: {
        order(item) {
          storage.set(node, [...open(), item]);
          send(item);
        },
      },
      observe: () => open(),
    };
  };

/** Elects one tab. A leader says goodbye on `pagehide`, or tabs notice that it went quiet. */
const election =
  (variant) =>
  ({ node, open, setTimer, now }) => {
    const heard = new Map();
    let leader = null;
    const channel = open('leader', ({ type, from }) => {
      if (type === 'goodbye') {
        heard.delete(from);
        if (leader === from) choose();
        return;
      }
      heard.set(from, 4);
      if (type === 'hello') channel.post({ type: 'here', from: node });
      choose();
    });
    const choose = () => (leader = [node, ...heard.keys()].sort()[0]);
    choose();
    channel.post({ type: 'hello', from: node });
    const beat = () => {
      channel.post({ type: 'beat', from: node });
      for (const [other, left] of heard)
        left > 1 ? heard.set(other, left - 1) : heard.delete(other);
      choose();
      setTimer(beat, 300);
    };
    if (variant === 'notices silence') setTimer(beat, 300);
    return {
      operations: {},
      leave: () => channel.post({ type: 'goodbye', from: node }),
      observe: () => leader,
    };
  };
const oneLeader = {
  name: 'oneLeader',
  when: 'final',
  check({ states }) {
    const open = [...states];
    const leaders = new Set(open.map(([, leader]) => leader));
    const isOpen = open.some(([node]) => leaders.has(node));
    return leaders.size === 1 && isOpen ? null : `leaders: ${[...leaders].join()}`;
  },
};

// ---- Experiments ----------------------------------------------------------------------

const nodes = ['a', 'b', 'c'];
const slow = [{ policy: delay({ minMs: 0, maxMs: 50 }) }];

/** One tab goes away at a random moment. `back` brings it back, unless it is a reload. */
const leaving = (how, rng, all, back) => {
  const node = all[rng.int(0, all.length - 1)];
  const atMs = rng.int(0, 2000);
  const operations = how ? [{ atMs, node, op: how }] : [];
  if (how && how !== 'reload' && back)
    operations.push({ atMs: atMs + rng.int(1, 1000), node, op: 'open' });
  return operations;
};

const experiments = {
  note: (variant, seed, how) => ({
    experiment: {
      name: 'note',
      seed,
      nodes,
      faults: slow,
      invariants: [everyLineKept],
      workload: (rng, all) => [
        ...all.flatMap((node) =>
          [0, 1, 2].map((i) => ({
            atMs: rng.int(0, 2000),
            node,
            op: 'write',
            args: `${node}${i}`,
          })),
        ),
        ...leaving(how, rng, all, true),
      ],
    },
    run: (experiment) => runExperiment(experiment, createMemoryHost(note(variant))),
  }),
  form: (variant, seed, how) => {
    let book = [];
    const onceEach = {
      name: 'everyOrderOnce',
      when: 'final',
      check({ operations }) {
        for (const { op, args, outcome } of operations) {
          if (op !== 'order' || outcome.status !== 'ok') continue;
          const count = book.filter(({ item }) => item === args).length;
          if (count !== 1) return `${args} was ordered ${count} times`;
        }
        return null;
      },
    };
    return {
      experiment: {
        name: 'form',
        seed,
        nodes,
        faults: [],
        invariants: [onceEach],
        network: { faults: [{ policy: delay({ minMs: 0, maxMs: 400 }) }] },
        workload: (rng, all) => [
          ...all.flatMap((node) =>
            [0, 1].map((i) => ({ atMs: rng.int(0, 2000), node, op: 'order', args: `${node}${i}` })),
          ),
          ...leaving(how, rng, all, true),
        ],
      },
      run(experiment) {
        book = [];
        const server = ({ body }) => {
          if (!body.key || !book.some(({ key }) => key === body.key)) book.push(body);
          return { status: 201 };
        };
        return runExperiment(experiment, createMemoryHost(form(variant), { server }));
      },
    };
  },
  election: (variant, seed, how) => ({
    experiment: {
      name: 'election',
      seed,
      nodes,
      faults: slow,
      invariants: [oneLeader],
      workload: (rng, all) => leaving(how, rng, all, false),
    },
    run: (experiment) => runExperiment(experiment, createMemoryHost(election(variant))),
  }),
};
const variants = {
  note: ['pause', 'pause, and on pagehide', 'at once'],
  form: ['forgets', 'sends again', 'sends again, with a key'],
  election: ['says goodbye', 'notices silence'],
};

console.log(`Failed runs of ${SEEDS}\n`);
const ways = [undefined, 'close', 'reload', 'crash'];
console.log(
  'app       variant                   ' + ways.map((how) => (how ?? 'stays').padStart(8)).join(''),
);
let repeated = 0;
let total = 0;
const other = {};
const shrunk = [];
for (const [app, names] of Object.entries(variants)) {
  for (const variant of names) {
    const cells = [];
    for (const how of ways) {
      let failed = 0;
      for (let seed = 1; seed <= SEEDS; seed++) {
        const { experiment, run } = experiments[app](variant, seed, how);
        const result = await run(experiment);
        total++;
        if ((await run(experiment)).trace.hash === result.trace.hash) repeated++;
        if (result.verdict === 'failed') failed++;
        else if (result.verdict !== 'passed')
          other[result.problems[0]] = (other[result.problems[0]] ?? 0) + 1;
        if (result.verdict === 'failed' && how && seed <= 30) {
          const { only, smallest } = await shrinkExperiment(experiment, run);
          shrunk.push({
            operations: only.operations.length,
            faults: only.faults.length,
            runs: smallest.shrunkFrom.runs,
            keeps: only.operations.some(({ op }) => op === how),
            back: only.operations.some(({ op }) => op === 'open'),
            of: experiment.name,
          });
        }
      }
      cells.push(String(failed).padStart(8));
    }
    console.log(app.padEnd(10) + variant.padEnd(26) + cells.join(''));
  }
}
console.log(
  `\nIdentical when repeated: ${repeated} of ${total}. Neither passed nor failed:`,
  other,
);
const mean = (key) => (shrunk.reduce((sum, item) => sum + item[key], 0) / shrunk.length).toFixed(1);
console.log(
  `Shrunk ${shrunk.length} failures: ${mean('operations')} operations and ${mean('faults')} faults left, ` +
    `${mean('runs')} runs, ${shrunk.filter(({ keeps }) => keeps).length} still contain the tab going away, ${shrunk.filter(({ back }) => back).length} its return`,
);

// Can the seed find the moment between an order and its answer, or must it be aimed?
const crashAt = async (choose) => {
  let hits = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const { experiment, run } = experiments.form('sends again', seed);
    const workload = (rng) => {
      const [orderMs, crashMs] = choose(rng);
      return [
        { atMs: orderMs, node: 'a', op: 'order', args: 'a0' },
        { atMs: crashMs, node: 'a', op: 'crash' },
        { atMs: crashMs + 1000, node: 'a', op: 'open' },
      ];
    };
    if ((await run({ ...experiment, workload })).verdict === 'failed') hits++;
  }
  return `${hits} of ${SEEDS}`;
};
console.log('\nOne order and one crash, seeds that fail');
for (const spread of [500, 2000, 10_000]) {
  const hits = await crashAt((rng) => [rng.int(0, spread), rng.int(0, spread)]);
  console.log(`  both at any time within ${spread} ms: ${hits}`);
}
const aimed = await crashAt((rng) => {
  const orderMs = rng.int(0, 10_000);
  return [orderMs, orderMs + rng.int(0, 500)];
});
console.log(`  crash at most 500 ms after the order: ${aimed}`);

// Can the rules we have cut a tab off from the others for a while?
console.log('\nTab a is cut off by two drop rules, from the start until 1,000 ms');
for (const variant of variants.election) {
  const { experiment, run } = experiments.election(variant, 1);
  const cut = { policy: drop({ probability: 1 }), window: { fromMs: 0, untilMs: 1000 } };
  const faults = [
    { ...cut, match: { from: 'a' } },
    { ...cut, match: { to: 'a' } },
  ];
  const workload = () => [{ atMs: 0, node: 'a', op: 'reload' }];
  const { verdict, violations } = await run({ ...experiment, workload, faults });
  console.log(`  ${variant}: ${verdict} ${violations.map(({ message }) => message).join()}`);
}
