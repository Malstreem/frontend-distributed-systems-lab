import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  delay,
  drop,
  duplicate,
  reorder,
  runExperiment,
  type FaultRule,
  type RunResult,
  type TraceEventType,
} from '../src/index.js';
import { createMemoryHost } from '../src/testing.js';
import { counterExperiment, counters, type Variant } from './counters.js';

const probability = fc.double({ min: 0, max: 1, noNaN: true });
const ms = fc.integer({ min: 0, max: 100 });
const policy = fc.oneof(
  ms.map((maxMs) => delay({ minMs: 0, maxMs })),
  probability.map((p) => drop({ probability: p })),
  fc.record({ probability, gapMs: ms }).map(duplicate),
  fc.record({ probability, maxDelayMs: ms }).map(reorder),
);
const rule: fc.Arbitrary<FaultRule> = fc.record(
  {
    policy,
    match: fc.record(
      { from: fc.constantFrom('a', 'b', 'c'), to: fc.constantFrom('a', 'b', 'c') },
      { requiredKeys: [] },
    ),
    window: ms.map((fromMs) => ({ fromMs, untilMs: fromMs + 20 })),
  },
  { requiredKeys: ['policy'] },
);
const rules = fc.array(rule, { maxLength: 4 });
const seeds = fc.integer();

const run = (variant: Variant, seed: number, faults: readonly FaultRule[]) =>
  runExperiment(counterExperiment(seed, faults), createMemoryHost(counters[variant]));

const count = ({ trace }: RunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type).length;

describe('properties under any combination of faults', () => {
  it('gives one trace per seed and configuration', async () => {
    await fc.assert(
      fc.asyncProperty(seeds, rules, async (seed, faults) => {
        const [first, second] = [
          await run('absolute', seed, faults),
          await run('absolute', seed, faults),
        ];
        expect(second.trace.events).toEqual(first.trace.events);
        expect(second.trace.hash).toBe(first.trace.hash);
      }),
    );
  });

  it('always settles a correct counter on the right total', async () => {
    await fc.assert(
      fc.asyncProperty(seeds, rules, async (seed, faults) => {
        const { verdict, violations } = await run('gcounter', seed, faults);
        expect({ verdict, violations }).toEqual({ verdict: 'passed', violations: [] });
      }),
      { numRuns: 300 },
    );
  });

  it('never reorders a link with delays alone', async () => {
    const delays = fc.array(
      fc
        .record({ low: ms, extra: ms })
        .map(({ low, extra }) => ({ policy: delay({ minMs: low, maxMs: low + extra }) })),
      { minLength: 1, maxLength: 3 },
    );
    await fc.assert(
      fc.asyncProperty(seeds, delays, async (seed, faults) => {
        const { trace } = await run('delta', seed, faults);
        const latest = new Map<string, number>();
        for (const { type, data } of trace.events) {
          if (type !== 'message.received') continue;
          const { msgId, to } = data as { msgId: string; to: string };
          const [sender, n] = msgId.split(':');
          const link = `${sender}>${to}`;
          expect(Number(n)).toBeGreaterThan(latest.get(link) ?? 0);
          latest.set(link, Number(n));
        }
      }),
    );
  });

  it('accounts for every message, and never moves time backwards', async () => {
    await fc.assert(
      fc.asyncProperty(seeds, rules, async (seed, faults) => {
        const result = await run('delta', seed, faults);
        const { events } = result.trace;
        expect(count(result, 'message.received')).toBe(count(result, 'message.scheduled'));
        const routed = new Set(
          events
            .filter(({ type }) => type === 'message.scheduled' || type === 'message.dropped')
            .map(({ data }) => {
              const { msgId, to } = data as { msgId: string; to: string };
              return `${msgId}>${to}`;
            }),
        );
        expect(routed.size).toBe(count(result, 'message.sent') * 2);
        expect(events.every((event, i) => i === 0 || event.atMs >= events[i - 1]!.atMs)).toBe(true);
      }),
    );
  });
});

describe('counter variants, as documented in MVP.md', () => {
  const RUNS = 300;
  const faults: Record<string, readonly FaultRule[]> = {
    none: [],
    delay: [{ policy: delay({ minMs: 0, maxMs: 49 }) }],
    drop: [{ policy: drop({ probability: 0.2 }) }],
    duplicate: [{ policy: duplicate({ probability: 0.2, gapMs: 7 }) }],
    reorder: [{ policy: reorder({ probability: 1, maxDelayMs: 49 }) }],
  };

  // Percentage of runs that diverged / ended on a wrong total.
  it.each<[Variant, boolean, Record<string, [number, number]>]>([
    [
      'absolute',
      true,
      { none: [3, 93], delay: [53, 100], drop: [32, 99], duplicate: [53, 99], reorder: [90, 100] },
    ],
    [
      'delta',
      true,
      { none: [0, 0], delay: [0, 0], drop: [93, 100], duplicate: [93, 100], reorder: [0, 0] },
    ],
    [
      'gcounter',
      false,
      { none: [0, 0], delay: [0, 0], drop: [53, 55], duplicate: [0, 0], reorder: [0, 0] },
    ],
    [
      'gcounter',
      true,
      { none: [0, 0], delay: [0, 0], drop: [0, 0], duplicate: [0, 0], reorder: [0, 0] },
    ],
  ])('%s, settle: %s', async (variant, settle, expected) => {
    for (const [fault, [diverged, wrong]] of Object.entries(expected)) {
      const failures: Record<string, number> = { converged: 0, noLostIncrements: 0 };
      for (let seed = 0; seed < RUNS; seed++) {
        const base = counterExperiment(seed, faults[fault]);
        const { settle: phase, ...rest } = base;
        const result = await runExperiment(
          settle ? { ...rest, settle: phase! } : rest,
          createMemoryHost(counters[variant]),
        );
        for (const { invariant } of result.violations) failures[invariant]!++;
      }
      const actual = [failures['converged']!, failures['noLostIncrements']!];
      [diverged, wrong].forEach((percent, i) => {
        const measured = (100 * actual[i]!) / RUNS;
        const label = `${variant} under ${fault}: ${measured}% vs ${percent}%`;
        // Zero is a claim about correctness, so it must be exact. The rest are estimates.
        if (percent === 0) expect(measured, label).toBe(0);
        else expect(Math.abs(measured - percent), label).toBeLessThan(10);
      });
    }
  });
});
