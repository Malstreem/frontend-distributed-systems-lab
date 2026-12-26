# Architecture decisions

Status: **accepted**. Evidence is in [ARCHITECTURE.md §2](ARCHITECTURE.md#2-evidence).

The ones that are expensive to reverse are **D1, D2, D5 and D7**.

| # | Decision |
|---|---|
| [D1](#d1-a-central-coordinator-makes-every-decision) | A central coordinator makes every decision |
| [D2](#d2-payloads-use-the-native-channel-and-are-held-at-the-receiver) | Payloads use the native channel and are held at the receiver |
| [D3](#d3-control-uses-playwrights-own-connection) | Control uses Playwright's own connection |
| [D4](#d4-record-decisions-and-verify-replay-by-comparing-traces) | Record decisions, and verify replay by comparing traces |
| [D5](#d5-the-run-loop-lives-in-core-behind-nodehost) | The run loop lives in core, behind `NodeHost` |
| [D6](#d6-the-protocol-is-a-subpath-of-core) | The protocol is a subpath of core |
| [D7](#d7-a-node-is-a-logical-participant-not-a-page) | A node is a logical participant, not a page |
| [D8](#d8-convergence-is-checked-after-a-settle-phase) | Convergence is checked after a settle phase |
| [D9](#d9-one-verdict-type-covers-all-message-faults) | One verdict type covers all message faults |
| [D10](#d10-losing-control-gives-inconclusive) | Losing control gives `inconclusive` |
| [D11](#d11-minimal-tooling) | Minimal tooling |
| [D12](#d12-apache-20-licence) | Apache-2.0 licence |
| [D13](#d13-what-the-api-promises) | What the API promises |

## D1. A central coordinator makes every decision

**Choice.** The Node.js coordinator owns the queue, clock, RNG and fault engine, and runs one node at a time.

**Why.** Reproducing an *order across pages* requires something that sees all pages. The probe produced one trace from 20 runs of the same seed.

**Alternatives.**

| Option | Reproducible across pages? | Cost | Fidelity |
|---|---|---|---|
| **Central, one step at a time** | Yes | About 0.4 ms per step measured | No physical overlap between nodes |
| Each page seeds its own faults and uses real timers | No. Faults repeat but the order does not | None | Highest |
| Pages in parallel, synchronised in time windows | Yes, with a minimum message latency | Lower at scale | Medium, and much more complex |

**Trade-offs accepted.** No physical parallelism. No standalone fault injection in a page without a coordinator. Throughput is bounded by round trips.

**Reconsider if** real apps need more than about 10,000 steps per run, or users mainly want randomised stress testing without replay.

## D2. Payloads use the native channel and are held at the receiver

**Choice.** The shim sends an envelope over the real `BroadcastChannel`. The receiving shim holds it until the coordinator says deliver.

**Why.** It exercises the real browser boundary, as the brief requires, and keeps structured-clone payloads that JSON would corrupt. The probe carried a `Map` this way.

**Alternatives.**

- *Relay payloads through Node.js.* Simpler, with one path instead of two, but needs a custom serialiser and never tests the native channel.
- *Hold at the sender.* `BroadcastChannel` cannot address a single recipient, so per-recipient delay or loss is impossible.

**Trade-offs accepted.** The coordinator must handle a delivery whose native message has not arrived yet. Dispatched events are synthetic, so `isTrusted` is `false`. Uninstrumented participants are cut off, and must be detected.

**Reconsider if** a transport has no native page-to-page path. A WebSocket adapter would hold messages at its own boundary, and `NodeHost` already allows that.

## D3. Control uses Playwright's own connection

**Choice.** Commands go through `page.evaluate`. Each reply lists everything the page did since the last one, in order.

**Why.** No server, port or page Content Security Policy concerns. With a single path there is no second channel to keep in order.

**Alternatives.** *`exposeBinding` for activity between steps*, as first planned: reported sooner, but its order relative to command replies is not guaranteed. *A WebSocket server* works without Playwright, but needs a port and must be allowed by the page's CSP. *Raw Chrome DevTools Protocol* offers more control but is Chromium-only.

**Trade-offs accepted.** Only Playwright can drive the MVP. Activity between steps is only learned with the next reply.

**Reconsider if** a non-Playwright driver is needed, such as manual tabs or the inspector. Add a second transport for the same protocol.

## D4. Record decisions, and verify replay by comparing traces

**Choice.** Record the seed, the expanded plan and every fault verdict. A replay reruns from the seed and compares event hashes.

**Why.** A seed alone breaks silently when the framework, app or browser changes. Comparison turns "it should be the same" into a checked claim, and points to the first difference.

**Alternatives.** *Seed only*: smaller, but fails silently. *Full browser recording*: more exact, far heavier, and outside our control.

**Trade-offs accepted.** Larger traces. Anything non-deterministic in observed state or previews shows up as divergence.

**Reconsider if** harmless divergence is common. Allow masking of specific fields rather than weakening the comparison.

## D5. The run loop lives in core, behind `NodeHost`

**Choice.** `core` runs experiments against a `NodeHost` interface. `@frontquake/playwright` implements it for pages, `@frontquake/core/testing` in memory. `@frontquake/browser` reaches Playwright as a prebuilt script.

**Why.** If orchestration sat in the Playwright package, as proposed, the most important logic could only be tested through a browser, and a second driver would have to copy it.

**Alternatives.** *Orchestration in Playwright*: fewer concepts at first, but couples the engine to one driver. *A separate orchestrator package*: a boundary with only one consumer.

**Trade-offs accepted.** An interface designed before a second real implementation exists. The in-memory host tests its shape only partly.

**Reconsider if** a new environment cannot implement `NodeHost` without optional methods or special cases.

## D6. The protocol is a subpath of core

**Choice.** Protocol types and the version constant live in `@frontquake/core/protocol`, not a fourth package.

**Why.** The brief asks for justification before adding a package, and there is none yet: both ends ship together. The subpath contains no engine code, so the injected script stays small.

**Alternatives.** *A `@frontquake/protocol` package*: a cleaner boundary, but another thing to version and publish. *Duplicated types*: they drift.

**Trade-offs accepted.** `browser` formally depends on `core`. A lint rule limits it to the subpath.

**Reconsider if** a third party implements a node runtime, or the two ends need independent versions.

## D7. A node is a logical participant, not a page

**Choice.** `NodeId` is opaque. How a node maps to a page is the host's business. The MVP uses one page per node, all in one browser context.

**Why.** Several microfrontends can share one page, so "node = page" would exclude the primary use case. Separate contexts cannot exchange `BroadcastChannel` messages at all, as the probe confirmed.

**Alternatives.** *Node = page*: simplest, and wrong for microfrontends. *Node = context*: isolates storage, but breaks the MVP transport.

**Trade-offs accepted.** All MVP nodes share storage, as real tabs do. The ambient shim identifies nodes per page, so shared-page nodes need an explicit identity later (Q8).

**Reconsider if** the event-bus prototype shows that in-page nodes cannot meet the step contract, in particular "one node runs at a time".

## D8. Convergence is checked after a settle phase

**Choice.** Faults stop, pending messages are delivered, and a named operation may run for a fixed number of rounds. Only then do `final` invariants run.

**Why.** "Eventually" cannot be falsified in finite time without a bound. This follows Jepsen's practice of healing the system before a final read.

**Alternatives.** *Poll until equal or timed out*: depends on wall-clock time and can pass by luck. *Check immediately*: in our simulation it wrongly failed a correct G-Counter in 53% of runs with message loss.

**Trade-offs accepted.** The app must have some way to resynchronise, and the user must name it.

**Reconsider if** virtual timers let an app's own periodic sync run naturally. Settling can then mean "advance N virtual seconds".

## D9. One verdict type covers all message faults

**Choice.** A policy returns a list of deliveries with delays, plus whether overtaking is allowed. None is a drop, two is a duplicate, overtaking is a reorder. Rules apply in order, each transforming the previous verdict.

**Why.** Faults compose without special cases, and custom policies need no engine change. Parameters are plain data, so traces can describe them.

**Alternatives.** *A class per fault with engine support*: every combination needs defined behaviour. *Arbitrary callbacks on messages*: more flexible, but cannot be recorded or compared.

**Trade-offs accepted.** Payload corruption and node-level faults do not fit. Rule order matters and must be documented.

**Reconsider if** node faults (crash, pause) start being forced into this type. They should be scheduled events instead.

## D10. Losing control gives `inconclusive`

**Choice.** Strays, unmanaged workers and an exhausted step budget prevent a `passed` verdict. Infrastructure failures are `errored`.

**Why.** For a testing tool, a false pass is worse than an honest "unknown". It also separates flaky infrastructure from app bugs.

**Alternatives.** *Warn and pass*: friendlier, but warnings get ignored. *Fail*: blames the app for a framework limitation.

**Trade-offs accepted.** Timer-driven apps were inconclusive until [virtual timers](TIMERS.md) were added. The same went for apps that load data, until [requests](FETCH.md) were controlled.

An experiment can opt out with `allowStrays: true`.

**Reconsider if** early users find the default unusable.

## D11. Minimal tooling

**Choice.** pnpm workspaces, TypeScript, tsup, Vitest, fast-check, Playwright. No Nx, Turborepo or runtime dependencies.

**Why.** Three packages build in a fixed order that pnpm already understands. tsup covers both library output and the self-contained script.

**Alternatives.** *Plain `tsc`*: enough for `core`, but cannot produce the injected bundle. *tsdown*: similar scope and still pre-1.0 (0.23 when checked). *Turborepo*: useful once caching saves real time.

**Trade-offs accepted.** No build caching. One bundler dependency.

**Reconsider if** a clean CI build and unit test takes over about five minutes, or the repository passes roughly eight packages.

## D12. Apache-2.0 licence

**Choice.** The whole repository is licensed under Apache-2.0.

**Why.** The project should be easy for companies to adopt in their tests. Apache-2.0 allows commercial use and includes an explicit patent grant from every contributor.

**Alternatives.** *MIT*: shorter and more common for JavaScript libraries, but does not mention patents. *GPL-3.0*: keeps derived work open, but would rule the tool out for many companies.

**Trade-offs accepted.** A longer text, and users who redistribute changed files must say so.

**Reconsider if** a dependency or a contribution comes with incompatible terms. Released versions keep their licence, and later changes may need every contributor's agreement.

## D13. What the API promises

**Choice.** Three entries are public: `@frontquake/playwright`, `@frontquake/core` and `@frontquake/core/testing`. Until 1.0, only a minor version may break them. `core/host`, `core/protocol` and `@frontquake/browser` are internal. A test in `tests/architecture` compares the public entries with a list in `tests/architecture/api`, so every change to them shows up in a review.

**Why.** Before, `core` exported its whole protocol, so any change to how a page is controlled would have broken the promise. The review before 0.1 also changed what would be costly to change later:

- **`frontquake.check` is new.** `run` does not throw, so a test that forgot `assertPassed` passed whatever happened.
- **`@frontquake/playwright` exports all of `core`**, so that a test needs one package and one import.
- **One word for one thing**: `operations` everywhere, not also `ops`. `History` was also the name of a browser type, so without an import, code still compiled with the wrong one.
- **`faults` is optional**, because many tests of microfrontends have none.

**Alternatives.** *Let `run` throw*: safe too, but trying many seeds and expecting failures need the result. *API Extractor*: does more, but is one more tool with its own settings. About 100 lines and the TypeScript compiler are enough here.

**Trade-offs accepted.** Someone who writes a host of their own gets no stability yet.

**Reconsider if** others write hosts. Then `core/host` needs a promise too.
