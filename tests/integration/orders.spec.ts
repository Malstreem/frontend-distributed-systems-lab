import { OrderBook, type Order } from '@fds-examples/order-form/server';
import {
  delay,
  drop,
  formatComparison,
  formatReport,
  type Invariant,
  type NetworkRule,
  type TraceEventType,
} from '@fds/core';
import { expect, test, type PageExperiment, type PageRunResult } from '@fds/playwright';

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
      return ops
        .filter(({ node }) => node === customer)
        .map(({ args }) => ({ item: args, times: ordered.filter((o) => o === args).length }))
        .filter(({ times }) => times !== 1)
        .map(({ item, times }) => `${customer} ordered ${item} once, the server has ${times}`);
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
  variant: 'resend' | 'keyed',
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
  test('works if nothing goes wrong, or only the request is lost', async ({ fds }) => {
    const calm = await fds.run(orders('resend', 1, []));
    expect(calm.verdict, formatReport(calm)).toBe('passed');
    const result = await fds.run(orders('resend', 1, lostRequest, { workload: oneClick }));
    expect(result.verdict, formatReport(result)).toBe('passed');
    expect(count(result, 'request.sent')).toBe(2);
  });

  for (const [name, faults] of Object.entries({ lost: lostAnswer, late: lateAnswer })) {
    test(`orders twice if the answer is ${name}`, async ({ fds }) => {
      const result = await fds.run(orders('resend', 1, faults, { workload: oneClick }));
      expect(result.verdict).toBe('failed');
      // The customer sees one order, so looking at the page alone would not notice.
      expect(formatReport(result)).toContain(
        'oneOrderPerClick: ann ordered tea once, the server has 2',
      );
      expect(result.violations).toHaveLength(1);
    });
  }

  test('gives the same failure again from its seed', async ({ fds }) => {
    const failing = orders('resend', 1, everyFault);
    const recorded = await fds.run(failing);
    expect(recorded.verdict).toBe('failed');
    for (let i = 0; i < 4; i++) {
      const { comparison } = await fds.replay(failing, recorded.trace);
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
    test(`orders once if the ${name}`, async ({ fds }) => {
      const result = await fds.run(orders('keyed', 1, faults, { workload: oneClick }));
      expect(result.verdict, formatReport(result)).toBe('passed');
      expect(count(result, 'request.sent')).toBe(2);
    });
  }

  const [SEEDS, CHUNK] = [20, 5];
  for (let first = 0; first < SEEDS; first += CHUNK) {
    test(`survives every fault at once, seeds ${first} to ${first + CHUNK - 1}`, async ({
      fds,
    }) => {
      let dropped = 0;
      for (let seed = first; seed < first + CHUNK; seed++) {
        const result = await fds.run(orders('keyed', seed, everyFault));
        expect(result.verdict, formatReport(result)).toBe('passed');
        dropped += count(result, 'request.dropped');
      }
      expect(dropped).toBeGreaterThan(CHUNK);
    });
  }
});

test('shrinks a failure of the broken form to one lost answer', async ({ fds }) => {
  const experiment = orders('resend', 1, everyFault);
  const { smallest, only } = await fds.shrink(experiment);
  expect(smallest.verdict).toBe('failed');
  expect(only.operations.length).toBeLessThanOrEqual(2);
  expect(only.faults).toEqual([expect.stringMatching(/^network\/1:drop\/ann\/response\//)]);
  const { comparison } = await fds.replay(experiment, smallest.traceFile);
  expect(comparison, formatComparison(comparison)).toEqual({ identical: true });
});
