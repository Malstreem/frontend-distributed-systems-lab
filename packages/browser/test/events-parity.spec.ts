import { expect, logged, openNode, ORIGIN, runCase, serve, test, type Cases } from './pages.js';

/** Each case uses events called `x` or `y`, which are recorded on our page. */
const cases: Cases = {
  'runs listeners in order before dispatchEvent returns': (log) => {
    addEventListener('x', () => log('first'));
    window.addEventListener('x', () => log('second'));
    log(window.dispatchEvent(new CustomEvent('x')), 'returned');
  },
  'passes the event on unchanged': (log) => {
    const event = new CustomEvent('x', { detail: { n: 1 } });
    window.addEventListener('x', function (this: unknown, e) {
      log(e === event, this === window, e.target === window, e.currentTarget === window);
      log(e.isTrusted, e.eventPhase, (e as CustomEvent).detail === event.detail);
    });
    window.dispatchEvent(event);
  },
  'tells the sender about preventDefault': (log) => {
    window.addEventListener('x', (e) => e.preventDefault());
    log(window.dispatchEvent(new CustomEvent('x', { cancelable: true })));
    log(window.dispatchEvent(new CustomEvent('x')));
  },
  'adds the same listener only once': (log) => {
    const listener = () => log('called');
    window.addEventListener('x', listener);
    window.addEventListener('x', listener, { passive: true });
    window.addEventListener('x', listener, true);
    window.dispatchEvent(new CustomEvent('x'));
  },
  'removes a listener, telling capture apart': (log) => {
    const listener = (e: Event) => log(e.type);
    window.addEventListener('x', listener);
    window.removeEventListener('x', listener, true);
    window.dispatchEvent(new CustomEvent('x'));
    window.removeEventListener('x', listener);
    window.removeEventListener('x', listener);
    window.dispatchEvent(new CustomEvent('x'));
    window.addEventListener('x', listener);
    window.dispatchEvent(new CustomEvent('x'));
  },
  'uses one listener for several types and targets': (log) => {
    const listener = (e: Event) => log(e.type, e.currentTarget === document);
    for (const target of [window, document]) {
      for (const type of ['x', 'y', 'z']) target.addEventListener(type, listener);
    }
    window.removeEventListener('y', listener);
    for (const type of ['x', 'y', 'z']) document.dispatchEvent(new Event(type, { bubbles: true }));
  },
  'supports once': (log) => {
    const listener = () => log('once');
    window.addEventListener('x', listener, { once: true });
    window.dispatchEvent(new CustomEvent('x'));
    window.dispatchEvent(new CustomEvent('x'));
    window.addEventListener('x', listener, { once: true });
    window.dispatchEvent(new CustomEvent('x'));
  },
  'supports signal': (log) => {
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener('x', () => log('called'), { signal });
    window.dispatchEvent(new CustomEvent('x'));
    controller.abort();
    window.dispatchEvent(new CustomEvent('x'));
    window.addEventListener('x', () => log('too late'), { signal });
    window.dispatchEvent(new CustomEvent('x'));
  },
  'captures and bubbles through the document': (log) => {
    const button = document.body.appendChild(document.createElement('button'));
    window.addEventListener('x', () => log('window'));
    window.addEventListener('x', () => log('window capture'), true);
    document.addEventListener('x', function (this: unknown) {
      log('document', this === document);
    });
    button.addEventListener('x', () => log('button'));
    button.dispatchEvent(new CustomEvent('x', { bubbles: true }));
    button.dispatchEvent(new CustomEvent('x'));
  },
  'stops where a listener says so': (log) => {
    document.addEventListener('x', () => log('one'));
    document.addEventListener('x', (e) => e.stopImmediatePropagation());
    document.addEventListener('x', () => log('two'));
    window.addEventListener('x', () => log('window'));
    document.dispatchEvent(new CustomEvent('x', { bubbles: true }));
  },
  'supports listener objects, also when changed later': (log) => {
    const listener = {
      name: 'mine',
      handleEvent(this: { name: string }) {
        log(this.name);
      },
    };
    window.addEventListener('x', listener);
    window.dispatchEvent(new CustomEvent('x'));
    listener.handleEvent = () => log('changed');
    window.dispatchEvent(new CustomEvent('x'));
    window.removeEventListener('x', listener);
    window.dispatchEvent(new CustomEvent('x'));
  },
  'ignores null and refuses other values': (log) => {
    window.addEventListener('x', null as never);
    window.removeEventListener('x', null as never);
    window.dispatchEvent(new CustomEvent('x'));
    for (const run of [
      () => window.addEventListener('x', 'text' as never),
      () => (window.addEventListener as () => void)(),
      () => window.dispatchEvent({ type: 'x' } as never),
      () => EventTarget.prototype.addEventListener.call({} as never, 'x', () => {}),
    ]) {
      try {
        run();
        log('no error');
      } catch (error) {
        log(String(error));
      }
    }
  },
  'keeps going after a listener throws': (log) => {
    window.addEventListener('error', (e) => log('error', e.message));
    window.addEventListener('x', () => {
      throw new Error('boom');
    });
    window.addEventListener('x', () => log('next'));
    log(window.dispatchEvent(new CustomEvent('x')));
  },
  'nests, but not with the same event': (log) => {
    const event = new CustomEvent('x');
    window.addEventListener('y', () => log('y'));
    window.addEventListener('x', () => {
      window.dispatchEvent(new CustomEvent('y'));
      try {
        window.dispatchEvent(event);
      } catch (error) {
        log((error as DOMException).name);
      }
    });
    window.dispatchEvent(event);
    window.dispatchEvent(event);
  },
  'changes to the listeners during an event count like in the browser': (log) => {
    const second = () => log('second');
    window.addEventListener('x', () => {
      log('first');
      window.removeEventListener('x', second);
      window.addEventListener('x', () => log('added'));
    });
    window.addEventListener('x', second);
    window.dispatchEvent(new CustomEvent('x'));
    window.dispatchEvent(new CustomEvent('x'));
  },
  'supports event buses built on EventTarget': (log) => {
    class Bus extends EventTarget {
      emit(n: number) {
        this.dispatchEvent(new CustomEvent('x', { detail: n }));
      }
    }
    const bus = new Bus();
    bus.addEventListener('x', (e) => log((e as CustomEvent).detail, e.target === bus));
    bus.emit(1);
  },
};

for (const [name, code] of Object.entries(cases)) {
  test(name, async ({ context }) => {
    await serve(context, {});
    const native = await context.newPage();
    await native.goto(ORIGIN);
    const { page } = await openNode(context, 'a', { events: '^[xy]$' });
    await runCase(native, code);
    await runCase(page, code);
    const expected = await logged(native);
    expect(expected).not.toHaveLength(0);
    expect(await logged(page)).toEqual(expected);
  });
}
