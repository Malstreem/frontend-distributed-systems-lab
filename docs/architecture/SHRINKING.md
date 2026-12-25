# Shrinking a failure

Status: **implemented**, both for in-memory nodes and for real pages.
Read [ARCHITECTURE.md](ARCHITECTURE.md) first, mainly §6 (scheduling) and §11 (replay).

## 1. The problem

A run with random faults finds bugs well and explains them badly. A failing counter run has 12 clicks and about 40 faults. One lost message is enough to cause the failure, but the report cannot tell which one. Today, someone has to find out by hand.

**Goal:** from a failing run, find a small one that still fails: few operations, few faults, and a short trace. It must be a real run that was seen to fail, not a guess, and it must be possible to keep it as a test.

## 2. Evidence

From [`evidence/shrinking.mjs`](evidence/shrinking.mjs), with in-memory versions of the example apps and seeds 1 to 30. Sizes are averages over the seeds that failed, and runs are the median and the maximum.

| App | Operations | Faults | Trace events | Runs needed |
|---|---|---|---|---|
| Counter that sends changes | 12 → 1.0 | 39.3 → 1.0 | 151 → 38 | 12, at most 22 |
| Counter that sends totals | 12 → 2.0 | 39.3 → 0.1 | 145 → 43 | 17, at most 21 |
| Shared draft | 6 → 2.0 | 16.5 → 0 | 85 → 42 | 9, at most 10 |
| Order form | 4 → 1.2 | 19.7 → 1.5 | 103 → 38 | 13, at most 40 |
| Microfrontends | 8 → 2.0 | none | 44 → 21 | 16, at most 21 |

What the prototype also showed:

| Question | Result | Consequence |
|---|---|---|
| Is it enough to switch off whole rules? | No. The counter that sends changes kept 3.7 faults on average and the order form 6.1, and all operations stayed | Decide about single faults |
| May messages get new faults while shrinking? | It works, but needs more runs: 47 instead of 9 for the counter that sends changes, 20 instead of 10 for the order form | Keep a list of allowed faults, and allow no others |
| Does a run with the full list equal the original? | Yes, the trace was identical for every seed | The list describes a failure completely |
| Remove faults or operations first? | Operations. The counter that sends changes ended with 1 click after 11 runs, instead of 3.8 clicks after 43 runs. The other apps differed less | Operations first |
| Can the result be a different bug? | Yes. The draft loses lines without any fault, but only 6 of 30 results showed that. The others blamed a fault. Trying a run without faults first showed it in 30 of 30 | Start without faults |
| Must the same invariant break? | If only the first broken one counted, 20 of 30 draft results blamed a fault again | Any invariant that broke in the original run counts |
| How long does it take on real pages? | 5 to 9 seconds: 10 to 20 runs of 0.3 to 0.8 seconds, for nine failures of the four example apps | Affordable, but not for every failure without asking |

The last row is a one-off measurement with the prototype and headless Chromium on one Windows machine, with several tests running side by side. All nine ended with one or two operations and at most one fault.

## 3. Decisions

### What is removed?

| Option | Result | Cost |
|---|---|---|
| **Operations and single faults (chosen)** | One or two of each | 10 to 40 runs |
| Only faults | One fault, but still 12 clicks and a trace almost as long as before | About 10 runs |
| Also times, delays and texts | Rounder numbers | Many more runs, for little insight |

### How is a fault switched off?

| Option | For | Against |
|---|---|---|
| **Same seed, with a list of the faults that may happen (chosen)** | Each rule already has a random stream of its own for every message, so skipping one decision changes no other | A fault is known by the position of its message on the link, see §6 |
| Feed recorded verdicts back, as [ARCHITECTURE.md §11](ARCHITECTURE.md#11-replay) planned | Survives changed policies | A second way to decide faults, next to the rules. Shrinking does not need it |

### In which order?

1. Run again with the original seed. If it does not fail, stop and say so.
2. Try without any faults. If that fails too, the faults do not matter, and all of them go.
3. Otherwise remove operations, while the rules still act on what is left.
4. Remove faults from the list, then operations again, until neither gets smaller.

Each removal uses [delta debugging](https://www.debuggingbook.org/html/DeltaDebugger.html): try large chunks first, then smaller ones, down to single items.

A smaller run counts only if its verdict is `failed` and it breaks an invariant that the original run broke. A run that is `inconclusive` or `errored` does not count.

## 4. What a test looks like

```ts
const result = await frontquake.run(experiment);
if (result.verdict === 'failed') {
  const { smallest } = await frontquake.shrink(experiment);
  console.log(formatReport(smallest));
}
```

The report starts with what was removed. For the order form with seed 1:

```text
FAILED  resend orders  seed=1
  2 nodes, 2 operations, 0 deliveries, 0 drops, 0 duplications, 4 timers fired, 3 requests (1 lost)

  Shrunk in 18 runs: operations 4 → 2, faults 15 → 1.
  Operations: 219ms ann order "tea", 850ms ann order "bread"
  Faults:     network/1:drop/ann/response/1

  oneOrderPerClick: ann ordered bread once, the server has 2
```

`frontquake.shrink` also returns the small run as plain data. Put into the experiment, it becomes a regression test that no longer depends on luck:

```ts
await frontquake.run({
  ...experiment,
  only: {
    operations: [
      { atMs: 219, node: 'ann', op: 'order', args: 'tea' },
      { atMs: 850, node: 'ann', op: 'order', args: 'bread' },
    ],
    faults: ['network/1:drop/ann/response/1'],
  },
});
```

- **`only`** replaces the workload, and lets no other fault happen. The rules must stay in the experiment, because they decide what a fault does.
- **Shrinking happens on request**, not after every failure. A search over many seeds would otherwise shrink each failure, and tests that expect a failure would take 10 to 40 times as long.
- **A fault's name** gives the rule, the link, and the position on that link, counted from 0. Here, rule 1 dropped the second answer to `ann`.
- **`maxRuns`** limits the work, 100 by default. The best result so far is returned, and the report says that the limit was reached. One more run confirms the result.
- **Time spent shrinking does not count** towards the timeout of the Playwright test. Each run may take as long as the whole test, so a stuck one still ends it.
- **Only the smallest run is saved** as a trace. `frontquake.replay` works with it, because the trace contains `only`.

## 5. How it works

```mermaid
flowchart LR
  A[Failing run] --> B{Fails without faults?}
  B -- yes --> C[Drop all faults]
  B -- no --> D[Remove operations]
  D --> E[Remove faults]
  C --> F[Remove operations]
  E --> F
  F --> G{Got smaller?}
  G -- yes --> E
  G -- no --> H[Smallest run]
```

- **The search lives in `core`** as `shrinkExperiment(experiment, run)`. It only needs a function that runs an experiment, so it works in memory and on pages, and most of it can be tested without a browser.
- **`@frontquake/playwright` adds `frontquake.shrink`**, which gives every attempt a fresh browser context, as `frontquake.run` does.
- **The browser package does not change**, and neither does the protocol.
- **Attempts run one after another.** Tests may share state between runs, such as the mock server of the order form, so running them side by side would mix them up.

### Contract changes

| Where | Change |
|---|---|
| `Experiment` | New optional `only: { operations, faults }` |
| `RunResult` | New `faults`: the faults that happened, by name. New `shrunkFrom`: how large the run was before |
| `core` | New `shrinkExperiment`. `formatReport` shows what was removed |
| `Frontquake` | New `shrink(experiment, options?)` |
| Trace | The faults in `only` become part of the recorded configuration, if set. The operations already are |

Experiments without `only` must give exactly the same traces as before.

## 6. Limits of this version

- **Small, not smallest.** No single operation or fault can be left out, but a different combination could be smaller still. The order form above needs one order, and the search ended with two, because the lost answer is the second one on its link.
- **A fault belongs to a position**, such as the third message from `a` to `b`. If the app later sends more messages, `only` can hit another one, or none. So a kept test can start to pass for the wrong reason. The report lists faults in `only` that never happened.
- **Changing the order of the rules** changes what `only` means, just as it changes the seed's decisions today.
- **The server must start fresh for every run.** If `prepareContext` does not reset it, orders from earlier attempts look like failures.
- **The app must be repeatable.** If the first repeat does not fail, there is nothing to shrink.
- **Removing a `load`** makes that app load at the start, which is a different experiment, but still a real one.
- **Times and delays stay as they were.** `219ms` is not rounded to `0ms`.

## 7. Build order

Each step is one pull request with its own tests.

| Step | Contents | Done when |
|---|---|---|
| S1. Core. **Done** | `only`, `faults` in the result, `shrinkExperiment` and the report, with in-memory nodes | For many seeds: the full list gives the original trace, every result fails, and no single item can be left out. Old experiments give the same traces |
| S2. Playwright. **Done** | `frontquake.shrink`, replaying a small run, and the README | A failure of every broken example shrinks to at most two operations and one fault, and replays identically |

## 8. Decisions made

| | Question | Decision |
|---|---|---|
| 1 | Shrink on request, or after every failure? | On request. It costs 5 to 9 seconds for the examples, and more for slower apps |
| 2 | Remove operations too, or only faults? | Both. Without operations, the trace hardly gets shorter |
| 3 | Is it fine if the small run breaks a different one of the original invariants? | Yes. It found the more interesting bug. An option can name one invariant later, if needed |
| 4 | Offer `only` as a public option? | Yes. It turns a lucky find into a permanent test |
