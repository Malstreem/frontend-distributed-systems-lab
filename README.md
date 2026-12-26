# Frontquake

**Finds timing bugs between browser tabs, and repeats them every time.**

![A failed run: each tab and the server have a lane, with an arrow for each request. An order was placed twice because an answer was lost.](docs/images/report.png)

Two tabs change the same cart, one message arrives late, and an item is gone. Normal tests miss such bugs, because everything arrives quickly and in order. Frontquake makes messages late or loses them on purpose, and shows you what went wrong.

## How it works

```mermaid
flowchart LR
  test["Your test"] --> fq["<b>Frontquake</b><br/>decides what happens when"]
  seed(["Seed"]) --> fq
  fq <--> a["Tab A"]
  fq <--> b["Tab B"]
  fq <--> server["Server"]
  fq --> report["Report"]
```

1. **Your app runs in real browser tabs.** You do not change it.
2. **Every message, timer and request waits for Frontquake**, which can delay or lose it.
3. **All decisions come from one number, the seed.** The same seed repeats the same bug.

## Example

A counter should show the same total in every tab. This test clicks in two tabs while messages are slow:

```ts
import { delay, test } from '@frontquake/playwright';

test('no click is lost', async ({ frontquake }) => {
  await frontquake.check({
    name: 'counter',
    seed: 1,
    // Open the app in two tabs.
    nodes: ['a', 'b'],
    url: (tab) => `/?variant=absolute&tab=${tab}`,
    operations: {
      click: (page) => page.getByRole('button', { name: 'Increment' }).click(),
    },
    // Click in both, 10 ms apart.
    workload: () => [
      { atMs: 0, node: 'a', op: 'click' },
      { atMs: 10, node: 'b', op: 'click' },
    ],
    // Meanwhile, messages between the tabs are slow.
    faults: [{ policy: delay({ minMs: 50, maxMs: 100 }) }],
    // At the end, both tabs must show 2.
    observe: (page) => page.getByTestId('total').innerText(),
    invariants: [
      {
        name: 'everyClickCounts',
        when: 'final',
        check: ({ states }) =>
          [...states.values()].every((total) => total === '2') ? null : 'a click was lost',
      },
    ],
  });
});
```

It fails: both tabs show 1 after two clicks.

<details>
<summary>See the report</summary>

```text
FAILED  counter  seed=1
  2 nodes, 2 operations, 2 deliveries, 0 drops, 0 duplications

  everyClickCounts: a click was lost

  What happened:
     #2      0ms  a       opens
     #3           a       listens on "counter"
     #4           a       now has "0"
     #5           b       opens
     #6           b       listens on "counter"
     #7           b       now has "0"
     #9           a       does click
    #10           a       sends a:1 1
    #13           a       now has "1"
    #14     10ms  b       does click
    #15           b       sends b:1 1
    #18           b       now has "1"
    #19     79ms  b       gets a:1 from a, 79ms late (0:delay)
    #20     84ms  a       gets b:1 from b, 74ms late (0:delay)
    #21                   Faults stop here
```

</details>

## What it can test

| | What can go wrong |
|---|---|
| **Messages between tabs** | Late, lost, doubled, in the wrong order |
| **[Server requests](docs/GUIDE.md#apps-that-talk-to-a-server)** | Slow, or lost on the way there or back |
| **[Tabs](docs/GUIDE.md#tabs-that-close-crash-and-come-back)** | Close, crash, reload, come back |
| **[Microfrontends](docs/GUIDE.md#several-apps-on-one-page)** | Load in a different order |
| **[Timers](docs/GUIDE.md#apps-with-timers)** | Fire at a bad moment, without real waiting |

Not yet: WebSocket, workers, and browsers other than Chromium. See [all limits](docs/GUIDE.md#limits-to-know-about).

## Try it

Frontquake is **not on npm yet**, but you can run the example in this repository.

<details>
<summary>Show the steps</summary>

You need Node.js 22.18+ (or 24.11+ on the 24 line) and pnpm 12 (`npm install -g pnpm@12`).

1. Install and build:

   ```sh
   pnpm install
   pnpm --filter @frontquake-tests/integration exec playwright install chromium
   pnpm build
   ```

2. Save the example as `tests/integration/first.spec.ts` and run it:

   ```sh
   pnpm --filter @frontquake-tests/integration exec playwright test first
   ```

3. Change `variant=absolute` to `variant=gcounter`, a counter without the bug. Now it passes.

</details>

## Learn more

- **[Guide](docs/GUIDE.md)**: all options, with examples
- **[Architecture](docs/architecture/ARCHITECTURE.md)**: how it is built, and why
- **[Contributing](CONTRIBUTING.md)** and **[changelog](CHANGELOG.md)**

[Apache License 2.0](LICENSE). Copyright 2026 Arman.
