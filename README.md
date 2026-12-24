# Frontend Distributed Systems Lab

A testing framework for frontend apps that run in more than one place at once, such as several browser tabs that keep each other in sync. It lets a test decide when each message between tabs arrives, lose or delay some of them on purpose, check that the app still behaves, and replay any failure from a seed.

> **Status: early development.** The first milestone works on real Chromium tabs, but **the code is still being added here**, one pull request at a time. Until that is finished, the design documents describe more than this repository contains.

## The problem

Open the same app in three tabs and you have a small distributed system: separate programs, each with its own state, exchanging messages. It can fail like one too:

- Two tabs update the same value at the same moment, and one update disappears.
- A message arrives late and overwrites newer state.
- A message is lost or handled twice, and the tabs disagree from then on.

These bugs depend on timing, so they are hard to test. An ordinary end-to-end test sees whichever order the browser happens to produce, and usually passes. When it does fail, running it again rarely shows the same failure.

## The idea

One coordinator controls the experiment. It decides which tab acts next, when each message is delivered, and which messages go wrong. All of those decisions come from a single seed.

1. **Describe** the nodes (tabs), the operations they perform, and the rules that must hold.
2. **Inject faults**: delay, drop, duplicate or reorder messages.
3. **Check** the rules, called invariants, such as "all tabs end up with the same state".
4. **Replay** a failure with the same seed, and compare the two traces event by event.

Time is virtual, so a 30-second injected delay costs no real waiting.

Nodes are real Chromium pages talking over the native `BroadcastChannel`, driven by Playwright. The app under test does not import the framework.

## What you get

- **Real pages.** Playwright opens one page per tab and performs real clicks. Messages travel over the browser's own `BroadcastChannel`.
- **Faults**: `delay`, `drop`, `duplicate` and `reorder`, for all messages or only some.
- **Invariants**: `converged()` and `noUncaughtErrors()`, or your own.
- **Traces and replay.** Every run is recorded, and a replay shows the first event that differs.
- **In-memory nodes**, for trying thousands of seeds without a browser.

## An example of what it finds

A counter app broadcasts its new total to the other tabs after each click, which looks reasonable. Three tabs are clicked at about the same time, and the framework reports:

```text
FAILED  counter  seed=42
  3 nodes, 6 operations, 6 deliveries, 0 drops, 0 duplications

  noLostClicks: 3 clicks, but the tabs show a=1 b=1 c=1

  Leading up to it:
     #31 t=44ms   c    message.received       a:1  (from #15)
     #32 t=58ms   b    message.received       c:1  (from #28)
     #33 t=64ms   a    message.received       b:1  (from #20)
     #34 t=65ms   c    message.received       b:1  (from #21)
     #35 t=67ms   a    message.received       c:1  (from #27)
     #37 t=67ms   a    op.invoked             sync
     #39 t=67ms   b    op.invoked             sync
     #41 t=67ms   c    op.invoked             sync

  Trace 93bee7fb85421fed
```

Each tab counted to 1 and told the others "the total is 1", so two clicks were lost. No message was dropped, and the tabs even agree with each other. Checking only that they agree would have missed it.

## Reading the verdict

| Verdict | Meaning |
|---|---|
| `passed` | Every invariant held, and the framework stayed in control |
| `failed` | An invariant was violated |
| `inconclusive` | The framework lost control or ran out of steps, so the result cannot be trusted |
| `errored` | The test infrastructure broke. This says nothing about the app |

A testing tool that passes by accident is worse than one that admits it does not know, so `inconclusive` is never reported as a pass.

## Limits to know about

The browser version covers Chromium, pages in one browser context, and `BroadcastChannel` only. It does not control:

- **Timers and network callbacks.** Messages sent from timers are detected and make a run `inconclusive` by default. So are messages sent from `fetch` callbacks, except when one happens to run during a step. Virtual timers are next on the roadmap.
- **Workers, iframes and shared storage.** Workers, and channels in iframes, are reported but not controlled. Races inside `localStorage` or IndexedDB are not explored.
- **Reloads.** A page that navigates or reloads during a run ends it as `errored`.
- **App-level randomness.** `Math.random` and `Date.now` are not replaced, but trace comparison shows when they change a run.

## Roadmap

The first milestone, described in the [MVP document](docs/architecture/MVP.md), is done. Next, in this order:

1. **Publishing the code** in this repository.
2. **Virtual timers**, so apps that debounce or poll can be tested.
3. **Microfrontends** that share one page.
4. **Shrinking** a failure to its smallest set of faults.

See the [build order](docs/architecture/ARCHITECTURE.md#13-build-order) for what follows.

## Further reading

- [Architecture](docs/architecture/ARCHITECTURE.md): how it works, contracts, open questions
- [Decisions](docs/architecture/DECISIONS.md): choices, alternatives and trade-offs
- [MVP](docs/architecture/MVP.md): the first milestone and its acceptance criteria

## Licence

Copyright 2026 Arman

Licensed under the [Apache License 2.0](LICENSE). You may use, change and share this work, including in commercial products, as long as you keep the licence and copyright notices and say which files you changed.
