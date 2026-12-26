import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  converged,
  delay,
  drop,
  duplicate,
  formatReport,
  reorder,
  runExperiment,
  type Experiment,
  type FaultRule,
  type Json,
  type PlannedOp,
  type RunResult,
  type TraceEventType,
} from '../src/index.js';
import type { NodeHost } from '../src/host.js';
import {
  createMemoryHost,
  type MemoryApp,
  type MemoryNodeContext,
  type MemoryTimer,
} from '../src/testing.js';
import { counterExperiment, noLostIncrements } from './counters.js';

type CreateApp = (context: MemoryNodeContext) => MemoryApp;

const op = (atMs: number, name: string, args: Json = null, node = 'a'): PlannedOp => ({
  atMs,
  node,
  op: name,
  args,
});

const run = (
  app: CreateApp,
  plan: PlannedOp[],
  overrides: Partial<Experiment> = {},
  change: (host: NodeHost) => void = () => {},
) => {
  const host = createMemoryHost(app);
  change(host);
  return runExperiment(
    {
      name: 'timers',
      seed: 1,
      nodes: ['a'],
      workload: () => plan,
      faults: [],
      invariants: [],
      ...overrides,
    },
    host,
  );
};

const times = ({ trace }: RunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type).map(({ atMs }) => atMs);

const finalState = ({ trace }: RunResult, node = 'a') =>
  (
    trace.events.filter((e) => e.type === 'state.changed' && e.node === node).at(-1)!.data as {
      state: Json;
    }
  ).state;

/** Saves 300 ms after the last keystroke and remembers when. */
const debounced: CreateApp = ({ setTimer, now }) => {
  const saves: Json[] = [];
  let timer: MemoryTimer | undefined;
  return {
    operations: {
      type(text) {
        timer?.clear();
        timer = setTimer(() => saves.push([now(), text]), 300);
      },
    },
    observe: () => saves,
  };
};

/** Repeats forever. */
const polling =
  (everyMs: number): CreateApp =>
  ({ open, setTimer }) => {
    const channel = open('c', () => {});
    let polls = 0;
    const poll = () => {
      channel.post(++polls);
      setTimer(poll, everyMs);
    };
    return { operations: { start: poll }, observe: () => polls };
  };

/** A correct counter that never sends on a click, only from a timer. */
const gossiping =
  (everyMs: number): CreateApp =>
  ({ node, open, setTimer }) => {
    const counts: Record<string, number> = {};
    const channel = open('counter', (message) => {
      for (const [id, count] of Object.entries(message as Record<string, number>)) {
        counts[id] = Math.max(counts[id] ?? 0, count);
      }
    });
    const gossip = () => {
      channel.post(counts);
      setTimer(gossip, everyMs);
    };
    setTimer(gossip, everyMs);
    return {
      operations: { increment: () => void (counts[node] = (counts[node] ?? 0) + 1) },
      observe: () => Object.values(counts).reduce((sum, count) => sum + count, 0),
    };
  };

describe('timers', () => {
  it('fire when due, with the clock showing that time', async () => {
    const result = await run(debounced, [op(20, 'type', 'x')]);
    expect(result).toMatchObject({ verdict: 'passed', problems: [], waitingTimers: [] });
    expect(finalState(result)).toEqual([[320, 'x']]);
  });

  it('do not fire once cleared, and do not move the clock', async () => {
    const result = await run(debounced, [op(0, 'type', 'x'), op(200, 'type', 'xy')]);
    expect(finalState(result)).toEqual([[500, 'xy']]);
    expect(times(result, 'timer.cleared')).toEqual([200]);
    expect(times(result, 'timer.fired')).toEqual([500]);

    const cancelled: CreateApp = ({ setTimer }) => {
      let timer: MemoryTimer;
      return {
        operations: {
          set: () => void (timer = setTimer(() => {}, 300)),
          cancel: () => timer.clear(),
        },
        observe: () => null,
      };
    };
    const { trace } = await run(cancelled, [op(0, 'set'), op(10, 'cancel')]);
    expect(trace.events.at(-1)!.atMs).toBe(10);
  });

  it('take their place among operations and deliveries', async () => {
    const app: CreateApp = ({ node, open, setTimer }) => {
      const log: string[] = [];
      const channel = open('c', (message) => log.push(`received ${message}`));
      return {
        operations: {
          start() {
            setTimer(() => log.push('timer 10'), 10);
            setTimer(() => log.push('timer 40'), 40);
          },
          send: () => channel.post(node),
          click: () => void log.push('click'),
        },
        observe: () => log,
      };
    };
    const result = await run(
      app,
      [op(0, 'start'), op(0, 'send', null, 'b'), op(25, 'click'), op(40, 'click')],
      { nodes: ['a', 'b'], faults: [{ policy: delay({ minMs: 20, maxMs: 20 }) }] },
    );
    // At 40 ms the operation comes first, because it was planned before the timer was set.
    expect(finalState(result)).toEqual(['timer 10', 'received b', 'click', 'click', 'timer 40']);
  });

  it('are linked to what set them, and to what they do', async () => {
    const { trace } = await run(polling(1000), [op(0, 'start')], { timers: { runForMs: 1000 } });
    const { events } = trace;
    const fired = events.find(({ type }) => type === 'timer.fired')!;
    const set = events[fired.cause!]!;
    expect(set).toMatchObject({ type: 'timer.set', data: { timer: 'a/t1', delayMs: 1000 } });
    expect(events[set.cause!]!.type).toBe('op.invoked');
    expect(events.find(({ cause }) => cause === fired.seq)!.type).toBe('message.sent');
  });

  it('report an error in the callback as an application error', async () => {
    const failing: CreateApp = ({ setTimer }) => ({
      operations: {
        set: () =>
          void setTimer(() => {
            throw new Error('late');
          }, 5),
      },
      observe: () => null,
    });
    const result = await run(failing, [op(0, 'set')]);
    expect(result.verdict).toBe('passed');
    expect(times(result, 'node.error')).toEqual([5]);
  });

  it('are strays when set outside a step, but still fire', async () => {
    const fetching: CreateApp = ({ defer, setTimer }) => {
      let done = 0;
      return {
        operations: { load: () => defer(() => void setTimer(() => done++, 50)) },
        observe: () => done,
      };
    };
    const result = await run(fetching, [op(0, 'load')]);
    expect(result.verdict).toBe('inconclusive');
    expect(result.problems).toEqual(['a acted outside a controlled step (timer-set)']);
    expect(finalState(result)).toBe(1);
  });

  it('accept a reply saying that a stray had cleared the timer', async () => {
    const result = await run(debounced, [op(0, 'type', 'x')], {}, (host) => {
      host.fire = async (timer) => [{ type: 'timer-clear', timer, stray: true }];
    });
    expect(result.verdict).toBe('inconclusive');
    expect(times(result, 'timer.cleared')).toEqual([300]);
  });

  it.each<[string, NodeHost['fire'], RegExp]>([
    [
      'an unknown timer',
      async () => [{ type: 'timer-clear', timer: 'a/t9' }],
      /unknown timer: a\/t9/,
    ],
    [
      'a reused timer',
      async (id) => [{ type: 'timer-set', timer: { id, node: 'a', delayMs: 1 } }],
      /Timer reused: a\/t1/,
    ],
    [
      'a negative delay',
      async () => [{ type: 'timer-set', timer: { id: 'a/t2', node: 'a', delayMs: -1 } }],
      /delay of timer a\/t2/,
    ],
  ])('are errored when the host reports %s', async (_name, fire, problem) => {
    const result = await run(debounced, [op(0, 'type', 'x')], {}, (host) => {
      host.fire = fire;
    });
    expect(result.verdict).toBe('errored');
    expect(result.problems).toEqual([expect.stringMatching(problem)]);
  });
});

describe('the end of a run with timers', () => {
  const phases = ({ trace }: RunResult) =>
    Object.fromEntries(
      trace.events
        .filter(({ type }) => type === 'phase.entered')
        .map(({ atMs, data }) => [(data as { phase: string }).phase, atMs]),
    );

  it('comes after the two limits, each including its last millisecond', async () => {
    const result = await run(polling(100), [op(50, 'start')], {
      timers: { runForMs: 300, settleForMs: 200 },
    });
    expect(result.verdict).toBe('passed');
    expect(times(result, 'timer.fired')).toEqual([150, 250, 350, 450, 550]);
    expect(phases(result)).toMatchObject({ settling: 350, checking: 550 });
    expect(result.waitingTimers).toEqual([{ timer: 'a/t6', node: 'a', dueMs: 650 }]);
  });

  it('defaults to five seconds for each', async () => {
    const fired = times(await run(polling(1000), [op(0, 'start')]), 'timer.fired');
    expect(fired).toHaveLength(10);
  });

  it('lists timers that never got their turn, earliest first, without failing the run', async () => {
    const retrying: CreateApp = ({ setTimer }) => ({
      operations: {
        fail() {
          setTimer(() => {}, 30_000);
          setTimer(() => {}, 20_000);
        },
      },
      observe: () => null,
    });
    const result = await run(retrying, [op(0, 'fail')]);
    expect(result.verdict).toBe('passed');
    expect(formatReport(result)).toContain(
      'Timers still waiting at the end: 2. The next one was due at 20000ms on a.',
    );
  });

  it('stops faults at the first limit and delivers what is still under way', async () => {
    const result = await run(polling(100), [op(0, 'start')], {
      nodes: ['a', 'b'],
      faults: [{ policy: delay({ minMs: 450, maxMs: 450 }) }],
      timers: { runForMs: 200, settleForMs: 0 },
    });
    // Sent at 0, 100 and 200 with a delay. Later ones have none, but keep their order.
    expect(times(result, 'message.received').slice(0, 3)).toEqual([450, 550, 650]);
    expect(times(result, 'message.received')).toHaveLength(times(result, 'message.sent').length);
    expect(phases(result)).toMatchObject({ settling: 200, checking: 650 });
  });

  it('comes at the step budget if a timer without delay repeats forever', async () => {
    const result = await run(polling(0), [op(0, 'start')], { maxSteps: 50 });
    expect(result).toMatchObject({ verdict: 'inconclusive', problems: ['Stopped after 50 steps'] });
  });

  it.each([{ runForMs: -1 }, { settleForMs: 0.5 }])('cannot be %j', async (timers) => {
    const result = await run(debounced, [], { timers });
    expect(result.verdict).toBe('errored');
    expect(result.problems[0]).toContain(`timers.${Object.keys(timers)[0]}`);
  });
});

describe('properties of timers under any combination of faults', () => {
  const ms = fc.integer({ min: 0, max: 400 });
  const probability = fc.double({ min: 0, max: 1, noNaN: true });
  const faults = fc.array(
    fc.record({
      policy: fc.oneof(
        ms.map((maxMs) => delay({ minMs: 0, maxMs })),
        probability.map((p) => drop({ probability: p })),
        fc.record({ probability, gapMs: ms }).map(duplicate),
        fc.record({ probability, maxDelayMs: ms }).map(reorder),
      ),
    }),
    { maxLength: 3 },
  );
  interface Setup {
    readonly seed: number;
    readonly faults: readonly FaultRule[];
    readonly everyMs: number;
    readonly runForMs: number;
  }
  const setup: fc.Arbitrary<Setup> = fc.record({
    seed: fc.integer(),
    faults,
    everyMs: fc.integer({ min: 20, max: 500 }),
    runForMs: fc.integer({ min: 0, max: 1000 }),
  });
  const gossip = ({ seed, faults, everyMs, runForMs }: Setup) => {
    const experiment = counterExperiment(seed, faults, {
      settle: { op: 'none', rounds: 0 },
      timers: { runForMs, settleForMs: 500 },
      invariants: [converged(), noLostIncrements],
    });
    return runExperiment(experiment, createMemoryHost(gossiping(everyMs)));
  };

  it('repairs a correct app through its own timers, without a sync operation', async () => {
    await fc.assert(
      fc.asyncProperty(setup, async (options) => {
        const { verdict, violations } = await gossip(options);
        expect({ verdict, violations }).toEqual({ verdict: 'passed', violations: [] });
      }),
    );
  });

  it('fires every timer exactly when due, or lists it as waiting', async () => {
    await fc.assert(
      fc.asyncProperty(setup, async (options) => {
        const { trace, waitingTimers } = await gossip(options);
        const due = new Map<string, number>();
        let now = 0;
        for (const { type, atMs, data } of trace.events) {
          expect(atMs).toBeGreaterThanOrEqual(now);
          now = atMs;
          if (type !== 'timer.set' && type !== 'timer.fired') continue;
          const { timer, delayMs } = data as { timer: string; delayMs: number };
          if (type === 'timer.set') {
            due.set(timer, atMs + delayMs);
            continue;
          }
          expect(due.get(timer)).toBe(atMs);
          due.delete(timer);
        }
        expect(new Map(waitingTimers.map(({ timer, dueMs }) => [timer, dueMs]))).toEqual(due);
      }),
    );
  });

  it('accounts for every message and gives one trace per seed', async () => {
    await fc.assert(
      fc.asyncProperty(setup, async (options) => {
        const [first, second] = [await gossip(options), await gossip(options)];
        expect(second.trace.hash).toBe(first.trace.hash);
        expect(times(first, 'message.received')).toHaveLength(
          times(first, 'message.scheduled').length,
        );
      }),
    );
  });
});
