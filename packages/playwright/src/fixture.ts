import {
  assertPassed,
  compareTraces,
  formatHtmlReport,
  formatReport,
  parseTrace,
  runExperiment,
  serializeTrace,
  shrinkExperiment,
  type Experiment,
  type Only,
  type RunResult,
  type ShrinkOptions,
  type Shrunk,
  type Trace,
  type TraceComparison,
} from '@frontquake/core';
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
  /** Path of a page that shows what happened, if the run did not pass. */
  readonly reportFile?: string;
}

export interface Frontquake {
  /** Runs an experiment and throws its report unless it passed. Use this in most tests. */
  check(experiment: PageExperiment): Promise<PageRunResult>;
  /**
   * Runs an experiment in a browser context of its own and saves its trace. A run that does not
   * pass does not throw, so look at the verdict of the result.
   */
  run(experiment: PageExperiment): Promise<PageRunResult>;
  /**
   * Repeats a recorded run with its seed and checks that the same things happen. A run that was
   * limited by `only`, such as the result of `shrink`, is limited again.
   */
  replay(
    experiment: Omit<PageExperiment, 'seed'>,
    recorded: Trace | string,
  ): Promise<{ readonly result: PageRunResult; readonly comparison: TraceComparison }>;
  /**
   * Runs a failing experiment again and again, to find a few operations and faults that still
   * fail. Saves only the trace of the smallest run. The time does not count towards the test's
   * timeout. `prepareContext` must reset any server.
   */
  shrink(experiment: PageExperiment, options?: ShrinkOptions): Promise<PageShrunk>;
}

export interface PageShrunk extends Shrunk {
  readonly smallest: PageRunResult;
}

/** Playwright's `test` with a `frontquake` fixture. */
export const test = base.extend<{ frontquake: Frontquake }>({
  frontquake: async ({ browser }, use, testInfo) => {
    let runs = 0;

    const execute = async (experiment: PageExperiment): Promise<RunResult> => {
      const { apps, nodes } = experiment;
      const extra = Object.keys(apps ?? {}).find((node) => !nodes.includes(node));
      if (extra !== undefined) throw new Error(`apps describes ${extra}, which is not a node`);

      // Storage left by an earlier run would make results depend on what ran before.
      const context = await browser.newContext();
      try {
        await experiment.prepareContext?.(context);
        return await runExperiment(experiment, createPageHost(context, experiment));
      } finally {
        await context.close();
      }
    };

    const save = async (experiment: PageExperiment, result: RunResult): Promise<PageRunResult> => {
      const name = experiment.name.replace(/[^\w-]+/g, '-');
      const traceFile = testInfo.outputPath(`${++runs}-${name}-${experiment.seed}.jsonl`);
      await writeFile(traceFile, serializeTrace(result.trace));
      // A pass says nothing about what never fired, was never heard or never happened.
      const { verdict, waitingTimers, unheardEvents, faults } = result;
      const isMissingFaults = experiment.only?.faults.some((id) => !faults.includes(id));
      if (
        verdict !== 'passed' ||
        waitingTimers.length > 0 ||
        unheardEvents.length > 0 ||
        isMissingFaults
      ) {
        const body = formatReport(result, { traceFile, lines: Infinity });
        await testInfo.attach(`${name} seed ${experiment.seed}`, { body });
      }
      if (verdict === 'passed') return { ...result, traceFile };

      const path = traceFile.replace(/jsonl$/, 'html');
      await writeFile(path, formatHtmlReport(result, { traceFile }));
      // Unlike `attach`, this does not copy the file.
      testInfo.attachments.push({
        name: `${name} seed ${experiment.seed}, open in a browser`,
        path,
        contentType: 'text/html',
      });
      return { ...result, traceFile, reportFile: path };
    };

    const run = async (experiment: PageExperiment) => save(experiment, await execute(experiment));

    await use({
      run,

      async check(experiment) {
        const result = await run(experiment);
        const { traceFile } = result;
        assertPassed(result, { traceFile });
        return result;
      },

      async replay(experiment, recorded) {
        const trace =
          typeof recorded === 'string' ? parseTrace(await readFile(recorded, 'utf8')) : recorded;
        const { seed, config } = trace.header;
        // A run with a broken configuration has none.
        const limited = config as unknown as {
          readonly plan: Only['operations'];
          readonly only?: Pick<Only, 'faults'>;
        } | null;
        const result = await run({
          ...experiment,
          seed,
          ...(limited?.only && {
            only: { operations: limited.plan, faults: limited.only.faults },
          }),
        });
        return { result, comparison: compareTraces(trace, result.trace) };
      },

      async shrink(experiment, options) {
        const { timeout } = testInfo;
        const startedAt = Date.now();
        // Every run gets the whole timeout, so that a stuck one still ends the test. Zero means
        // that the test has no limit.
        const extend = () => {
          if (timeout > 0) testInfo.setTimeout(timeout + Date.now() - startedAt);
        };
        try {
          const shrunk = await shrinkExperiment(
            experiment,
            (part) => {
              extend();
              return execute({ ...experiment, ...part } as PageExperiment);
            },
            options,
          );
          const { only, smallest } = shrunk;
          return { ...shrunk, smallest: await save({ ...experiment, only }, smallest) };
        } finally {
          extend();
        }
      },
    });
  },
});
