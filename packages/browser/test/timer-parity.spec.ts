import type { NodeEffects } from '@fds/core/protocol';
import {
  expect,
  logged,
  openNode,
  ORIGIN,
  runCase,
  serve,
  test,
  type Cases,
  type Node,
} from './pages.js';

/** Delays are far apart where the order depends on them, so that real timers are reliable. */
const cases: Cases = {
  'fires by due time, then in the order they were set': (log) => {
    setTimeout(() => log('60'), 60);
    setTimeout(() => log('20 first'), 20);
    setTimeout(() => log('20 second'), 20);
    setTimeout(() => log('none'));
    setTimeout(() => log('0'), 0);
    log('now');
  },
  'passes arguments and this': (log) => {
    setTimeout(
      function (this: unknown, ...args: unknown[]) {
        log(this === window, ...args);
      },
      0,
      'a',
      2,
    );
    const id = setInterval(
      (x: string) => {
        log(x);
        clearInterval(id);
      },
      20,
      'interval',
    );
  },
  'converts unusual delays': (log) => {
    const set = setTimeout as (callback: () => void, delay?: unknown) => number;
    set(() => log('100'), 100);
    for (const delay of [
      -5,
      NaN,
      null,
      'x',
      2 ** 32,
      2 ** 31,
      {},
      '40',
      40.9,
      { valueOf: () => 40 },
    ])
      set(() => log(typeof delay, String(delay)), delay);
  },
  'clears timers of both kinds with either function': (log) => {
    const timeout = setTimeout(() => log('timeout'), 0);
    const interval = setInterval(() => log('interval'), 0);
    clearInterval(timeout);
    clearTimeout(interval);
    clearTimeout(timeout);
    for (const nothing of [undefined, 0, -1, 99_999]) clearTimeout(nothing);
    setTimeout(() => log('rest'), 20);
  },
  'lets a callback clear itself and others': (log) => {
    const self: number = window.setTimeout(() => {
      log('self');
      clearTimeout(self);
      clearTimeout(other);
    }, 20);
    const other = window.setTimeout(() => log('other'), 60);
    let runs = 0;
    const interval = setInterval(() => {
      log('interval', ++runs);
      if (runs === 3) clearInterval(interval);
    }, 25);
  },
  'schedules an interval again before running its callback': (log) => {
    let runs = 0;
    const interval = setInterval(() => {
      log('interval');
      if (++runs === 1) setTimeout(() => log('timeout'), 30);
      else clearInterval(interval);
    }, 30);
  },
  'runs microtasks before the next timer': (log) => {
    setTimeout(async () => {
      log('first');
      await null;
      await null;
      log('first, later');
    }, 20);
    setTimeout(() => log('second'), 20);
  },
  'slows down timers that keep setting each other': async (log) => {
    // After six quick ones, a new timer waits 4 ms, so one set earlier for 2 ms overtakes it.
    const chain = (left: number, done: () => void) =>
      void setTimeout(() => (left === 1 ? done() : chain(left - 1, done)), 0);
    for (const length of [5, 6]) {
      await new Promise<void>((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () =>
          chain(length, () => {
            const order: string[] = [];
            const finish = (name: string) => {
              if (order.push(name) < 2) return;
              log(length, ...order);
              resolve();
            };
            void Promise.resolve().then(() => setTimeout(() => finish('quick'), 0));
            const later = new MessageChannel();
            later.port1.onmessage = () => setTimeout(() => finish('other'), 1);
            later.port2.postMessage(null);
          });
        port2.postMessage(null);
      });
    }
  },
  'reports errors and carries on': (log) => {
    window.addEventListener('error', (e) => log(e.message, e.error?.name));
    let runs = 0;
    const interval = setInterval(() => {
      if (++runs === 2) clearInterval(interval);
      throw new TypeError(`run ${runs}`);
    }, 20);
    setTimeout('window.logged.push("source"); undefinedName', 60);
  },
  'rejects invalid calls': (log) => {
    const attempt = (name: string, ...args: unknown[]) => {
      try {
        log(
          name,
          typeof (window as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(
            ...args,
          ),
        );
      } catch (error) {
        log((error as Error).name, (error as Error).message);
      }
    };
    attempt('setTimeout');
    attempt('setInterval');
    attempt('setTimeout', null);
    attempt('requestAnimationFrame', null);
    attempt('requestIdleCallback', 5);
    attempt('clearTimeout');
  },
  'runs animation callbacks frame by frame': (log) => {
    const times: number[] = [];
    requestAnimationFrame((time) => {
      times.push(time);
      log('first', typeof time);
      cancelAnimationFrame(third);
      requestAnimationFrame((next) => {
        log('next frame', next > time, times[1] === time);
      });
    });
    requestAnimationFrame((time) => {
      times.push(time);
      log('second');
    });
    const third = requestAnimationFrame(() => log('third'));
    cancelAnimationFrame(requestAnimationFrame(() => log('cancelled')));
  },
  'runs idle callbacks with a deadline': (log) => {
    requestIdleCallback((deadline) => log(deadline.didTimeout, deadline.timeRemaining() > 0));
    cancelIdleCallback(requestIdleCallback(() => log('cancelled')));
  },
  'keeps handles of different kinds apart': (log) => {
    const timeout = setTimeout(() => log('timeout'), 20) as unknown as number;
    cancelAnimationFrame(timeout);
    cancelIdleCallback(timeout);
    log(timeout > 0, Number.isInteger(timeout));
  },
  'keeps Date working': (log) => {
    const day = new Date(2024, 1, 29, 12);
    log(day.getMonth(), new Date(5).getTime(), new Date('2024-02-29').toISOString());
    log(Date.UTC(2024, 0), Date.parse('2024-01-01'), new Date(NaN).getTime());
    log(Date.name, Date.length);
    log(
      day instanceof Date,
      day.constructor === Date,
      new (day.constructor as DateConstructor)(5) instanceof Date,
    );
    log(typeof (Date as unknown as (n: number) => string)(5), Date() === new Date().toString());
    log(Object.prototype.toString.call(new Date()), structuredClone(day).getTime() === +day);
    class Special extends Date {
      twice() {
        return this.getTime() * 2;
      }
    }
    log(new Special(4).twice(), new Special() instanceof Special, Special.now() > 0);
  },
  'agrees with itself about the time': (log) => {
    const [before, started] = [Date.now(), performance.now()];
    log(Math.abs(performance.timeOrigin + performance.now() - Date.now()) < 5);
    setTimeout(() => {
      log(Date.now() - before >= 49, performance.now() - started >= 49);
      log(Math.abs(Date.now() - before - (performance.now() - started)) < 5);
      log(new Date().getTime() - before < 1000);
    }, 50);
  },
};

/** Fires every timer in the order the coordinator would. */
async function fireAll({ runtime }: Node): Promise<void> {
  const waiting = new Map<string, number>();
  let step = 1;
  let now = 0;
  const apply = (effects: NodeEffects) => {
    for (const action of effects) {
      expect(action.stray).toBeUndefined();
      if (action.type === 'timer-set') waiting.set(action.timer.id, now + action.timer.delayMs);
      if (action.type === 'timer-clear') expect(waiting.delete(action.timer)).toBe(true);
    }
  };
  apply(await runtime.endStep(step));
  while (waiting.size > 0) {
    expect(step).toBeLessThan(100);
    // Sorting is stable, and a map keeps the order in which the timers were set.
    const [id, due] = [...waiting].sort(([, a], [, b]) => a - b)[0]!;
    waiting.delete(id);
    now = due;
    apply(await runtime.fire(++step, id, now));
  }
}

for (const [name, code] of Object.entries(cases)) {
  test(name, async ({ context }) => {
    await serve(context, {});
    const native = await context.newPage();
    await native.goto(ORIGIN);
    await runCase(native, code);
    await native.waitForTimeout(300);
    const expected = await logged(native);
    await native.close();
    expect(expected).not.toEqual([]);

    const node = await openNode(context, 'a', { virtualTime: { startDateMs: 1_735_689_600_000 } });
    await node.runtime.endStep(0);
    await node.runtime.beginStep(1, 0);
    await runCase(node.page, code);
    await fireAll(node);
    expect(await logged(node.page)).toEqual(expected);
  });
}
