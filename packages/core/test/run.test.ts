import { describe, expect, it } from 'vitest';
import {
  compareTraces,
  delay,
  drop,
  duplicate,
  noUncaughtErrors,
  reorder,
  runExperiment,
  type Experiment,
  type FaultPolicy,
  type PlannedOp,
  type RunResult,
  type TraceEventType,
} from '../src/index.js';
import type { NodeHost } from '../src/host.js';
import { createMemoryHost, type MemoryApp, type MemoryNodeContext } from '../src/testing.js';
import { counterExperiment, counters } from './counters.js';

/** Sends numbered messages and remembers what it receives. */
function inbox({ open }: MemoryNodeContext): MemoryApp {
  const received: unknown[] = [];
  const channel = open('c', (message) => received.push(message));
  return {
    operations: { send: (args) => channel.post(args) },
    observe: () => received as string[],
  };
}

const send = (atMs: number, args: string, node = 'a'): PlannedOp => ({
  atMs,
  node,
  op: 'send',
  args,
});

function experiment(operations: PlannedOp[], overrides: Partial<Experiment> = {}): Experiment {
  return {
    name: 'test',
    seed: 1,
    nodes: ['a', 'b'],
    workload: () => operations,
    faults: [],
    invariants: [],
    ...overrides,
  };
}

const events = (result: RunResult, type: TraceEventType) =>
  result.trace.events.filter((event) => event.type === type);

const lastState = (result: RunResult, node: string) =>
  events(result, 'state.changed')
    .filter((event) => event.node === node)
    .at(-1)?.data;

describe('delivery', () => {
  it('fans out to every other endpoint on the channel, including one on the same node', async () => {
    const host = createMemoryHost((context) => {
      const app = inbox(context);
      if (context.node === 'a') context.open('c', () => {});
      context.open('unrelated', () => {});
      return app;
    });
    const result = await runExperiment(experiment([send(0, 'x')]), host);
    expect(events(result, 'message.received').map(({ data }) => data)).toEqual([
      { msgId: 'a:1', to: 'a/ep2' },
      { msgId: 'a:1', to: 'b/ep1' },
    ]);
  });

  it('does not deliver to a channel opened after the send', async () => {
    const host = createMemoryHost((context) => ({
      ...inbox(context),
      ...(context.node === 'b' && {
        operations: { listen: () => void context.open('c', () => {}) },
      }),
    }));
    const plan = [send(0, 'x'), { atMs: 1, node: 'b', op: 'listen' }];
    const faults = [{ policy: delay({ minMs: 5, maxMs: 5 }) }];
    const result = await runExperiment(experiment(plan, { faults }), host);
    expect(result.verdict).toBe('passed');
    expect(events(result, 'message.received')).toHaveLength(1);
  });

  it('records a message to a closed channel as undeliverable', async () => {
    const host = createMemoryHost((context) => {
      const channel = context.open('c', () => {});
      return {
        operations: { send: (args) => channel.post(args), leave: () => channel.close() },
        observe: () => null,
      };
    });
    const plan = [send(0, 'x'), { atMs: 1, node: 'b', op: 'leave' }];
    const faults = [{ policy: delay({ minMs: 5, maxMs: 5 }) }];
    const result = await runExperiment(experiment(plan, { faults }), host);
    expect(events(result, 'message.undeliverable')).toHaveLength(1);
    expect(events(result, 'message.received')).toHaveLength(0);
    expect(result.verdict).toBe('passed');
  });

  it('delivers messages sent while booting', async () => {
    const host = createMemoryHost((context) => {
      const received: string[] = [];
      const channel = context.open('c', (message) => received.push(message as string));
      channel.post(`hello from ${context.node}`);
      return { operations: {}, observe: () => received };
    });
    const result = await runExperiment(experiment([]), host);
    expect(lastState(result, 'a')).toEqual({ state: ['hello from b'] });
    // a sent before b existed.
    expect(lastState(result, 'b')).toEqual({ state: [] });
  });

  it('needs no list of faults', async () => {
    const plan = [send(0, 'x')];
    const base = { name: 'test', seed: 1, nodes: ['a', 'b'], workload: () => plan };
    const without = { ...base, invariants: [] };
    const [one, two] = [without, experiment(plan, { faults: [] })].map((e) =>
      runExperiment({ ...e, network: {} }, createMemoryHost(inbox)),
    );
    expect((await one)!.verdict).toBe('passed');
    expect((await one)!.trace.header.config).toEqual((await two)!.trace.header.config);
    expect((await one)!.trace.header.config).toMatchObject({ faults: [], network: { faults: [] } });
  });

  it('keeps link order under delay, and lets reorder break it', async () => {
    const operations = Array.from({ length: 20 }, (_, i) => send(i, String(i)));
    const sent = operations.map(({ args }) => args);
    const received = async (policy: FaultPolicy) => {
      const result = await runExperiment(
        experiment(operations, { faults: [{ policy }] }),
        createMemoryHost(inbox),
      );
      return (lastState(result, 'b') as { state: string[] }).state;
    };
    expect(await received(delay({ minMs: 0, maxMs: 50 }))).toEqual(sent);
    const shuffled = await received(reorder({ probability: 0.5, maxDelayMs: 50 }));
    expect(shuffled).not.toEqual(sent);
    expect([...shuffled].sort()).toEqual([...sent].sort());
  });

  it('delivers duplicates twice, discards drops, and leaves nothing held', async () => {
    const host = createMemoryHost(inbox);
    const faults = [
      { policy: duplicate({ probability: 1, gapMs: 3 }), match: { to: 'b' } },
      { policy: drop({ probability: 1 }), match: { to: 'c' } },
    ];
    let held = -1;
    const stop = host.stop;
    host.stop = (node) => {
      if (held < 0) held = host.heldCount;
      return stop(node);
    };
    const result = await runExperiment(
      experiment([send(0, 'x')], { faults, nodes: ['a', 'b', 'c'] }),
      host,
    );
    expect(lastState(result, 'b')).toEqual({ state: ['x', 'x'] });
    expect(lastState(result, 'c')).toEqual({ state: [] });
    expect(held).toBe(0);
    expect(events(result, 'message.dropped')[0]!.data).toEqual({
      msgId: 'a:1',
      to: 'c/ep1',
      by: ['1:drop'],
      exceedsTransport: true,
    });
  });

  it('links each event to its cause', async () => {
    const result = await runExperiment(experiment([send(0, 'x')]), createMemoryHost(inbox));
    const chain: string[] = [];
    let event = events(result, 'message.received')[0];
    while (event) {
      chain.push(event.type);
      event = event.cause === undefined ? undefined : result.trace.events[event.cause];
    }
    expect(chain).toEqual(['message.received', 'message.scheduled', 'message.sent', 'op.invoked']);
  });
});

describe('lifecycle and verdicts', () => {
  const phases = (result: RunResult) =>
    events(result, 'phase.entered').map(({ data }) => (data as { phase: string }).phase);

  it('goes through every phase, with faults off while settling', async () => {
    const result = await runExperiment(
      counterExperiment(1, [{ policy: drop({ probability: 1 }) }]),
      createMemoryHost(counters.gcounter),
    );
    expect(result).toMatchObject({ verdict: 'passed', problems: [], violations: [] });
    expect(phases(result)).toEqual(['booting', 'running', 'settling', 'checking', 'collecting']);
    expect(events(result, 'message.dropped')).toHaveLength(24);
    expect(events(result, 'message.received')).toHaveLength(6);
    expect(events(result, 'node.stopped')).toHaveLength(3);
  });

  it('fails with the violated invariant and stops at once', async () => {
    const result = await runExperiment(
      experiment([send(0, 'x'), send(9, 'y')], {
        invariants: [
          { name: 'nothing arrives', when: 'always', check: receivedNothing },
          { name: 'unreachable', when: 'final', check: () => 'evaluated' },
        ],
      }),
      createMemoryHost(inbox),
    );
    expect(result.verdict).toBe('failed');
    expect(result.violations.map(({ invariant }) => invariant)).toEqual(['nothing arrives']);
    expect(result.trace.events[result.violations[0]!.seq]!.type).toBe('invariant.violated');
    expect(events(result, 'op.invoked')).toHaveLength(1);
    expect(phases(result)).not.toContain('settling');
  });

  function receivedNothing({ states }: { states: ReadonlyMap<string, unknown> }) {
    return (states.get('b') as unknown[]).length === 0 ? null : 'b received something';
  }

  it('is inconclusive after a stray, but still delivers it', async () => {
    const deferring = (context: MemoryNodeContext): MemoryApp => {
      const received: unknown[] = [];
      const channel = context.open('c', (message) => received.push(message));
      return {
        operations: { send: (args) => context.defer(() => channel.post(args)) },
        observe: () => received as string[],
      };
    };
    const base = experiment([send(0, 'late')]);
    const strict = await runExperiment(base, createMemoryHost(deferring));
    expect(strict.verdict).toBe('inconclusive');
    expect(strict.problems).toEqual(['a acted outside a controlled step (send)']);
    expect(events(strict, 'message.stray')).toHaveLength(1);
    expect(lastState(strict, 'b')).toEqual({ state: ['late'] });

    const allowed = await runExperiment(
      { ...base, allowStrays: true },
      createMemoryHost(deferring),
    );
    expect(allowed.verdict).toBe('passed');

    const failing = await runExperiment(
      { ...base, invariants: [{ name: 'no', when: 'always', check: receivedNothing }] },
      createMemoryHost(deferring),
    );
    expect(failing.verdict).toBe('failed');
    expect(failing.problems).toHaveLength(1);
  });

  it('notices state that changes without any message', async () => {
    const debounced = ({ defer }: MemoryNodeContext): MemoryApp => {
      let value = 0;
      return { operations: { set: () => defer(() => void (value = 1)) }, observe: () => value };
    };
    const result = await runExperiment(
      experiment([{ atMs: 0, node: 'a', op: 'set' }], {
        invariants: [
          { name: 'sees it', when: 'final', check: ({ states }) => `a is ${states.get('a')}` },
        ],
      }),
      createMemoryHost(debounced),
    );
    expect(result.problems).toEqual(['a changed state outside a controlled step']);
    expect(result.violations[0]!.message).toBe('a is 1');
  });

  it('is inconclusive when a node uses something unmanaged', async () => {
    const host = createMemoryHost(inbox);
    const start = host.start;
    host.start = async (node, options) => [
      ...(await start(node, options)),
      { type: 'unmanaged', node, what: 'a worker' },
    ];
    const result = await runExperiment(experiment([], { nodes: ['a'] }), host);
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      problems: ['a: a worker is not controlled'],
    });
  });

  it('stops a message storm at the step budget', async () => {
    const echo = ({ open }: MemoryNodeContext): MemoryApp => {
      const channel = open('c', (message) => channel.post(message));
      return { operations: { send: (args) => channel.post(args) }, observe: () => null };
    };
    const result = await runExperiment(
      experiment([send(0, 'x')], { maxSteps: 50 }),
      createMemoryHost(echo),
    );
    expect(result).toMatchObject({ verdict: 'inconclusive', problems: ['Stopped after 50 steps'] });
  });

  it('stops a node that never goes quiet, even if nobody is listening', async () => {
    const ticking = ({ open, defer }: MemoryNodeContext): MemoryApp => {
      const channel = open('c', () => {});
      const tick = () => {
        channel.post(null);
        defer(tick);
      };
      return { operations: { start: () => defer(tick) }, observe: () => null };
    };
    const result = await runExperiment(
      experiment([{ atMs: 0, node: 'a', op: 'start' }], {
        nodes: ['a'],
        maxSteps: 50,
        allowStrays: true,
      }),
      createMemoryHost(ticking),
    );
    expect(result.verdict).toBe('inconclusive');
  });

  it('does not count a run that needs exactly its budget as exceeding it', async () => {
    const result = await runExperiment(
      experiment([send(0, 'x')], { maxSteps: 2 }),
      createMemoryHost(inbox),
    );
    expect(result.verdict).toBe('passed');
  });

  it('records a failing operation and an uncaught error without calling them infrastructure', async () => {
    const throwing = ({ open }: MemoryNodeContext): MemoryApp => {
      const channel = open('c', () => {
        throw new Error('handler');
      });
      return {
        operations: {
          send: (args) => channel.post(args),
          fail: () => {
            throw new Error('op');
          },
        },
        observe: () => null,
      };
    };
    const plan = [{ atMs: 0, node: 'a', op: 'fail' }, send(1, 'x')];
    const lenient = await runExperiment(experiment(plan), createMemoryHost(throwing));
    expect(lenient.verdict).toBe('passed');
    expect(events(lenient, 'op.completed')[0]!.data).toMatchObject({
      outcome: { status: 'failed', reason: 'Error: op' },
    });
    const strict = await runExperiment(
      experiment(plan, { invariants: [noUncaughtErrors()] }),
      createMemoryHost(throwing),
    );
    expect(strict.violations[0]!.message).toBe('b: {"error":"Error: handler"}');
  });

  const broken = (override: Partial<NodeHost>) =>
    Object.assign(createMemoryHost(inbox), override) as NodeHost;
  const reject = () => Promise.reject(new Error('page crashed'));

  it('is errored, with a trace and cleanup, when the infrastructure breaks', async () => {
    const result = await runExperiment(experiment([send(0, 'x')]), broken({ deliver: reject }));
    expect(result).toMatchObject({ verdict: 'errored', problems: ['page crashed'] });
    expect(events(result, 'message.received')).toHaveLength(1);
    expect(events(result, 'node.stopped')).toHaveLength(2);
  });

  it('stops only the nodes it tried to start', async () => {
    const stopped: string[] = [];
    const host = broken({
      start: reject,
      stop: async (node) => void stopped.push(node),
    });
    expect((await runExperiment(experiment([]), host)).verdict).toBe('errored');
    expect(stopped).toEqual(['a']);
  });

  it('reports failed cleanup without hiding a violation', async () => {
    const run = (invariants: Experiment['invariants']) =>
      runExperiment(experiment([], { invariants }), broken({ stop: reject }));
    expect((await run([])).verdict).toBe('errored');
    const failing = await run([{ name: 'no', when: 'final', check: () => 'bad' }]);
    expect(failing.verdict).toBe('failed');
    expect(failing.problems).toHaveLength(2);
  });

  it.each<[string, Partial<Experiment>, RegExp]>([
    ['no nodes', { nodes: [] }, /at least one node/],
    ['repeated nodes', { nodes: ['a', 'a'] }, /unique/],
    ['a fractional seed', { seed: 0.5 }, /seed/],
    ['an unknown node in the plan', { workload: () => [send(0, 'x', 'z')] }, /unknown node z/],
    ['a negative time', { workload: () => [send(-1, 'x')] }, /atMs/],
    [
      'an unknown node in a rule',
      { faults: [{ policy: drop({ probability: 1 }), match: { to: 'z' } }] },
      /unknown node z/,
    ],
    [
      'an empty window',
      { faults: [{ policy: drop({ probability: 1 }), window: { fromMs: 5, untilMs: 5 } }] },
      /window/,
    ],
  ])('is errored before starting anything given %s', async (_name, overrides, problem) => {
    const result = await runExperiment(experiment([], overrides), broken({ start: reject }));
    expect(result.verdict).toBe('errored');
    expect(result.problems).toEqual([expect.stringMatching(problem)]);
  });
});

describe('replay', () => {
  const faults = [{ policy: delay({ minMs: 0, maxMs: 50 }) }];
  const run = (variant: keyof typeof counters, seed: number) =>
    runExperiment(counterExperiment(seed, faults), createMemoryHost(counters[variant]));

  it('is identical for the same seed and application', async () => {
    const [first, second] = [await run('absolute', 7), await run('absolute', 7)];
    expect(compareTraces(first.trace, second.trace)).toEqual({ identical: true });
    expect(second.trace.hash).toBe(first.trace.hash);
  });

  it('points at the first event a changed application produces', async () => {
    const [first, second] = [await run('absolute', 7), await run('gcounter', 7)];
    const comparison = compareTraces(first.trace, second.trace);
    expect(comparison).toMatchObject({ identical: false, expected: { type: 'message.sent' } });
  });

  it('reports a different configuration at event 0', async () => {
    const [first, second] = [await run('absolute', 7), await run('absolute', 8)];
    expect(compareTraces(first.trace, second.trace)).toMatchObject({ identical: false, at: 0 });
    expect(second.trace.hash).not.toBe(first.trace.hash);
  });
});
