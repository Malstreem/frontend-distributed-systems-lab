# Controlling network requests

Status: **approved**. Steps N1 and N2 of the [build order](#7-build-order) are implemented. In-memory nodes can send requests, and the code that runs in the page can control them. Playwright tests do not switch it on yet.
Read [ARCHITECTURE.md](ARCHITECTURE.md) first, mainly §6 (scheduling) and §7 (limits of determinism).

## 1. The problem

Most frontends load and save data over HTTP. On a real page, an answer arrives whenever the browser delivers it. Whatever the app does then, such as telling other tabs, is a stray, and the run ends `inconclusive`.

The network also causes bugs of its own:

- A search box shows the results of an older query, because that answer came last.
- An order is placed twice: the server got the first request, its answer was lost, and the app tried again.
- Two tabs save the same record, and the order in which the server sees them decides who wins.

**Goal:** a request and its answer become events in the coordinator's queue, next to messages and timers. The seed decides when each one arrives and which ones get lost.

## 2. Evidence

From [`evidence/fetch.mjs`](evidence/fetch.mjs), on one Windows machine with headless Chromium 158. The second row is a one-off run of the current framework.

| Question | Result | Consequence |
|---|---|---|
| Does the order of answers vary by itself? | With up to 15 ms of random server delay, the older of two searches won in 13 of 30 runs, and in 16 of 30 the next time | An ordinary test may see either |
| What does the framework make of such an app today? | An answer after 0 ms: 20 of 20 runs passed. After 5 ms: 15 of 20 were `inconclusive`, with 12 different traces. After 30 ms: all 20 were `inconclusive` | Results depend on the speed of the server |
| Can the page hold answers and release them in a chosen order? | Yes, in 30 of 30 runs | An answer can be a step |
| Does the same work for `XMLHttpRequest`? | Yes, in 30 of 30 runs, for `onload` and `onreadystatechange`. Its events must be held, and only the final state passed on. Passing on every state made the app handle an answer more than once, in all 30 runs | Older libraries can be covered too |
| Is it enough to hold an answer until its headers are there? | No. With a slow or 5 MB body the app was not done after 10 quiet tasks, in 10 of 10 runs. With the body read ahead it always was | Read the whole body before the step |
| Can every body be read ahead? | No. An event stream never ends | Streams need an exception, see §6 |
| Do servers mocked with Playwright's routes still work? | Yes, if the page itself sends the request. Sent from Node.js, it bypassed the mock | The page sends its own requests |
| Can an operation wait for the result of a request? | No, `waitFor` timed out, because the answer is a later step | The main cost of this design, see §6 |

## 3. Decisions

### Where are requests held?

| Option | Existing mocks work | Knows when the app has handled the answer | Covers |
|---|---|---|---|
| **In the page, by replacing `fetch` and `XMLHttpRequest` (chosen)** | Yes | Yes | Those two |
| In Node.js, with Playwright's routes | Requests can be held. Answers cannot, unless Node.js sends the request and bypasses the mocks | No | Everything, including images |
| Only a mock server of our own | No, they must be rewritten | Yes | Only apps with such a mock |

### What is one event?

| Option | Finds | Cost |
|---|---|---|
| **Two: the request reaches the server, and the answer reaches the app (chosen)** | Late answers, the order in which the server sees requests, and whether the server acted before the connection broke | Two steps for each request |
| One: only the answer | Late answers | An order that was placed twice cannot be told from one that never arrived |

### Which faults?

Only what a browser can really experience:

| Fault | What the app sees | What the server did |
|---|---|---|
| Late request or late answer | A slow answer | Handled it, now or later |
| Lost request | `TypeError: Failed to fetch` | Nothing |
| Lost answer | The same error | Handled it |

An app cannot tell the last two apart, and that is where the bugs are. Browsers never send a request twice by themselves, so there is no `duplicate`. Error answers such as 503 can come from a mock, and could become a fault later.

## 4. What a test looks like

```ts
const result = await fds.run({
  name: 'orders',
  // ...
  network: {
    faults: [
      { policy: delay({ minMs: 0, maxMs: 400 }) },
      { policy: drop({ probability: 0.3 }), match: { leg: 'response', url: '**/api/orders' } },
    ],
  },
});
```

- **Requests are controlled without any option.** `network` only adds faults and exceptions. Without faults, a request and its answer arrive at the virtual time they were sent, each in a step of its own.
- **`network.faults` is separate from `faults`**, so rules written for messages do not suddenly apply to requests. `match` can name a `node`, a `method`, a `url` and a `leg`, which is `request` or `response`. What it leaves out applies to all.
- **`network.uncontrolled`** lists URLs to leave alone, for example a long poll.
- **The server** can be real or mocked in `prepareContext`. The framework does not reset it between runs.

The report of such a run, shortened:

```text
  oneOrderPerClick: 1 click, 2 orders

  Leading up to it:
     #10 t=40ms   a    request.handled        a/r1 POST /api/orders 201  (from #7)
     #11 t=40ms   a    request.dropped        a/r1 POST /api/orders, response +40ms by 0:delay, 1:drop  (from #10)
     #12 t=80ms   a    request.failed         a/r1 POST /api/orders  (from #11)
     #14 t=1080ms a    timer.fired            a/t1  (from #13)
     #15 t=1080ms a    request.sent           a/r2 POST /api/orders  (from #14)
     #17 t=1120ms a    request.handled        a/r2 POST /api/orders 201  (from #16)
```

## 5. How it works

```mermaid
sequenceDiagram
  participant S as Server
  participant A as Page A
  participant C as Coordinator (Node.js)
  A->>C: actions [request a/r1]
  C->>C: queue a/r1 at 80 ms
  C->>A: send a/r1, now = 80 ms
  A->>S: the real request
  S->>A: the real answer, held
  A->>C: actions [a/r1 handled, 201]
  C->>C: queue the answer at 200 ms
  C->>A: answer a/r1, now = 200 ms
  A->>A: the app's promise resolves, wait until quiet
  A->>C: actions [send message]
```

- **`fetch` in the page** reports the request and returns a promise that stays open. Nothing leaves the page yet.
- **The send step** performs the native request, and ends once the whole body has arrived. Only one request is under way at a time, so the server sees them in the order the seed chose.
- **The answer step** gives the app the original `Response`, so `url`, `status` and `redirected` stay as they were.
- **Faults are decided in `core`**, like those of messages. A lost leg rejects the promise at the time it would have arrived, which depends on the rules before the `drop`. So put `delay` first to make errors arrive late.
- **Requests have no fixed order** among each other, unlike the messages of one channel.
- **Aborting** rejects at once, as in browsers. If the request had not been sent, the server never sees it.
- **With several apps on a page**, the call stack tells which app sent a request, as it does for events.
- **Settling** turns network faults off too, and a run does not end while a request is still open.

### Contract changes

| Where | Change |
|---|---|
| `NodeAction` | New: `request` (id, method, URL), `request-handled` (id, status) and `request-abort` (id) |
| `NodeRuntime`, `NodeHost` | New commands `send`, `answer` and `fail` |
| `Experiment` | New `network` option |
| Trace | New events `request.sent`, `request.scheduled`, `request.dropped`, `request.handled`, `request.answered`, `request.failed` and `request.aborted`. They hold the method, the URL without its query, and the status, but no bodies. Queries and bodies often contain random ids or private data |
| In-memory nodes | A `request` function and a server written in the test |
| `RuntimeConfig` | New optional `network`. Without it, a page's requests stay as they are. Step N3 always sets it |
| `PROTOCOL_VERSION` | 6 |

Experiments whose app sends no requests must give exactly the same traces as before.

## 6. Limits of this version

- **An operation cannot wait for an answer.** Clicking "Save" and then waiting for "Saved" in one operation times out, as it already does for timers. The same goes for `ready`. Let the operation click, and check the result with an invariant.
- **Streams are not controlled.** An answer of type `text/event-stream` goes straight to the app, and is reported like a worker is. Any other body that never ends makes the run `errored`, naming the URL, unless it is listed in `uncontrolled`.
- **Answers that arrive piece by piece arrive at once**, because the whole body is read first. Showing partial results is not tested.
- **Not controlled:** WebSocket, `EventSource`, `sendBeacon`, synchronous `XMLHttpRequest`, and requests by workers, iframes, images and forms.
- **`AbortSignal.timeout` follows virtual time**, but only when requests are controlled.
- **Promise callbacks run a little later than natively** between the events of one `XMLHttpRequest`: after `loadend`, not between `load` and `loadend`.
- **Restarting an `XMLHttpRequest` in its own `readystatechange`, before it is done,** gives a clean second answer here. Chromium mixes in parts of the first one.
- **Time in the server is real.** A server that uses random values or the date can make replays differ, and the comparison shows where.
- **A server keeps its state** between runs unless the test resets it, for example with a mock that `prepareContext` creates anew.

## 7. Build order

Each step is one pull request with its own tests.

| Step | Contents | Done when |
|---|---|---|
| N1. Core. **Done** | Both legs in the queue, faults, trace events, the report, all with in-memory nodes | Property tests hold with requests. Every request is answered, lost or aborted, exactly once. Old experiments give the same traces |
| N2. Browser. **Done** | `fetch` and `XMLHttpRequest` in the page | Parity tests agree with the native versions on answers, errors, aborting and order of events |
| N3. Playwright | `network` on real pages, with real and mocked servers | One seed gives the same trace in 20 of 20 runs, whatever the speed of the server |
| N4. Example | An order form that tries again after an error, in one broken and one correct version | The broken one orders twice and replays, and the correct one passes with every fault |

## 8. Decisions made

| | Question | Decision |
|---|---|---|
| 1 | Are requests always controlled? | Yes, as with timers. The price is that operations can no longer wait for loaded data. Otherwise results keep depending on the speed of the server |
| 2 | Two steps for each request, or only the answer? | Two. Lost answers are the most valuable fault here, and need both |
| 3 | Is `XMLHttpRequest` part of the first version? | Yes. Many apps use it through a library, and would otherwise stay `inconclusive` |
| 4 | Are lost and late enough as faults at first? | Yes. Error answers can come from a mock, and can follow as a fault |
