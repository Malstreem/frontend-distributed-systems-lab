# Working on Frontquake

You need Node.js 22.18+ (or 24.11+ on the 24 line) and pnpm 12, which `npm install -g pnpm@12` installs.

```sh
pnpm install
pnpm --filter @frontquake-tests/integration exec playwright install chromium
pnpm build
```

## Commands

Run `pnpm build` first, then any of these:

| Command | What it does |
|---|---|
| `pnpm test` | Runs every test suite |
| `pnpm --filter @frontquake/core test` | Runs one suite. The others are `@frontquake/browser`, `@frontquake/playwright` and `@frontquake-tests/integration` |
| `pnpm check:architecture` | Checks the boundaries between packages, and that the public API is [what was agreed](docs/architecture/DECISIONS.md#d13-what-the-api-promises) |
| `pnpm check:docs` | Checks the links between the documents |
| `pnpm check:install` | Checks that the packages work for a new user. Needs the internet, so `pnpm test` leaves it out |
| `pnpm typecheck`, `pnpm lint` | Check types and code style |
| `pnpm format` | Formats the code |

CI runs all of these for every pull request, and the test suites also on Windows.

Packages use each other's build output, so run `pnpm build` again after changing one.

On Windows, keep the checkout path short. In a very deep folder some tool files pass 260 characters, and the build fails with `spawn ... esbuild.exe ENOENT`. Tests can fail there too.

To rerun the evidence scripts: `variants.mjs` needs only Node.js. `shrinking.mjs` and `restarts.mjs` also need a build first. `probe.mjs`, `timers.mjs`, `fetch.mjs` and `crashes.mjs` need `playwright-core` installed and the path to a Chromium executable as their argument.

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
| `tests/architecture` | Guards for the boundaries between packages and for the public API |
| `tests/docs` | Check that links between the documents work |
| `tests/install` | Installs the packages in an empty folder and follows the README there |
| `docs/architecture/evidence` | Throwaway scripts behind the measurements in the docs |

## Releasing

To release a version, set it in all three packages and describe it in the [changelog](CHANGELOG.md). Once that is merged, run `npm login` and then `pnpm run release` on an up-to-date `main`. If it stops halfway, run it again: versions that are already on npm are skipped.

## Design documents

- [Architecture](docs/architecture/ARCHITECTURE.md): how it works, contracts, build order, open questions
- [Decisions](docs/architecture/DECISIONS.md): choices, alternatives and trade-offs
- [Timers](docs/architecture/TIMERS.md), [network requests](docs/architecture/FETCH.md), [microfrontends](docs/architecture/MICROFRONTENDS.md), [tabs that go away](docs/architecture/CRASHES.md) and [shrinking](docs/architecture/SHRINKING.md): how each of them is controlled, and its limits
- [MVP](docs/architecture/MVP.md): the first milestone
