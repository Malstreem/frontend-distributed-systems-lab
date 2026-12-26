import {
  assertPassed,
  formatComparison,
  formatReport,
  type Invariant,
  type PlannedOp,
} from '@frontquake/core';
import { expect, test, type PageExperiment, type PageRunResult } from '@frontquake/playwright';

/** An item counts once the catalogue was there to add it. */
const everyItemInCart: Invariant = {
  name: 'everyItemInCart',
  when: 'final',
  check({ states, operations }) {
    const added = operations.filter(({ op, outcome }) => op === 'add' && outcome.status === 'ok');
    const expected = added.map(({ args }) => args).join(', ');
    const shown = (states.get('cart') as string[]).join(', ');
    return shown === expected ? null : `added [${expected}], the cart shows [${shown}]`;
  },
};

const load = (atMs: number, node: string): PlannedOp => ({ atMs, node, op: 'load' });
const add = (atMs: number, name: string): PlannedOp => ({
  atMs,
  node: 'catalogue',
  op: 'add',
  args: name,
});

function shop(
  variant: 'once' | 'resend',
  workload: PageExperiment['workload'],
  seed = 1,
): PageExperiment {
  return {
    name: `shop ${variant}`,
    seed,
    url: `http://localhost:4319/?variant=${variant}`,
    nodes: ['shell', 'cart', 'catalogue'],
    apps: {
      shell: {},
      cart: { code: '**/cart-app.js' },
      catalogue: { code: '**/catalogue-app.js' },
    },
    events: ['cart:*'],
    operations: {
      add: (page, name) => page.getByRole('button', { name: `Add ${String(name)}` }).click(),
    },
    observe: async (page, node) =>
      node === 'cart' ? page.getByRole('listitem').allTextContents() : null,
    workload,
    faults: [],
    invariants: [everyItemInCart],
  };
}

const cartFirst = () => [add(1000, 'Tea')];
const cartLate = () => [add(1000, 'Tea'), load(1420, 'cart')];
/** Both apps load at some point during the first second, and items are added all along. */
const anyOrder: PageExperiment['workload'] = (rng) => [
  load(rng.int(0, 1000), 'cart'),
  load(rng.int(0, 1000), 'catalogue'),
  ...['Tea', 'Coffee', 'Cocoa'].map((name) => add(rng.int(0, 1500), name)),
];

/** Whether an item was added before the cart had loaded. */
function addedTooEarly({ trace }: PageRunResult): boolean {
  const done = trace.events.filter(({ type }) => type === 'op.completed');
  const isOk = ({ data }: (typeof done)[number]) =>
    (data as { outcome: { status: string } }).outcome.status === 'ok';
  const cart = done.findIndex(({ node }) => node === 'cart');
  return done.some(
    (event, i) => i < cart && (event.data as { op: string }).op === 'add' && isOk(event),
  );
}

test.describe('announcing an item once', () => {
  test('works if the cart loads first', async ({ frontquake }) => {
    const result = await frontquake.run(shop('once', cartFirst));
    assertPassed(result);
    const sent = result.trace.events.filter(({ type }) => type === 'event.sent');
    expect(sent).toMatchObject([
      { atMs: 0, node: 'cart', data: { name: 'cart:ready' } },
      { atMs: 1000, node: 'catalogue', data: { name: 'cart:add' } },
    ]);
  });

  test('loses the item if the cart loads later', async ({ frontquake }) => {
    const result = await frontquake.run(shop('once', cartLate));
    expect(result.verdict).toBe('failed');
    const report = formatReport(result);
    expect(report).toContain('everyItemInCart: added [Tea], the cart shows []');
    expect(report).toMatch(/cart:add from catalogue at 1000ms, cart started to listen at 1420ms/);
  });

  test('gives the same trace in 20 of 20 runs', async ({ frontquake }) => {
    const failing = shop('once', anyOrder, 1);
    const recorded = await frontquake.run(failing);
    expect(recorded.verdict).toBe('failed');
    for (let i = 1; i < 20; i++) {
      const { comparison } = await frontquake.replay(failing, recorded.trace);
      expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    }
  });
});

test.describe('sending items again when the cart asks', () => {
  test('keeps the item if the cart loads later', async ({ frontquake }) => {
    const result = await frontquake.run(shop('resend', cartLate));
    assertPassed(result);
    // The event was still lost, but the app made up for it.
    expect(result.unheardEvents).toMatchObject([{ name: 'cart:add', atMs: 1000 }]);
  });
});

const [SEEDS, CHUNK] = [20, 5];
for (let first = 0; first < SEEDS; first += CHUNK) {
  test(`only the load order decides, seeds ${first} to ${first + CHUNK - 1}`, async ({
    frontquake,
  }) => {
    const verdicts = new Set<string>();
    for (let seed = first; seed < first + CHUNK; seed++) {
      const once = await frontquake.run(shop('once', anyOrder, seed));
      expect(once.verdict, formatReport(once)).toBe(addedTooEarly(once) ? 'failed' : 'passed');
      verdicts.add(once.verdict);
      assertPassed(await frontquake.run(shop('resend', anyOrder, seed)));
    }
    // Otherwise these seeds would prove nothing.
    expect([...verdicts].sort()).toEqual(['failed', 'passed']);
  });
}

test('shrinks a lost item to one click before the cart loads', async ({ frontquake }) => {
  const experiment = shop('once', anyOrder);
  const { smallest, only } = await frontquake.shrink(experiment);
  expect(smallest.verdict).toBe('failed');
  expect(only.operations.map(({ op }) => op).sort()).toEqual(['add', 'load']);
  const { comparison } = await frontquake.replay(experiment, smallest.traceFile);
  expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
});
