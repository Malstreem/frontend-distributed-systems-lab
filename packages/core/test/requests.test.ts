import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  delay,
  drop,
  duplicate,
  formatReport,
  reorder,
  runExperiment,
  type Experiment,
  type FaultContext,
  type FaultPolicy,
  type Invariant,
  type Json,
  type NetworkRule,
  type PlannedOp,
  type RunResult,
  type TraceEventType,
} from '../src/index.js';
import type { NodeHost } from '../src/host.js';
import {
  createMemoryHost,
  type MemoryAnswer,
  type MemoryApp,
  type MemoryNodeContext,
  type MemoryPendingRequest,
  type MemoryRequest,
} from '../src/testing.js';

type CreateApp = (context: MemoryNodeContext) => MemoryApp;
type Server = (request: MemoryRequest, nowMs: number) => MemoryAnswer;

const op = (atMs: number, name: string, args: Json = null, node = 'a'): PlannedOp => ({
  atMs,
  node,
  op: name,
  args,
});

const echo: Server = ({ url }) => ({ status: 200, body: url });

const run = (
  app: CreateApp,
  plan: readonly PlannedOp[],
  faults: readonly NetworkRule[] = [],
  {
    server = echo,
    change = () => {},
    ...overrides
  }: Partial<Experiment> & {
    server?: Server | undefined;
    change?: (host: NodeHost) => void;
  } = {},
) => {
  const host = createMemoryHost(app, { server });
  change(host);
  return runExperiment(
    {
      name: 'requests',
      seed: 1,
      nodes: ['a'],
      workload: () => plan,
      faults: [],
      network: { faults },
      invariants: [],
      ...overrides,
    },
    host,
  );
};

const events = ({ trace }: RunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);
const times = (result: RunResult, type: TraceEventType) =>
  events(result, type).map(({ atMs }) => atMs);
const finalState = (result: RunResult, node = 'a') =>
  (
    events(result, 'state.changed')
      .filter((event) => event.node === node)
      .at(-1)!.data as { state: Json }
  ).state;

const API = 'http://shop.test/api';
const always = (ms: number) => delay({ minMs: ms, maxMs: ms });
const lose = drop({ probability: 1 });

/** Remembers what arrived, and when. */
const client: CreateApp = ({ request, now }) => {
  const log: Json[] = [];
  const pending: MemoryPendingRequest[] = [];
  return {
    operations: {
      get(path) {
        pending.push(
          request(
            { url: `${API}${path}` },
            ({ status, body }) => log.push([now(), status, String(body).slice(API.length)]),
            () => log.push([now(), 'error']),
          ),
        );
      },
      abort: () => pending.forEach((one) => one.abort()),
    },
    observe: () => log,
  };
};

describe('requests', () => {
  it('are sent and answered at once without faults, in steps of their own', async () => {
    const result = await run(client, [op(20, 'get', '/x?q=1')]);
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(finalState(result)).toEqual([[20, 200, '/x?q=1']]);
    const story = result.trace.events.filter(({ type }) => type.startsWith('request.'));
    const what = { request: 'a/r1', method: 'GET', url: `${API}/x` };
    const now = { delayMs: 0, by: [] };
    expect(story.map(({ type, data }) => [type, data])).toEqual([
      ['request.sent', { ...what, stray: false }],
      ['request.scheduled', { ...what, ...now, leg: 'request' }],
      ['request.handled', { ...what, status: 200 }],
      ['request.scheduled', { ...what, ...now, leg: 'response' }],
      ['request.answered', { ...what, status: 200 }],
    ]);
    // Each is caused by the one before, the first by the operation, and the state by the last.
    const { events } = result.trace;
    story.slice(1).forEach(({ cause }, i) => expect(cause).toBe(story[i]!.seq));
    expect(events[story[0]!.cause!]!.type).toBe('op.invoked');
    expect(events.filter(({ type }) => type === 'state.changed').at(-1)!.cause).toBe(story[4]!.seq);
  });

  it('take time on both legs', async () => {
    const seen: number[] = [];
    const server: Server = (_request, nowMs) => {
      seen.push(nowMs);
      return { status: 201 };
    };
    const result = await run(
      client,
      [op(0, 'get', '/x')],
      [
        { policy: always(30), match: { leg: 'request' } },
        { policy: always(50), match: { leg: 'response' } },
      ],
      { server },
    );
    expect(seen).toEqual([30]);
    expect(times(result, 'request.handled')).toEqual([30]);
    expect(finalState(result)).toEqual([[80, 201, expect.anything()]]);
  });

  it('can overtake each other', async () => {
    const rules = [{ policy: always(100), match: { url: '**/slow' } }];
    const result = await run(client, [op(0, 'get', '/slow'), op(10, 'get', '/fast')], rules);
    expect(finalState(result)).toEqual([
      [10, 200, '/fast'],
      [200, 200, '/slow'],
    ]);
  });

  it.each(['request', 'response'] as const)(
    'give an error if the %s is lost, when it would have arrived',
    async (leg) => {
      const handled: string[] = [];
      const server: Server = ({ url }) => {
        handled.push(url);
        return { status: 200 };
      };
      const result = await run(
        client,
        [op(5, 'get', '/x')],
        [
          { policy: always(40), match: { leg } },
          { policy: lose, match: { leg } },
        ],
        { server },
      );
      expect(finalState(result)).toEqual([[45, 'error']]);
      // The app cannot tell the two apart, but the server did the work in one of them.
      expect(handled).toHaveLength(leg === 'request' ? 0 : 1);
      expect(events(result, 'request.dropped')).toMatchObject([
        { atMs: 5, data: { leg, delayMs: 40, by: ['0:delay', '1:drop'] } },
      ]);
      expect(events(result, 'request.answered')).toEqual([]);
    },
  );

  it('give an error if the server cannot be reached', async () => {
    const host = createMemoryHost(client);
    const result = await runExperiment(
      {
        name: 'offline',
        seed: 1,
        nodes: ['a'],
        workload: () => [op(0, 'get', '/x')],
        faults: [],
        invariants: [],
      },
      host,
    );
    expect(finalState(result)).toEqual([[0, 'error']]);
    expect(events(result, 'request.handled')).toMatchObject([{ data: { status: null } }]);
    expect(events(result, 'request.failed')).toHaveLength(1);
  });

  it('report a failure that nothing handles as an application error', async () => {
    const careless: CreateApp = ({ request }) => ({
      operations: { get: () => void request({ url: API }, () => {}) },
      observe: () => null,
    });
    const result = await run(careless, [op(0, 'get')], [{ policy: lose }]);
    expect(events(result, 'node.error')).toHaveLength(1);
  });

  it.each([
    ['before it was sent', 10, 0],
    ['after the server handled it', 30, 1],
  ])('can be aborted %s, without moving the clock', async (_name, atMs, handled) => {
    const result = await run(
      client,
      [op(0, 'get', '/x'), op(atMs, 'abort')],
      [{ policy: always(20) }],
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(finalState(result)).toEqual([]);
    expect(events(result, 'request.handled')).toHaveLength(handled);
    expect(times(result, 'request.aborted')).toEqual([atMs]);
    expect(result.trace.events.at(-1)!.atMs).toBe(atMs);
  });

  it('are sent by whatever handles an answer, and hold up the end of the run', async () => {
    const chain: CreateApp = ({ request, setTimer }) => {
      let steps = 0;
      const next = () =>
        void request({ url: API }, () => {
          if (++steps < 3) setTimer(next, 100);
        });
      return { operations: { start: next }, observe: () => steps };
    };
    const slow = [{ policy: always(500) }];
    const timers = { runForMs: 0, settleForMs: 0 };
    const result = await run(chain, [op(0, 'start')], slow, { timers });
    // The timer at 1100 is past the limit, but only once nothing is under way.
    expect(finalState(result)).toBe(1);
    expect(times(result, 'request.answered')).toEqual([1000]);
    expect(result.waitingTimers).toMatchObject([{ dueMs: 1100 }]);
  });

  it('are answered even if timers past the limit have to fire first', async () => {
    const polling: CreateApp = (context) => {
      const { operations, observe } = client(context);
      const poll = () => void context.setTimer(poll, 100);
      poll();
      return { operations, observe };
    };
    const timers = { runForMs: 0, settleForMs: 0 };
    const slow = [{ policy: always(250), match: { leg: 'request' } as const }];
    const result = await run(polling, [op(0, 'get', '/x')], slow, { timers });
    expect(finalState(result)).toEqual([[250, 200, '/x']]);
    expect(times(result, 'timer.fired')).toEqual([100, 200]);
  });

  it('may change what a node shows before the answer arrives', async () => {
    let orders = 0;
    const watching: CreateApp = ({ request }) => ({
      operations: { order: () => void request({ url: API, method: 'POST' }, () => {}) },
      observe: () => orders,
    });
    const server: Server = () => ({ status: 200, body: ++orders });
    const faults = [{ policy: always(10) }];
    const result = await run(watching, [op(0, 'order')], faults, { server });
    expect(result).toMatchObject({ verdict: 'passed', problems: [] });
    expect(times(result, 'state.changed')).toEqual([0, 10]);
  });

  it('are answered before settling ends, although a timer comes first', async () => {
    const late: CreateApp = ({ request, setTimer }) => {
      let answered = 0;
      return {
        operations: {
          start() {
            setTimer(() => void request({ url: API }, () => answered++), 10);
            setTimer(() => {}, 10);
          },
        },
        observe: () => answered,
      };
    };
    const timers = { runForMs: 0, settleForMs: 10 };
    const result = await run(late, [op(0, 'start')], [{ policy: always(50) }], { timers });
    // Sent while settling, so without the delay.
    expect(times(result, 'request.answered')).toEqual([10]);
    expect(finalState(result)).toBe(1);
  });

  it('are strays when sent outside a step, but still answered', async () => {
    const stray: CreateApp = ({ defer, request }) => {
      let done = 0;
      return {
        operations: { go: () => defer(() => void request({ url: API }, () => done++)) },
        observe: () => done,
      };
    };
    const result = await run(stray, [op(0, 'go')]);
    expect(result.verdict).toBe('inconclusive');
    expect(result.problems).toEqual(['a acted outside a controlled step (request)']);
    expect(finalState(result)).toBe(1);
  });

  it('count as steps', async () => {
    const forever: CreateApp = ({ request }) => {
      const next = () => void request({ url: API }, next);
      return { operations: { start: next }, observe: () => null };
    };
    const result = await run(forever, [op(0, 'start')], [], { maxSteps: 40 });
    expect(result).toMatchObject({ verdict: 'inconclusive', problems: ['Stopped after 40 steps'] });
    expect(events(result, 'request.sent').length).toBeLessThanOrEqual(21);
  });
});

describe('rules for requests', () => {
  const both = [op(0, 'get', '/orders?id=7'), op(0, 'get', '/orders/7')];
  const lost = (result: RunResult) =>
    events(result, 'request.dropped').map(({ node, data }) => {
      const { url, leg } = data as { url: string; leg: string };
      return `${node} ${url.slice(API.length)} ${leg}`;
    });

  it.each<[string, NetworkRule['match'], readonly string[]]>([
    ['everything', undefined, ['a /orders request', 'a /orders/7 request']],
    ['a URL without its query', { url: '**/orders' }, ['a /orders request']],
    ['a regular expression', { url: /\/\d$/ }, ['a /orders/7 request']],
    ['one star, which stays in a folder', { url: 'http://shop.test/*' }, []],
    ['a method', { method: 'get' }, ['a /orders request', 'a /orders/7 request']],
    ['another method', { method: 'POST' }, []],
    ['a leg', { leg: 'response', url: '**/7' }, ['a /orders/7 response']],
    ['another node', { node: 'b' }, []],
  ])('can match %s', async (_name, match, expected) => {
    const result = await run(client, both, [{ policy: lose, ...(match && { match }) }], {
      nodes: ['a', 'b'],
    });
    expect(lost(result)).toEqual(expected);
  });

  it('apply only within their window, and not while settling', async () => {
    const plan = [op(0, 'get', '/1'), op(10, 'get', '/2'), op(20, 'get', '/3')];
    const window = { fromMs: 10, untilMs: 20 };
    const result = await run(client, plan, [{ policy: lose, window }], {
      settle: { op: 'abort', rounds: 1 },
    });
    expect(lost(result)).toEqual(['a /2 request']);

    const settling: CreateApp = (context) => {
      const { operations, observe } = client(context);
      return { operations: { sync: () => operations['get']!('/sync') }, observe };
    };
    const calm = await run(settling, [], [{ policy: lose }], { settle: { op: 'sync', rounds: 1 } });
    expect(finalState(calm)).toEqual([[0, 200, '/sync']]);
  });

  it('leave messages alone, and the other way round', async () => {
    const talking: CreateApp = (context) => {
      const { operations, observe } = client(context);
      const channel = context.open('c', () => {});
      return { operations: { ...operations, say: () => channel.post('hi') }, observe };
    };
    const plan = [op(0, 'get', '/x'), op(0, 'say')];
    const nodes = ['a', 'b'];
    const quiet = await run(talking, plan, [{ policy: lose }], { nodes });
    expect(events(quiet, 'message.received')).toHaveLength(1);
    const deaf = await run(talking, plan, [], { nodes, faults: [{ policy: lose }] });
    expect(events(deaf, 'message.received')).toHaveLength(0);
    expect(events(deaf, 'request.answered')).toHaveLength(1);
  });

  it('tell a policy which way a request goes, and how many came before', async () => {
    const seen: Pick<FaultContext, 'link' | 'index'>[] = [];
    const spy: FaultPolicy = {
      kind: 'spy',
      params: null,
      apply(current, { link, index }) {
        seen.push({ link, index });
        return current;
      },
    };
    await run(client, [op(0, 'get', '/x'), op(5, 'get', '/x')], [{ policy: spy }]);
    const channel = `GET ${API}/x`;
    const [there, back] = [
      { from: 'a', to: 'server', channel },
      { from: 'server', to: 'a', channel },
    ];
    expect(seen).toEqual([
      { link: there, index: 0 },
      { link: back, index: 0 },
      { link: there, index: 1 },
      { link: back, index: 1 },
    ]);
  });

  it('are part of the configuration, so a different rule is a different trace', async () => {
    const plan = [op(0, 'get', '/x')];
    const rules = (url: RegExp) => [{ policy: always(0), match: { url } }];
    const first = await run(client, plan, rules(/x/));
    const second = await run(client, plan, rules(/y/));
    expect(first.trace.header.config).toMatchObject({
      network: { faults: [{ kind: 'delay', match: { url: 'x' } }] },
    });
    expect(second.trace.hash).not.toBe(first.trace.hash);
  });

  const twice: FaultPolicy = {
    kind: 'custom',
    params: null,
    apply: (current) => ({ ...current, deliveries: [{ delayMs: 0 }, { delayMs: 1 }] }),
  };
  it.each<[string, NetworkRule, RegExp]>([
    ['duplicate requests', { policy: duplicate({ probability: 0 }) }, /cannot be duplicated/],
    ['have a policy that does', { policy: twice }, /cannot be duplicated/],
    ['name an unknown node', { policy: lose, match: { node: 'z' } }, /unknown node z/],
    ['use flags', { policy: lose, match: { url: /x/i } }, /cannot use flags: \/x\/i/],
    ['end before they start', { policy: lose, window: { fromMs: 2, untilMs: 1 } }, /must end/],
  ])('cannot %s', async (_name, rule, problem) => {
    const result = await run(client, [op(0, 'get', '/x')], [rule]);
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(problem);
  });
});

describe('a host that breaks the contract for requests', () => {
  const handled = { type: 'request-handled', request: 'a/r1', status: 200 } as const;
  const record = { id: 'a/r1', node: 'a', method: 'GET', url: API };
  it.each<[string, Partial<NodeHost>, RegExp]>([
    ['reports no result', { send: async () => [] }, /did not report what became of request a\/r1/],
    ['reports it twice', { send: async () => [handled, handled] }, /a\/r1 as handled twice/],
    [
      'reports an unknown request',
      { send: async () => [{ ...handled, request: 'a/r9' }] },
      /unknown request: a\/r9/,
    ],
    [
      'reuses an id',
      { answer: async () => [{ type: 'request', request: record }] },
      /Request reused: a\/r1/,
    ],
  ])('and %s makes the run errored', async (_name, broken, problem) => {
    const result = await run(client, [op(0, 'get', '/x')], [], {
      change: (host) => Object.assign(host, broken),
    });
    expect(result.verdict).toBe('errored');
    expect(result.problems).toEqual([expect.stringMatching(problem)]);
  });

  it.each(['send', 'answer'] as const)('may find it aborted by a stray in %s', async (command) => {
    const result = await run(client, [op(0, 'get', '/x')], [], {
      change: (host) => {
        host[command] = async (request) => [{ type: 'request-abort', request, stray: true }];
      },
    });
    expect(result.verdict).toBe('inconclusive');
    expect(events(result, 'request.aborted')).toHaveLength(1);
  });
});

/** Tries again after an error, with the same key each time if it is `safe`. */
const ordering =
  (safe: boolean): CreateApp =>
  ({ request, setTimer }) => {
    let state = 'idle';
    let keys = 0;
    const order = (key: string) => {
      state = 'saving';
      request(
        { url: `${API}/orders`, method: 'POST', body: safe ? key : null },
        () => (state = 'saved'),
        () => setTimer(() => order(key), 1000),
      );
    };
    return { operations: { order: () => order(`key ${++keys}`) }, observe: () => state };
  };

const shop = (safe: boolean, seed: number, faults: readonly NetworkRule[]) => {
  const orders: Json[] = [];
  const server: Server = ({ body = null }) => {
    if (body === null || !orders.includes(body)) orders.push(body);
    return { status: 201 };
  };
  const oneOrderPerClick: Invariant = {
    name: 'oneOrderPerClick',
    when: 'final',
    check: ({ operations }) =>
      operations.length === orders.length
        ? null
        : `${operations.length} click, ${orders.length} orders`,
  };
  const invariants = [oneOrderPerClick];
  return run(ordering(safe), [op(0, 'order')], faults, { seed, server, invariants });
};

describe('an order that is sent again after an error', () => {
  it('is placed twice if only the answer was lost, and the report says why', async () => {
    const once = { fromMs: 0, untilMs: 500 };
    const match = { leg: 'response', url: '**/orders' } as const;
    const result = await shop(false, 1, [
      { policy: always(40) },
      { policy: lose, match, window: once },
    ]);
    expect(result.verdict).toBe('failed');
    const report = formatReport(result);
    expect(report).toContain('1 timers fired, 2 requests (1 lost)');
    expect(report).toContain('oneOrderPerClick: 1 click, 2 orders');
    expect(report).toContain('1080ms  a       timer a/t1 fires');
    expect(report).toContain('server  answers POST /api/orders (a/r1) with 201');
    expect(report).toContain('a       sends POST /api/orders (a/r2)');
    expect(report).toContain(
      '80ms  a       gets an error for POST /api/orders (a/r1): the answer was lost (0:delay, 1:drop)',
    );
  });
});

describe('properties of requests under any combination of faults', () => {
  const ms = fc.integer({ min: 0, max: 400 });
  const probability = fc.double({ min: 0, max: 1, noNaN: true });
  const policy = fc.oneof(
    ms.map((maxMs) => delay({ minMs: 0, maxMs })),
    probability.map((p) => drop({ probability: p })),
    fc.record({ probability, maxDelayMs: ms }).map(reorder),
  );
  const match = fc.record({ leg: fc.constantFrom('request', 'response') });
  const rule = fc.record({ policy, match }, { requiredKeys: ['policy'] });
  const rules = fc.array(rule as fc.Arbitrary<NetworkRule>, { maxLength: 4 });
  const plan = fc.array(fc.record({ atMs: ms, path: fc.constantFrom('/x', '/y') }), {
    maxLength: 8,
  });
  const requests = (
    seed: number,
    faults: readonly NetworkRule[],
    operations: { atMs: number; path: string }[],
  ) =>
    run(
      client,
      [...operations.map(({ atMs, path }) => op(atMs, 'get', path)), op(300, 'abort')],
      faults,
      {
        seed,
      },
    );

  it('orders exactly once if the retry carries the same key', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), rules, async (seed, faults) => {
        const result = await shop(true, seed, faults);
        expect(result.verdict, formatReport(result)).toBe('passed');
      }),
    );
  });

  it('answers, fails or aborts every request exactly once, and in time', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), rules, plan, async (seed, faults, operations) => {
        const result = await requests(seed, faults, operations);
        expect(result.problems).toEqual([]);
        const due = new Map<string, number>();
        const ended: string[] = [];
        let now = 0;
        for (const { type, atMs, data } of result.trace.events) {
          expect(atMs).toBeGreaterThanOrEqual(now);
          now = atMs;
          if (!type.startsWith('request.')) continue;
          const { request, delayMs } = data as { request: string; delayMs: number };
          if (type === 'request.scheduled' || type === 'request.dropped') {
            due.set(request, atMs + delayMs);
          } else if (type !== 'request.sent' && type !== 'request.aborted') {
            expect(atMs).toBe(due.get(request));
          }
          if (['request.answered', 'request.failed', 'request.aborted'].includes(type)) {
            ended.push(request);
          }
        }
        const sent = events(result, 'request.sent').map(
          ({ data }) => (data as { request: string }).request,
        );
        expect(ended.sort()).toEqual(sent.sort());
      }),
    );
  });

  it('gives one trace per seed', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), rules, plan, async (seed, faults, operations) => {
        const first = await requests(seed, faults, operations);
        const second = await requests(seed, faults, operations);
        expect(second.trace.events).toEqual(first.trace.events);
      }),
    );
  });
});
