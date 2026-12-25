# @frontquake/core

The engine of [Frontquake](https://github.com/Malstreem/frontquake/blob/main/README.md). It runs an experiment on nodes that exchange messages: a seed decides what happens when, some messages get lost or late, and every run can be repeated exactly. It uses no browser or Node.js APIs and has no dependencies.

**To test an app in a browser, install [`@frontquake/playwright`](https://github.com/Malstreem/frontquake/blob/main/packages/playwright/README.md) instead.** It exports everything from this package too.

On its own, this package is for testing logic without a browser, over thousands of seeds.

## Example

```sh
npm install --save-dev @frontquake/core
```

Save this as `demo.mjs`:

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
    operations: {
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

Run it with `node demo.mjs`:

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

Tab `b` never received one of the increments, and this app has no way to recover. The second run repeats the failure exactly. Not every seed fails: with seed 2 no message is lost, and the run passes.

This tests logic, not browsers, so it does not replace tests on real pages.

## Entries

| Import | Contents | Can change in |
|---|---|---|
| `@frontquake/core` | Experiments, faults, invariants, reports, traces, shrinking | New minor versions, with notes |
| `@frontquake/core/testing` | Nodes in memory: `createMemoryHost` | New minor versions, with notes |
| `@frontquake/core/host` | What it takes to run nodes somewhere else | Every release |
| `@frontquake/core/protocol` | How the engine talks to a page | Every release |

The [changelog](https://github.com/Malstreem/frontquake/blob/main/CHANGELOG.md) has the details.

Licensed under the Apache License 2.0.
