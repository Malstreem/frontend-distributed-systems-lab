# @frontquake/playwright

Tests for frontend apps that run in more than one place at once, such as several browser tabs or microfrontends on one page. A test decides when each message, timer and answer from the server arrives, loses some of them on purpose, and repeats any failure from its seed.

The app does not need to know about the framework. Tests run in real Chromium pages with [Playwright](https://playwright.dev).

## Install

```sh
npm install --save-dev @frontquake/playwright @playwright/test
npx playwright install chromium
```

It needs Node.js 22.18+ (or 24.11+ on the 24 line) and Playwright 1.65 or later.

## A first test

Say that a cart keeps all open tabs in sync over a `BroadcastChannel`. This test opens two tabs, adds an item in each at almost the same time, and delays the messages between them:

```ts
import { converged, delay, test } from '@frontquake/playwright';

test('both tabs show the same cart', async ({ frontquake }) => {
  await frontquake.check({
    name: 'cart',
    seed: 1,
    url: 'http://localhost:3000/',
    nodes: ['a', 'b'],
    operations: {
      add: (page) => page.getByRole('button', { name: 'Add' }).click(),
    },
    observe: (page) => page.getByTestId('cart').innerText(),
    workload: (rng) => [
      { atMs: rng.int(0, 20), node: 'a', op: 'add' },
      { atMs: rng.int(0, 20), node: 'b', op: 'add' },
    ],
    faults: [{ policy: delay({ minMs: 0, maxMs: 100 }) }],
    invariants: [converged()],
  });
});
```

Run it with `npx playwright test`. If the tabs end up different, the test fails, tells what each tab did, and saves a page that shows it. The same seed fails in the same way again.

## What the fixture can do

| Call | What it does |
|---|---|
| `frontquake.check(experiment)` | Runs an experiment, and throws the report unless it passed |
| `frontquake.run(experiment)` | Runs it and returns the result **without throwing**, for example to try many seeds |
| `frontquake.replay(experiment, trace)` | Repeats a recorded run, and finds the first difference |
| `frontquake.shrink(experiment)` | Finds a few operations and faults that still fail |

This package also exports everything from `@frontquake/core`, such as `delay`, `drop`, `converged` and the types.

## More

- [Guide](https://github.com/Malstreem/frontquake/blob/main/README.md#describing-an-experiment): all options, servers, timers, microfrontends, tabs that crash
- [Limits](https://github.com/Malstreem/frontquake/blob/main/README.md#limits-to-know-about): what is not controlled, such as WebSocket and workers
- [Changelog](https://github.com/Malstreem/frontquake/blob/main/CHANGELOG.md): what changed, and what later versions may change

Licensed under the Apache License 2.0.
