import { describe, expect, it } from 'vitest';
import {
  compareTraces,
  converged,
  delay,
  drop,
  duplicate,
  formatReport,
  reorder,
  runExperiment,
  shrinkExperiment,
  type Experiment,
  type FaultRule,
  type Invariant,
  type Json,
  type Only,
  type RunResult,
} from '../src/index.js';
import { createRng } from '../src/rng.js';
import {
  createMemoryHost,
  type MemoryApp,
  type MemoryNodeContext,
  type MemoryRequest,
} from '../src/testing.js';
import { counterExperiment, counters } from './counters.js';

interface Case {
  readonly experiment: Experiment;
  readonly run: (experiment: Experiment) => Promise<RunResult>;
}

const everyFault: FaultRule[] = [
  delay({ minMs: 0, maxMs: 50 }),
  drop({ probability: 0.2 }),
  duplicate({ probability: 0.2, gapMs: 7 }),
  reorder({ probability: 0.3, maxDelayMs: 50 }),
].map((policy) => ({ policy }));

const counter = (variant: 'absolute' | 'delta', seed: number, faults = everyFault): Case => ({
  experiment: counterExperiment(seed, faults),
  run: (experiment) => runExperiment(experiment, createMemoryHost(counters[variant])),
});

/** Sends the whole text after a pause, so a line written during the pause is lost. */
const draft = (seed: number): Case => {
  const app = ({ open, setTimer }: MemoryNodeContext): MemoryApp => {
    let lines: readonly Json[] = [];
    let timer: { clear(): void } | undefined;
    const channel = open('draft', (received) => (lines = received as Json[]));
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
  const everyLine: Invariant = {
    name: 'everyLine',
    when: 'final',
    check: ({ states, operations }) =>
      [...states.values()].every((lines) =>
        operations.every(({ args }) => (lines as Json[]).includes(args!)),
      )
        ? null
        : 'a line is missing',
  };
  return {
    experiment: {
      name: 'draft',
      seed,
      nodes: ['a', 'b', 'c'],
      workload: (rng, nodes) =>
        nodes.flatMap((node) =>
          ['x', 'y'].map((text) => ({
            atMs: rng.int(0, 1000),
            node,
            op: 'write',
            args: node + text,
          })),
        ),
      faults: everyFault,
      invariants: [converged(), everyLine],
    },
    run: (experiment) => runExperiment(experiment, createMemoryHost(app)),
  };
};

/** Sends an order again after an error, so a lost answer means two orders. */
const orders = (seed: number): Case => {
  const run = (experiment: Experiment) => {
    const book: Json[] = [];
    const app = ({ node, request, setTimer }: MemoryNodeContext): MemoryApp => {
      const place = (): void => {
        request(
          { method: 'POST', url: 'http://shop.test/orders', body: node },
          () => {},
          () => setTimer(place, 1000),
        );
      };
      return { operations: { order: place }, observe: () => book.filter((n) => n === node).length };
    };
    const server = ({ body = null }: MemoryRequest) => {
      book.push(body);
      return { status: 201 };
    };
    return runExperiment(experiment, createMemoryHost(app, { server }));
  };
  const oneOrderPerClick: Invariant = {
    name: 'oneOrderPerClick',
    when: 'final',
    check: ({ states, operations }) =>
      [...states].every(([node, n]) => n === operations.filter((op) => op.node === node).length)
        ? null
        : 'ordered twice',
  };
  const network = [delay({ minMs: 0, maxMs: 800 }), drop({ probability: 0.3 })];
  return {
    experiment: {
      name: 'orders',
      seed,
      nodes: ['ann', 'bob'],
      workload: (rng, nodes) =>
        [0, 1, 2, 3].map((i) => ({ atMs: rng.int(0, 1000), node: nodes[i % 2]!, op: 'order' })),
      faults: [],
      network: { faults: network.map((policy) => ({ policy })) },
      invariants: [oneOrderPerClick],
    },
    run,
  };
};

const without = <T>(items: readonly T[], index: number) => items.filter((_, i) => i !== index);
const planOf = ({ trace }: RunResult) =>
  (trace.header.config as unknown as { plan: Only['operations'] }).plan;
const breaks = (result: RunResult, original: RunResult) =>
  result.verdict === 'failed' &&
  result.violations.some(({ invariant }) =>
    original.violations.some((other) => other.invariant === invariant),
  );

const cases: Record<string, (seed: number) => Case> = {
  'a counter that sends totals': (seed) => counter('absolute', seed),
  'a counter that sends changes': (seed) => counter('delta', seed),
  'a draft with timers': draft,
  'an order form with requests': orders,
};
const SEEDS = Array.from({ length: 25 }, (_, i) => i + 1);

describe.each(Object.entries(cases))('%s', (_name, create) => {
  it('behaves the same if exactly its own faults are allowed', async () => {
    for (const seed of SEEDS) {
      const { experiment, run } = create(seed);
      const original = await run(experiment);
      const only = { operations: planOf(original), faults: original.faults };
      const again = await run({ ...experiment, only });
      // The configuration in the first event differs, and nothing else does.
      expect(again.trace.events.slice(1)).toEqual(original.trace.events.slice(1));
      expect(again.faults).toEqual(original.faults);
    }
  });

  it('shrinks to a failure from which nothing can be left out', async () => {
    let shrunk = 0;
    for (const seed of SEEDS) {
      const { experiment, run } = create(seed);
      if ((await run(experiment)).verdict !== 'failed') continue;
      shrunk++;
      const { original, smallest, only } = await shrinkExperiment(experiment, run);
      expect(breaks(smallest, original)).toBe(true);
      expect(smallest.shrunkFrom!.stoppedEarly).toBe(false);
      expect(smallest.faults).toEqual(only.faults);
      expect(only.operations.length).toBeLessThanOrEqual(3);
      expect(only.faults.length).toBeLessThanOrEqual(4);

      const again = await run({ ...experiment, only });
      expect(compareTraces(smallest.trace, again.trace)).toEqual({ identical: true });
      for (const i of only.operations.keys()) {
        const operations = without(only.operations, i);
        expect(breaks(await run({ ...experiment, only: { ...only, operations } }), original)).toBe(
          false,
        );
      }
      for (const i of only.faults.keys()) {
        const faults = without(only.faults, i);
        expect(breaks(await run({ ...experiment, only: { ...only, faults } }), original)).toBe(
          false,
        );
      }
    }
    expect(shrunk).toBeGreaterThan(15);
  });
});

describe('shrinking', () => {
  it('blames no fault if the bug needs none', async () => {
    for (const seed of SEEDS) {
      const { experiment, run } = draft(seed);
      const faultless = await run({ ...experiment, faults: [] });
      if (faultless.verdict !== 'failed') continue;
      const { only } = await shrinkExperiment(experiment, run);
      expect(only.faults).toEqual([]);
      expect(only.operations).toHaveLength(2);
    }
  });

  it('stops at maxRuns with the smallest failure so far', async () => {
    const { experiment, run } = counter('delta', 1);
    for (const maxRuns of [1, 2, 5, 8]) {
      let runs = 0;
      const { original, smallest } = await shrinkExperiment(
        experiment,
        (part) => (runs++, run(part)),
        { maxRuns },
      );
      expect(breaks(smallest, original)).toBe(true);
      // One more, to confirm the result.
      expect(runs).toBe(maxRuns + 1);
      expect(smallest.shrunkFrom).toMatchObject({ runs, stoppedEarly: true });
      expect(formatReport(smallest)).toContain('It reached maxRuns');
    }
  });

  it('never repeats a run, except for the last one', async () => {
    for (const seed of SEEDS) {
      const { experiment, run } = orders(seed);
      if ((await run(experiment)).verdict !== 'failed') continue;
      const seen: string[] = [];
      await shrinkExperiment(experiment, (part) => {
        seen.push(
          JSON.stringify(part.only ?? part.workload(createRng(seed, 'workload'), part.nodes)),
        );
        return run(part);
      });
      const attempts = seen.slice(1, -1);
      expect(new Set(attempts).size).toBe(attempts.length);
    }
  });

  it('tries faults again once operations are gone', async () => {
    const { experiment, run } = counter('delta', 1);
    const blank = await run(experiment);
    const plan = [0, 1].map((atMs) => ({ atMs, node: 'a', op: 'increment' }));
    // With two operations the bug needs `x`, with one it does not. But `y` hides the latter.
    const pretend = async ({ workload, nodes, only }: Experiment): Promise<RunResult> => {
      const operations = only?.operations ?? workload(createRng(1, ''), nodes);
      const faults = only?.faults ?? ['x', 'y'];
      const fails =
        operations.length === 2
          ? faults.includes('x')
          : operations.length === 1 && !faults.includes('y');
      const header = { ...blank.trace.header, config: { plan: operations } as unknown as Json };
      const verdict = fails ? 'failed' : 'passed';
      return { ...blank, verdict, faults, trace: { ...blank.trace, header } };
    };
    const { only } = await shrinkExperiment({ ...experiment, workload: () => plan }, pretend);
    expect(only.operations).toHaveLength(1);
    expect(only.faults).toEqual([]);
  });

  it('can shrink a run that is already limited', async () => {
    const { experiment, run } = counter('delta', 1);
    const original = await run(experiment);
    const only = { operations: planOf(original), faults: original.faults.slice(0, 12) };
    const { smallest } = await shrinkExperiment({ ...experiment, only }, run);
    for (const id of smallest.faults) expect(only.faults).toContain(id);
  });

  it('refuses a run that does not fail, and says why', async () => {
    const { experiment, run } = counter('delta', 1, []);
    await expect(shrinkExperiment(experiment, run)).rejects.toThrow(/did not fail\.\nPASSED/);
    const broken = { ...experiment, nodes: [] };
    await expect(shrinkExperiment(broken, run)).rejects.toThrow(/at least one node/);
    await expect(shrinkExperiment(experiment, run, { maxRuns: 0 })).rejects.toThrow(/maxRuns/);
  });

  it('notices an app that is not repeatable', async () => {
    const { experiment, run } = counter('delta', 1);
    let runs = 0;
    const fickle = (part: Experiment) => run(++runs === 1 ? part : { ...part, invariants: [] });
    await expect(shrinkExperiment(experiment, fickle)).rejects.toThrow(/not repeatable/);
  });

  it('does not accept a different problem', async () => {
    const { experiment, run } = counter('delta', 1);
    const fewOps: Invariant = {
      name: 'fewOps',
      when: 'final',
      check: ({ operations }) => (operations.length < 15 ? 'too few' : null),
    };
    const invariants = [...experiment.invariants, fewOps];
    const { original, smallest } = await shrinkExperiment({ ...experiment, invariants }, run);
    expect(original.violations.map(({ invariant }) => invariant)).not.toContain('fewOps');
    expect(smallest.violations.map(({ invariant }) => invariant)).toContain('noLostIncrements');
  });
});

describe('only', () => {
  const { experiment, run } = counter('delta', 1);
  const operations = [{ atMs: 0, node: 'a', op: 'increment' }];

  it('names every fault by its rule, link and position', async () => {
    const lost = { policy: drop({ probability: 1 }), match: { to: 'b' } };
    const result = await run({ ...experiment, faults: [lost] });
    expect(result.faults.slice(0, 2)).toEqual([
      expect.stringMatching(/^messages\/0:drop\/[abc]>b\/ep1\/0$/),
      expect.stringMatching(/^messages\/0:drop\/[abc]>b\/ep1\/\d$/),
    ]);
    const { experiment: form, run: runForm } = orders(1);
    const { faults } = await runForm(form);
    expect(faults).toContainEqual(expect.stringMatching(/^network\/1:drop\/ann\/response\/\d$/));
  });

  it('is shown in the report, with faults that never happened', async () => {
    const faults = ['messages/1:drop/a>b/ep1/0', 'messages/1:drop/a>b/ep1/7'];
    const always = [everyFault[0]!, { policy: drop({ probability: 1 }) }];
    const text = formatReport(
      await run({ ...experiment, faults: always, only: { operations, faults } }),
    );
    expect(text).toContain('Operations: 0ms a increment\n');
    expect(text).toMatch(/Faults: +messages\/1:drop\/a>b\/ep1\/0\n/);
    expect(text).toMatch(/never happened: messages\/1:drop\/a>b\/ep1\/7\n/);
  });

  it('shortens long lists in the report', async () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ ...operations[0]!, atMs: i }));
    const text = formatReport(await run({ ...experiment, only: { operations: many, faults: [] } }));
    expect(text).toContain('9ms a increment, and 3 more\n');
    expect(text).toMatch(/Faults: +none\n/);
  });

  it('refuses a fault without its rule', async () => {
    for (const id of [
      'messages/0:drop/a>b/ep1/0',
      'messages/9:drop/a>b/ep1/0',
      'network/1:drop/a/request/0',
      'other/1:drop/a>b/ep1/0',
    ]) {
      const result = await run({ ...experiment, only: { operations, faults: [id] } });
      expect(result.verdict).toBe('errored');
      expect(formatReport(result)).toContain(`The fault ${id} in only does not belong to any rule`);
    }
  });

  it('says how much a run shrank', async () => {
    const { smallest } = await shrinkExperiment(experiment, run);
    expect(formatReport(smallest)).toMatch(
      /Shrunk in \d+ runs: operations 12 → 1, faults \d+ → 1\.\n {2}Operations: \d+ms [abc] increment\n/,
    );
  });
});
