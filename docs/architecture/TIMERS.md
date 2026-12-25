# Virtual timers

Status: **approved**. Steps T1 to T3 of the [build order](#7-build-order) are implemented, so timers are controlled in memory and on real pages. An example app is still missing.
Read [ARCHITECTURE.md](ARCHITECTURE.md) first, mainly §6 (scheduling) and §7 (limits of determinism).

## 1. The problem

Apps use timers to debounce, poll, retry and animate. If a timer fires whenever the browser likes, anything it sends is a stray and the run ends `inconclusive`. Those apps could not be tested.

**Goal:** a timer becomes one more event in the coordinator's queue, next to operations and deliveries. The same seed then gives the same run, and a 30-second retry costs no waiting.

## 2. Evidence

From [`evidence/timers.mjs`](evidence/timers.mjs), on one Windows machine with headless Chromium 158.

| Question | Result | Consequence |
|---|---|---|
| Is Playwright's clock separate for each page? | No. Installed through one page, it also controlled the other page in the context | Our earlier objection (Q7) was wrong |
| Does Playwright's clock fire timers of two pages in due order? | In 18 of 60 runs. Four different orders appeared | It cannot give one trace per seed |
| Do Playwright actions work while timers and clock stand still? | Click, fill, `waitFor` and screenshot do. `waitForFunction` times out if its condition is not true at once | Operations keep working. Document the exception |
| What does firing one timer cost? | About 0.4 ms for the bare command | Affordable, like a delivery |
| Can `Date.now` stay real? | No. A debounce that checks the clock, as lodash's does, re-armed itself 1,000 times without ever running | The clock must be virtual too |
| Does React work with a frozen clock? | A small app rendered and updated, with no timers left waiting | No special case needed so far |
| Does Vue? (tested while building T3) | No. It ignores an event if its handler was added in the same millisecond, so a click right after mounting was lost | The clock moves at least 1 ms from step to step (§4) |
| What does replacing the window's timers miss? | `AbortSignal.timeout`, `scheduler.postTask` with a delay, animation events, timers in workers | These stay uncontrolled (§6) |

## 3. Decision: our own timers

| Option | One order per seed | Knows which timer caused what | Maintained by |
|---|---|---|---|
| **Own replacement (chosen)** | Yes | Yes | Us |
| Playwright's `clock.runFor(n)` | No, pages run at the same time | No | Playwright |
| Playwright's clock, 1 ms at a time | Not within the same millisecond | No | Playwright |

Playwright's clock moves time forward. We need to fire *one* timer in *one* page and see what it did, and its API offers no such command.

**Trade-off accepted:** we own the browser details, such as nested timers and clearing. The native parity tests grow to cover them.

## 4. How it works

```mermaid
sequenceDiagram
  participant C as Coordinator (Node.js)
  participant A as Page A
  C->>A: step: click, now = 20 ms
  A->>A: app calls setTimeout(save, 300)
  A->>C: actions [set timer a/t1, 300 ms]
  C->>C: queue a/t1 at 320 ms
  Note over C: other operations and deliveries due earlier run first
  C->>A: fire a/t1, now = 320 ms
  A->>A: run save(), wait until quiet
  A->>C: actions [send message]
```

- **The page** keeps the callbacks and reports timers being set and cleared. It never fires one by itself.
- **The coordinator** computes when each timer is due, and fires it as a complete step. This keeps every decision in `core` (D1).
- **The clock** in the page is set at the start of each step, and stands still until the next one. If virtual time has not moved since the page's last step, its clock still shows 1 ms more, because apps rely on time passing. It is exact again as soon as virtual time catches up. This affects only what the page shows, never when a timer is due.

### What the page replaces

| API | Behaviour |
|---|---|
| `setTimeout`, `clearTimeout` | Due after the given delay. After 5 nested timers the minimum is 4 ms, as in browsers, so a zero-delay loop cannot stop time |
| `setInterval`, `clearInterval` | Set again just before each run, as Chromium does. The specification says after |
| `requestAnimationFrame` and its cancel function | Due at the next multiple of 16 ms. All callbacks of one frame get the same time |
| `requestIdleCallback` and its cancel function | Due after 1 ms |
| `Date`, `Date.now`, `performance.now`, `performance.timeOrigin` | Virtual time. `Date` starts at a fixed moment |

### Contract changes

| Where | Change |
|---|---|
| `NodeAction` | New: `timer-set` (id, delay) and `timer-clear` (id) |
| `NodeRuntime` | New command `fire`. `beginStep` and `deliver` also receive the current virtual time |
| `RuntimeConfig` | New `startDateMs` |
| `PageHostOptions` | New `startDate` |
| `NodeHost` | New `fire`. `invoke` and `deliver` also receive the current virtual time |
| `Experiment` | New `timers` option, see §5 |
| `RunResult` | New `waitingTimers`: those that had not fired when the run ended |
| Trace | New events `timer.set`, `timer.cleared`, `timer.fired`, linked by `cause` |
| `PROTOCOL_VERSION` | 2 |

Three details are easy to get wrong:

- **A cleared timer leaves the queue without moving the clock.** Otherwise every keystroke in a debounced field would push virtual time forward.
- **Timer ids are never reused.** Each run of an interval is a timer of its own, so an old one cannot be mistaken for the next.
- **A timer set outside a step is a stray**, like any other uncontrolled action. An app that starts a timer from a `fetch` callback stays `inconclusive`.

## 5. When does a run end?

This is the hardest part. Without timers, a phase ends when the queue is empty. With one `setInterval`, it never is.

A retry loop and a debounce look the same from outside, so the framework cannot guess which timers matter. The experiment sets a limit in virtual time:

```ts
timers: { runForMs: 5_000, settleForMs: 5_000 } // the defaults
```

1. **Running** ends when the queue is empty, or at the first timer due more than `runForMs` after the last planned operation. Faults are active until then.
2. **Settling** turns faults off and runs the `settle` rounds as today, if there are any. Timers then get another `settleForMs`, so an app's own retry or sync can repair the state. It does not end while a message is still undelivered.
3. **Timers still waiting at the end** are listed in the report. They do not change the verdict, because a polling app always has one.

In a simulation of this rule, all 800 runs ended with no message left undelivered. They covered a debounce, two polling apps and an animation loop. The longest took about 2,500 steps, against a budget of 10,000.

**Risk to know about:** a retry after 30 seconds never fires with the defaults. The run can pass without testing it, which is why the report lists waiting timers.

An experiment whose app sets no timers must behave exactly as before.

## 6. Limits of this version

- **Not controlled:** `AbortSignal.timeout`, `scheduler.postTask` with a delay, CSS and Web Animations events, and timers in workers and iframes. What they do between steps is reported as a stray, as today.
- **Still showing real time:** `Temporal.Now`, `Intl.DateTimeFormat` without a date, `event.timeStamp`, and the times in performance entries.
- **Everything in one step happens at the same moment.** Vue needed the rule in §4 to work across steps. Within one step, a handler added and used at once could still be ignored.
- **`fetch` is still uncontrolled.** Apps that poll a server need network control as well, which is a separate feature.
- **Timers fire exactly on time.** Real ones run late, and browsers slow them down a lot in hidden tabs. Late timers would make a good fault, once this works.
- **An operation cannot wait for a timer.** Time stands still during a step, so an operation should act and not wait for a delayed result. The same goes for `ready`.
- **Code that loops until the clock moves will hang.** The step times out and the run is `errored`.
- **A fixed date can upset servers**, for example when they check a token's expiry. The start date is configurable for that reason.

## 7. Build order

Each step is one pull request with its own tests.

| Step | Contents | Done when |
|---|---|---|
| T1. Core. **Done** | Queue entries, clock, end-of-run rule, trace events, waiting timers in the report, timers for in-memory nodes | Property tests hold with timers. Every message is still accounted for, and time never goes backwards |
| T2. Browser. **Done** | Timers and clock in the page | Parity tests agree with native timers on order, arguments, clearing and nesting |
| T3. Playwright. **Done** | `fire`, the start date, and virtual time switched on for every page. The old marking of timer callbacks as strays is gone | A debounced app on real tabs gives the same trace in 20 of 20 runs. Measured with three tabs, polling, an animation loop and faults |
| T4. Example | A shared draft that saves after a pause, in one broken and one correct version | The broken one fails and replays, and the correct one passes |

The trace hash pinned in `tests/integration/counter.spec.ts` must not change in any step.

## 8. Decisions made

| | Question | Decision |
|---|---|---|
| 1 | Are timers always virtual, or can an experiment switch that off? | Always. A switch means two behaviours to maintain, and nobody depends on the old one yet |
| 2 | Is 5 seconds of virtual time a good default for both limits? | Yes. It covers common debounces and short polls, and costs little real time |
| 3 | Which date do pages see? | 1 January 2025, the same in every run, configurable. The real date would break replay |
