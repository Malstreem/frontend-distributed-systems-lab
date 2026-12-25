import {
  compareTraces,
  formatReport,
  parseTrace,
  runExperiment,
  serializeTrace,
  type Experiment,
  type RunResult,
  type Trace,
  type TraceComparison,
} from '@fds/core';
import { test as base, type BrowserContext } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { createPageHost, type PageHostOptions } from './host.js';

export interface PageExperiment extends Experiment, PageHostOptions {
  /** Requests by `fetch` and `XMLHttpRequest` are always controlled, also without this option. */
  readonly network?: NonNullable<Experiment['network']> & NonNullable<PageHostOptions['network']>;
  /** Prepares the fresh browser context, for example to mock requests or sign in. */
  readonly prepareContext?: (context: BrowserContext) => Promise<unknown>;
}

export interface PageRunResult extends RunResult {
  /** Path of the saved trace, in JSON Lines format. */
  readonly traceFile: string;
}

export interface Fds {
  /** Runs an experiment in a browser context of its own and saves its trace. */
  run(experiment: PageExperiment): Promise<PageRunResult>;
  /** Repeats a recorded run with its seed and checks that the same things happen. */
  replay(
    experiment: Omit<PageExperiment, 'seed'>,
    recorded: Trace | string,
  ): Promise<{ readonly result: PageRunResult; readonly comparison: TraceComparison }>;
}

/** Playwright's `test` with an `fds` fixture. */
export const test = base.extend<{ fds: Fds }>({
  fds: async ({ browser }, use, testInfo) => {
    let runs = 0;

    const run = async (experiment: PageExperiment): Promise<PageRunResult> => {
      const { apps, nodes } = experiment;
      const extra = Object.keys(apps ?? {}).find((node) => !nodes.includes(node));
      if (extra !== undefined) throw new Error(`apps describes ${extra}, which is not a node`);

      // Storage left by an earlier run would make results depend on what ran before.
      const context = await browser.newContext();
      let result: RunResult;
      try {
        await experiment.prepareContext?.(context);
        result = await runExperiment(experiment, createPageHost(context, experiment));
      } finally {
        await context.close();
      }
      const name = experiment.name.replace(/[^\w-]+/g, '-');
      const traceFile = testInfo.outputPath(`${++runs}-${name}-${experiment.seed}.jsonl`);
      await writeFile(traceFile, serializeTrace(result.trace));
      // A pass says nothing about what never fired or was never heard, so mention it.
      const { verdict, waitingTimers, unheardEvents } = result;
      if (verdict !== 'passed' || waitingTimers.length > 0 || unheardEvents.length > 0) {
        const body = formatReport(result, { traceFile });
        await testInfo.attach(`${name} seed ${experiment.seed}`, { body });
      }
      return { ...result, traceFile };
    };

    await use({
      run,
      async replay(experiment, recorded) {
        const trace =
          typeof recorded === 'string' ? parseTrace(await readFile(recorded, 'utf8')) : recorded;
        const result = await run({ ...experiment, seed: trace.header.seed });
        return { result, comparison: compareTraces(trace, result.trace) };
      },
    });
  },
});
