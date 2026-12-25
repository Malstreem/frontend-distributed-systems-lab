# Frontquake

A testing framework for frontend apps that run in more than one place at once, such as several browser tabs that keep each other in sync. It lets a test decide when each message between tabs arrives, lose or delay some of them on purpose, check that the app still behaves, and replay any failure from a seed.

> **Status: early development.** The first milestone is complete: experiments run on real Chromium tabs, driven by Playwright. Nothing is published to npm, and APIs will change.

## The problem

Some frontends are small distributed systems: separate programs, each with its own state, that exchange messages. An app that keeps its open tabs in sync is one, for example to share a cart, a draft or a logout. Microfrontends that talk to each other on one page are another. Tabs that never share anything are not.

Such apps can fail like any distributed system. With tabs, for example:

- Two tabs update the same value at the same moment, and one update disappears.
- A message arrives late and overwrites newer state.
- A message is lost or handled twice, and the tabs disagree from then on.

These bugs depend on timing, so they are hard to test. An ordinary end-to-end test sees whichever order the browser happens to produce, and usually passes. When it does fail, running it again rarely shows the same failure.

## The idea

One coordinator controls the experiment. It decides which tab acts next, when each message is delivered, and which messages go wrong. All of those decisions come from a single seed.

1. **Describe** the nodes (tabs, or apps on one page), the operations they perform, and the rules that must hold.
2. **Inject faults**: delay, drop, duplicate or reorder messages.
3. **Check** the rules, called invariants, such as "all tabs end up with the same state".
4. **Replay** a failure with the same seed, and compare the two traces event by event.

Time is virtual, so a 30-second injected delay costs no real waiting.

Today, nodes are real Chromium pages talking over the native `BroadcastChannel`, driven by Playwright. Several microfrontends on one page [can be tested too](#several-apps-on-one-page). The app under test does not import the framework.

## What you get

- **Real pages.** Playwright opens one page per tab and performs real clicks. Messages travel over the browser's own `BroadcastChannel`.
- **Several apps on one page.** The seed decides when each microfrontend loads, and the report shows events that nobody heard.
- **Tabs that go away.** They close, crash, reload and come back at a moment the seed decides.
- **Faults**: `delay`, `drop`, `duplicate` and `reorder`, for all messages or only some.
- **Invariants**: `converged()` and `noUncaughtErrors()`, or your own.
- **Readable reports.** A failed run tells in plain words what each tab and the server did.
- **A page for each failed run.** It shows [who sent what to whom](#5-look-at-what-happened), and what led to each step.
- **Traces and replay.** Every run is recorded, and a replay shows the first event that differs.
- **Shrinking.** A failure with dozens of operations and faults becomes one with a few, which you can keep as a test.
- **In-memory nodes**, for trying thousands of seeds without a browser.

## Getting started

The packages are not on npm yet, so for now you cannot install them in your own app. You can write experiments inside this repository, against the included example apps.

### 1. Install and build

You need Node.js 22.18+ (or 24.11+ on the 24 line) and pnpm 12, which `npm install -g pnpm@12` installs.

```sh
pnpm install
pnpm --filter @frontquake-tests/integration exec playwright install chromium
pnpm build
```

### 2. Write an experiment

Save this as `tests/integration/first.spec.ts`:

```ts
import { assertPassed, converged, delay, drop, type Invariant } from '@frontquake/core';
import { test } from '@frontquake/playwright';

// Your own rule: every click must be counted.
const noLostClicks: Invariant = {
  name: 'noLostClicks',
  when: 'final',
  check({ states, ops }) {
    const clicks = ops.filter(({ op }) => op === 'increment').length;
    if ([...states.values()].every((total) => total === clicks)) return null;
    const totals = [...states].map(([tab, total]) => `${tab}=${total}`);
    return `${clicks} clicks, but the tabs show ${totals.join(' ')}`;
  },
};

test('no click is lost', async ({ frontquake }) => {
  const result = await frontquake.run({
    name: 'counter',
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
    invariants: [converged(), noLostClicks],
  });
  assertPassed(result);
});
```

### 3. Run it

```sh
pnpm --filter @frontquake-tests/integration exec playwright test first
```

It passes: this counter shares how often each tab was clicked, so tabs can always work out the right total.

### 4. See it catch a bug

Change `variant=gcounter` to `variant=absolute` and run it again. This counter broadcasts its new total instead, which looks reasonable, but the test now fails with a report:

```text
FAILED  counter  seed=42
  3 nodes, 6 operations, 6 deliveries, 0 drops, 0 duplications

  noLostClicks: 3 clicks, but the tabs show a=1 b=1 c=1

  What happened:
        ... 8 earlier lines
    #10      0ms  c       now has 0
    #12      9ms  a       does increment
    #13           a       sends a:1 1
    #17           a       now has 1
    #18     17ms  b       does increment
    #19           b       sends b:1 1
    #23           b       now has 1
    #24           b       gets a:1 from a, 8ms late (0:delay)
    #25     18ms  c       does increment
    #26           c       sends c:1 1
    #30           c       now has 1
    #31     44ms  c       gets a:1 from a, 35ms late (0:delay)
    #32     58ms  b       gets c:1 from c, 40ms late (0:delay)
    #33     64ms  a       gets b:1 from b, 47ms late (0:delay)
    #34     65ms  c       gets b:1 from b, 48ms late (0:delay)
    #35     67ms  a       gets c:1 from c, 49ms late (0:delay)
    #36                   Faults stop here
    #37           a       does sync
    #39           b       does sync
    #41           c       does sync

  Trace 93bee7fb85421fed
```

Three tabs were clicked at about the same time. Each one counted to 1, told the others "the total is 1", and two clicks were lost. No message was dropped, and the tabs even agree with each other, so `converged()` alone would have passed. That is why the experiment also checks `noLostClicks`.

`a:1` is the first message of tab `a`, and `(0:delay)` names the fault rule that acted, counted from 0. The number at the start of a line is the event in the trace file. The report that Playwright attaches to the test has all lines, and `formatTimeline(result.trace)` returns them for any run.

The [integration suite](tests/integration/counter.spec.ts) has more examples. To use the counter by hand, run `pnpm --filter @frontquake-examples/multi-tab-counter dev` and open the address it prints in several tabs.

### 5. Look at what happened

Each run that does not pass also gets a page. Playwright prints its path, and its own HTML report links to it:

![A lane for each tab and the server, with an arrow for each request. An order was placed twice because an answer was lost.](docs/images/report.png)

- **Each tab and the server have a lane**, and arrows show what they send. Orange marks where a fault acted, and a red cross marks what never arrived.
- **Click a step**, or use the arrow keys, to see what led to it and what everyone had at that moment.
- **It is one file that loads nothing**, so CI can keep it and you can send it to someone. It contains the whole trace, including the state and messages of your app.

For other runs, `formatHtmlReport(result)` returns the page as text, and `result.reportFile` is the path of the one that was saved.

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

Less common options are documented in [types.ts](packages/core/src/types.ts) (`Experiment`) and [host.ts](packages/playwright/src/host.ts) (`PageHostOptions`).

### Apps with timers

Timers and the clock in each page run on virtual time, so debouncing and polling need no real waiting and replay exactly. Three things to know:

- **An operation cannot wait for a timer**, because time stands still while it runs. Let it click, and check the result with an invariant.
- **Timers stop at a limit**, since an app that polls never finishes. A retry after 30 seconds never fires with the default `timers`. The report lists timers that were still waiting, and so does `result.waitingTimers`.
- **Avoid `page.waitForFunction`.** It relies on the page's own timers and can time out. Use locators such as `getByText('Saved').waitFor()`.

The [shared draft](examples/shared-draft/src/drafts.ts) shows why this matters. Each tab sends its text 300 ms after its writer pauses. In the version that sends the whole text, a line is lost if another tab's text arrives during that pause:

```text
FAILED  whole draft  seed=1
  3 nodes, 2 operations, 4 deliveries, 0 drops, 0 duplications, 2 timers fired

  everyLineOnce: a misses "from b", b misses "from b", c misses "from b"
```

No message was lost, and the test passes if the tabs write in turn. The other version merges lines and sends them again every two seconds, so it survives lost messages too. The [experiments](tests/integration/draft.spec.ts) cover both.

[TIMERS.md](docs/architecture/TIMERS.md) explains the design and its limits.

### Apps that talk to a server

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

The [order form](examples/order-form/src/orders.ts) sends an order again if no answer comes within a second. If only the answer was lost, the server gets the order twice:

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

The page shows a single order, so the rule compares it with `observeServer`. The other version gives each order a key that all its attempts share, and the server recognises it. With random delays and losses, the first version failed for 97 of 100 seeds, and the second passed for all of them. The [experiments](tests/integration/orders.spec.ts) cover both.

[FETCH.md](docs/architecture/FETCH.md) explains the design and its limits.

### Several apps on one page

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

The [federated shop](examples/federated-shop/src) is a complete example, built with Module Federation. Its catalogue announces each added item with an event. If that is all it does, an item is lost whenever the cart loads later:

```text
FAILED  shop once  seed=1
  3 nodes, 2 operations, 0 deliveries, 0 drops, 0 duplications

  everyItemInCart: added [Tea], the cart shows []

  Events that nobody was listening for: 2.
    #25 cart:add from catalogue at 1000ms, cart started to listen at 1420ms
    #30 cart:ready from cart at 1420ms, nobody listened later either
```

In the other variant, the catalogue sends its items again when the cart says that it is ready, so the load order no longer matters. The [experiments](tests/integration/shop.spec.ts) cover both.

An unheard event does not fail a run by itself, because some events are optional. Write an invariant for what must hold.

There is one page per run. [MICROFRONTENDS.md](docs/architecture/MICROFRONTENDS.md) explains the design and all limits.

### Tabs that close, crash and come back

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
- **A closed tab is missing from `states`**, and operations on it fail without ending the run. In invariants, count only operations with `outcome.status === 'ok'`. Otherwise shrinking can leave you with a click in a closed tab instead of your bug.
- **Closed tabs stay closed** at the end. If an invariant needs the tab, add an `open`.
- **To cut a tab off** from the others without closing it, use `faults: [...isolate('ann', { fromMs: 1000, untilMs: 3000 })]`.
- These operations do not work with `apps`.

The [order form](examples/order-form/src/orders.ts) can also remember unfinished orders and send them again when it opens. If it does not remember their keys, the server takes them for new ones:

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

The [experiments](tests/integration/orders.spec.ts) cover all four. [CRASHES.md](docs/architecture/CRASHES.md) explains the design and its limits.

### Reading the verdict

| Verdict | Meaning |
|---|---|
| `passed` | Every invariant held, and the framework stayed in control |
| `failed` | An invariant was violated |
| `inconclusive` | The framework lost control or ran out of steps, so the result cannot be trusted |
| `errored` | The test infrastructure broke. This says nothing about the app |

A testing tool that passes by accident is worse than one that admits it does not know, so `inconclusive` is never reported as a pass. `assertPassed(result)` throws the report for anything but `passed`.

### Replaying a run

Every run gets a fresh browser context and saves its trace under `test-results`. To repeat one:

```ts
const { comparison } = await frontquake.replay(experiment, result.traceFile);
console.log(formatComparison(comparison)); // from @frontquake/core
```

This prints `Replay is identical.`, or the first event that differs. Replay needs a repeatable app: random values that reach a message or the observed state, such as a tab id from `crypto.randomUUID()`, make it diverge.

### Shrinking a failure

A failing run can contain dozens of operations and faults, and most of them have nothing to do with the bug. `frontquake.shrink` runs the experiment again and again with fewer of both, until nothing more can be left out:

```ts
const { smallest, only } = await frontquake.shrink(experiment);
console.log(formatReport(smallest)); // from @frontquake/core
```

For the [order form](tests/integration/orders.spec.ts) that sends an order again after an error, this leaves two orders and one lost answer:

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
const result = await frontquake.run({ ...experiment, only });
```

- **The experiment must fail**, otherwise `frontquake.shrink` throws.
- **Every run must start fresh.** If the test has a mock server, reset it in `prepareContext`.
- **It takes 10 to 20 runs** for the examples, so 5 to 10 seconds. That time does not count towards the timeout of the test. `frontquake.shrink(experiment, { maxRuns: 50 })` limits the runs, the default is 100.
- **Only the smallest run is saved** as a trace, and `frontquake.replay` works with it.
- **Keep the seed and the fault rules** next to `only`, because they decide what each fault does. A fault is known by its position on a link, so a kept test can miss it after the app changes. The report then lists it as a fault that never happened.

The result is small, but another combination could be smaller. [SHRINKING.md](docs/architecture/SHRINKING.md) explains the search and all limits.

## Try it without a browser

After [installing and building](#1-install-and-build), save this as `packages/core/demo.mjs`:

```js
import { compareTraces, converged, drop, runExperiment } from '@frontquake/core';
import { createMemoryHost } from '@frontquake/core/testing';

// The app under test: every tab broadcasts "+1" and adds what it receives.
const counter = ({ open }) => {
  let total = 0;
  const channel = open('counter', (amount) => {
    total += amount;
  });
  return {
    ops: {
      increment() {
        total++;
        channel.post(1);
      },
    },
    observe: () => total,
  };
};

const experiment = {
  name: 'delta-counter',
  seed: 42,
  nodes: ['a', 'b', 'c'],
  workload: (rng, nodes) =>
    nodes.map((node) => ({ atMs: rng.int(0, 20), node, op: 'increment' })),
  faults: [{ policy: drop({ probability: 0.2 }) }],
  invariants: [converged()],
};

const first = await runExperiment(experiment, createMemoryHost(counter));
console.log(first.verdict, first.violations);

const replay = await runExperiment(experiment, createMemoryHost(counter));
console.log(compareTraces(first.trace, replay.trace));
```

Run it with `node packages/core/demo.mjs`:

```text
failed [
  {
    invariant: 'converged',
    message: 'nodes disagree: a=3 b=2 c=3',
    seq: 42
  }
]
{ identical: true }
```

Tab `b` never received one of the increments, and this app has no way to recover. The second run reproduces the failure exactly. Not every seed fails: with seed 2 no message is lost, and the run passes.

A counter that shares per-tab counts and resynchronises survives this. The [MVP document](docs/architecture/MVP.md#2-the-counter-app) compares three designs under each fault.

## Limits to know about

The browser version covers Chromium, pages in one browser context, and `BroadcastChannel` only. It does not control:

- **Other connections.** WebSocket, `EventSource` and `sendBeacon` are not controlled. Messages sent from their callbacks are detected and make a run `inconclusive` by default, except when one happens to run during a step.
- **Workers, iframes and shared storage.** Workers, and channels in iframes, are reported but not controlled. Races inside `localStorage` or IndexedDB are not explored.
- **Pages that leave by themselves.** A page that navigates or reloads on its own ends the run as `errored`. The built-in operations `close`, `crash`, `reload` and `open` [can do it at a chosen moment](#tabs-that-close-crash-and-come-back).
- **App-level randomness.** `Math.random` and `crypto.randomUUID` are not replaced, but trace comparison shows when they change a run.

The in-memory host tests logic, not browsers. It does not replace tests on real pages.

## Roadmap

The first milestone, described in the [MVP document](docs/architecture/MVP.md), [virtual timers](docs/architecture/TIMERS.md), [microfrontends on one page](docs/architecture/MICROFRONTENDS.md), [network requests](docs/architecture/FETCH.md), [shrinking](docs/architecture/SHRINKING.md) and [tabs that go away](docs/architecture/CRASHES.md) are done.

See the [build order](docs/architecture/ARCHITECTURE.md#13-build-order) for what follows.

## Repository layout

| Path | Contents |
|---|---|
| `packages/core` | Deterministic experiment engine, with no browser or Node.js APIs |
| `packages/browser` | In-page runtime that intercepts and holds messages |
| `packages/playwright` | Playwright fixture that runs experiments on real pages |
| `examples/multi-tab-counter` | Counter app in three variants, two of them broken on purpose |
| `examples/shared-draft` | Draft that saves after a pause, in one broken and one correct version |
| `examples/order-form` | Order form that tries again without an answer, even after a crash, in four versions, one of them correct in every case |
| `examples/federated-shop` | Shop made of three apps on one page, in one broken and one correct version |
| `tests/integration` | Experiments on real browser pages |
| `tests/architecture` | Guards for the boundaries between packages |
| `tests/docs` | Check that links between the documents work |
| `tests/install` | Installs the packages in an empty folder and follows this README there |
| `docs/architecture/evidence` | Throwaway scripts behind the measurements in the docs |

## Development

Run `pnpm build` first, then any of these:

| Command | What it does |
|---|---|
| `pnpm test` | Runs every test suite |
| `pnpm --filter @frontquake/core test` | Runs one suite. The others are `@frontquake/browser`, `@frontquake/playwright` and `@frontquake-tests/integration` |
| `pnpm check:architecture` | Checks the boundaries between packages |
| `pnpm check:docs` | Checks the links between the documents |
| `pnpm check:install` | Checks that the packages work for a new user. Needs the internet, so `pnpm test` leaves it out |
| `pnpm typecheck`, `pnpm lint` | Check types and code style |
| `pnpm format` | Formats the code |

CI runs all of these for every pull request, and the test suites also on Windows.

Packages use each other's build output, so run `pnpm build` again after changing one.

On Windows, keep the checkout path short. In a very deep folder some tool files pass 260 characters, and the build fails with `spawn ... esbuild.exe ENOENT`. Tests can fail there too.

To rerun the evidence scripts: `variants.mjs` needs only Node.js. `shrinking.mjs` and `restarts.mjs` also need a build first. `probe.mjs`, `timers.mjs`, `fetch.mjs` and `crashes.mjs` need `playwright-core` installed and the path to a Chromium executable as their argument.

## Further reading

- [Architecture](docs/architecture/ARCHITECTURE.md): how it works, contracts, open questions
- [Decisions](docs/architecture/DECISIONS.md): choices, alternatives and trade-offs
- [Timers](docs/architecture/TIMERS.md): how timers and the clock are controlled
- [Network requests](docs/architecture/FETCH.md): how requests and answers are controlled
- [Shrinking](docs/architecture/SHRINKING.md): how a failure is made smaller
- [Tabs that go away](docs/architecture/CRASHES.md): closing, crashing, reloading and opening
- [Microfrontends](docs/architecture/MICROFRONTENDS.md): how several apps on one page are tested
- [MVP](docs/architecture/MVP.md): the first milestone and its acceptance criteria

## Licence

Copyright 2026 Arman

Licensed under the [Apache License 2.0](LICENSE). You may use, change and share this code, including in commercial products, as long as you keep the licence and copyright notices and say which files you changed.
