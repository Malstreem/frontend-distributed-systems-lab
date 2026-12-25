import {
  converged,
  delay,
  drop,
  duplicate,
  formatComparison,
  formatReport,
  reorder,
  type FaultRule,
  type Invariant,
  type Json,
  type TraceEventType,
} from '@frontquake/core';
import { expect, test, type PageExperiment, type PageRunResult } from '@frontquake/playwright';

type Variant = 'absolute' | 'delta' | 'gcounter';

const noLostIncrements: Invariant = {
  name: 'noLostIncrements',
  when: 'final',
  check({ states, operations }) {
    const expected = operations.filter(
      (r) => r.op === 'increment' && r.outcome.status === 'ok',
    ).length;
    if ([...states.values()].every((total) => total === expected)) return null;
    const actual = [...states].map(([node, total]) => `${node}=${total}`).join(' ');
    return `expected ${expected}, but ${actual}`;
  },
};

function counter(
  variant: Variant,
  seed: number,
  policies: readonly FaultRule['policy'][] = [],
): PageExperiment {
  return {
    name: `${variant} counter`,
    seed,
    url: (tab) => `/?variant=${variant}&tab=${tab}`,
    nodes: ['a', 'b', 'c'],
    operations: {
      increment: (page) => page.getByRole('button', { name: 'Increment' }).click(),
      sync: (page) => page.getByRole('button', { name: 'Sync' }).click(),
    },
    observe: async (page) => Number(await page.getByTestId('total').textContent()),
    workload: (rng, nodes) =>
      Array.from({ length: 12 }, (_, i) => ({
        atMs: rng.int(0, 19),
        node: nodes[i % nodes.length]!,
        op: 'increment',
      })),
    faults: policies.map((policy) => ({ policy })),
    settle: { op: 'sync', rounds: 1 },
    invariants: [converged(), noLostIncrements],
  };
}

const everyFault = [
  delay({ minMs: 0, maxMs: 50 }),
  drop({ probability: 0.2 }),
  duplicate({ probability: 0.2, gapMs: 7 }),
  reorder({ probability: 0.3, maxDelayMs: 50 }),
];

const events = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);
const value = (data: Json, name: string) => (data as Record<string, Json>)[name];

/** Message numbers in arrival order, for each sender and receiver. */
function arrivals(result: PageRunResult): number[][] {
  const links = new Map<string, number[]>();
  for (const { data } of events(result, 'message.received')) {
    const [sender, n] = String(value(data, 'msgId')).split(':');
    const link = `${sender}>${value(data, 'to')}`;
    links.set(link, [...(links.get(link) ?? []), Number(n)]);
  }
  return [...links.values()];
}
const isOrdered = (numbers: number[]) => numbers.every((n, i) => i === 0 || n > numbers[i - 1]!);

test.describe('each fault happens, is recorded, and is survived by the correct counter', () => {
  test('concurrent updates without faults', async ({ frontquake }) => {
    const result = await frontquake.run(counter('gcounter', 1));
    expect(result.verdict).toBe('passed');
    expect(events(result, 'node.registered')).toHaveLength(3);
    expect(events(result, 'endpoint.opened')).toHaveLength(3);
    // 12 increments and 3 syncs, each to two other tabs.
    expect(events(result, 'message.received')).toHaveLength(30);
    expect(arrivals(result).every(isOrdered)).toBe(true);
  });

  test('delayed messages, still in order', async ({ frontquake }) => {
    const result = await frontquake.run(counter('gcounter', 1, [delay({ minMs: 10, maxMs: 50 })]));
    expect(result.verdict).toBe('passed');
    const delays = events(result, 'message.scheduled')
      .slice(0, 24)
      .map(({ data }) => value(data, 'delayMs'));
    expect(delays.every((ms) => Number(ms) >= 10)).toBe(true);
    expect(arrivals(result).every(isOrdered)).toBe(true);
  });

  test('dropped messages', async ({ frontquake }) => {
    const result = await frontquake.run(counter('gcounter', 1, [drop({ probability: 0.5 })]));
    expect(result.verdict).toBe('passed');
    const dropped = events(result, 'message.dropped').length;
    expect(dropped).toBeGreaterThan(0);
    expect(events(result, 'message.received')).toHaveLength(30 - dropped);
  });

  test('duplicated messages', async ({ frontquake }) => {
    const result = await frontquake.run(counter('gcounter', 1, [duplicate({ probability: 0.5 })]));
    expect(result.verdict).toBe('passed');
    const duplicated = events(result, 'message.duplicated').length;
    expect(duplicated).toBeGreaterThan(0);
    expect(events(result, 'message.received')).toHaveLength(30 + duplicated);
  });

  test('reordered messages', async ({ frontquake }) => {
    const policy = reorder({ probability: 0.5, maxDelayMs: 50 });
    const result = await frontquake.run(counter('gcounter', 1, [policy]));
    expect(result.verdict).toBe('passed');
    expect(arrivals(result).every(isOrdered)).toBe(false);
  });
});

test.describe('the correct counter passes with every fault at once', () => {
  const SEEDS = 50;
  const CHUNK = 10;
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`seeds ${first} to ${first + CHUNK - 1}`, async ({ frontquake }) => {
      for (let seed = first; seed < first + CHUNK; seed++) {
        const result = await frontquake.run(counter('gcounter', seed, everyFault));
        expect(result.verdict, formatReport(result)).toBe('passed');
      }
    });
  }
});

test.describe('broken counters are caught', () => {
  test('absolute loses concurrent clicks even without faults, yet converges', async ({
    frontquake,
  }) => {
    const result = await frontquake.run(counter('absolute', 1));
    expect(result.verdict).toBe('failed');
    expect(result.violations.map(({ invariant }) => invariant)).toEqual(['noLostIncrements']);
    const report = formatReport(result);
    expect(report).toMatch(/noLostIncrements: expected 12, but a=\d+ b=\d+ c=\d+/);
    expect(report).toMatch(/#\d+ .*now has \d+/);
  });

  test('delta passes under delay and reordering', async ({ frontquake }) => {
    const policies = [
      delay({ minMs: 0, maxMs: 50 }),
      reorder({ probability: 0.5, maxDelayMs: 50 }),
    ];
    expect((await frontquake.run(counter('delta', 1, policies))).verdict).toBe('passed');
  });

  for (const policy of [drop({ probability: 0.2 }), duplicate({ probability: 0.2 })]) {
    test(`delta fails under ${policy.kind}`, async ({ frontquake }) => {
      const result = await frontquake.run(counter('delta', 1, [policy]));
      expect(result.verdict).toBe('failed');
      expect(result.violations.map(({ invariant }) => invariant)).toContain('noLostIncrements');
    });
  }
});

test.describe('replay', () => {
  for (let batch = 1; batch <= 2; batch++) {
    test(`a failing seed gives one trace in 10 fresh contexts, batch ${batch}`, async ({
      frontquake,
    }) => {
      const failing = counter('absolute', 3, everyFault);
      const recorded = await frontquake.run(failing);
      expect(recorded.verdict).toBe('failed');
      for (let i = 1; i < 10; i++) {
        const { comparison } = await frontquake.replay(failing, recorded.trace);
        expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
      }
      // Pinned: also the same in every browser process. Update it when the trace format changes.
      expect(recorded.trace.hash).toBe('751ee2ce93185b1e');
    });
  }

  test('a changed application is reported as diverged, not as a pass', async ({ frontquake }) => {
    const recorded = await frontquake.run(counter('absolute', 3));
    const changed = { ...counter('absolute', 3), url: counter('delta', 3).url };
    const { comparison } = await frontquake.replay(changed, recorded.traceFile);
    expect(formatComparison(comparison)).toMatch(/^Replay diverged at event [1-9]\d*\./);
  });
});

for (const variant of ['absolute', 'delta'] as const) {
  test(`shrinks a failure of the ${variant} counter`, async ({ frontquake }) => {
    const experiment = counter(variant, 1, everyFault);
    const { smallest, only } = await frontquake.shrink(experiment);
    expect(smallest.verdict).toBe('failed');
    expect(only.operations.length).toBeLessThanOrEqual(2);
    expect(only.faults.length).toBeLessThanOrEqual(1);
    const { comparison } = await frontquake.replay(experiment, smallest.traceFile);
    expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
  });
}
