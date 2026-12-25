# Changelog

All three packages always have the same version.

## What a new version may change

Until 1.0, a minor version such as 0.2 may break something, and this file then says what to change. A patch such as 0.1.1 never does so on purpose.

This covers everything that these entries export:

- `@frontquake/playwright`
- `@frontquake/core`
- `@frontquake/core/testing`

It does not cover:

- **`@frontquake/core/host`, `@frontquake/core/protocol` and `@frontquake/browser`.** The packages use them among themselves.
- **The wording of reports**, and the look of the page for a failed run.
- **The `data` of trace events.** Invariants can use it, but the contents depend on the type of event and may change.
- **What a seed does.** The same seed repeats a run with the same version. Another version may make other decisions from it, so an old trace can differ on replay.

## 0.1.0 (not released yet)

The first version.

- **Experiments on real pages** in Chromium with Playwright: several tabs, or several apps on one page.
- **Control over** `BroadcastChannel`, timers, the clock, `fetch` and `XMLHttpRequest`.
- **Faults**: `delay`, `drop`, `duplicate`, `reorder` and `isolate`. Tabs can close, crash, reload and open.
- **Invariants**: `converged`, `noUncaughtErrors`, and your own.
- **Reports** as text and as a page, with what led to each step.
- **Replay** of a recorded run, and **shrinking** of a failure to a few steps.
- **Nodes in memory**, to test logic without a browser.

If you used the code from the repository before, these names are new:

| Before | Now |
|---|---|
| `assertPassed(await frontquake.run(experiment))` | `await frontquake.check(experiment)`. The old way still works |
| `import { delay } from '@frontquake/core'` | `import { delay } from '@frontquake/playwright'`. The old way still works |
| `check({ ops })` in an invariant | `check({ operations })` |
| `ops` of an app in memory | `operations` |
| `createMemoryHost(app, guarantees, options)` | `createMemoryHost(app, { guarantees, ...options })` |
| Types `History` and `Verdict` | `RunHistory` and `FaultVerdict` |
| `NodeHost`, `patternSource` and other parts for hosts, from `@frontquake/core` | From `@frontquake/core/host` |
| `createPageHost`, `createRng` | No longer exported |
