# Architecture

Status: **approved**. The MVP (milestones M1 to M4) is implemented.
Companions: [DECISIONS.md](DECISIONS.md) (choices and trade-offs, cited as D1, D2, …), [MVP.md](MVP.md) (first milestone), [TIMERS.md](TIMERS.md) (virtual timers), [MICROFRONTENDS.md](MICROFRONTENDS.md) (several apps on one page), [FETCH.md](FETCH.md) (network requests), [SHRINKING.md](SHRINKING.md) (smaller failures) and [CRASHES.md](CRASHES.md) (tabs that go away and come back).

## 1. Summary

The framework is a **discrete-event simulator whose nodes are real browser pages**.

- A coordinator in Node.js owns the seed, the virtual clock, the event queue and every fault decision.
- Pages make no scheduling or fault decisions. They hold incoming messages until told to deliver one.
- Exactly one node runs at a time. The coordinator gives it one step, waits for it to go quiet, records what it did, then picks the next step.
- Message payloads still travel between pages over the native `BroadcastChannel`. Only metadata goes through Node.js.

Reproducibility follows from this: if one place decides the order and only one node runs at a time, the order is a function of the seed. Where that breaks (network, workers), the framework **detects and reports it** instead of claiming determinism it does not have.

## 2. Evidence

Two throwaway scripts in [`evidence/`](evidence/) tested the assumptions this design depends on. Results are from one Windows machine, Playwright's headless Chromium 158 only. Firefox and WebKit are untested.

| Question | Result | Consequence |
|---|---|---|
| Does `BroadcastChannel` cross browser contexts? | No. Same-context page received the message, other-context page did not | MVP nodes must be pages in **one** context |
| Is native delivery order stable? | No. Two concurrent senders gave 22 distinct orders in 60 runs | Ordering must be controlled, not observed |
| Does native delivery reorder one sender's messages? | 0 violations in 60 runs | Per-sender reordering is a fault this transport does not normally produce (§4, item 5) |
| Does an init script replace the global before app code runs? | Yes, including in iframes | No app changes needed to intercept |
| Does it reach dedicated workers? | No. Workers see the native constructor | Workers are a blind spot that must be detected |
| What does one controlled step cost? | 0.37 ms p50, 0.56 ms p95 for a trivial handler. In the finished host: about 1.2 ms per delivery, 1 ms per state read, 44 ms per real click | A coordinator round trip per event is affordable. Clicks dominate |
| Does one seed give one trace? | 20 runs of seed 42 gave 1 distinct trace; seeds 0–9 gave 10 | The core execution model works for a simple app |

The last row covers a synchronous app with delay, drop and duplication. It does not show that arbitrary apps are deterministic.

## 3. What I would change in the proposal

| Proposal | Recommendation | Ref |
|---|---|---|
| Browser package integrates fault policies | All decisions happen in the coordinator. The browser only executes them | D1 |
| Orchestration lives in `@frontquake/playwright` | The run loop lives in `core` behind a `NodeHost` interface. Playwright implements it | D5 |
| Linear chain: playwright → browser → core | A triangle. Playwright needs `core` directly, and uses `browser` as a prebuilt script, not a library | D5 |
| Possibly a separate protocol package | Not now. Use a `@frontquake/core/protocol` subpath | D6 |
| Nodes are "pages or contexts" | Node ≠ page ≠ context. A node is a logical participant with a host | D7 |
| Seed + config is enough to replay | Also record every decision, and verify the replay by comparing traces | D4 |
| "Eventual convergence" is one invariant | It needs a fault-free settle phase first, and convergence alone misses lost updates | D8 |
| Faults: delay, drop, duplicate, reorder as separate mechanisms | One mechanism: a verdict listing zero or more deliveries | D9 |

Otherwise the proposal holds up: three packages, a browser-free core, and a graph UI deferred to its own app are all right.

## 4. Weaknesses and missing components

1. **The MVP scenario contradicts itself as written.** A simple counter that broadcasts updates *cannot* converge once messages are dropped, because nothing resends them. The app needs state-based merging, and the experiment needs a settle phase. Simulated failure rates are in [MVP.md §2](MVP.md#2-the-counter-app).
2. **Operation history is missing.** Jepsen checks a history of client operations, not just final state. "A completed operation is not silently lost" cannot be checked without recording which operations completed. The event model adds `op.invoked` and `op.completed`.
3. **There is no outcome for "the test itself was unreliable".** Pass and fail are not enough. Verdicts are `passed`, `failed`, `inconclusive` (control was lost) and `errored` (infrastructure broke). Without this split, flakiness gets reported as app bugs.
4. **"Quiet" is undefined.** A one-node-at-a-time model needs to know when a node has finished reacting. This is the hardest problem in the design (§7).
5. **Fault realism is unaddressed.** A live `BroadcastChannel` does not normally drop, duplicate or reorder one sender's messages. Injecting those tests the app's *protocol*, which matters if it may later run over WebSocket, but a user can fairly reply "that can't happen". Each transport declares its guarantees, and the report flags faults that exceed them.
6. **The MVP does not validate the microfrontend use case.** Microfrontends usually share one page and call each other synchronously through shared objects or an event bus. No message exists to intercept, and an ambient shim cannot tell which one is calling. Hence D7, and the recommendation to prototype an event-bus adapter **before** freezing the public API.
7. **Shared storage bypasses messaging.** `localStorage`, IndexedDB, cookies and Web Locks also couple tabs. Because steps run one at a time, their effects are ordered in practice, but races *inside* them are not explored. The MVP does not record them.
8. **App-level randomness is outside our control.** `Math.random` and `crypto.randomUUID` can make traces differ. Trace comparison detects this, but they are not replaced.

## 5. Packages

```mermaid
flowchart TD
  user["User test (Playwright Test)"] --> pw["@frontquake/playwright<br/>NodeHost over Playwright, fixture, artifact files"]
  pw -->|"imports"| core["@frontquake/core<br/>coordinator loop, clock, RNG, faults, trace, invariants"]
  pw -->|"loads prebuilt script"| inj["@frontquake/browser/inject<br/>self-contained IIFE"]
  inj -.->|"built from"| br["@frontquake/browser<br/>channel shim, inbox, step control"]
  br -->|"imports types and version only"| proto["@frontquake/core/protocol"]
  proto -.->|"subpath of"| core
  sim["@frontquake/core/testing<br/>in-memory NodeHost"] -.->|"subpath of"| core
```

| Package | Owns | Must not contain |
|---|---|---|
| `@frontquake/core` | Run loop, virtual clock, seeded RNG, fault engine, event model, recorder, invariants, protocol types | DOM or Node.js APIs, Playwright, file I/O |
| `@frontquake/browser` | `BroadcastChannel` replacement, held-message inbox, quiet detection, stray detection | Fault decisions, RNG, scheduling, Playwright |
| `@frontquake/playwright` | Page lifecycle, script injection, operation and observation callbacks, fixture, writing trace files | Scheduling or fault logic |

**Circular dependencies.** None as drawn. The likely routes to one are `core` importing browser types for the protocol (prevented because `core` owns the protocol) and `browser` importing test helpers from `playwright` (prevented by lint).

**Enforcement.** Every rule a tool can check is checked in CI, by the job `architecture`:

| Rule | Guard |
|---|---|
| `core` uses no DOM or Node.js APIs, `browser` no Node.js APIs | Compiler settings: `lib` and `types` |
| Each package imports only what the diagram allows. `protocol.ts` imports nothing, and examples never import the framework | ESLint, `no-restricted-imports` |
| No randomness except from the seed. No real time in `core` | ESLint |
| No dynamic imports in packages, which would avoid the import rules | ESLint |
| No new package or runtime dependency without a decision | `tests/architecture` |
| No unnoticed change to the public API, see [D13](DECISIONS.md#d13-what-the-api-promises) | `tests/architecture` |

`tests/architecture` also breaks each lint rule on purpose, so a rule that stops matching fails the build. `pnpm check:architecture` runs the lint rules and these tests. The compiler settings are checked by `pnpm typecheck`.

That only `core` contains fault and scheduling logic cannot be checked fully by a tool. Reviewers need to watch for it.

`@frontquake/core/testing` runs the same coordinator against in-memory nodes, so properties can be tested across thousands of seeds without launching a browser. It supplements the real-browser tests and does not replace them.

## 6. Scheduling across Node.js and browsers

### 6.1 One send, many deliveries

`BroadcastChannel` fans out: one `postMessage` reaches every *other open channel object* with that name, including others in the same page. So the unit of scheduling is a **delivery** (one message to one endpoint), and an endpoint is a channel object, not a page. Recipients are fixed at the moment of the send. A channel opened later does not receive it.

### 6.2 The run loop

1. Take the earliest entry from the queue, ordered by `(dueMs, sequence)`. Move the virtual clock to `dueMs`.
2. Send that one step to its node: run an operation, or deliver a held message.
3. The node runs it, waits until quiet, and replies with messages sent, channels opened or closed, errors and strays.
4. Observe the state of that node and of every other node on its page. Record events and evaluate `always` invariants.
5. For each new message and recipient, ask the fault engine for a verdict and queue the resulting deliveries.
6. Repeat until the queue is empty or the step budget runs out.

Virtual time never waits for wall-clock time. A 30-second injected delay costs nothing.

**What "concurrent" means here.** Two operations are concurrent when neither node has seen the other's message. They do not overlap physically. For nodes that interact only through messages this loses nothing, because any physical overlap is equivalent to some one-at-a-time order. It does not hold for nodes sharing memory or storage (§4, item 7).

One benefit: since no node runs between steps, the collected states form a consistent snapshot. "No two nodes own the lock at once" therefore has a precise meaning.

### 6.3 Randomness

Each consumer gets its own stream derived from the seed and a label: `workload`, or `fault/<rule index>/<from node>><to endpoint>/<message index>`. Every rule has its own stream for every message, so a policy may draw as often as it likes without shifting any other decision. Appending a fault rule leaves the workload and the other rules' streams unchanged, which matters when narrowing down a failure.

### 6.4 Delay is not reordering

`delay` keeps messages in order on each link: due time is at least that of the previous message on the link. Only `reorder` breaks this: it holds a message back and lets later ones pass. Without this split, every delay test would also be a reorder test, and failures would be hard to attribute.

## 7. The limits of determinism

| Source | Controlled? | Behaviour |
|---|---|---|
| Delivery order, faults, operation order | Yes | From the seed |
| Microtasks and promise chains inside a step | Yes | Drained before the step ends |
| Internal `MessageChannel` tasks (React's scheduler, for example) | Mostly | A step ends after 10 tasks in a row without activity. A small React app needed 4 |
| `setTimeout`, `setInterval`, `requestAnimationFrame`, `requestIdleCallback` | Yes | Fired by the coordinator, see [TIMERS.md](TIMERS.md) |
| `Date`, `performance.now` | Yes | Virtual time |
| `fetch`, `XMLHttpRequest` | Yes | Sent and answered by the coordinator, see [FETCH.md](FETCH.md) |
| WebSocket, `EventSource`, IndexedDB callbacks | No | A stray if they run between steps. During a step they cannot be told apart from it |
| `Math.random`, `randomUUID` | No | Caught by trace comparison if they affect recorded data |
| Workers, and channels in iframes | No | Reported as unmanaged |

A **stray** is anything a page does that no step caused: sending, opening or closing a channel, or throwing an error. A stray message is recorded and still delivered, but the run can no longer be `passed`: it becomes `inconclusive`, unless an invariant fails, in which case it is `failed` and marked not reliably replayable.

Strays arrive in wall-clock time, so before treating the queue as empty the coordinator waits a short real-time window (50 ms by default) for late ones. It then reads every node's state again, so a late callback that changes state without sending anything is noticed too. Activity after that window is missed.

**Consequence to accept knowingly:** apps that rely on a WebSocket or on IndexedDB will often be inconclusive.

## 8. Experiment lifecycle

```mermaid
stateDiagram-v2
  [*] --> Validating
  Validating --> Booting: config valid
  Booting --> Running: every node booted, one at a time
  Running --> Settling: workload done and queue empty
  Settling --> Checking: rounds done and queue empty, or stopped early
  Running --> Checking: always-invariant violated or step budget hit
  Checking --> Collecting: final invariants evaluated
  Validating --> Collecting: error
  Booting --> Collecting: error or timeout
  Running --> Collecting: infrastructure error
  Settling --> Collecting: infrastructure error
  Collecting --> [*]: trace saved, pages closed, verdict returned
```

- **Booting** loads pages one at a time, in declared order. Messages sent during load are captured as part of that node's boot step.
- **Running** has faults active.
- **Settling** turns faults off, delivers everything pending, and optionally runs a named operation (such as `sync`) on each node for a fixed number of rounds. This makes "eventually" testable in finite time: *once faults stop and N sync rounds finish, all nodes agree*.
- **Checking** evaluates `final` invariants. After an early stop it skips them, because the run never settled.
- **Collecting** always runs, so failed and errored runs still leave a trace.

Verdict precedence: `errored` > `failed` > `inconclusive` > `passed`. One exception: if only cleanup fails, a `failed` run stays `failed`, so a page that will not close cannot hide a bug. Hitting the step budget is `inconclusive`: it may be a message storm or simply a small budget.

## 9. Communication

### 9.1 Two paths

```mermaid
sequenceDiagram
  participant C as Coordinator (Node.js)
  participant A as Page A
  participant B as Page B
  C->>A: invoke(increment)
  A->>A: app calls postMessage(payload)
  A-->>B: native BroadcastChannel: envelope {msgId, payload}
  B->>B: hold in inbox, app not notified
  A->>C: step result {sends: [msgId, preview]}
  C->>C: fault verdict for link A to B: deliver at +30 ms
  Note over C: virtual clock advances, no real waiting
  C->>B: deliver(msgId, endpoint)
  B->>B: wait for native arrival if needed, dispatch to app, drain
  B->>C: step result {actions in order, strays marked}
```

- **Payload path:** page to page over the native channel, held at the receiver. Structured-clone data such as `Map` and `ArrayBuffer` survives, and `DataCloneError` is thrown synchronously as usual.
- **Control path:** coordinator to page through `page.evaluate`; the step result is its return value. Page to coordinator, outside a step, is not needed: a page keeps what it did in order, and every reply includes what happened since the last one, with strays marked.

The shim posts on a prefixed channel name (`frontquake:<runId>:<name>`), so uninstrumented code never sees an envelope. It also listens on the original name, to report traffic from unmanaged senders.

### 9.2 Messages

| Command | Direction | Reply |
|---|---|---|
| `beginStep` / `endStep` | coordinator → page | `endStep` drains, then returns `NodeEffects` |
| `deliver` | coordinator → page | Dispatches one held message, drains, returns `NodeEffects` |
| `fire` | coordinator → page | Runs one waiting timer, drains, returns `NodeEffects` |
| `leave` | coordinator → page | Tells the app that its page closes, drains, returns `NodeEffects` |
| `discard` | coordinator → page | Frees held messages that were dropped |
| `takeActions` | coordinator → page, once nothing is left to run | Returns what happened since the last reply |

Operations run *between* `beginStep` and `endStep`, so an operation can be an ordinary Playwright action such as a click. The app needs no test hooks.

Rules:

- Each step has a number. A page rejects a second `beginStep` while one is open. Step 0 is open from installation, so what a page does while loading belongs to its boot.
- A step does not end until the browser has connected every channel opened in it, so a message sent in the next step cannot miss it.
- `deliver` waits for the native message to arrive, with a wall-clock timeout. A timeout is `errored`, never `failed`: a slow machine must not look like an app bug.
- A protocol version mismatch fails at boot.
- Deliveries queued for a channel that has closed are recorded as `message.undeliverable`.
- Tabs close, crash, reload and open through built-in operations, see [CRASHES.md](CRASHES.md). A page that closes, reloads or navigates by itself gives `errored`.

## 10. Contracts

The source is the reference, so it is not repeated here:

| File | Contents |
|---|---|
| [`protocol.ts`](../../packages/core/src/protocol.ts) | What nodes report: ids, sends, endpoints, `NodeEffects`, operation outcomes |
| [`types.ts`](../../packages/core/src/types.ts) | `Experiment`, `FaultPolicy`, `NodeHost`, `Invariant`, `RunResult`, `Trace` |

Building M1 changed the contracts first proposed here:

- **`NodeHost.quiet()`** is new. Core has no timers, so the host does the real-time wait for late strays (§7).
- **Strays** are actions marked `stray` in the same ordered list as the rest. A separate channel could deliver them out of order.
- **`error`** and **`unmanaged`** are actions too, so they are recorded where they happened.
- **`NodeHost.environment`** is new. It supplies the versions in the trace header.
- **`allowStrays`** on `Experiment` lets a run pass despite strays. The default stays strict (D10).
- **`node.error`** is a new event. An uncaught application error does not affect the verdict unless the experiment uses the `noUncaughtErrors()` invariant.
- **The trace hash** is a 64-bit fingerprint, not a cryptographic hash. `compareTraces` compares events exactly.
- **Times and delays** are whole milliseconds.

Notes:

- **A delayed message** is `message.scheduled` with a non-zero delay and the names of the rules responsible, so there is no separate `delayed` event.
- **Causality** needs no vector clocks. One coordinator totally orders events, and `cause` links plus per-node order give happens-before.
- **IDs are deterministic**: per-node counters, never UUIDs.
- **The trace file** is JSON Lines, header first. Everything that shows a run is made from it: the text report and the HTML report in `core`, and any later tool.

### Developer-facing API

```ts
import { converged, delay, drop, test } from '@frontquake/playwright';

test('counter converges after message loss', async ({ frontquake }) => {
  await frontquake.check({
    name: 'gcounter-drop',
    seed: 42,
    url: (tab) => `/?variant=gcounter&tab=${tab}`,
    nodes: ['a', 'b', 'c'],
    operations: {
      increment: (page) => page.getByRole('button', { name: 'Increment' }).click(),
      sync: (page) => page.getByRole('button', { name: 'Sync' }).click(),
    },
    observe: async (page) => Number(await page.getByTestId('total').textContent()),
    workload: (rng, nodes) =>
      nodes.map((node) => ({ atMs: rng.int(0, 20), node, op: 'increment' })),
    faults: [
      { policy: delay({ minMs: 0, maxMs: 50 }) },
      { policy: drop({ probability: 0.2 }), match: { to: 'b' } },
    ],
    settle: { op: 'sync', rounds: 1 },
    invariants: [converged()],
  });
});
```

## 11. Replay

- **Seed replay (MVP).** Run the same experiment with the recorded seed, then compare traces. The result is *identical* or *diverged at event N*, showing both events.
- **Partial replay.** Run with the same seed, but only with listed operations and faults. This is how a failure is shrunk, see [SHRINKING.md](SHRINKING.md).
- **Decision replay (later, if needed).** Feed recorded verdicts back instead of drawing from the RNG. It survives RNG and policy changes. The trace already records what this needs.

A trace is not self-contained: `workload`, `operations` and `invariants` are code. Replay needs the same test source. The expanded plan and fault parameters are part of the first event, so a changed configuration shows up as a divergence at event 0.

The app must also be repeatable. Anything random that reaches a message or the observed state, such as a tab id from `crypto.randomUUID()`, makes replays diverge. The example apps take their tab id from the URL for this reason.

## 12. Repository structure

```text
frontquake/
├── packages/
│   ├── core/          # subpaths: . , ./protocol , ./testing
│   ├── browser/       # subpaths: . , ./inject (prebuilt IIFE)
│   └── playwright/
├── examples/
│   ├── federated-shop/
│   ├── multi-tab-counter/
│   ├── order-form/
│   └── shared-draft/
├── tests/
│   ├── architecture/
│   ├── docs/
│   ├── install/       # uses the packed packages outside the repository
│   └── integration/
├── docs/architecture/
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

Compared with the proposal: `docs/concepts`, `docs/guides` and `docs/api` wait until there is behaviour to document.

## 13. Build order

| Now (MVP) | Next, in this order | Later |
|---|---|---|
| Core loop, clock, RNG, faults, trace, invariants | 1. Virtual timers (done) | Workers, SharedWorkers |
| In-memory host | 2. Microfrontends on one page (done), then freeze the API (done) | WebSocket, `localStorage` adapters |
| `BroadcastChannel` shim | 3. Network requests (done), then shrinking (done) | Comparing two runs, CLI, React helpers |
| Playwright host and fixture | 4. Node crash, restart, partition (done) | Other ways to join microfrontends, such as Vite federation |

## 14. Unresolved questions

**Need a decision before anything is published**

- **Q2. Package scope.** Settled: the packages are named `@frontquake/*`, and the scope is registered on npm. They stay `private` until the first release.

**Still open after the MVP**

- **Q4.** Are 10 quiet tasks enough for large apps? A small React page needed 4, and a small Vue page works.
- **Q5.** Do Firefox and WebKit behave the same? The MVP commits to Chromium only.

**To settle with the next features**

- **Q9.** Should the framework seed `Math.random` and `randomUUID`? Convenient, but it changes app behaviour under test.
