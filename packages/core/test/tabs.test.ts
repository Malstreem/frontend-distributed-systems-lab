import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  converged,
  delay,
  drop,
  duplicate,
  formatReport,
  isolate,
  reorder,
  runExperiment,
  shrinkExperiment,
  type Experiment,
  type FaultRule,
  type Invariant,
  type Json,
  type PlannedOp,
  type RunResult,
  type TraceEventType,
} from '../src/index.js';
import { TAB_OPERATIONS } from '../src/host.js';
import {
  createMemoryHost,
  type MemoryApp,
  type MemoryNodeContext,
  type MemoryRequest,
} from '../src/testing.js';
import { counterExperiment, counters } from './counters.js';

const op = (atMs: number, node: string, name: string, args?: Json): PlannedOp => ({
  atMs,
  node,
  op: name,
  ...(args !== undefined && { args }),
});

const experiment = (operations: PlannedOp[], overrides: Partial<Experiment> = {}): Experiment => ({
  name: 'tabs',
  seed: 1,
  nodes: ['a', 'b'],
  workload: () => operations,
  faults: [],
  invariants: [],
  ...overrides,
});

const events = ({ trace }: RunResult, type: TraceEventType, node?: string) =>
  trace.events.filter((event) => event.type === type && (!node || event.node === node));

const outcomes = (result: RunResult) =>
  events(result, 'op.completed').map(({ data }) => (data as { outcome: Json }).outcome);

const lastState = (result: RunResult, node: string) =>
  (events(result, 'state.changed', node).at(-1)?.data as { state: Json } | undefined)?.state;

/** Does a bit of everything, and shows what it still knows. */
const busy = ({
  node,
  open,
  setTimer,
  request,
  storage,
  session,
}: MemoryNodeContext): MemoryApp => {
  const got: Json[] = [];
  const channel = open('c', (message) => got.push(message));
  const post = (text: string) => channel.post(`${node} ${text}`);
  const http = (path: string, options: Partial<MemoryRequest> = {}) =>
    request(
      { url: `http://x.test/${path}`, method: 'POST', body: node, ...options },
      ({ status }) => got.push(status),
      () => got.push('failed'),
    );
  return {
    operations: {
      say: (text) => post(String(text)),
      later: () => void setTimer(() => post('timer'), 100),
      http: () => void http('normal'),
      store() {
        storage.set(node, 'stored');
        session.set(node, 'stored');
      },
      sync: () => {},
    },
    observe: () => ({
      got: [...got],
      stored: storage.get(node) ?? null,
      session: session.get(node) ?? null,
    }),
    leave() {
      post('goodbye');
      storage.set(`${node} left`, true);
      http('plain');
      http('keepalive', { keepalive: true });
    },
  };
};

const run = (part: Experiment, seen: string[] = []) => {
  const server = ({ url }: MemoryRequest) => {
    seen.push(url.slice('http://x.test/'.length));
    return { status: 200 };
  };
  return runExperiment(part, createMemoryHost(busy, { server }));
};

describe('a tab that goes away', () => {
  it('is told so if it closes or reloads, but not if it crashes', async () => {
    for (const how of ['close', 'reload', 'crash']) {
      const seen: string[] = [];
      const result = await run(experiment([op(5, 'a', how)]), seen);
      const isTold = how !== 'crash';
      expect(result.verdict).toBe('passed');
      expect(events(result, 'node.closed').map(({ data }) => data)).toEqual([{ how }]);
      expect(events(result, 'node.opened')).toHaveLength(how === 'reload' ? 1 : 0);
      expect(lastState(result, 'b')).toMatchObject({ got: isTold ? ['a goodbye'] : [] });
      // An ordinary request ends with its tab. Nobody hears the answer to the other one.
      expect(seen).toEqual(isTold ? ['keepalive'] : []);
      expect(events(result, 'request.sent')).toHaveLength(isTold ? 2 : 0);
      expect(events(result, 'request.scheduled')).toHaveLength(0);
      expect(events(result, 'request.answered')).toHaveLength(0);
    }
  });

  it('leaves its messages behind, but not its timers', async () => {
    const faults = [{ policy: delay({ minMs: 50, maxMs: 50 }) }];
    const plan = [op(0, 'a', 'say', 'hi'), op(0, 'a', 'later'), op(10, 'a', 'crash')];
    const result = await run(experiment(plan, { faults }));
    expect(lastState(result, 'b')).toMatchObject({ got: ['a hi'] });
    expect(events(result, 'timer.set')).toHaveLength(1);
    expect(events(result, 'timer.fired')).toHaveLength(0);
    expect(result.waitingTimers).toEqual([]);
  });

  it('never gets what was on its way, not even after it is back', async () => {
    const faults = [{ policy: delay({ minMs: 50, maxMs: 50 }) }];
    const plan = [op(0, 'b', 'say', 'hi'), op(10, 'a', 'crash'), op(20, 'a', 'open')];
    const result = await run(experiment(plan, { faults }));
    expect(events(result, 'message.undeliverable', 'a')).toHaveLength(1);
    expect(lastState(result, 'a')).toMatchObject({ got: [] });
    expect(result.verdict).toBe('passed');
  });

  it('may or may not have reached the server, and does not hear the answer', async () => {
    const network = { faults: [{ policy: delay({ minMs: 100, maxMs: 100 }) }] };
    for (const [crashMs, reached] of [
      [50, []],
      [150, ['normal']],
    ] as const) {
      const seen: string[] = [];
      const plan = [op(0, 'a', 'http'), op(crashMs, 'a', 'crash'), op(160, 'a', 'open')];
      const result = await run(experiment(plan, { network }), seen);
      expect(seen).toEqual(reached);
      expect(lastState(result, 'a')).toMatchObject({ got: [] });
      expect(result.verdict).toBe('passed');
    }
  });

  it('takes a request with it that was sent earlier, even with keepalive', async () => {
    const app = ({ request }: MemoryNodeContext): MemoryApp => ({
      operations: { go: () => void request({ url: 'http://x.test/', keepalive: true }, () => {}) },
      observe: () => 0,
    });
    const network = { faults: [{ policy: delay({ minMs: 100, maxMs: 100 }) }] };
    const host = createMemoryHost(app, { server: () => ({ status: 200 }) });
    const plan = [op(0, 'a', 'go'), op(50, 'a', 'close')];
    const result = await runExperiment(experiment(plan, { network }), host);
    expect(result.verdict).toBe('passed');
    expect(events(result, 'request.handled')).toHaveLength(0);
  });

  it('may send requests again once it is back', async () => {
    const seen: string[] = [];
    const plan = [op(0, 'a', 'reload'), op(5, 'a', 'http')];
    const result = await run(experiment(plan), seen);
    expect(seen).toEqual(['keepalive', 'normal']);
    expect(lastState(result, 'a')).toMatchObject({ got: [200] });
  });

  it('keeps copies of what it stores', async () => {
    const app = ({ storage }: MemoryNodeContext): MemoryApp => {
      const list = [1];
      return {
        operations: {
          go() {
            storage.set('k', list);
            list.push(2);
            (storage.get('k') as number[]).push(3);
          },
        },
        observe: () => storage.get('k') ?? null,
      };
    };
    const result = await runExperiment(experiment([op(0, 'a', 'go')]), createMemoryHost(app));
    expect(lastState(result, 'a')).toEqual([1]);
  });

  it('keeps stored data, and session data only if it reloads', async () => {
    for (const [how, session] of [
      ['close', null],
      ['crash', null],
      ['reload', 'stored'],
    ] as const) {
      const plan = [op(0, 'a', 'store'), op(5, 'a', how), op(9, 'a', 'open')];
      const result = await run(experiment(plan));
      expect(lastState(result, 'a')).toEqual({ got: [], stored: 'stored', session });
    }
  });

  it('does not come back to finish uncontrolled work', async () => {
    const app = ({ defer, setTimer }: MemoryNodeContext): MemoryApp => ({
      operations: { go: () => defer(() => void setTimer(() => {}, 1)) },
      observe: () => 0,
    });
    const go = (last: string) =>
      runExperiment(experiment([op(0, 'a', 'go'), op(0, 'a', last)]), createMemoryHost(app));
    expect((await go('go')).verdict).toBe('inconclusive');
    expect((await go('crash')).verdict).toBe('passed');
  });

  it('reports an error while it is told', async () => {
    const app = (): MemoryApp => ({
      operations: {},
      observe: () => 0,
      leave() {
        throw new Error('no');
      },
    });
    const result = await runExperiment(experiment([op(0, 'a', 'close')]), createMemoryHost(app));
    expect(events(result, 'node.error', 'a')).toHaveLength(1);
    expect(events(result, 'node.closed')).toHaveLength(1);
  });
});

describe('a closed tab', () => {
  it('fails operations without ending the run, and so does opening an open one', async () => {
    const plan = [
      op(0, 'a', 'open'),
      op(1, 'b', 'close'),
      op(2, 'b', 'say', 'x'),
      op(3, 'b', 'close'),
      op(4, 'b', 'reload'),
      op(5, 'b', 'open'),
      op(6, 'b', 'open'),
    ];
    const result = await run(experiment(plan));
    const failed = (reason: string) => ({ status: 'failed', reason });
    const ok = { status: 'ok' };
    expect(outcomes(result)).toEqual([
      ok,
      ok,
      failed('b is closed'),
      failed('b is closed'),
      failed('b is closed'),
      ok,
      failed('b is already open'),
    ]);
    expect(result.verdict).toBe('passed');
  });

  it('is missing from the states, and is not settled', async () => {
    const seen: string[][] = [];
    const nodesSeen: Invariant = {
      name: 'nodesSeen',
      when: 'always',
      check: ({ states }) => (seen.push([...states.keys()].sort()), null),
    };
    const result = await run(
      experiment([op(0, 'a', 'crash'), op(5, 'a', 'open'), op(9, 'b', 'close')], {
        invariants: [nodesSeen],
        settle: { op: 'sync', rounds: 1 },
      }),
    );
    expect(seen[0]).toEqual(['a', 'b']);
    expect(seen[1]).toEqual(['b']);
    expect(seen.at(-1)).toEqual(['a']);
    const synced = events(result, 'op.invoked').filter(
      ({ data }) => (data as { op: string }).op === 'sync',
    );
    expect(synced.map(({ node }) => node)).toEqual(['a']);
  });

  it('does not count when states are compared', async () => {
    const faults = [{ policy: drop({ probability: 1 }), match: { to: 'c' } }];
    const go = (operations: PlannedOp[]) =>
      runExperiment(
        counterExperiment(1, faults, {
          workload: () => [op(0, 'a', 'increment'), ...operations],
          invariants: [converged()],
        }),
        createMemoryHost(counters.delta),
      );
    expect((await go([])).verdict).toBe('failed');
    expect((await go([op(5, 'c', 'crash')])).verdict).toBe('passed');
  });

  it('can be how a tab starts', async () => {
    // The order in the plan does not matter, only the time.
    const plan = [op(20, 'a', 'crash'), op(10, 'a', 'open'), op(5, 'b', 'say', 'early')];
    const result = await run(experiment([...plan, op(15, 'b', 'say', 'late')]));
    expect(events(result, 'node.registered').map(({ node }) => node)).toEqual(['b']);
    expect(events(result, 'node.opened').map(({ atMs }) => atMs)).toEqual([10]);
    expect(events(result, 'endpoint.opened', 'a')[0]!.data).toMatchObject({ endpoint: 'a/ep1' });
    expect(lastState(result, 'a')).toMatchObject({ got: ['b late'] });
  });
});

describe('a tab that comes back', () => {
  it('gets new ids and the current time', async () => {
    const app = ({ node, open, now, setTimer }: MemoryNodeContext): MemoryApp => {
      const channel = open('c', () => {});
      channel.post(node);
      setTimer(() => {}, 10);
      const startedAt = now();
      return { operations: {}, observe: () => startedAt };
    };
    const plan = [op(7, 'a', 'reload'), op(30, 'a', 'crash'), op(40, 'a', 'open')];
    const result = await runExperiment(experiment(plan), createMemoryHost(app));
    const ids = (type: TraceEventType, key: string) =>
      events(result, type, 'a').map(({ data }) => (data as Record<string, Json>)[key]);
    expect(ids('endpoint.opened', 'endpoint')).toEqual(['a/ep1', 'a/2.ep1', 'a/3.ep1']);
    expect(ids('message.sent', 'msgId')).toEqual(['a:1', 'a:2.1', 'a:3.1']);
    expect(ids('timer.set', 'timer')).toEqual(['a/t1', 'a/2.t1', 'a/3.t1']);
    expect(ids('state.changed', 'state')).toEqual([0, 7, 40]);
    // The first timer went with its tab, the others fired.
    expect(ids('timer.fired', 'timer')).toEqual(['a/2.t1', 'a/3.t1']);
  });

  it('is stopped if it does not start', async () => {
    let starts = 0;
    const stopped: string[] = [];
    const app = (): MemoryApp => {
      if (++starts > 2) throw new Error('broken data');
      return { operations: {}, observe: () => 0 };
    };
    const host = createMemoryHost(app);
    const stop = (node: string) => (stopped.push(node), host.stop(node));
    const result = await runExperiment(experiment([op(0, 'a', 'reload')]), { ...host, stop });
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toMatch(/a failed to start: Error: broken data/);
    expect(stopped.sort()).toEqual(['a', 'b']);
  });
});

describe('the built-in operations', () => {
  it('cannot be replaced', async () => {
    for (const name of TAB_OPERATIONS) {
      const app = (): MemoryApp => ({ operations: { [name]: () => {} }, observe: () => 0 });
      const result = await runExperiment(experiment([]), createMemoryHost(app));
      expect(result.verdict).toBe('errored');
      expect(result.problems[0]).toContain(`The operation ${name} is built in`);
    }
  });

  it('are refused for apps that share a page', async () => {
    const app = (): MemoryApp => ({ operations: {}, observe: () => 0 });
    for (const name of TAB_OPERATIONS) {
      const host = createMemoryHost(app, { sharedPage: true });
      const result = await runExperiment(experiment([op(0, 'b', name)]), host);
      expect(result.verdict).toBe('errored');
      expect(result.problems[0]).toMatch(
        /b shares its page, so the operation \w+ is not supported/,
      );
    }
  });

  it('show up in the report', async () => {
    const never: Invariant = { name: 'never', when: 'final', check: () => 'no' };
    const result = await run(experiment([op(0, 'a', 'reload')], { invariants: [never] }));
    expect(formatReport(result)).toMatch(/ a +reloads\n/);
  });
});

describe('isolate', () => {
  it('cuts a node off in both directions, for a while', async () => {
    const say = (atMs: number) => ['a', 'b', 'c'].map((n) => op(atMs, n, 'say', String(atMs)));
    const result = await run(
      experiment([...say(0), ...say(10), ...say(20)], {
        nodes: ['a', 'b', 'c'],
        faults: isolate('a', { fromMs: 10, untilMs: 20 }),
      }),
    );
    expect(lastState(result, 'a')).toMatchObject({ got: ['b 0', 'c 0', 'b 20', 'c 20'] });
    expect(lastState(result, 'b')).toMatchObject({ got: ['a 0', 'c 0', 'c 10', 'a 20', 'c 20'] });
  });

  it('lasts for the whole running phase without a window', async () => {
    const result = await run(
      experiment([op(0, 'a', 'say', 'x'), op(9, 'b', 'say', 'y')], { faults: isolate('b') }),
    );
    expect(events(result, 'message.dropped')).toHaveLength(2);
  });
});

describe('any mix of operations, faults and restarts', () => {
  const ms = fc.integer({ min: 0, max: 300 });
  const node = fc.constantFrom('a', 'b', 'c');
  const name = fc.constantFrom('say', 'later', 'http', 'store', ...TAB_OPERATIONS);
  const plans = fc.array(
    fc
      .tuple(ms, node, name)
      .map(([atMs, on, what]) => op(atMs, on, what, what === 'say' ? 'x' : undefined)),
    { maxLength: 25 },
  );
  const probability = fc.double({ min: 0, max: 1, noNaN: true });
  const faults: fc.Arbitrary<FaultRule[]> = fc.array(
    fc
      .oneof(
        ms.map((maxMs) => delay({ minMs: 0, maxMs })),
        probability.map((p) => drop({ probability: p })),
        fc.record({ probability, gapMs: ms }).map(duplicate),
        fc.record({ probability, maxDelayMs: ms }).map(reorder),
      )
      .map((policy) => ({ policy })),
    { maxLength: 3 },
  );
  const slow = { faults: [{ policy: delay({ minMs: 0, maxMs: 200 }) }] };

  it('repeats, accounts for every message, and never reaches a closed tab', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), plans, faults, async (seed, plan, rules) => {
        const nodes = ['a', 'b', 'c'];
        const part = experiment(plan, { seed, nodes, faults: rules, network: slow });
        const host = createMemoryHost(busy, { server: () => ({ status: 200 }) });
        const result = await runExperiment(part, host);
        expect(result.problems).toEqual([]);
        expect(result.verdict).toBe('passed');
        expect(host.heldCount).toBe(0);
        expect((await run(part)).trace.hash).toBe(result.trace.hash);

        const count = (type: TraceEventType) => events(result, type).length;
        expect(count('message.received') + count('message.undeliverable')).toBe(
          count('message.scheduled'),
        );
        const open = new Set<string>();
        for (const { type, node: on, atMs } of result.trace.events) {
          if (type === 'node.registered' || type === 'node.opened') open.add(on!);
          else if (type === 'node.closed') open.delete(on!);
          const needsTab: TraceEventType[] = [
            'message.received',
            'message.sent',
            'timer.fired',
            'request.answered',
            'request.failed',
            'state.changed',
          ];
          if (needsTab.includes(type)) expect(open).toContain(on);
          expect(atMs).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 400 },
    );
  });
});

describe('shrinking', () => {
  /** Saves a line after a pause, so a crash during the pause loses it. */
  const note = ({ node, setTimer, storage }: MemoryNodeContext): MemoryApp => {
    let lines = (storage.get(node) ?? []) as readonly Json[];
    return {
      operations: {
        write(line) {
          lines = [...lines, line];
          setTimer(() => storage.set(node, lines), 300);
        },
      },
      observe: () => lines,
    };
  };
  const everyLineKept: Invariant = {
    name: 'everyLineKept',
    when: 'final',
    check: ({ states, operations }) =>
      operations.every(({ node, op: what, args, outcome }) => {
        const lines = states.get(node) as readonly Json[] | undefined;
        return what !== 'write' || outcome.status !== 'ok' || !lines || lines.includes(args!);
      })
        ? null
        : 'a line is missing',
  };

  it('leaves the write, the crash and the return', async () => {
    let shrunk = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const part = experiment([], {
        seed,
        invariants: [everyLineKept],
        workload: (rng, nodes) => {
          const node = nodes[rng.int(0, 1)]!;
          const crashMs = rng.int(0, 2000);
          return [
            ...[0, 1, 2, 3, 4, 5].map((i) => op(rng.int(0, 2000), nodes[i % 2]!, 'write', i)),
            op(crashMs, node, 'crash'),
            op(crashMs + 100, node, 'open'),
          ];
        },
      });
      const execute = (what: Experiment) => runExperiment(what, createMemoryHost(note));
      if ((await execute(part)).verdict !== 'failed') continue;
      shrunk++;
      const { only } = await shrinkExperiment(part, execute);
      expect(only.operations.map(({ op: what }) => what).sort()).toEqual([
        'crash',
        'open',
        'write',
      ]);
    }
    expect(shrunk).toBeGreaterThan(5);
  });
});
