import { OrderBook, type Order } from '@frontquake-examples/order-form/server';
import {
  delay,
  drop,
  formatComparison,
  formatReport,
  type Invariant,
  type NetworkRule,
  type PlannedOp,
  type TraceEventType,
} from '@frontquake/core';
import { expect, test, type PageExperiment, type PageRunResult } from '@frontquake/playwright';

/** Both what the customer sees and what the server has in its book. */
interface State {
  readonly shown: readonly string[];
  readonly ordered: readonly string[];
}

const oneOrderPerClick: Invariant = {
  name: 'oneOrderPerClick',
  when: 'final',
  check({ states, ops }) {
    const problems = [...states].flatMap(([customer, state]) => {
      const { ordered } = state as unknown as State;
      return (
        ops
          .filter(({ node, op }) => node === customer && op === 'order')
          // Nobody can click in a closed tab.
          .filter(({ outcome }) => outcome.status === 'ok')
          .map(({ args }) => ({ item: args, times: ordered.filter((o) => o === args).length }))
          .filter(({ times }) => times !== 1)
          .map(({ item, times }) => `${customer} ordered ${item} once, the server has ${times}`)
      );
    });
    return problems.length === 0 ? null : problems.join(', ');
  },
};

const everyOrderConfirmed: Invariant = {
  name: 'everyOrderConfirmed',
  when: 'final',
  check({ states }) {
    const open = [...states].flatMap(([, state]) =>
      (state as unknown as State).shown.filter((row) => !/: order \d+$/.test(row)),
    );
    return open.length === 0 ? null : open.join(', ');
  },
};

function orders(
  variant: 'resend' | 'keyed' | 'remembered' | 'remembered-key',
  seed: number,
  faults: readonly NetworkRule[],
  overrides: Partial<PageExperiment> = {},
): PageExperiment {
  let book = new OrderBook();
  return {
    name: `${variant} orders`,
    seed,
    url: (customer) => `http://localhost:4320/?variant=${variant}&customer=${customer}`,
    nodes: ['ann', 'bob'],
    prepareContext: async (context) => {
      book = new OrderBook();
      await context.route('**/api/orders', (route) => {
        const request = route.request();
        const key = request.headers()['idempotency-key'];
        const number = book.place(request.postDataJSON() as Order, key);
        return route.fulfill({ status: 201, json: { number } });
      });
    },
    operations: {
      order: async (page, item) => {
        await page.getByRole('textbox').fill(String(item));
        await page.getByRole('button', { name: 'Order' }).click();
      },
    },
    observe: async (page, node) => ({
      shown: await page.getByRole('listitem').allTextContents(),
      ordered: book.orders.filter(({ customer }) => customer === node).map(({ item }) => item),
    }),
    workload: (rng, nodes) =>
      ['tea', 'milk', 'bread', 'jam'].map((args, i) => ({
        atMs: rng.int(0, 1000),
        node: nodes[i % nodes.length]!,
        op: 'order',
        args,
      })),
    faults: [],
    network: { faults },
    invariants: [oneOrderPerClick, everyOrderConfirmed],
    ...overrides,
  };
}

const oneClick = () => [{ atMs: 0, node: 'ann', op: 'order', args: 'tea' }];
const during = { fromMs: 0, untilMs: 500 };
const lost = drop({ probability: 1 });

const lostRequest: NetworkRule[] = [{ policy: lost, match: { leg: 'request' }, window: during }];
const lostAnswer: NetworkRule[] = [{ policy: lost, match: { leg: 'response' }, window: during }];
/** The form waits one second, then gives up on the answer. */
const lateAnswer: NetworkRule[] = [
  { policy: delay({ minMs: 1200, maxMs: 1200 }), match: { leg: 'response' }, window: during },
];
const everyFault: NetworkRule[] = [
  { policy: delay({ minMs: 0, maxMs: 800 }) },
  { policy: drop({ probability: 0.3 }) },
];

const count = ({ trace }: PageRunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type).length;

test.describe('sending an order again', () => {
  test('works if nothing goes wrong, or only the request is lost', async ({ frontquake }) => {
    const calm = await frontquake.run(orders('resend', 1, []));
    expect(calm.verdict, formatReport(calm)).toBe('passed');
    const result = await frontquake.run(orders('resend', 1, lostRequest, { workload: oneClick }));
    expect(result.verdict, formatReport(result)).toBe('passed');
    expect(count(result, 'request.sent')).toBe(2);
  });

  for (const [name, faults] of Object.entries({ lost: lostAnswer, late: lateAnswer })) {
    test(`orders twice if the answer is ${name}`, async ({ frontquake }) => {
      const result = await frontquake.run(orders('resend', 1, faults, { workload: oneClick }));
      expect(result.verdict).toBe('failed');
      // The customer sees one order, so looking at the page alone would not notice.
      expect(formatReport(result)).toContain(
        'oneOrderPerClick: ann ordered tea once, the server has 2',
      );
      expect(result.violations).toHaveLength(1);
    });
  }

  test('gives the same failure again from its seed', async ({ frontquake }) => {
    const failing = orders('resend', 1, everyFault);
    const recorded = await frontquake.run(failing);
    expect(recorded.verdict).toBe('failed');
    for (let i = 0; i < 4; i++) {
      const { comparison } = await frontquake.replay(failing, recorded.trace);
      expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    }
  });
});

test.describe('sending an order again with its key', () => {
  for (const [name, faults] of Object.entries({
    'request is lost': lostRequest,
    'answer is lost': lostAnswer,
    'answer is late': lateAnswer,
  })) {
    test(`orders once if the ${name}`, async ({ frontquake }) => {
      const result = await frontquake.run(orders('keyed', 1, faults, { workload: oneClick }));
      expect(result.verdict, formatReport(result)).toBe('passed');
      expect(count(result, 'request.sent')).toBe(2);
    });
  }

  const [SEEDS, CHUNK] = [20, 5];
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`survives every fault at once, seeds ${first} to ${first + CHUNK - 1}`, async ({
      frontquake,
    }) => {
      let dropped = 0;
      for (let seed = first; seed < first + CHUNK; seed++) {
        const result = await frontquake.run(orders('keyed', seed, everyFault));
        expect(result.verdict, formatReport(result)).toBe('passed');
        dropped += count(result, 'request.dropped');
      }
      expect(dropped).toBeGreaterThan(CHUNK);
    });
  }
});

/** Ann's tab crashes while the answer to her order is under way, and comes back. */
const oneCrash = (): PlannedOp[] => [
  { atMs: 0, node: 'ann', op: 'order', args: 'tea' },
  { atMs: 300, node: 'ann', op: 'crash' },
  { atMs: 1000, node: 'ann', op: 'open' },
];
const slowAnswer: NetworkRule[] = [
  { policy: delay({ minMs: 500, maxMs: 500 }), match: { leg: 'response' }, window: during },
];

/** Both tabs go away soon after an order, each in its own way, and come back. */
const comingAndGoing: PageExperiment['workload'] = (rng, nodes) =>
  nodes.flatMap((node, i) => {
    const [first, second] = i === 0 ? ['tea', 'milk'] : ['bread', 'jam'];
    const orderMs = rng.int(0, 1000);
    const leaveMs = orderMs + rng.int(0, 500);
    const openMs = leaveMs + rng.int(1, 1000);
    const how = (['close', 'crash', 'reload'] as const)[rng.int(0, 2)]!;
    return [
      { atMs: orderMs, node, op: 'order', args: first! },
      { atMs: leaveMs, node, op: how },
      ...(how === 'reload' ? [] : [{ atMs: openMs, node, op: 'open' }]),
      { atMs: openMs + rng.int(0, 1000), node, op: 'order', args: second! },
    ];
  });

test.describe('a tab that crashes before the answer comes', () => {
  for (const [variant, times] of [
    ['remembered', 2],
    ['remembered-key', 1],
  ] as const) {
    test(`${variant}: the server gets the order ${times} times`, async ({ frontquake }) => {
      const result = await frontquake.run(orders(variant, 1, slowAnswer, { workload: oneCrash }));
      expect(result.verdict, formatReport(result)).toBe(times === 1 ? 'passed' : 'failed');
      expect(count(result, 'request.sent')).toBe(2);
      if (times > 1) {
        expect(formatReport(result)).toContain('ann ordered tea once, the server has 2');
      }
    });
  }

  test('before the request arrives: a form that forgets loses the order', async ({
    frontquake,
  }) => {
    const slow: NetworkRule[] = [
      { policy: delay({ minMs: 500, maxMs: 500 }), match: { leg: 'request' }, window: during },
    ];
    const forgotten = await frontquake.run(orders('keyed', 1, slow, { workload: oneCrash }));
    expect(formatReport(forgotten)).toContain('ann ordered tea once, the server has 0');
    for (const variant of ['remembered', 'remembered-key'] as const) {
      const result = await frontquake.run(orders(variant, 1, slow, { workload: oneCrash }));
      expect(result.verdict, formatReport(result)).toBe('passed');
    }
  });

  test('does not matter once the order is confirmed', async ({ frontquake }) => {
    const result = await frontquake.run(orders('remembered', 1, [], { workload: oneCrash }));
    expect(result.verdict, formatReport(result)).toBe('passed');
    expect(count(result, 'request.sent')).toBe(1);
  });

  const [SEEDS, CHUNK] = [20, 5];
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`remembering the key survives everything, seeds ${first} to ${first + CHUNK - 1}`, async ({
      frontquake,
    }) => {
      for (let seed = first; seed < first + CHUNK; seed++) {
        const result = await frontquake.run(
          orders('remembered-key', seed, everyFault, { workload: comingAndGoing }),
        );
        expect(result.verdict, formatReport(result)).toBe('passed');
        expect(count(result, 'node.closed')).toBe(2);
      }
    });
  }

  test('shrinks to the order, the tab going away and coming back', async ({ frontquake }) => {
    const experiment = orders('remembered', 0, everyFault, { workload: comingAndGoing });
    const { smallest, only } = await frontquake.shrink(experiment);
    expect(only.operations.map(({ op }) => op).join()).toMatch(
      /^order,(reload|(close|crash),open)$/,
    );
    expect(formatReport(smallest)).toContain('once, the server has 2');
    for (let i = 0; i < 4; i++) {
      const { comparison } = await frontquake.replay(experiment, smallest.traceFile);
      expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
    }
  });
});

test('shrinks a failure of the broken form to one lost answer', async ({ frontquake }) => {
  const experiment = orders('resend', 1, everyFault);
  const { smallest, only } = await frontquake.shrink(experiment);
  expect(smallest.verdict).toBe('failed');
  expect(only.operations.length).toBeLessThanOrEqual(2);
  expect(only.faults).toEqual([expect.stringMatching(/^network\/1:drop\/ann\/response\//)]);
  const { comparison } = await frontquake.replay(experiment, smallest.traceFile);
  expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
});
