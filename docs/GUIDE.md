# Guide

How to describe an experiment, read its result, and test different kinds of apps. The [README](../README.md) has a first example.

**The basics**

- [Words used here](#words-used-here)
- [Describing an experiment](#describing-an-experiment)
- [Reading the verdict](#reading-the-verdict)
- [Reading a report](#reading-a-report)
- [Replaying a run](#replaying-a-run)
- [Shrinking a failure](#shrinking-a-failure)

**Kinds of apps**

- [Apps with timers](#apps-with-timers)
- [Apps that talk to a server](#apps-that-talk-to-a-server)
- [Several apps on one page](#several-apps-on-one-page)
- [Tabs that close, crash and come back](#tabs-that-close-crash-and-come-back)

**Good to know**

- [Testing without a browser](#testing-without-a-browser)
- [Limits](#limits-to-know-about)

## Words used here

| Word | Meaning |
|---|---|
| Node | One participant: a browser tab, or one of several apps on a page |
| Operation | Something a user does, such as a click |
| Workload | The list of operations: which one, on which node, and when |
| Fault | Something that goes wrong on purpose, such as a late or lost message |
| Invariant | A rule that must hold, such as "all tabs show the same total" |
| Seed | A number that all random decisions come from. The same seed gives the same run |
| Virtual time | The experiment's own clock. Waiting 30 seconds on it takes no real time |
| Trace | The recording of everything that happened in a run |

## Describing an experiment

| Option | What it does |
|---|---|
| `name`, `seed` | Identify the run. The same seed makes the same decisions |
| `url` | Page to open for each node, as text or a function of the node's name |
| `nodes` | Names of the tabs, or of the apps on one page |
| `apps`, `events` | Only for [several apps on one page](#several-apps-on-one-page) |
| `operations` | What can be done on a page, by name, using the normal Playwright API. `close`, `crash`, `reload` and `open` are [built in](#tabs-that-close-crash-and-come-back) |
| `observe` | Reads the state of a page that invariants will see. Must return plain JSON |
| `observeServer` | Reads what the server knows, for rules that [compare it with the tabs](#apps-that-talk-to-a-server) |
| `workload` | Lists which operation runs on which node, and when. `atMs` is virtual time |
| `faults` | Rules applied to each message, in order. `match` limits a rule to a sender (`from`), receiver (`to`) or `channel`, and `window` to a period of virtual time |
| `network` | Faults for [requests to a server](#apps-that-talk-to-a-server), and URLs to leave alone |
| `settle` | Once the workload is done, faults stop and this operation runs on every node, `rounds` times. It gives the app a fair chance to recover before `final` invariants are checked |
| `timers` | How long timers keep firing: `runForMs` after the last operation (default 5,000) and `settleForMs` after settling (default 5,000), in virtual time |
| `startDate` | What the pages' clock shows at the start. Default 1 January 2025, so that replays match |
| `invariants` | Rules that must hold: `always` after every step, or `final` at the end |
| `allowStrays` | Accept activity the framework could not control. Off by default |

Only `name`, `seed`, `url`, `nodes`, `operations`, `observe`, `workload` and `invariants` are required. Less common options are documented in [types.ts](../packages/core/src/types.ts) (`Experiment`) and [host.ts](../packages/playwright/src/host.ts) (`PageHostOptions`).

## Reading the verdict

| Verdict | Meaning |
|---|---|
| `passed` | Every invariant held, and the framework stayed in control |
| `failed` | An invariant was violated |
| `inconclusive` | The framework lost control or ran out of steps, so the result cannot be trusted |
| `errored` | The test infrastructure broke. This says nothing about the app |

A testing tool that passes by accident is worse than one that admits it does not know, so `inconclusive` is never reported as a pass.

- **`frontquake.check(experiment)`** throws the report for anything but `passed`. Use it in most tests.
- **`frontquake.run(experiment)`** does not throw, so the test passes unless you look at `result.verdict` yourself. Use it to try many seeds, or to expect a failure. `assertPassed(result)` throws like `check`.

## Reading a report

A run that does not pass gets a text report, which [the README shows](../README.md#example), and a page:

![A lane for each tab and the server, with an arrow for each request. An order was placed twice because an answer was lost.](images/report.png)

In the text:

- **`#14`** is the number of an event in the trace file.
- **`a:1`** is the first message of tab `a`.
- **`(0:delay)`** names the fault that acted, by its position in `faults`, counted from 0.
- **`Faults stop here`** marks the end of the faults. After it, the app gets a fair chance to recover.
- Only the last lines are shown. The report that Playwright attaches to the test has all of them, and `formatTimeline(result.trace)` returns them for any run.

On the page:

- **Each tab and the server have a lane**, and arrows show what they send. Orange marks where a fault acted, and a red cross marks what never arrived.
- **Click a step**, or use the arrow keys, to see what led to it and what everyone had at that moment.
- **It is one file that loads nothing**, so CI can keep it and you can send it to someone. It contains the whole trace, including the state and messages of your app.

Playwright prints the path of the page, and its own HTML report links to it. For other runs, `formatHtmlReport(result)` returns it as text.

## Replaying a run

Every run gets a fresh browser context and saves its trace under `test-results`. To repeat one:

```ts
const { comparison } = await frontquake.replay(experiment, result.traceFile);
console.log(formatComparison(comparison));
```

This prints `Replay is identical.`, or the first event that differs. Replay needs a repeatable app: random values that reach a message or the observed state, such as a tab id from `crypto.randomUUID()`, make it diverge.

## Shrinking a failure

A failing run can contain dozens of operations and faults, and most of them have nothing to do with the bug. `frontquake.shrink` runs the experiment again and again with fewer of both, until nothing more can be left out:

```ts
const { smallest, only } = await frontquake.shrink(experiment);
console.log(formatReport(smallest));
```

For the [order form](../tests/integration/orders.spec.ts) that sends an order again after an error, this leaves two orders and one lost answer:

```text
FAILED  resend orders  seed=1
  2 nodes, 2 operations, 0 deliveries, 0 drops, 0 duplications, 4 timers fired, 3 requests (1 lost)

  Shrunk in 18 runs: operations 4 → 2, faults 15 → 1.
  Operations: 219ms ann order "tea", 850ms ann order "bread"
  Faults:     network/1:drop/ann/response/1

  oneOrderPerClick: ann ordered bread once, the server has 2
```

To keep the failure as a test, put `only` into the experiment, or copy its operations and faults from the report. Then nothing else happens in the run, and it no longer depends on a lucky seed:

```ts
await frontquake.check({ ...experiment, only });
```

- **The experiment must fail**, otherwise `frontquake.shrink` throws.
- **Every run must start fresh.** If the test has a mock server, reset it in `prepareContext`.
- **It takes 10 to 20 runs** for the examples, so 5 to 10 seconds. That time does not count towards the timeout of the test. `frontquake.shrink(experiment, { maxRuns: 50 })` limits the runs, the default is 100.
- **Only the smallest run is saved** as a trace, and `frontquake.replay` works with it.
- **Keep the seed and the fault rules** next to `only`, because they decide what each fault does. A fault is known by its position on a link, so a kept test can miss it after the app changes. The report then lists it as a fault that never happened.

The result is small, but another combination could be smaller. [SHRINKING.md](architecture/SHRINKING.md) explains the search and all limits.

## Apps with timers

Timers and the clock in each page run on virtual time, so debouncing and polling need no real waiting and replay exactly. Three things to know:

- **An operation cannot wait for a timer**, because time stands still while it runs. Let it click, and check the result with an invariant.
- **Timers stop at a limit**, since an app that polls never finishes. A retry after 30 seconds never fires with the default `timers`. The report lists timers that were still waiting, and so does `result.waitingTimers`.
- **Avoid `page.waitForFunction`.** It relies on the page's own timers and can time out. Use locators such as `getByText('Saved').waitFor()`.

The [shared draft](../examples/shared-draft/src/drafts.ts) shows why this matters. Each tab sends its text 300 ms after its writer pauses. In the version that sends the whole text, a line is lost if another tab's text arrives during that pause:

```text
FAILED  whole draft  seed=1
  3 nodes, 2 operations, 4 deliveries, 0 drops, 0 duplications, 2 timers fired

  everyLineOnce: a misses "from b", b misses "from b", c misses "from b"
```

No message was lost, and the test passes if the tabs write in turn. The other version merges lines and sends them again every two seconds, so it survives lost messages too. The [experiments](../tests/integration/draft.spec.ts) cover both.

[TIMERS.md](architecture/TIMERS.md) explains the design and its limits.

## Apps that talk to a server

Requests by `fetch` and `XMLHttpRequest` are controlled without any option. The server can be real or mocked with Playwright's routes in `prepareContext`. Its speed does not matter, because the page holds each answer until its turn comes. `network` adds faults:

```ts
network: {
  faults: [
    { policy: delay({ minMs: 0, maxMs: 400 }) },
    { policy: drop({ probability: 0.3 }), match: { leg: 'response', url: '**/api/orders' } },
  ],
  uncontrolled: ['**/api/long-poll'],
},
```

- **`leg`** is `request` or `response`. Losing either gives the app a network error, but after a lost response the server has already acted. An app cannot tell the two apart, which is how orders get placed twice.
- **An operation cannot wait for an answer**, and neither can `ready`. Let the operation click, and check the result with an invariant.
- **Bugs often need one slow answer among fast ones.** `delay({ minMs: 1000, maxMs: 2000, probability: 0.1 })` makes one in ten late. If everything is about equally slow, old answers rarely arrive after new ones.
- **`observeServer`** reads what the server knows, for example `observeServer: () => book.orders` for a mock. Invariants get it as `server`, next to `states`.
- **`uncontrolled`** lists URLs to leave alone, such as a request that stays open until something happens.
- **The framework does not reset the server** between runs. A mock created in `prepareContext` starts fresh each time.

The [order form](../examples/order-form/src/orders.ts) sends an order again if no answer comes within a second. If only the answer was lost, the server gets the order twice:

```text
FAILED  resend orders  seed=1
  2 nodes, 1 operations, 0 deliveries, 0 drops, 0 duplications, 3 timers fired, 2 requests (1 lost)

  oneOrderPerClick: ann ordered tea once, the server has 2

  What happened:
     #8           ann     does order "tea"
    #10           ann     sends POST /api/orders (ann/r1)
    #13           ann     now has ["tea: sending"]
    #14           server  answers POST /api/orders (ann/r1) with 201
    #16           server  now has [{"customer":"ann","item":"tea"}]
    #17           ann     gets an error for POST /api/orders (ann/r1): the answer was lost (0:drop)
    #20   1000ms  ann     timer ann/t2 fires
    #22           ann     sends POST /api/orders (ann/r2)
    #24           server  answers POST /api/orders (ann/r2) with 201
    #26           server  now has [{"customer":"ann","item":"tea"},{"customer":"ann","item":"tea"}]
    #27           ann     gets the answer to POST /api/orders (ann/r2): 201
    #28           ann     now has ["tea: order 2"]
```

The page shows a single order, so the rule compares it with `observeServer`. The other version gives each order a key that all its attempts share, and the server recognises it. With random delays and losses, the first version failed for 97 of 100 seeds, and the second passed for all of them. The [experiments](../tests/integration/orders.spec.ts) cover both.

[FETCH.md](architecture/FETCH.md) explains the design and its limits.

## Several apps on one page

With `apps`, each node is a microfrontend, and all of them share one page. What varies in real life is when each app loads, so that is what a test controls:

```ts
nodes: ['shell', 'catalogue', 'cart'],
apps: {
  shell: {}, // everything that belongs to no other app
  catalogue: { code: '**/catalogue-app.js' },
  cart: { code: '**/cart-app.js' },
},
events: ['cart:*'],
operations: { add: (page) => page.getByRole('button', { name: 'Add' }).click() },
observe: (page, node) => (node === 'cart' ? page.locator('#cart').textContent() : Promise.resolve(null)),
workload: (rng) => [
  { atMs: rng.int(0, 2000), node: 'cart', op: 'load' },
  { atMs: 1000, node: 'catalogue', op: 'add' },
],
```

- **`code`** matches the scripts that contain only this app, not code it shares with others. In Module Federation, `exposes: { './app': { import: './src/cart', name: 'cart-app' } }` gives that file a fixed name. For development builds, add the source names, such as `webpack://cart/./src/**`.
- **`load`** is a built-in operation. Apps that the workload does not load come at the start, in the order of `nodes`.
- **`ready`**, next to `code`, can wait until the app is usable. By default, a quiet page is enough.
- **`optional: true`**, also next to `code`, is for an app that not every run opens, such as the page behind a login link. Without it, a run that never asks for the app is an error, because the pattern in `code` is probably wrong.
- **To test an app that is down**, block its files in `prepareContext`, for example with `context.route('**/cart/*.js', (route) => route.abort())`.
- **`events`** lists the DOM events to record. The browser delivers them as always, since a real page never delays or loses one.
- An app that has not loaded yet has the state `null`, and operations on it fail.

The [federated shop](../examples/federated-shop/src) is a complete example, built with Module Federation. Its catalogue announces each added item with an event. If that is all it does, an item is lost whenever the cart loads later:

```text
FAILED  shop once  seed=1
  3 nodes, 2 operations, 0 deliveries, 0 drops, 0 duplications

  everyItemInCart: added [Tea], the cart shows []

  Events that nobody was listening for: 2.
    #25 cart:add from catalogue at 1000ms, cart started to listen at 1420ms
    #30 cart:ready from cart at 1420ms, nobody listened later either
```

In the other variant, the catalogue sends its items again when the cart says that it is ready, so the load order no longer matters. The [experiments](../tests/integration/shop.spec.ts) cover both.

An unheard event does not fail a run by itself, because some events are optional. Write an invariant for what must hold.

There is one page per run. [MICROFRONTENDS.md](architecture/MICROFRONTENDS.md) explains the design and all limits.

## Tabs that close, crash and come back

Four built-in operations make a tab go away and return at a moment the seed decides:

```ts
workload: (rng) => {
  const orderMs = rng.int(0, 1000);
  const crashMs = orderMs + rng.int(0, 500); // aim at the moment that matters
  return [
    { atMs: orderMs, node: 'ann', op: 'order', args: 'tea' },
    { atMs: crashMs, node: 'ann', op: 'crash' },
    { atMs: crashMs + 1000, node: 'ann', op: 'open' },
  ];
},
```

| Operation | The app gets `pagehide` | `localStorage` | `sessionStorage` |
|---|---|---|---|
| `close` | Yes | Kept | Lost |
| `crash` | No | Kept | Lost |
| `reload` | Yes | Kept | Kept |

- **`open`** brings a closed tab back. If it is the first of these operations for a node, the tab starts closed and joins late.
- **A closed tab is missing from `states`**, and operations on it fail without ending the run. In invariants, count only `operations` with `outcome.status === 'ok'`. Otherwise shrinking can leave you with a click in a closed tab instead of your bug.
- **Closed tabs stay closed** at the end. If an invariant needs the tab, add an `open`.
- **To cut a tab off** from the others without closing it, use `faults: [...isolate('ann', { fromMs: 1000, untilMs: 3000 })]`.
- These operations do not work with `apps`.

The [order form](../examples/order-form/src/orders.ts) can also remember unfinished orders and send them again when it opens. If it does not remember their keys, the server takes them for new ones:

```text
FAILED  remembered orders  seed=0
  2 nodes, 3 operations, 0 deliveries, 0 drops, 0 duplications, 1 timers fired, 2 requests (0 lost)

  Shrunk in 25 runs: operations 8 → 3, faults 15 → 1.
  Operations: 293ms ann order "tea", 688ms ann close, 1515ms ann open
  Faults:     network/0:delay/ann/response/0

  oneOrderPerClick: ann ordered tea once, the server has 2
```

With random delays and losses, and both tabs going away soon after an order, this many of 100 seeds failed:

| Version | Failed |
|---|---|
| `resend`: sends again, without a key | 98 |
| `keyed`: with a key, but forgets the order when the tab goes away | 96 |
| `remembered`: remembers the order, but not its key | 34 |
| `remembered-key`: remembers both | 0 |

The [experiments](../tests/integration/orders.spec.ts) cover all four. [CRASHES.md](architecture/CRASHES.md) explains the design and its limits.

## Testing without a browser

The engine also runs with nodes in memory, which is fast enough for thousands of seeds. The [README of `@frontquake/core`](../packages/core/README.md) has a complete example.

This tests logic, not browsers, so it does not replace tests on real pages.

## Limits to know about

It covers Chromium, pages in one browser context, and `BroadcastChannel` only. It does not control:

- **Other connections.** WebSocket, `EventSource` and `sendBeacon` are not controlled. Messages sent from their callbacks are detected and make a run `inconclusive` by default, except when one happens to run during a step.
- **Workers, iframes and shared storage.** Workers, and channels in iframes, are reported but not controlled. Races inside `localStorage` or IndexedDB are not explored.
- **Pages that leave by themselves.** A page that navigates or reloads on its own ends the run as `errored`. The built-in operations `close`, `crash`, `reload` and `open` [can do it at a chosen moment](#tabs-that-close-crash-and-come-back).
- **App-level randomness.** `Math.random` and `crypto.randomUUID` are not replaced, but trace comparison shows when they change a run.
