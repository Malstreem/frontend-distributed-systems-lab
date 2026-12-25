import { describe, expect, it } from 'vitest';
import {
  delay,
  drop,
  duplicate,
  formatReport,
  formatTimeline,
  runExperiment,
  type Experiment,
  type Invariant,
  type Json,
  type PlannedOp,
  type RunResult,
} from '../src/index.js';
import { createMemoryHost, type MemoryApp, type MemoryNodeContext } from '../src/testing.js';

const op = (atMs: number, node: string, name: string, args?: Json): PlannedOp => ({
  atMs,
  node,
  op: name,
  ...(args !== undefined && { args }),
});

/** Adds items on a server, then tells the other tabs. */
const app = ({ open, request, setTimer, emit, listen, defer }: MemoryNodeContext): MemoryApp => {
  const seen: Json[] = [];
  const channel = open('shop', (item) => void seen.push(item));
  listen('added', () => {});
  const add = (item: Json) =>
    void request(
      { method: 'POST', url: 'http://shop.test/items?x=1', body: item },
      () => channel.post(item),
      () => void seen.push('error'),
    );
  return {
    ops: {
      add,
      abort: () => request({ url: 'http://shop.test' }, () => {}).abort(),
      later: () => {
        setTimer(() => {}, 10);
        setTimer(() => emit('added', 'x'), 20);
      },
      break: (message) => {
        throw new Error(message ? String(message) : 'no');
      },
      failLater: () =>
        void setTimer(() => {
          throw new Error('late');
        }, 5),
      stray: () => defer(() => channel.post('stray')),
    },
    observe: () => [...seen],
  };
};

const run = (plan: readonly PlannedOp[], overrides: Partial<Experiment> = {}) => {
  const items: Json[] = [];
  return runExperiment(
    {
      name: 'shop',
      seed: 1,
      nodes: ['a', 'bob'],
      workload: () => plan,
      faults: [],
      invariants: [],
      ...overrides,
    },
    createMemoryHost(app, undefined, {
      server: ({ body = null }) => {
        items.push(body);
        return { status: 201 };
      },
      observeServer: () => items,
    }),
  );
};

/** Without the numbers of the events, and without how the nodes start. */
const tell = ({ trace }: RunResult, options = {}) =>
  formatTimeline(trace, options)
    .split('\n')
    .map((line) => line.replace(/^ +#\d+ /, ''))
    .slice(7);

const always = (ms: number) => delay({ minMs: ms, maxMs: ms });

describe('the timeline', () => {
  it('starts with how the nodes open', async () => {
    const { trace } = await run([]);
    expect(formatTimeline(trace)).toBe(
      [
        '   #2      0ms  a       opens',
        '   #3           a       listens on "shop"',
        '   #5           a       now has []',
        '   #6           server  now has []',
        '   #7           bob     opens',
        '   #8           bob     listens on "shop"',
        '  #10           bob     now has []',
        '  #12                   Faults stop here',
      ].join('\n'),
    );
  });

  it('tells about operations, requests, messages and state', async () => {
    const result = await run([op(5, 'a', 'add', 'tea'), op(5, 'a', 'abort'), op(9, 'a', 'break')]);
    expect(tell(result)).toMatchInlineSnapshot(`
      [
        "     5ms  a       does add "tea"",
        "          a       sends POST /items (a/r1)",
        "          a       does abort",
        "          a       sends GET / (a/r2)",
        "          a       gives up on GET / (a/r2)",
        "          server  answers POST /items (a/r1) with 201",
        "          server  now has ["tea"]",
        "          a       gets the answer to POST /items (a/r1): 201",
        "          a       sends a:1 "tea"",
        "          bob     gets a:1 from a",
        "          bob     now has ["tea"]",
        "     9ms  a       does break",
        "          a       fails to break: Error: no",
        "                  Faults stop here",
      ]
    `);
  });

  it('tells how late things are, what was lost, and which rule did it', async () => {
    const result = await run([op(5, 'a', 'add', 'tea'), op(90, 'bob', 'add', 'jam')], {
      faults: [{ policy: duplicate({ probability: 1, gapMs: 3 }) }],
      network: {
        faults: [
          { policy: always(30), match: { leg: 'response' } },
          { policy: drop({ probability: 1 }), match: { node: 'bob', leg: 'response' } },
        ],
      },
    });
    expect(tell(result)).toMatchInlineSnapshot(`
      [
        "     5ms  a       does add "tea"",
        "          a       sends POST /items (a/r1)",
        "          server  answers POST /items (a/r1) with 201",
        "          server  now has ["tea"]",
        "    35ms  a       gets the answer to POST /items (a/r1): 201, 30ms late (0:delay)",
        "          a       sends a:1 "tea"",
        "          bob     will get a:1 from a 2 times (0:duplicate)",
        "          bob     gets a:1 from a",
        "          bob     now has ["tea"]",
        "    38ms  bob     gets a:1 from a, 3ms late (0:duplicate)",
        "          bob     now has ["tea","tea"]",
        "    90ms  bob     does add "jam"",
        "          bob     sends POST /items (bob/r1)",
        "          server  answers POST /items (bob/r1) with 201",
        "          server  now has ["tea","jam"]",
        "   120ms  bob     gets an error for POST /items (bob/r1): the answer was lost (0:delay, 1:drop)",
        "          bob     now has ["tea","tea","error"]",
        "                  Faults stop here",
      ]
    `);
    const lost = [{ policy: drop({ probability: 1 }) }];
    const both = await run([op(5, 'a', 'add', 'tea'), op(9, 'bob', 'add', 'jam')], {
      faults: lost,
      network: { faults: lost.map((rule) => ({ ...rule, match: { node: 'bob' } })) },
    });
    expect(tell(both)).toMatchInlineSnapshot(`
      [
        "     5ms  a       does add "tea"",
        "          a       sends POST /items (a/r1)",
        "          server  answers POST /items (a/r1) with 201",
        "          server  now has ["tea"]",
        "          a       gets the answer to POST /items (a/r1): 201",
        "          a       sends a:1 "tea"",
        "          bob     never gets a:1 from a (0:drop)",
        "     9ms  bob     does add "jam"",
        "          bob     sends POST /items (bob/r1)",
        "          bob     gets an error for POST /items (bob/r1): it was lost (0:drop)",
        "          bob     now has ["error"]",
        "                  Faults stop here",
      ]
    `);
  });

  it('tells about timers only if they did something', async () => {
    const result = await run([op(5, 'a', 'later'), op(100, 'a', 'failLater')]);
    expect(tell(result)).toMatchInlineSnapshot(`
      [
        "     5ms  a       does later",
        "    25ms  a       timer a/t2 fires",
        "          a       emits added "x"",
        "          a       hears added from a",
        "   100ms  a       does failLater",
        "   105ms  a       timer a/t3 fires",
        "          a       throws Error: late",
        "                  Faults stop here",
      ]
    `);
  });

  it('tells how tabs come and go', async () => {
    const plan = [
      op(1, 'a', 'reload'),
      op(2, 'a', 'crash'),
      op(3, 'a', 'crash'),
      op(4, 'a', 'open'),
      op(5, 'bob', 'add', 'tea'),
      op(5, 'a', 'close'),
    ];
    const faults = [{ policy: always(9) }];
    expect(tell(await run(plan, { network: { faults } }))).toMatchInlineSnapshot(`
      [
        "     1ms  a       reloads",
        "          a       listens on "shop"",
        "          a       now has []",
        "     2ms  a       crashes",
        "     3ms  a       fails to crash: a is closed",
        "     4ms  a       opens",
        "          a       listens on "shop"",
        "          a       now has []",
        "     5ms  bob     does add "tea"",
        "          bob     sends POST /items (bob/r1)",
        "          a       closes",
        "    14ms  server  answers POST /items (bob/r1) with 201, 9ms late (0:delay)",
        "          server  now has ["tea"]",
        "    23ms  bob     gets the answer to POST /items (bob/r1): 201, 9ms late (0:delay)",
        "          bob     sends bob:1 "tea"",
        "                  Faults stop here",
      ]
    `);
    const late = await run([op(5, 'bob', 'add', 'tea'), op(8, 'a', 'close')], { faults });
    expect(tell(late).at(-2)).toMatch(/no longer listens when bob:1 from bob arrives/);
  });

  it('marks what happened outside a step', async () => {
    const result = await run([op(5, 'a', 'stray')]);
    expect(tell(result)).toContainEqual(
      expect.stringMatching(/sends a:1 "stray" \(outside a controlled step\)$/),
    );
  });

  it('keeps an error with several lines on one', async () => {
    const result = await run([op(5, 'a', 'break', 'one\n  two\n')]);
    expect(tell(result)).toContainEqual(expect.stringMatching(/fails to break: Error: one two $/));
  });

  it('shortens long values, and can be limited', async () => {
    const long = await run([op(5, 'a', 'add', 'x'.repeat(500))]);
    for (const line of tell(long)) expect(line.length).toBeLessThan(180);
    const { trace } = long;
    const all = formatTimeline(trace).split('\n');
    expect(formatTimeline(trace, { last: 2 }).split('\n')).toEqual([
      `      ... ${all.length - 2} earlier lines`,
      expect.stringContaining('ms  '),
      expect.anything(),
    ]);
    expect(formatTimeline(trace, { before: 4 }).split('\n')).toEqual(all.slice(0, 2));
  });

  it('is in the report of a run that did not pass, up to the first problem', async () => {
    const never: Invariant = { name: 'never', when: 'final', check: () => 'no' };
    const plan = Array.from({ length: 9 }, (_, i) => op(i, 'a', 'add', i));
    const failed = await run(plan, { invariants: [never] });
    const report = formatReport(failed);
    expect(report).toMatch(/\n {2}What happened:\n {8}\.\.\. \d+ earlier lines\n/);
    expect(report.match(/^ +#\d+ /gm)).toHaveLength(20);
    expect(report).not.toContain('never is broken');
    const full = formatReport(failed, { lines: Infinity });
    expect(full).not.toContain('earlier lines');
    expect(full).toContain('a       opens');
    expect(formatTimeline(failed.trace)).toContain('never is broken: no');
    expect(formatReport(await run(plan))).not.toContain('What happened');
  });
});

describe('the server', () => {
  it('can be compared with the tabs, after every step', async () => {
    const seen: Json[] = [];
    const watch: Invariant = {
      name: 'watch',
      when: 'always',
      check: ({ server }) => {
        seen.push(server);
        return null;
      },
    };
    const result = await run([op(5, 'a', 'add', 'tea')], { invariants: [watch] });
    expect(seen[0]).toEqual([]);
    expect(seen.at(-1)).toEqual(['tea']);
    expect(result.verdict).toBe('passed');
    const changes = result.trace.events.filter(({ type }) => type === 'server.changed');
    expect(changes.map(({ data }) => data)).toEqual([{ state: [] }, { state: ['tea'] }]);
    expect(result.trace.events[changes[1]!.cause!]!.type).toBe('request.scheduled');
  });

  it('is null if nobody reads it', async () => {
    let server: Json = 'unset';
    const look: Invariant = { name: 'l', when: 'final', check: (h) => ((server = h.server), null) };
    const experiment = { name: 'x', seed: 1, nodes: ['a'], workload: () => [], faults: [] };
    await runExperiment({ ...experiment, invariants: [look] }, createMemoryHost(app));
    expect(server).toBeNull();
  });

  it('makes a run inconclusive if it changes by itself', async () => {
    let reads = 0;
    const host = createMemoryHost(app, undefined, { observeServer: () => Math.min(reads++, 2) });
    const experiment = { name: 'x', seed: 1, nodes: ['a'], workload: () => [], faults: [] };
    const result = await runExperiment({ ...experiment, invariants: [] }, host);
    expect(result.verdict).toBe('inconclusive');
    expect(result.problems).toEqual(['The server changed outside a controlled step']);
  });
});

describe('a delay with a probability', () => {
  const late = async (probability: number) => {
    const policy = delay({ minMs: 100, maxMs: 200, probability });
    const plan = Array.from({ length: 200 }, (_, i) => op(i, 'a', 'add', i));
    const { trace } = await run(plan, { network: { faults: [{ policy }] } });
    const legs = trace.events.filter(({ type }) => type === 'request.scheduled');
    const delays = legs.map(({ data }) => (data as { delayMs: number }).delayMs);
    const slow = delays.filter((ms) => ms > 0);
    expect(slow.every((ms) => ms >= 100 && ms <= 200)).toBe(true);
    return slow.length / delays.length;
  };

  it('makes only some late', async () => {
    expect(await late(0)).toBe(0);
    expect(await late(1)).toBe(1);
    const some = await late(0.2);
    expect(some).toBeGreaterThan(0.13);
    expect(some).toBeLessThan(0.27);
  });

  it('is stored in the trace only if it is given', () => {
    expect(delay({ minMs: 1, maxMs: 2 }).params).toEqual({ minMs: 1, maxMs: 2 });
    expect(delay({ minMs: 1, maxMs: 2, probability: 0.5 }).params).toEqual({
      minMs: 1,
      maxMs: 2,
      probability: 0.5,
    });
    expect(() => delay({ minMs: 1, maxMs: 2, probability: 2 })).toThrow(/probability/);
  });
});
