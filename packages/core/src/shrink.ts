import { formatReport } from './report.js';
import type { Experiment, FaultId, Only, PlannedOp, RunResult } from './types.js';

const DEFAULT_MAX_RUNS = 100;

export interface ShrinkOptions {
  /** Stops after about this many runs, with the smallest failure so far. Default 100. */
  readonly maxRuns?: number;
}

export interface Shrunk<Result extends RunResult = RunResult> {
  readonly original: Result;
  /** A run that breaks an invariant which the original broke too. */
  readonly smallest: Result;
  /** Put into the experiment, it repeats the smallest run. */
  readonly only: Only;
}

/**
 * Looks for a small part of a failing experiment that still fails. No single operation or fault
 * can be left out of the result, but another combination could be smaller.
 *
 * `run` must start from the same state every time, including that of any server.
 */
export async function shrinkExperiment<Result extends RunResult>(
  experiment: Experiment,
  run: (experiment: Experiment) => Promise<Result>,
  { maxRuns = DEFAULT_MAX_RUNS }: ShrinkOptions = {},
): Promise<Shrunk<Result>> {
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1) {
    throw new RangeError(`maxRuns must be a whole number of at least 1, got ${maxRuns}`);
  }
  const original = await run(experiment);
  if (original.verdict !== 'failed') {
    throw new Error(
      `Only a failing run can be shrunk, but this one did not fail.\n${formatReport(original)}`,
    );
  }
  const broken = new Set(original.violations.map(({ invariant }) => invariant));
  const fails = ({ verdict, violations }: RunResult) =>
    verdict === 'failed' && violations.some(({ invariant }) => broken.has(invariant));

  const { plan } = original.trace.header.config as unknown as { plan: readonly PlannedOp[] };
  let runs = 1;
  let stoppedEarly = false;
  let smallest = original;
  let operations = plan;
  const tried = new Set<string>();

  /** Runs a part of the experiment and keeps it if it fails. Without a list, all rules act. */
  const attempt = async (
    someOperations: readonly PlannedOp[],
    faults?: readonly FaultId[],
  ): Promise<boolean> => {
    const id = JSON.stringify([someOperations, faults]);
    if (tried.has(id)) return false;
    if (runs >= maxRuns) {
      stoppedEarly = true;
      return false;
    }
    tried.add(id);
    runs++;
    const allowed = faults ?? experiment.only?.faults;
    const result = await run({
      ...experiment,
      ...(allowed
        ? { only: { operations: someOperations, faults: allowed } }
        : { workload: () => someOperations }),
    });
    if (!fails(result)) return false;
    smallest = result;
    operations = someOperations;
    return true;
  };

  // Otherwise a bug that needs no fault could end up blamed on one.
  const needsFaults = original.faults.length > 0 && !(await attempt(plan, []));
  if (needsFaults) await reduce(plan, async (some) => ((await attempt(some)) ? some : undefined));

  const size = () => operations.length + smallest.faults.length;
  for (let before = Infinity; size() < before;) {
    before = size();
    await reduce(smallest.faults, async (some) =>
      // Some of them may not happen any more.
      (await attempt(operations, some)) ? smallest.faults : undefined,
    );
    const { faults } = smallest;
    await reduce(operations, async (some) => ((await attempt(some, faults)) ? some : undefined));
  }

  // The result must be the run that `only` describes, whatever the last successful attempt was.
  const only = { operations, faults: smallest.faults };
  const { faults } = original;
  smallest = await run({ ...experiment, only });
  runs++;
  if (!fails(smallest)) {
    throw new Error(
      `The smallest run did not fail again, so the app is not repeatable.\n${formatReport(smallest)}`,
    );
  }
  const shrunkFrom = { operations: plan.length, faults: faults.length, runs, stoppedEarly };
  return { original, smallest: { ...smallest, shrunkFrom }, only };
}

/**
 * Delta debugging: leaves out large chunks first, then smaller ones, until no single item can
 * go. `attempt` returns what is left if a part is enough, which may be even less.
 */
async function reduce<Item>(
  items: readonly Item[],
  attempt: (part: readonly Item[]) => Promise<readonly Item[] | undefined>,
): Promise<void> {
  let size = items.length;
  while (items.length > 0) {
    size = Math.min(size, items.length);
    let left: readonly Item[] | undefined;
    for (let start = 0; start < items.length && !left; start += size) {
      left = await attempt([...items.slice(0, start), ...items.slice(start + size)]);
    }
    if (left) items = left;
    else if (size === 1) return;
    else size = Math.ceil(size / 2);
  }
}
