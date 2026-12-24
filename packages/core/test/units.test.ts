import { describe, expect, it } from 'vitest';
import { decide } from '../src/faults.js';
import { delay, drop, duplicate, reorder, type FaultPolicy } from '../src/index.js';
import { snapshot, stableStringify } from '../src/json.js';
import { EventQueue } from '../src/queue.js';
import { createRng } from '../src/rng.js';

const context = { link: { from: 'a', to: 'b', channel: 'c' }, index: 0, nowMs: 100 };
const always = { probability: 1 };

describe('rng', () => {
  it('keeps producing the values recorded seeds depend on', () => {
    const rng = createRng(42, 'workload');
    expect(Array.from({ length: 5 }, () => rng.int(0, 999))).toMatchInlineSnapshot(`
      [
        460,
        837,
        897,
        962,
        365,
      ]
    `);
  });

  it('gives different labels and seeds different streams', () => {
    const draw = (seed: number, label: string) => createRng(seed, label).next();
    expect(new Set([draw(1, 'a'), draw(1, 'b'), draw(2, 'a'), draw(-1, 'a')]).size).toBe(4);
  });

  it('covers an integer range evenly, both ends included', () => {
    const rng = createRng(1, 'range');
    const hits = [0, 0, 0, 0];
    for (let i = 0; i < 40_000; i++) hits[rng.int(0, 3)]!++;
    for (const count of hits) expect(Math.abs(count - 10_000)).toBeLessThan(500);
  });

  it('rejects an invalid range', () => {
    expect(() => createRng(1, 'x').int(2, 1)).toThrow(RangeError);
  });
});

describe('queue', () => {
  it('orders by due time, then by insertion', () => {
    const rng = createRng(3, 'queue');
    const entries = Array.from({ length: 500 }, (_, order) => ({ dueMs: rng.int(0, 20), order }));
    const queue = new EventQueue<number>();
    for (const { dueMs, order } of entries) queue.push(dueMs, order);
    const popped = entries.map(() => queue.pop()!.item);
    const sorted = [...entries].sort((x, y) => x.dueMs - y.dueMs || x.order - y.order);
    expect(popped).toEqual(sorted.map(({ order }) => order));
    expect(queue.pop()).toBeUndefined();
  });
});

describe('json', () => {
  it('ignores key order and undefined fields', () => {
    expect(stableStringify({ b: 1, a: [null], c: undefined })).toBe('{"a":[null],"b":1}');
  });

  it.each([[NaN], [Infinity], [undefined], [new Map()], [new Date(0)], [() => 1]])(
    'rejects %s instead of altering it',
    (value) => expect(() => snapshot({ value: [value] })).toThrow(/Not valid JSON/),
  );
});

describe('faults', () => {
  const run = (...policies: FaultPolicy[]) =>
    decide(
      policies.map((policy) => ({ policy })),
      1,
      'a>b',
      context,
    );

  it('delivers immediately without rules', () => {
    expect(run()).toEqual({ deliveries: [{ delayMs: 0 }], mayOvertake: false, by: [] });
  });

  it('composes rules in order and names the ones that mattered', () => {
    expect(
      run(
        delay({ minMs: 5, maxMs: 5 }),
        drop({ probability: 0 }),
        duplicate({ ...always, gapMs: 7 }),
      ),
    ).toEqual({
      deliveries: [{ delayMs: 5 }, { delayMs: 12 }],
      mayOvertake: false,
      by: ['0:delay', '2:duplicate'],
    });
  });

  it('does not bring a dropped message back', () => {
    expect(run(drop(always), duplicate(always)).deliveries).toEqual([]);
  });

  it('applies a rule only to matching links inside its window', () => {
    const affected = (rule: object) =>
      decide([{ policy: drop(always), ...rule }], 1, 'a>b', context).deliveries.length === 0;
    expect(affected({ match: { from: 'a', to: 'b' } })).toBe(true);
    expect(affected({ match: { to: 'a' } })).toBe(false);
    expect(affected({ match: { channel: 'other' } })).toBe(false);
    expect(affected({ window: { fromMs: 100, untilMs: 101 } })).toBe(true);
    expect(affected({ window: { fromMs: 0, untilMs: 100 } })).toBe(false);
  });

  it('does not let one rule change what another decides', () => {
    const greedy: FaultPolicy = {
      kind: 'greedy',
      params: null,
      apply(current, _context, rng) {
        for (let i = 0; i < 10; i++) rng.next();
        return current;
      },
    };
    const idle: FaultPolicy = { ...greedy, apply: (current) => current };
    const wide = delay({ minMs: 0, maxMs: 1e6 });
    expect(run(greedy, wide)).toEqual(run(idle, wide));
  });

  it('rejects invalid parameters and invalid custom verdicts', () => {
    expect(() => drop({ probability: 1.1 })).toThrow(RangeError);
    expect(() => drop({ probability: NaN })).toThrow(RangeError);
    expect(() => delay({ minMs: 5, maxMs: 4 })).toThrow(RangeError);
    expect(() => reorder({ probability: 1, maxDelayMs: -1 })).toThrow(RangeError);
    const broken: FaultPolicy = {
      kind: 'broken',
      params: null,
      apply: () => ({ deliveries: [{ delayMs: -1 }], mayOvertake: false }),
    };
    expect(() => run(broken)).toThrow(/broken delay/);
  });
});
