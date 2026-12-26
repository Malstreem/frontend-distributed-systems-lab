import {
  converged,
  delay,
  drop,
  duplicate,
  formatComparison,
  formatReport,
  reorder,
  type Invariant,
  type TraceEventType,
} from '@frontquake/core';
import { expect, test, type PageExperiment, type PageRunResult } from '@frontquake/playwright';

const everyLineOnce: Invariant = {
  name: 'everyLineOnce',
  when: 'final',
  check({ states, operations }) {
    const problems = [...states].flatMap(([tab, lines]) =>
      operations.flatMap(({ args }) => {
        const times = (lines as string[]).filter((line) => line === args).length;
        if (times === 1) return [];
        return times === 0 ? `${tab} misses "${args}"` : `${tab} repeats "${args}"`;
      }),
    );
    return problems.length === 0 ? null : problems.join(', ');
  },
};

/** There is no settle operation: the app has to recover by itself. */
function draft(
  variant: 'whole' | 'merged',
  seed: number,
  overrides: Partial<PageExperiment> = {},
): PageExperiment {
  return {
    name: `${variant} draft`,
    seed,
    url: (tab) => `http://localhost:4318/?variant=${variant}&tab=${tab}`,
    nodes: ['a', 'b', 'c'],
    operations: {
      write: async (page, text) => {
        await page.getByRole('textbox').fill(String(text));
        await page.getByRole('button', { name: 'Add' }).click();
      },
    },
    observe: (page) => page.getByRole('listitem').allTextContents(),
    workload: (rng, nodes) =>
      Array.from({ length: 6 }, (_, i) => ({
        atMs: rng.int(0, 1000),
        node: nodes[i % nodes.length]!,
        op: 'write',
        args: `line ${i + 1}`,
      })),
    faults: [],
    invariants: [converged(), everyLineOnce],
    ...overrides,
  };
}

const everyFault = [
  delay({ minMs: 0, maxMs: 400 }),
  drop({ probability: 0.3 }),
  duplicate({ probability: 0.3, gapMs: 100 }),
  reorder({ probability: 0.3, maxDelayMs: 400 }),
].map((policy) => ({ policy }));

const count = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type).length;

/** Tab b writes its line 400 ms after tab a, which is 100 ms after a's text was sent. */
const inTurn = () => [
  { atMs: 0, node: 'a', op: 'write', args: 'from a' },
  { atMs: 400, node: 'b', op: 'write', args: 'from b' },
];
/** Tab b writes within a's pause, so a's text arrives before b's line was saved. */
const overlapping = () => [
  { atMs: 0, node: 'a', op: 'write', args: 'from a' },
  { atMs: 200, node: 'b', op: 'write', args: 'from b' },
];

test('a tab saves once, after its writer pauses', async ({ frontquake }) => {
  const workload = () =>
    [0, 200, 400].map((atMs) => ({ atMs, node: 'a', op: 'write', args: `at ${atMs}` }));
  const result = await frontquake.run(draft('whole', 1, { workload }));
  expect(result.verdict).toBe('passed');
  const sent = result.trace.events.filter(({ type }) => type === 'message.sent');
  expect(sent.map(({ atMs }) => atMs)).toEqual([700]);
});

test.describe('sending the whole draft', () => {
  test('works as long as tabs write in turn', async ({ frontquake }) => {
    const result = await frontquake.run(draft('whole', 1, { workload: inTurn }));
    expect(result.verdict).toBe('passed');
    expect(count(result, 'timer.fired')).toBe(2);
  });

  test('loses a line written during a pause, without any fault', async ({ frontquake }) => {
    const result = await frontquake.run(draft('whole', 1, { workload: overlapping }));
    expect(result.verdict).toBe('failed');
    // The tabs agree with each other, so converged() alone would not notice.
    expect(result.violations.map(({ invariant }) => invariant)).toEqual(['everyLineOnce']);
    expect(formatReport(result)).toContain(
      'everyLineOnce: a misses "from b", b misses "from b", c misses "from b"',
    );
  });

  test('gives the same failure again from its seed', async ({ frontquake }) => {
    const failing = draft('whole', 3, { faults: everyFault });
    const recorded = await frontquake.run(failing);
    expect(recorded.verdict).toBe('failed');
    for (let i = 0; i < 4; i++) {
      const { comparison } = await frontquake.replay(failing, recorded.trace);
      expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    }
  });
});

test.describe('merging lines', () => {
  test('keeps a line written during a pause', async ({ frontquake }) => {
    const result = await frontquake.run(draft('merged', 1, { workload: overlapping }));
    expect(result.verdict).toBe('passed');
  });

  const [SEEDS, CHUNK] = [20, 5];
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`survives every fault at once, seeds ${first} to ${first + CHUNK - 1}`, async ({
      frontquake,
    }) => {
      for (let seed = first; seed < first + CHUNK; seed++) {
        const result = await frontquake.run(draft('merged', seed, { faults: everyFault }));
        expect(result.verdict, formatReport(result)).toBe('passed');
        for (const type of ['dropped', 'duplicated', 'received'] as const) {
          expect(count(result, `message.${type}`)).toBeGreaterThan(0);
        }
      }
    });
  }

  test('recovers by sending again when every message was lost', async ({ frontquake }) => {
    const allLost = draft('merged', 1, { faults: [{ policy: drop({ probability: 1 }) }] });
    expect((await frontquake.run(allLost)).verdict).toBe('passed');

    // The faults stop when settling starts, so without time to settle nothing arrives.
    const noTime = await frontquake.run({ ...allLost, timers: { settleForMs: 0 } });
    expect(noTime.verdict).toBe('failed');
    expect(count(noTime, 'message.received')).toBe(0);
  });
});

test('shrinks a failure of the whole draft to two overlapping lines', async ({ frontquake }) => {
  const experiment = draft('whole', 3, { faults: everyFault });
  const { smallest, only } = await frontquake.shrink(experiment);
  expect(smallest.verdict).toBe('failed');
  expect(only.operations).toHaveLength(2);
  expect(only.faults).toEqual([]);
  const { comparison } = await frontquake.replay(experiment, smallest.traceFile);
  expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
});
