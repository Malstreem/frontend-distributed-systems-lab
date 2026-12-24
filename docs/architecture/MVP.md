# MVP: multi-tab distributed counter

Status: **complete**. All acceptance criteria in §6 are covered by automated tests on Chromium.

Goal: show that a race between real browser tabs can be **caused on purpose, detected and replayed**. Design background is in [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. Scope

**In:** Chromium, three pages in one context, `BroadcastChannel`, the four message faults, invariants, trace files, seed replay, a text report.

**Out:** timers, workers, node crashes, storage interception, shrinking, Firefox and WebKit, any UI, publishing to npm.

## 2. The counter app

A single counter would prove little: a correct one never shows the tool finding anything, and a naive one cannot converge under message loss. The example therefore has three variants behind a URL parameter.

| Variant | Broadcasts | On receive |
|---|---|---|
| `absolute` | The new total | Overwrite own total |
| `delta` | "+1" | Add it |
| `gcounter` | Per-node counts | Take the maximum for each node, then sum |

Percentage of runs that **diverged / ended on a wrong total**, from an in-memory model ([`evidence/variants.mjs`](evidence/variants.mjs): 2,000 seeds per cell, 12 increments, 3 nodes, drop and duplicate at 20%):

| Variant | No faults | Delay | Drop | Duplicate | Reorder |
|---|---|---|---|---|---|
| `absolute` | 3 / 93 | 53 / 100 | 32 / 99 | 53 / 99 | 90 / 100 |
| `delta` | 0 / 0 | 0 / 0 | 93 / 100 | 93 / 100 | 0 / 0 |
| `gcounter`, no settle | 0 / 0 | 0 / 0 | 53 / 55 | 0 / 0 | 0 / 0 |
| `gcounter`, settled | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

What this tells us:

- **Convergence alone is not enough.** With no faults, `absolute` agrees in 97% of runs, yet its total is wrong in 93%. The MVP needs a second invariant, `noLostIncrements`: the final total equals the number of completed increments.
- **`gcounter` needs the settle phase** to survive message loss. One `sync` round, where each node rebroadcasts its counts, is enough.
- **These are model results.** The real engine reproduces them in memory, and the integration suite confirms the key cells on real tabs.

The app is plain HTML and TypeScript, with an Increment button, a Sync button and a visible total. It does not import the framework.

## 3. Requirement coverage

| # | Requirement | How it is shown |
|---|---|---|
| 1–3 | Launch three pages, register nodes, establish communication | Boot phase. Three `node.registered` and three `endpoint.opened` events |
| 4 | Concurrent updates | Several increments planned at the same virtual time |
| 5–8 | Delay, drop, duplicate, reorder | One integration test per fault, asserting on trace events |
| 9 | Observe state | `state.changed` events, read from the DOM |
| 10 | Validate convergence | `converged()` and `noLostIncrements` after settling |
| 11 | Record | JSON Lines trace saved for every run, including failures |
| 12 | Replay | Same seed gives an identical hash. A changed app is reported as diverged at a specific event |

## 4. Milestones

Each one ends in something that can be run and reviewed.

**M1. Core, no browser. Done.** RNG, clock, queue, fault engine, recorder, invariants, run loop, in-memory host.
*Done when* the three variants run in memory, the table above is reproduced through the real engine, and fast-check confirms the properties in §5.

**M2. Browser runtime. Done.** Channel shim, inbox, drain, stray detection, injected bundle.
*Done when* the shim passes behaviour tests against the native `BroadcastChannel` in a real page: fan-out, no self-delivery, `close()`, `DataCloneError`, `onmessage` and `addEventListener`.

**M3. Playwright host. Done.** `NodeHost` over pages, fixture, trace files.
*Done when* one experiment runs end to end on three real tabs.

**M4. Proof. Done.** Counter example, integration suite, text report, CI.
*Done when* every item in §6 passes.

## 5. Testing

| Level | Tool | Covers |
|---|---|---|
| Core unit | Vitest | Queue order and ties, per-rule streams, verdict composition, verdict precedence |
| Core properties | fast-check, in-memory host | Same seed gives the same hash. `delay` never reorders a link. Every send ends as received, dropped or undeliverable. A settled `gcounter` always converges |
| Browser runtime | Playwright | The same cases on the native channel and on the shim, with equal results required. Strays, workers, reloads, a React page |
| Playwright host | Playwright | Verdicts for strays and broken infrastructure, trace files, replay |
| Integration | Playwright | The counter app: each fault, 50 seeds, replay, divergence |

The integration suite uses a small fixed set of seeds to keep CI stable. Wide seed searches run in memory.

## 6. Acceptance criteria

1. `gcounter` passes for 50 fixed seeds with all four faults active.
2. For recorded seeds, `absolute` fails `noLostIncrements` with no faults, and `delta` fails it under drop and under duplicate. The report names the invariant and the event where it failed.
3. One failing seed, run 20 times in fresh browser contexts, gives one trace hash.
4. Changing the app between record and replay is reported as a divergence with an event number, not as a pass.
5. A page that sends from `setTimeout` gives `inconclusive`.
6. A native message that never arrives gives `errored`, not `failed`.
7. `core` compiles and passes its tests with no DOM or Node.js types available to its source.

Criteria 4 to 6 matter as much as the first three: they show that the tool is honest when it is *not* in control.

## 7. Example report

From a real run. No faults were injected: the tabs agree with each other, but two clicks are lost.

```text
FAILED  absolute counter  seed=1
  3 nodes, 15 operations, 24 deliveries, 0 drops, 0 duplications

  noLostIncrements: expected 12, but a=10 b=10 c=10

  Leading up to it:
    #121 t=19ms   a    state.changed          10  (from #116)
    #122 t=19ms   b    message.received       a:4  (from #118)
    #123 t=19ms   b    state.changed          10  (from #122)
    #124 t=19ms   c    message.received       a:4  (from #119)
    #125 t=19ms   c    state.changed          10  (from #124)
    #127 t=19ms   a    op.invoked             sync
    #129 t=19ms   b    op.invoked             sync
    #131 t=19ms   c    op.invoked             sync

  Trace 75dc8e30192d22e6  test-results/1-absolute-counter-1.jsonl
```

## 8. Risks

| Risk | Signal | Response |
|---|---|---|
| Drain ends before a framework finishes rendering | Strays or unstable state in a React test page | Try one React page in M2, before the API settles |
| Clicks and DOM reads dominate step cost | The 50-seed suite takes minutes | Measured: clicks take about 44 ms, so 50 seeds take under a minute in total. `dispatchEvent('click')` takes about 3 ms where realistic input does not matter |
| The shim differs from native behaviour | M2 comparison tests fail | Fix the shim, or document the difference |
| The model does not suit microfrontends | Found late, after the API is public | Prototype the event-bus adapter before any npm release |
