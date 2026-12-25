import { describe, expect, it } from 'vitest';
import {
  assertPassed,
  compareTraces,
  delay,
  drop,
  formatComparison,
  formatReport,
  parseTrace,
  runExperiment,
  serializeTrace,
} from '../src/index.js';
import { createMemoryHost } from '../src/testing.js';
import { counterExperiment, counters, type Variant } from './counters.js';

const run = (variant: Variant, seed = 1) =>
  runExperiment(
    counterExperiment(seed, [
      { policy: delay({ minMs: 0, maxMs: 50 }) },
      { policy: drop({ probability: 0.3 }) },
    ]),
    createMemoryHost(counters[variant]),
  );

describe('report', () => {
  it('names the seed, the violated invariants and the events before them', async () => {
    const report = formatReport(await run('delta'), { traceFile: 'out.jsonl' });
    expect(report).toMatch(/^FAILED {2}counter {2}seed=1\n/);
    expect(report).toMatch(/noLostIncrements: expected 12, but /);
    expect(report).toMatch(/drops, 0 duplications/);
    expect(report).toMatch(/faults go beyond what this transport normally does/);
    expect(report.match(/^ +#\d+ /gm)).toHaveLength(20);
    expect(report).toContain('out.jsonl');
  });

  it('only throws for runs that did not pass', async () => {
    const failing = await run('delta');
    expect(() => assertPassed(failing)).toThrow(/^FAILED/);
    const passing = await run('gcounter');
    expect(() => assertPassed(passing)).not.toThrow();
  });
});

describe('trace files', () => {
  it('survive a round trip', async () => {
    const { trace } = await run('absolute');
    expect(parseTrace(serializeTrace(trace))).toEqual(trace);
  });

  it('reject an unknown format', () => {
    expect(() => parseTrace('{"formatVersion":2}\n')).toThrow(/Unsupported/);
    expect(() => parseTrace('')).toThrow(/Unsupported/);
  });
});

describe('comparison', () => {
  it('explains each kind of difference', async () => {
    const [a, b, other] = [await run('absolute'), await run('gcounter'), await run('absolute', 2)];
    const text = (x: typeof a, y: typeof a) => formatComparison(compareTraces(x.trace, y.trace));
    expect(text(a, a)).toBe('Replay is identical.');
    expect(text(a, other)).toBe('Replay used a different configuration.');
    expect(text(a, b)).toMatch(/diverged at event \d+\.\n {2}recorded .*\n {2}replayed /);
  });
});
