import type { Page } from '@playwright/test';
import { expect, openNode, ORIGIN, serve, test, type Node } from './pages.js';

/** Each case runs on the native channel and on ours, and must log exactly the same. */
type Log = (...values: unknown[]) => void;
const cases: Record<string, (log: Log) => void> = {
  'fans out in creation order, but not to the sender': (log) => {
    const [a, b, c] = ['x', 'x', 'x'].map((name) => new BroadcastChannel(name));
    new BroadcastChannel('other').onmessage = () => log('other');
    a!.onmessage = (e) => log('a', e.data);
    b!.onmessage = (e) => log('b', e.data);
    c!.onmessage = (e) => log('c', e.data);
    a!.postMessage(1);
    b!.postMessage(2);
  },
  'describes the event like the browser does': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    b.onmessage = function (this: BroadcastChannel, e: MessageEvent) {
      log(e.type, e.data, e.origin, e.lastEventId, e.source, e.ports.length, e.bubbles);
      log(e.target === b, e.currentTarget === b, this === b, e instanceof MessageEvent);
    };
    a.postMessage('hi');
  },
  'keeps payload types': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    b.onmessage = ({ data }) =>
      log(
        Object.prototype.toString.call(data),
        data instanceof Map ? [...data] : data instanceof ArrayBuffer ? data.byteLength : data,
      );
    for (const value of [
      new Map([[1, { a: 1 }]]),
      new ArrayBuffer(3),
      new Date(5),
      undefined,
      null,
    ])
      a.postMessage(value);
  },
  'copies the message at the time of the call': (log) => {
    const [a, b, c] = ['x', 'x', 'x'].map((name) => new BroadcastChannel(name));
    const message = { n: 1 };
    b!.onmessage = (e) => log('b', e.data.n++);
    c!.onmessage = (e) => log('c', e.data.n);
    a!.postMessage(message);
    message.n = 9;
  },
  'throws for a message that cannot be cloned, and sends nothing': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    b.onmessage = (e) => log('received', e.data);
    try {
      a.postMessage(() => {});
    } catch (error) {
      log((error as DOMException).name, error instanceof DOMException);
    }
    a.postMessage('next');
  },
  'stops at close, and refuses to send afterwards': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    b.onmessage = (e) => log('b', e.data);
    a.postMessage('sent before closing');
    a.close();
    a.close();
    try {
      a.postMessage('late');
    } catch (error) {
      log((error as DOMException).name, error instanceof DOMException);
    }
  },
  'does not deliver to a channel closed in the meantime': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    b.onmessage = () => log('b');
    a.postMessage(1);
    b.close();
    log('done');
  },
  'calls listeners and handlers in registration order': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    b.addEventListener('message', () => log('first'));
    b.onmessage = () => log('replaced');
    b.addEventListener('message', { handleEvent: () => log('object') });
    b.addEventListener('message', () => log('once'), { once: true });
    b.onmessage = () => log('handler');
    a.postMessage(1);
    a.postMessage(2);
  },
  'supports removing a handler': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    log(b.onmessage, b.onmessageerror);
    const handler = () => log('called');
    b.onmessage = handler;
    log(b.onmessage === handler);
    b.onmessage = null;
    (b as { onmessage: unknown }).onmessage = 'not a function';
    log(b.onmessage);
    a.postMessage(1);
  },
  'keeps going after a listener throws': (log) => {
    const [a, b] = [new BroadcastChannel('x'), new BroadcastChannel('x')];
    window.addEventListener('error', (e) => log('error', e.error.message));
    b.addEventListener('message', () => {
      throw new Error('boom');
    });
    b.addEventListener('message', () => log('still called'));
    a.postMessage(1);
  },
  'looks like the native class': (log) => {
    const Channel = BroadcastChannel as unknown as new (...args: unknown[]) => BroadcastChannel;
    const attempt = (work: () => unknown) => {
      try {
        log('ok', work());
      } catch (error) {
        log((error as Error).name);
      }
    };
    const channel = new Channel(12);
    log(channel.name, String(channel), BroadcastChannel.name);
    log(channel instanceof BroadcastChannel, channel instanceof EventTarget);
    attempt(() => new Channel(undefined).name);
    attempt(() => new Channel());
    attempt(() => (Channel as unknown as () => void)());
    attempt(() => (channel.postMessage as () => void)());
  },
};

function run(page: Page, name: string): Promise<void> {
  return page.evaluate(
    `window.logged = []; (${cases[name]!.toString()})((...values) => window.logged.push(values));`,
  );
}

const logged = (page: Page) =>
  page.evaluate(() => (window as unknown as { logged: unknown[] }).logged);

/** Delivers everything in the order it was sent, as the browser would. */
async function deliverAll(node: Node): Promise<void> {
  const open = new Map<string, string>();
  const queue: { to: string; msgId: string }[] = [];
  let id = 1;
  const apply = (effects: Awaited<ReturnType<Node['runtime']['endStep']>>) => {
    for (const action of effects) {
      if (action.type === 'open') open.set(action.endpoint.id, action.endpoint.channel);
      if (action.type === 'close') open.delete(action.endpoint);
      if (action.type !== 'send') continue;
      for (const [to, channel] of open) {
        if (channel === action.send.channel && to !== action.send.from) {
          queue.push({ to, msgId: action.send.msgId });
        }
      }
    }
  };
  apply(await node.runtime.endStep(id++));
  for (let next = queue.shift(); next; next = queue.shift()) {
    if (open.has(next.to)) apply(await node.runtime.deliver(id++, next.to, next.msgId, false));
  }
}

for (const name of Object.keys(cases)) {
  test(name, async ({ context }) => {
    await serve(context, {});
    const native = await context.newPage();
    await native.goto(ORIGIN);
    await run(native, name);
    await native.waitForTimeout(100);
    const expected = await logged(native);
    await native.close();
    expect(expected).not.toEqual([]);

    const node = await openNode(context, 'a');
    await node.runtime.endStep(0);
    await node.runtime.beginStep(1);
    await run(node.page, name);
    await deliverAll(node);
    expect(await logged(node.page)).toEqual(expected);
  });
}
