import type { Experiment, FaultRule, Invariant, Json } from '../src/index.js';
import { converged } from '../src/index.js';
import type { MemoryApp, MemoryNodeContext } from '../src/testing.js';

export type Variant = 'absolute' | 'delta' | 'gcounter';

/** In-memory versions of the MVP counter app. Only `gcounter` is correct. */
export const counters: Record<Variant, (context: MemoryNodeContext) => MemoryApp> = {
  absolute({ open }) {
    let total = 0;
    const channel = open('counter', (message) => {
      total = message as number;
    });
    return {
      operations: { increment: () => channel.post(++total), sync: () => {} },
      observe: () => total,
    };
  },

  delta({ open }) {
    let total = 0;
    const channel = open('counter', (message) => {
      total += message as number;
    });
    return {
      operations: {
        increment() {
          total++;
          channel.post(1);
        },
        sync: () => {},
      },
      observe: () => total,
    };
  },

  gcounter({ node, open }) {
    const counts: Record<string, number> = {};
    const channel = open('counter', (message) => {
      for (const [id, count] of Object.entries(message as Record<string, number>)) {
        counts[id] = Math.max(counts[id] ?? 0, count);
      }
    });
    return {
      operations: {
        increment() {
          counts[node] = (counts[node] ?? 0) + 1;
          channel.post(counts);
        },
        sync: () => channel.post(counts),
      },
      observe: () => Object.values(counts).reduce((sum, count) => sum + count, 0),
    };
  },
};

export const noLostIncrements: Invariant = {
  name: 'noLostIncrements',
  when: 'final',
  check({ states, operations }) {
    const expected = operations.filter(
      (r) => r.op === 'increment' && r.outcome.status === 'ok',
    ).length;
    const wrong = [...states].filter(([, total]: [string, Json]) => total !== expected);
    return wrong.length === 0
      ? null
      : `expected ${expected}, but ${wrong.map(([node, total]) => `${node}=${total}`).join(' ')}`;
  },
};

export function counterExperiment(
  seed: number,
  faults: readonly FaultRule[] = [],
  overrides: Partial<Experiment> = {},
): Experiment {
  return {
    name: 'counter',
    seed,
    nodes: ['a', 'b', 'c'],
    workload: (rng, nodes) =>
      Array.from({ length: 12 }, (_, i) => ({
        atMs: rng.int(0, 19),
        node: nodes[i % nodes.length]!,
        op: 'increment',
      })),
    faults,
    settle: { op: 'sync', rounds: 1 },
    invariants: [converged(), noLostIncrements],
    ...overrides,
  };
}
