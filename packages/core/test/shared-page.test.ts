import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  formatReport,
  runExperiment,
  type Experiment,
  type Invariant,
  type Json,
  type PlannedOp,
  type RunResult,
  type TraceEventType,
} from '../src/index.js';
import type { NodeHost } from '../src/host.js';
import {
  createMemoryHost,
  type MemoryApp,
  type MemoryNodeContext,
  type MemoryTimer,
} from '../src/testing.js';

type CreateApp = (context: MemoryNodeContext) => MemoryApp;
type Apps = Readonly<Record<string, CreateApp>>;

const op = (atMs: number, node: string, name: string, args: Json = null): PlannedOp => ({
  atMs,
  node,
  op: name,
  args,
});

const run = (
  apps: Apps,
  plan: readonly PlannedOp[],
  overrides: Partial<Experiment> = {},
  { sharedPage = true, change = () => {} }: { sharedPage?: boolean; change?: Change } = {},
) => {
  const host = createMemoryHost((context) => apps[context.node]!(context), {
    sharedPage,
  });
  change(host);
  return runExperiment(
    {
      name: 'shop',
      seed: 1,
      nodes: Object.keys(apps),
      workload: () => plan,
      faults: [],
      invariants: [],
      ...overrides,
    },
    host,
  );
};
type Change = (host: NodeHost) => void;

const events = ({ trace }: RunResult, type: TraceEventType) =>
  trace.events.filter((event) => event.type === type);
const states = ({ trace }: RunResult, node: string) =>
  events({ trace } as RunResult, 'state.changed')
    .filter((event) => event.node === node)
    .map(({ data }) => (data as { state: Json }).state);

/** Broken: an item added before the cart has loaded is lost. */
const catalogue: CreateApp = ({ emit }) => ({
  operations: { add: (item) => emit('cart:add', item) },
  observe: () => null,
});
const cart: CreateApp = ({ listen }) => {
  const items: Json[] = [];
  listen('cart:add', (item) => items.push(item));
  return { operations: {}, observe: () => items };
};

/** Correct: the catalogue keeps items until a cart says that it is there. */
const patientCatalogue: CreateApp = ({ emit, listen }) => {
  const items: Json[] = [];
  listen('cart:ready', () => emit('cart:items', items));
  return {
    operations: {
      add(item) {
        items.push(item);
        emit('cart:items', items);
      },
    },
    observe: () => null,
  };
};
const askingCart: CreateApp = ({ emit, listen }) => {
  let items: Json = [];
  listen('cart:items', (all) => (items = [...(all as Json[])]));
  emit('cart:ready');
  return { operations: {}, observe: () => items };
};

const cartHasEveryItem: Invariant = {
  name: 'cartHasEveryItem',
  when: 'final',
  check({ states, operations }) {
    const added = operations.filter((r) => r.op === 'add' && r.outcome.status === 'ok');
    const shown = states.get('cart') as Json[];
    return shown.length === added.length ? null : `added ${added.length}, shown ${shown.length}`;
  },
};

describe('events between apps on one page', () => {
  it('reach the listener within the same step', async () => {
    const result = await run({ catalogue, cart }, [op(10, 'catalogue', 'add', 'tea')]);
    expect(result).toMatchObject({ verdict: 'passed', problems: [], unheardEvents: [] });
    expect(states(result, 'cart')).toEqual([[], ['tea']]);

    const [sent] = events(result, 'event.sent');
    expect(sent).toMatchObject({
      atMs: 10,
      node: 'catalogue',
      data: { event: 'catalogue/e1', name: 'cart:add', preview: 'tea', stray: false },
    });
    expect(result.trace.events[sent!.cause!]).toMatchObject({ type: 'op.invoked' });
    expect(events(result, 'event.received')).toMatchObject([
      { atMs: 10, node: 'cart', cause: sent!.seq },
    ]);
  });

  it('are recorded once for each listener, which shows a forgotten one', async () => {
    const leaking: CreateApp = ({ listen }) => {
      let count = 0;
      const mount = () => void listen('cart:add', () => count++);
      mount();
      return { operations: { remount: mount }, observe: () => count };
    };
    const result = await run({ catalogue, cart: leaking }, [
      op(0, 'cart', 'remount'),
      op(1, 'catalogue', 'add', 'tea'),
    ]);
    expect(events(result, 'event.received').map(({ node }) => node)).toEqual(['cart', 'cart']);
    expect(states(result, 'cart').at(-1)).toBe(2);
  });

  it('do not reach a listener that was removed, even by an earlier listener', async () => {
    const quitting: CreateApp = ({ listen }) => {
      const heard: string[] = [];
      let stop = () => {};
      listen('cart:add', () => {
        heard.push('first');
        stop();
      });
      stop = listen('cart:add', () => heard.push('second'));
      return { operations: {}, observe: () => heard };
    };
    const result = await run({ catalogue, cart: quitting }, [op(0, 'catalogue', 'add', 'tea')]);
    expect(states(result, 'cart').at(-1)).toEqual(['first']);
    expect(events(result, 'event.received')).toHaveLength(1);
  });

  it('link what a listener does to the event it received', async () => {
    const answering: CreateApp = ({ emit, listen, setTimer }) => {
      listen('cart:add', () => {
        emit('cart:changed');
        setTimer(() => {}, 5);
      });
      return { operations: {}, observe: () => null };
    };
    const chatty: CreateApp = (context) => {
      context.listen('cart:changed', () => {});
      return {
        operations: {
          add() {
            context.emit('cart:add');
            context.emit('done');
          },
        },
        observe: () => null,
      };
    };
    const result = await run({ catalogue: chatty, cart: answering }, [op(0, 'catalogue', 'add')]);
    const all = result.trace.events;
    const chain = (seq: number): string[] => {
      const { type, node, cause } = all[seq]!;
      return [`${node} ${type}`, ...(cause === undefined ? [] : chain(cause))];
    };
    const [, changed, done] = events(result, 'event.sent');
    const added = ['cart event.received', 'catalogue event.sent', 'catalogue op.invoked'];
    expect(chain(changed!.seq)).toEqual(['cart event.sent', ...added]);
    // Also after the nested event was received.
    expect(chain(events(result, 'timer.set')[0]!.seq)).toEqual(['cart timer.set', ...added]);
    // After its listeners ran, the sender continues with its own step.
    expect(chain(done!.seq)).toEqual(['catalogue event.sent', 'catalogue op.invoked']);
  });

  it('report an error in a listener without stopping the sender', async () => {
    const failing: CreateApp = ({ listen }) => {
      listen('cart:add', () => {
        throw new Error('full');
      });
      return { operations: {}, observe: () => null };
    };
    const result = await run({ catalogue, bad: failing, cart }, [op(0, 'catalogue', 'add', 'x')]);
    expect(events(result, 'node.error')).toMatchObject([
      { node: 'bad', data: { error: 'Error: full' } },
    ]);
    expect(events(result, 'op.completed')).toMatchObject([{ data: { outcome: { status: 'ok' } } }]);
    expect(states(result, 'cart').at(-1)).toEqual(['x']);
  });

  it('stay on their page', async () => {
    const plan = [op(0, 'catalogue', 'add', 'tea')];
    const result = await run({ catalogue, cart }, plan, {}, { sharedPage: false });
    expect(states(result, 'cart')).toEqual([[]]);
    expect(result.unheardEvents).toHaveLength(1);
  });

  it('are strays outside a step', async () => {
    const fetching: CreateApp = ({ defer, emit }) => ({
      operations: { fetch: () => defer(() => emit('cart:add', 'late')) },
      observe: () => null,
    });
    const result = await run({ catalogue: fetching, cart }, [op(0, 'catalogue', 'fetch')]);
    expect(result.verdict).toBe('inconclusive');
    expect(result.problems).toContain('catalogue acted outside a controlled step (event)');
    expect(events(result, 'event.sent')[0]).toMatchObject({ data: { stray: true } });
    expect(events(result, 'event.sent')[0]!.cause).toBeUndefined();
  });

  it.each<[string, Awaited<ReturnType<NodeHost['fire']>>, RegExp]>([
    [
      'the receipt of an unknown event',
      [{ type: 'event-received', event: 'cart/e9', node: 'cart' }],
      /unknown event: cart\/e9/,
    ],
    [
      'work within an unknown event',
      [{ type: 'listen', node: 'cart', name: 'x', within: 'cart/e9' }],
      /unknown event: cart\/e9/,
    ],
    [
      'a reused event',
      [1, 2].map(() => ({
        type: 'event' as const,
        event: { id: 'cart/e1', node: 'cart', name: 'x', preview: null },
      })),
      /Event reused: cart\/e1/,
    ],
  ])('are errored when the host reports %s', async (_name, effects, problem) => {
    const change: Change = (host) => {
      host.invoke = async () => ({ outcome: { status: 'ok' }, effects });
    };
    const result = await run({ catalogue, cart }, [op(0, 'cart', 'x')], {}, { change });
    expect(result.verdict).toBe('errored');
    expect(result.problems).toEqual([expect.stringMatching(problem)]);
  });
});

describe('loading an app as an operation', () => {
  const add = op(100, 'catalogue', 'add', 'tea');
  const shop = (cartAt: number, apps: Apps = { catalogue, cart }) =>
    run(apps, [op(cartAt, 'cart', 'load'), add], { invariants: [cartHasEveryItem] });

  it('happens at the planned time, and before that the state is null', async () => {
    const result = await shop(50);
    expect(result.verdict).toBe('passed');
    expect(states(result, 'cart')).toEqual([null, [], ['tea']]);
    expect(events(result, 'listener.added')).toMatchObject([{ atMs: 50, node: 'cart' }]);
  });

  it('shows the event that a late app missed', async () => {
    const result = await shop(1420);
    expect(result.verdict).toBe('failed');
    const { seq } = events(result, 'event.sent')[0]!;
    const missed = { seq, atMs: 100, node: 'catalogue', name: 'cart:add' };
    expect(result.unheardEvents).toEqual([
      { ...missed, nextListener: { node: 'cart', atMs: 1420 } },
    ]);
    expect(formatReport(result)).toContain(
      [
        '  cartHasEveryItem: added 1, shown 0',
        '',
        '  Events that nobody was listening for: 1.',
        `    #${seq} cart:add from catalogue at 100ms, cart started to listen at 1420ms`,
      ].join('\n'),
    );
  });

  it('names the next listener for that event, not an earlier or an unrelated one', async () => {
    const toggling: CreateApp = ({ listen }) => {
      let stop = listen('cart:add', () => {});
      return {
        operations: {
          stop: () => stop(),
          listen: (name) => void (stop = listen(String(name), () => {})),
        },
        observe: () => null,
      };
    };
    const result = await run({ catalogue, cart: toggling }, [
      op(1, 'cart', 'stop'),
      op(2, 'catalogue', 'add', 'tea'),
      op(3, 'cart', 'listen', 'cart:remove'),
      op(4, 'cart', 'listen', 'cart:add'),
    ]);
    expect(result.unheardEvents).toMatchObject([
      { atMs: 2, nextListener: { node: 'cart', atMs: 4 } },
    ]);
  });

  it('does not read the state of a node that has not started', async () => {
    const change: Change = (host) => {
      host.sharing = () => ['catalogue', 'cart'];
    };
    const result = await run({ catalogue, cart }, [], {}, { change });
    const first = result.trace.events.find(({ node }) => node === 'cart');
    expect(first!.type).toBe('node.registered');
  });

  it('mentions unheard events in a passing run too, but not all of them', async () => {
    const plan = [1, 2, 3, 4, 5].map((atMs) => op(atMs, 'catalogue', 'add', atMs));
    const result = await run({ catalogue }, plan);
    expect(result.verdict).toBe('passed');
    const report = formatReport(result);
    expect(report).toContain('listening for: 5.');
    expect(report).toContain('cart:add from catalogue at 3ms, nobody listened later either');
    expect(report).toContain('and 2 more');
    expect(report).not.toContain('at 4ms');
  });

  it('is done at the start, in the order of nodes, if the workload does not', async () => {
    const result = await run({ cart: askingCart, catalogue: patientCatalogue }, []);
    expect(events(result, 'event.sent').map(({ atMs, node }) => [atMs, node])).toEqual([
      [0, 'cart'],
    ]);
    expect(result.unheardEvents[0]!.nextListener).toEqual({ node: 'catalogue', atMs: 0 });
    expect(events(result, 'listener.added').map(({ node }) => node)).toEqual(['cart', 'catalogue']);
  });

  it('must come before other operations on the app, and only once', async () => {
    const result = await run({ catalogue }, [
      op(0, 'catalogue', 'add', 'early'),
      op(1, 'catalogue', 'load'),
      op(2, 'catalogue', 'add', 'late'),
    ]);
    const outcomes = events(result, 'op.completed').map(
      ({ data }) => (data as { outcome: { status: string } }).outcome,
    );
    expect(outcomes).toEqual([
      { status: 'failed', reason: 'catalogue is not loaded' },
      { status: 'ok' },
      { status: 'ok' },
    ]);
    const twice = await run({ cart }, [op(0, 'cart', 'load'), op(1, 'cart', 'load')]);
    expect(twice.verdict).toBe('errored');
    expect(twice.problems).toEqual(['cart is already loaded']);
  });

  it('leaves an operation called load alone when nodes have a page each', async () => {
    const own: CreateApp = () => {
      let loads = 0;
      return { operations: { load: () => void loads++ }, observe: () => loads };
    };
    const result = await run({ a: own }, [op(0, 'a', 'load')], {}, { sharedPage: false });
    expect(states(result, 'a')).toEqual([0, 1]);
  });

  describe('for any load order', () => {
    const setup = fc.record({
      catalogueAt: fc.integer({ min: 0, max: 500 }),
      cartAt: fc.integer({ min: 0, max: 500 }),
      adds: fc.array(fc.integer({ min: 0, max: 1000 }), { maxLength: 6 }),
    });
    const plan = ({
      catalogueAt,
      cartAt,
      adds,
    }: { [K in 'catalogueAt' | 'cartAt']: number } & {
      adds: number[];
    }) => [
      op(catalogueAt, 'catalogue', 'load'),
      op(cartAt, 'cart', 'load'),
      ...adds.map((atMs) => op(atMs, 'catalogue', 'add', atMs)),
    ];

    it('a catalogue that waits for the cart loses nothing', async () => {
      await fc.assert(
        fc.asyncProperty(setup, async (options) => {
          const apps = { catalogue: patientCatalogue, cart: askingCart };
          const { verdict, violations } = await run(apps, plan(options), {
            invariants: [cartHasEveryItem],
          });
          expect({ verdict, violations }).toEqual({ verdict: 'passed', violations: [] });
        }),
      );
    });

    it('the broken one loses exactly the events reported as unheard', async () => {
      await fc.assert(
        fc.asyncProperty(setup, async (options) => {
          const result = await run({ catalogue, cart }, plan(options));
          const sent = events(result, 'event.sent').length;
          const shown = (states(result, 'cart').at(-1) as Json[]).length;
          expect(sent - shown).toBe(result.unheardEvents.length);
          for (const { atMs, nextListener } of result.unheardEvents) {
            expect(nextListener).toEqual({ node: 'cart', atMs: options.cartAt });
            expect(atMs).toBeLessThanOrEqual(options.cartAt);
          }
        }),
      );
    });

    it('one seed gives one trace', async () => {
      await fc.assert(
        fc.asyncProperty(setup, async (options) => {
          const [first, second] = [
            await run({ catalogue, cart }, plan(options)),
            await run({ catalogue, cart }, plan(options)),
          ];
          expect(second.trace.hash).toBe(first.trace.hash);
        }),
      );
    });
  });
});

it('timers and channels work as usual on a shared page', async () => {
  const saving: CreateApp = ({ node, open, listen, setTimer }) => {
    const heard: Json[] = [];
    let timer: MemoryTimer | undefined;
    const channel = open('saved', (message) => heard.push(message));
    listen('cart:add', () => {
      timer?.clear();
      timer = setTimer(() => channel.post(`${node} saved`), 300);
    });
    return { operations: {}, observe: () => heard };
  };
  const result = await run({ catalogue, cart: saving, header: saving }, [
    op(0, 'catalogue', 'add', 'tea'),
    op(200, 'catalogue', 'add', 'milk'),
  ]);
  expect(result).toMatchObject({ verdict: 'passed', problems: [], waitingTimers: [] });
  expect(states(result, 'cart').at(-1)).toEqual(['header saved']);
  expect(states(result, 'header').at(-1)).toEqual(['cart saved']);
  expect(events(result, 'timer.fired').map(({ atMs }) => atMs)).toEqual([500, 500]);
});
