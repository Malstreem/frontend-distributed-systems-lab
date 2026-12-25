# Microfrontends on one page

Status: **approved** and implemented. The [federated shop](../../examples/federated-shop/src) is a complete example, with [experiments](../../tests/integration/shop.spec.ts).
Read [ARCHITECTURE.md](ARCHITECTURE.md) first, mainly §6 (scheduling) and §7 (limits of determinism).

## 1. The problem

Several apps, built and deployed separately, share one page and talk to each other. A framework that treats a page as a single node can test tabs but not these apps.

They fail differently from tabs. An event on `window` cannot be lost, reordered or delayed: `dispatchEvent` calls every listener before it returns. What varies in real life is **when each app is there to listen**:

- The catalogue sends `cart:add` before the cart has loaded. Nobody hears it, and the item is gone.
- Two apps set a shared value while they start, and whichever loads last wins.
- An app is removed and added again. It forgot its state, or it left a listener behind and now counts everything twice.

Load order depends on network and cache, so these bugs come and go. Reloading "fixes" them.

**Goal:** each app is a node, and the seed decides when it loads. A run then shows which app sent what, who heard it, and what nobody heard.

## 2. Evidence

From [`evidence/microfrontends/`](evidence/microfrontends/probe.mjs), on one Windows machine with headless Chromium 158. The Module Federation sample is a real webpack 5 build: a shell and two React apps that share React and a small event library.

| Question | Result | Consequence |
|---|---|---|
| Does load order vary by itself? | With up to 15 ms of random network delay, the cart loaded first in 15 of 30 runs | An ordinary test may see either |
| Can we decide it? | Yes. With each app's script held back and released in turn, 30 of 30 runs loaded in the order asked | Loading can be a step like any other |
| Does it matter? | One click that sends five events: 5 items if the cart loads first, 0 if it loads second, in 10 of 10 runs each | The bug appears on demand, without injected faults |
| Is it enough to hold each app's own code? | No. Browsers fetch several scripts at once, and in the Module Federation sample their order still varied: one seed gave three different traces in 10 runs. With scripts loaded one by one, 40 of 40 runs were identical, 20 for each build | Every script waits for its turn |
| Can all files of an app be held? | No. In Module Federation neither app started, because they wait for each other's shared code | Hold only the app's own code |
| Can we tell which app is acting? | Yes, from the call stack: in handlers, effects, timers, and after `await` and `fetch` | Apps need no changes |
| Is an app's folder enough to recognise it? | No. The shared library came from the catalogue's folder, so a call by the cart was blamed on the catalogue. Matching only own code was right in all 9 cases, in production and development builds | The test names each app's own code |
| When does the stack fail? | When a shared function is passed directly as a callback, as in `promise.then(send)`. No code of the app is on the stack | Never name an app without a reason, see §5 |
| What does reading the stack cost? | About 0.002 ms | Affordable for every event |
| How do we know that an app has started? | Its file had arrived and 10 quiet tasks had passed: enough in 20 of 20 runs | `ready` can stay optional |
| Could events be delivered later, like messages between tabs? | The sender then no longer learns that a listener called `preventDefault()` | Correct apps would break, see §3 |

## 3. Decisions

### How do we know which app is acting? (Q8)

| Option | Apps unchanged | Works with shared libraries | Cost |
|---|---|---|---|
| **The test names each app's own code; the call stack does the rest (chosen)** | Yes | Yes | The test needs one pattern for each app |
| Each app registers itself or gets its own bus from us | No | Yes | Breaks the rule that apps do not import the framework |
| Whoever the current step belongs to | Yes | Yes | Wrong as soon as a listener continues after `await` |

### What does the framework vary?

| Option | Realistic | Risk |
|---|---|---|
| **When each app loads. Events stay as they are (chosen)** | Yes | Misses nothing a real page can do to an event |
| Also delay, drop or duplicate events | No, a page never does this | Correct apps fail. That costs trust in every other result |

If a project's event bus really is asynchronous, holding its events could be added later as an explicit choice.

### Which kinds of communication are visible?

| Kind | First version |
|---|---|
| Events sent with `dispatchEvent`, on `window`, an element or a bus built on `EventTarget` | Recorded, with sender and receivers |
| `BroadcastChannel` between apps on the page | Controlled as between tabs, including faults |
| A shared store, a shared emitter, direct calls | Not recorded. Load order is still controlled and each app's state is still checked, so bugs are found, but the report explains less |
| `postMessage` to iframes | Not supported |

## 4. What a test looks like

```ts
const result = await frontquake.run({
  name: 'shop',
  seed: 1,
  url: '/',
  nodes: ['shell', 'catalogue', 'cart'],
  apps: {
    shell: {}, // everything that belongs to no other app
    catalogue: { code: '**/catalogue-app.js' },
    cart: { code: '**/cart-app.js', ready: (page) => page.locator('#cart').waitFor() },
  },
  events: ['cart:*'],
  operations: { add: (page) => page.getByRole('button', { name: 'Add' }).click() },
  observe: (page, node) => readState(page, node),
  workload: (rng) => [
    { atMs: 0, node: 'catalogue', op: 'load' },
    { atMs: rng.int(0, 2000), node: 'cart', op: 'load' },
    { atMs: 1000, node: 'catalogue', op: 'add' },
  ],
  faults: [],
  invariants: [cartHasEveryItem],
});
```

- **`code`** matches files that contain only this app. In Module Federation, `exposes: { './app': { import: './src/cart', name: 'cart-app' } }` gives that file a fixed name. In development builds webpack reports source files, so `webpack://cart/./src/**` works too.
- **`load`** is a built-in operation. An app that the workload does not load is loaded at the start, in the order of `nodes`.
- **`events`** lists what to record, so that a library's own events do not fill the trace.

The report then says:

```text
  cartHasEveryItem: added 1, shown 0

  Events that nobody was listening for: 1.
    #12 cart:add from catalogue at 1000ms, cart started to listen at 1420ms
```

The state of an app that has not loaded yet is `null`, so invariants must expect that.

## 5. How it works

- **Loading.** The Playwright host holds every script request. Whenever the page is quiet, it asks the host for more (`/__frontquake/load`), and the host lets one script through: the first one requested whose app may load. A step ends when nothing is left to let through.
- **`load`** allows an app's own code from then on. The step ends once that code has run and `ready` has resolved. If the page asks for the app only later, for example when the user opens a view, the step that asks loads it.
- **Steps belong to a page, actions to an app.** While a listener of the cart runs, the catalogue's step is still open. The trace says who did what. One step at a time still holds.
- **Listeners** are wrapped to learn who added them and when they run. Adding, removing, `once`, `signal` and `capture` must behave as in the browser, which parity tests check, as they do for timers.
- **Timers, channels and errors** get their node from the call stack as well.
- **The innermost app on the stack is the one acting**, possibly through shared code. The stack is read only up to the listener that is running, because what lies beyond it belongs to the sender.
- **Without an app on the stack**, the owner of the running callback counts. A shared debounce function, for example, sets its next timer from its own callback, which still belongs to the app that called it.
- **State.** After each step the engine reads the state of every app on the page, not only of the one that acted.
- **No app found.** An app without `code`, such as the shell, owns whatever is left, which includes calls made by shared code alone. Give the shell a `code` as well to tell them apart: the node is then recorded as `unknown`. That does not make a run `inconclusive`, because only the name is missing. The order of events is still controlled.

### Contract changes

| Where | Change |
|---|---|
| `NodeAction` | New: `event`, `event-received` (once for each listener) and `listen`. `within` names the event whose listener acted |
| `RuntimeConfig` | `node` becomes `apps`, a list of nodes with their `code`. New `events` and `controlsScripts` |
| `NodeRuntime` | New `settle()`, which waits until the page is quiet and has loaded what it may |
| `NodeHost` | New `sharing(node)`: the nodes whose state a step may change. `start` learns whether the workload loads the node later |
| `PageHostOptions` | New `apps` and `events`. `observe` and `operations` also receive the node |
| Trace | New events `event.sent`, `event.received`, `listener.added`. Loading needs none, since it is an operation |
| `RunResult` | New `unheardEvents`, listed in the report. They do not change the verdict, because some events are optional |
| `PROTOCOL_VERSION` | 4 |

Experiments with one app per tab keep working unchanged, and the pinned trace hash must stay the same.

## 6. Limits of this version

- **An app's code must not depend on a controlled request to load.** Module Federation can look up its remotes in a manifest that it loads with `fetch`. List such URLs in [`network.uncontrolled`](FETCH.md). Untested.
- **Apps bundled into one file cannot be told apart** in a production build. Apps that are deployed separately always have files of their own.
- **One page per run.** Several tabs with several apps each come later.
- **A wrong `code` pattern gives wrong names.** Two checks help: a pattern that matches no file is an error, unless the app is `optional`, and so is a file that matches two apps. A pattern that also matches shared code is not noticed.
- **Files that fail to load are not a fault rule yet.** A test can block them for the whole run in `prepareContext`, but not for a moment that the seed picks.
- **The report says that an app `opens`** at the start, also when it waits for `load`. The trace does not record the difference.
- **An operation cannot wait for code that it makes the page load.** Scripts load once the operation is over. Let it click, and use the new view in a later operation.
- **A strict content security policy** must allow `connect-src 'self'`, because the page asks the host for its scripts. Otherwise the run is `errored`, and the message says why.
- **Service workers** can bring in code without a request we see. Untested. Preloaded scripts are held like others.
- **Frameworks other than webpack's Module Federation** (single-spa, import maps, Vite) should work, since only file names matter. Only plain ES modules and webpack were tried.
- **Firefox and WebKit** write call stacks differently. Untested, like the rest of the framework there.

### Tried on a complete app

A webpack 5 app that was not written for this framework: a container with React 17, Material UI, React Router and two lazy remotes, built as it is deployed. It needed no changes, and one seed always gave the same trace. The trial led to `optional`, because a view behind a link is not opened in every run. Two things were useful to know:

- **Holding all files of an app** worked here, unlike in §2, because the other apps have their own copies of shared code. It shows what the page does while that app is slow: `code: '**/auth/latest/*.js'`.
- **Clicks on things that are not there wait for Playwright's timeout.** A short one, such as `click({ timeout: 1000 })`, keeps random workloads fast.

## 7. Build order

Each step is one pull request with its own tests.

| Step | Contents | Done when |
|---|---|---|
| F1. Core. **Done** | Nodes that share a page, `load`, the new trace events, unheard events in the report, all with in-memory nodes | Property tests hold with shared pages. Old experiments give the same traces |
| F2. Browser. **Done** | Finding the app from the call stack, recording events and listeners | Parity tests agree with native events. Attribution is right for every case in §2 |
| F3. Playwright. **Done** | `apps`, `code`, holding and releasing scripts, `ready` | One seed gives the same trace in 20 of 20 runs on a Module Federation page |
| F4. Example. **Done** | A small shop built with Module Federation, in one broken and one correct version | The broken one fails and replays, and the correct one passes for every load order |

## 8. Decisions made

| | Question | Decision |
|---|---|---|
| 1 | May the test name each app's own code, instead of apps registering themselves? | Yes. Apps stay free of the framework |
| 2 | Do we vary only load times, and leave events as they are? | Yes. Anything else reports bugs that cannot happen |
| 3 | Is `CustomEvent` the right first kind of communication to record? | Yes. A shared store or emitter can follow |
| 4 | Is one page per run enough at first? | Yes |
