# Tabs that close, crash and come back

Status: **implemented**, both for in-memory nodes and for real pages.
Read [ARCHITECTURE.md](ARCHITECTURE.md) first, mainly §6 (scheduling) and §9 (browser protocol).

## 1. The problem

People close tabs, reload them and lose them to crashes, often while something is still being saved or sent. Today every tab stays open for the whole run, and a page that reloads ends it as `errored`. So these bugs cannot be found:

- A text is saved after a pause. The tab closes during the pause, and the last line is gone.
- An order was sent, and the tab crashed before the answer came. After the restart, the app sends it again.
- One tab does the work for all others. It crashes, and no other tab takes over.

**Goal:** a tab can close, crash, reload and open at a moment that the seed decides. The same seed gives the same run, and shrinking and replay work as they do now.

## 2. Evidence

### Real tabs

From [`evidence/crashes.mjs`](evidence/crashes.mjs), on one Windows machine with headless Chromium 158. Each count is out of 20.

| Question | Result | Consequence |
|---|---|---|
| Does a message arrive if its tab goes away right after sending it? | Yes, 20 of 20 for closing, reloading and crashing | Messages that are under way stay under way |
| Is a value kept that was written to `localStorage` or IndexedDB just before? | Yes, 20 of 20 for each way | Storage needs no help from us |
| Which events does the app get? | Closing and reloading: `pagehide`, then `visibilitychange`. Never `unload`. Crashing: none | Closing and crashing are different operations |
| Does Playwright's `page.close()` count as a crash? | No, the app still gets `pagehide` | A crash has to keep these events away from the app |
| Can we do that, and send the event ourselves instead? | Yes. With a listener of our own that comes first, the app saw no native event, and exactly the one we sent | What an app does on `pagehide` can be a controlled step |
| Do requests sent on `pagehide` reach the server? | Yes, for `fetch`, `fetch` with `keepalive`, and `sendBeacon`. None after a crash | See §4 |
| What happens to `sessionStorage`? | A reload keeps it, a new tab starts empty | Reloading is more than closing and opening |
| What does closing and opening a page cost? | 34 ms for an empty page | Affordable, a run has only a few |

Two more checks used the current SDK, with two tabs and 20 runs each, in a temporary test that is not kept. An app that keeps its data in `localStorage` passed 20 of 20. One that sends a message after reading or writing IndexedDB was `inconclusive` in 20 of 20, because we do not control when the database answers.

### The idea, in memory

From [`evidence/restarts.mjs`](evidence/restarts.mjs). We first added the operations around the in-memory host, without changing the engine. With the built-in ones, the figures are the same. Three tabs, one of which goes away at a random moment. The table shows failed runs out of 100 seeds.

| App | All tabs stay | Close | Reload | Crash |
|---|---|---|---|---|
| Note, saved after a pause | 0 | 40 | 40 | 40 |
| Note, saved after a pause and on `pagehide` | 0 | 0 | 0 | 40 |
| Note, saved at once | 0 | 0 | 0 | 0 |
| Orders, forgotten after a restart | 0 | 25 | 25 | 25 |
| Orders, sent again after a restart | 0 | 15 | 15 | 15 |
| Orders, sent again with a key | 0 | 0 | 0 | 0 |
| Leader that says goodbye on `pagehide` | 0 | 0 | 0 | 24 |
| Leader whose silence is noticed | 0 | 0 | 0 | 0 |

- **No run failed while all tabs stayed open.** Messages and requests were only delayed here, never lost.
- **Closing and crashing find different bugs**, as the second and seventh rows show.
- **All 3,200 runs were identical when repeated.**
- **Shrinking works unchanged.** 106 failures shrank to 2.5 operations and 0.5 faults on average, and each still contained the tab going away.
- **A random moment often misses.** With one order and one crash, both at any time within 10 seconds, 3 of 100 seeds failed. With the crash at most 500 ms after the order, 36 did.

## 3. Decision: four built-in operations

`close`, `crash`, `reload` and `open` become operations of the workload, as `load` already is for microfrontends.

| Option | Seed decides the moment | Shrinking and replay | New concepts |
|---|---|---|---|
| **Operations in the workload (chosen)** | Yes | Work as they are | None |
| A fault rule, such as "crash with 1%" | Yes | Needs new kinds of decisions and names | Rules that act on tabs instead of messages |
| The test calls `page.close()` itself | No | No | None |

[D9](DECISIONS.md#d9-one-verdict-type-covers-all-message-faults) already warned against forcing crashes into the type for message faults.

```ts
workload: (rng) => {
  const orderMs = rng.int(0, 5000);
  const crashMs = orderMs + rng.int(0, 500); // aim at the moment that matters
  return [
    { atMs: orderMs, node: 'ann', op: 'order', args: 'tea' },
    { atMs: crashMs, node: 'ann', op: 'crash' },
    { atMs: crashMs + 1000, node: 'ann', op: 'open' },
  ];
},
```

The report needs no new format. This one is from the simulation, for orders that are sent again:

```text
FAILED  form  seed=3
  3 nodes, 3 operations, 0 deliveries, 0 drops, 0 duplications, 2 requests (0 lost)

  Shrunk in 22 runs: operations 8 → 3, faults 15 → 1.
  Operations: 851ms b order "b1", 1224ms b crash, 1460ms b open
  Faults:     network/0:delay/b/response/0

  everyOrderOnce: b1 was ordered 2 times
```

## 4. How it works

| Operation | The app gets `pagehide` | `sessionStorage` | Afterwards |
|---|---|---|---|
| `close` | Yes | Lost | Closed |
| `crash` | No | Lost | Closed |
| `reload` | Yes | Kept | Open, freshly loaded |
| `open` | | Empty | Open, freshly loaded |

```mermaid
sequenceDiagram
  participant C as Coordinator (Node.js)
  participant A as Page A
  C->>A: close, now = 320 ms
  A->>A: app runs its pagehide listeners, wait until quiet
  A->>C: actions [send message]
  C->>A: close the page, native events kept from the app
  C->>C: remove its channels, timers and requests
  Note over C: its message is still on its way to the others
  C->>A: open, now = 1,320 ms: new page, same storage
  A->>C: actions of loading
```

What becomes of the things a tab leaves behind:

| | When its tab goes away |
|---|---|
| Messages it has sent | Still arrive, with the delays and faults already decided |
| Messages on their way to it | `message.undeliverable`. The reopened tab does not get them, as in browsers |
| Timers | Gone |
| A request that has not reached the server | Never reaches it |
| A request that has | The server keeps what it did, and nobody hears the answer |
| `sendBeacon` and `fetch` with `keepalive`, sent on `pagehide` | Reach the server before the step ends, without faults |
| Other requests sent on `pagehide` | Never reach the server. They did in our probe, but browsers do not promise it |
| `localStorage`, IndexedDB, cookies | Kept |

Rules:

- **A closed tab is missing from `states`.** So `converged()` compares only the open ones, and an invariant cannot mistake a closed tab for an empty one. We made that mistake in the simulation: shrinking removed the `open`, and the check complained about a tab that was merely closed.
- **An operation on a closed tab fails**, as it does for an app that has not loaded. It does not end the run. The same goes for `open` on an open tab, so shrinking can remove one half of a pair.
- **Invariants should count only operations that succeeded.** Shrinking can remove a `crash` and keep the `open`, so the tab starts closed and a click in it fails. In our own example, a check that ignored this made shrinking stop at that click instead of the bug.
- **A reload loads the address the app is at**, which it may have changed itself. `open` starts at the address of the experiment again.
- **A tab can start closed.** If the first of these four operations for a node is `open`, the node waits for it. That also tests tabs that join late.
- **Settling skips closed tabs.** The framework does not reopen them, because that would hide a bug. The workload can.
- **Ids are never reused.** After the first restart, a channel is called `a/2.ep1` instead of `a/ep1`. The first life of a tab keeps today's ids, so old traces stay the same.
- **The clock goes on.** A reopened page starts at the current virtual time.

### Cutting a tab off

This needs no new engine feature. Two `drop` rules with a time window cut a tab off from the others, one for each direction. In the simulation that broke the leader that only speaks at the start, and not the one whose silence is noticed. A small helper saves the repetition:

```ts
faults: [...isolate('ann', { fromMs: 1000, untilMs: 3000 })],
```

For the server, a `drop` rule under `network` with a window does the same today.

### Contract changes

| Where | Change |
|---|---|
| Workload | New built-in operations `close`, `crash`, `reload`, `open`. An experiment that defines one of these names itself is refused |
| `NodeHost` | New `leave(node, how, nowMs)`, which is one step. `start` also receives the virtual time, and which life of the tab this is |
| `NodeRuntime` | New command `leave` for the closing step |
| `RuntimeConfig` | New `startMs`, the virtual time at the start, and `life` of the tab |
| `RunHistory` | `states` lacks closed tabs |
| Trace | New events `node.closed`, with the way it happened, and `node.opened` |
| `core` | New helper `isolate(node, window)` |
| `PROTOCOL_VERSION` | 7 |

## 5. Limits of this version

- **Crashes happen between steps, not inside one.** A step is a click, a message, a timer or an answer, together with everything it causes at once. So a crash between two writes of the same handler is not tested.
- **IndexedDB** stays uncontrolled. Apps that act on its answers are mostly `inconclusive`, as they are today. This matters more here, because many apps restore their state from it.
- **Web Locks** are not controlled. When a tab goes away, the browser hands its lock to a waiting tab whenever it likes. What that tab does then is a stray.
- **Only the test closes tabs.** An app that calls `location.reload()`, or follows a link to another page, still ends the run as `errored`.
- **Not for several apps on one page.** All of them would go away together. An experiment with `apps` refuses these operations for now.
- **`beforeunload` is not sent**, since it can open a dialog. Neither is `unload`, which Chromium did not run either.
- **A crash is a page that closes without telling the app.** The renderer process does not really crash. For the other tabs we saw no difference.
- **A crashed tab comes back as a new one**, with empty `sessionStorage`. Browsers that restore a tab may keep it.
- **A `keepalive` request sent before the closing step** ends with its tab, like any other request that has not reached the server. Browsers would still deliver it.
- **`navigator.onLine`** and its events do not change when a tab is cut off.

## 6. Build order

Each step is one pull request with its own tests.

| Step | Contents | Done when |
|---|---|---|
| C1. Core. **Done** | The four operations, `leave`, closed tabs in `states`, trace events, `isolate`, in-memory nodes | For many seeds: runs repeat, every message is accounted for, no timer or answer reaches a closed tab, and failures shrink. Old experiments give the same traces |
| C2. Browser. **Done** | The closing step, native events kept away, beacons, ids and clock of a later life | Parity tests agree with real tabs on the events and on what arrives |
| C3. Playwright. **Done** | Closing, crashing, reloading and opening real pages | An app on three tabs that go away and come back gives the same trace in 20 of 20 runs |
| C4. Example. **Done** | The order form remembers unfinished orders: one version sends them twice after a crash, one does not. README | The broken one fails, shrinks and replays, and the correct one passes |

The trace hash pinned in `tests/integration/counter.spec.ts` must not change in any step.

## 7. Decisions made

| | Question | Decision |
|---|---|---|
| 1 | Operations in the workload, or a fault rule? | Operations. The test can aim them, and shrinking and replay work unchanged |
| 2 | Are four operations too many? | No. Closing and crashing find different bugs, and only a reload keeps `sessionStorage` |
| 3 | Should closed tabs be reopened before the final check? | No. A test that wants it adds an `open` |
| 4 | Is a closed tab missing from `states`, or `null`? | Missing. `null` already means an app that has not loaded, and it broke our own check |
| 5 | Is a helper enough for cutting a tab off? | Yes. The existing rules can do it |
