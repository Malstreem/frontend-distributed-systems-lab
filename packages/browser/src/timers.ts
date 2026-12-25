import type { NodeAction, NodeId, TimerId } from '@frontquake/core/protocol';
import type { Apps } from './apps.js';
import { replace } from './replace.js';

const FRAME_MS = 16;
/** Browsers slow down timers that keep setting each other. Without this, time could stop. */
const MAX_FAST_NESTING = 5;
const NESTED_MIN_MS = 4;

/** `setTimeout` and `setInterval` share their handles, the others do not. */
type Kind = 'timeout' | 'frame' | 'idle';

interface Timer {
  readonly id: TimerId;
  readonly node: NodeId;
  /** What the application got back. An interval keeps its handle, but not its id. */
  readonly handle: number;
  readonly kind: Kind;
  readonly callback: () => void;
  /** How many timers in a row led to this one. */
  readonly nesting: number;
  readonly everyMs: number | undefined;
}

interface TimerContext {
  readonly apps: Apps;
  readonly act: (action: NodeAction) => void;
  readonly nextId: (prefix: string) => string;
}

/** Holds the page's timers and its clock. Neither moves unless the coordinator says so. */
export class Timers {
  #nowMs: number;
  #clockMs: number;
  readonly #startMs: number;
  readonly #context: TimerContext;
  readonly #waiting = new Map<TimerId, Timer>();
  readonly #handles = new Map<number, Timer>();
  #lastHandle = 0;
  #nesting = 0;
  readonly #nextTask = new MessageChannel();

  constructor(context: TimerContext, startMs: number) {
    this.#context = context;
    this.#startMs = this.#nowMs = this.#clockMs = startMs;
    this.#nextTask.port1.onmessage = () => (this.#nesting = 0);
  }

  /** What the page's clock shows. */
  get clockMs(): number {
    return this.#clockMs;
  }

  /**
   * Moves to the virtual time of a step. The clock always moves a little, because apps rely on
   * time passing: Vue ignores an event if its handler was added in the same millisecond.
   */
  startStep(nowMs: number): void {
    this.#nowMs = nowMs;
    this.#clockMs = Math.max(nowMs, this.#clockMs + 1);
  }

  setTimeout(callback: () => void, delayMs: number): number {
    return this.#set('timeout', callback, delayMs);
  }

  setInterval(callback: () => void, everyMs: number): number {
    return this.#set('timeout', callback, everyMs, { everyMs });
  }

  /** All callbacks of one frame get the same time, however long the others took. */
  requestFrame(callback: FrameRequestCallback): number {
    const run = () => callback.call(window, this.#nowMs - this.#startMs);
    return this.#set('frame', run, FRAME_MS - (this.#nowMs % FRAME_MS));
  }

  requestIdle(callback: () => void): number {
    return this.#set('idle', callback, 1);
  }

  clear(kind: Kind, handle: number): void {
    const timer = this.#handles.get(handle);
    if (timer?.kind !== kind) return;
    this.#remove(timer);
    this.#context.act({ type: 'timer-clear', timer: timer.id });
  }

  /** Runs a waiting timer. Its errors reach the application the way they normally do. */
  fire(id: TimerId): void {
    const timer = this.#waiting.get(id);
    // Cleared by a stray action the coordinator has not seen yet. The reply reports it.
    if (!timer) return;
    const { node, kind, callback, handle, nesting, everyMs } = timer;
    this.#remove(timer);
    // Lasts until the next task, so it covers microtasks. Requested before the callback runs,
    // because no task the callback starts may come first.
    this.#nesting = nesting;
    this.#nextTask.port2.postMessage(null);
    // Chromium schedules the next run before the callback, unlike the specification.
    if (everyMs !== undefined) this.#set(kind, callback, everyMs, { node, everyMs, handle });
    try {
      this.#context.apps.run({ node }, callback);
    } catch (error) {
      reportError(error);
    }
  }

  #set(
    kind: Kind,
    callback: () => void,
    requestedMs: number,
    {
      node = this.#context.apps.current(),
      handle = ++this.#lastHandle,
      everyMs,
    }: { node?: NodeId; handle?: number; everyMs?: number } = {},
  ): number {
    const { act, nextId } = this.#context;
    const nested = kind === 'timeout' && this.#nesting > MAX_FAST_NESTING;
    const delayMs = nested ? Math.max(requestedMs, NESTED_MIN_MS) : requestedMs;
    const id = nextId(`${node}/t`);
    const nesting = kind === 'timeout' ? this.#nesting + 1 : 0;
    const timer: Timer = { id, node, handle, kind, callback, nesting, everyMs };
    this.#waiting.set(id, timer);
    this.#handles.set(handle, timer);
    act({ type: 'timer-set', timer: { id, node, delayMs } });
    return handle;
  }

  #remove({ id, handle }: Timer): void {
    this.#waiting.delete(id);
    this.#handles.delete(handle);
  }
}

/** Puts `timers` in place of the window's own. */
export function installTimers(timers: Timers): void {
  const { requestAnimationFrame, requestIdleCallback } = window;

  const replaceSetter = (
    name: 'setTimeout' | 'setInterval',
    set: (callback: () => void, delayMs: number) => number,
  ) => {
    const native = window[name] as unknown as () => number;
    replace(window, name, (...all: [handler?: unknown, delay?: unknown, ...args: unknown[]]) => {
      // Fails with the browser's own message.
      if (all.length === 0) return native.call(window);
      const [handler, delay, ...args] = all;
      const callback = toCallback(handler);
      // The conversion browsers use: whole numbers only, and anything too large wraps around.
      const delayMs = Math.max(0, (delay as number) | 0);
      return set(() => callback.apply(window, args), delayMs);
    });
  };
  replaceSetter('setTimeout', (callback, delayMs) => timers.setTimeout(callback, delayMs));
  replaceSetter('setInterval', (callback, everyMs) => timers.setInterval(callback, everyMs));
  for (const name of ['clearTimeout', 'clearInterval']) {
    replace(window, name, (handle: unknown) => timers.clear('timeout', (handle as number) | 0));
  }

  replace(window, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
    if (typeof callback !== 'function') return requestAnimationFrame.call(window, callback);
    return timers.requestFrame(callback);
  });
  replace(window, 'cancelAnimationFrame', (handle: number) => timers.clear('frame', handle | 0));

  if (!requestIdleCallback) return;
  const deadline: IdleDeadline = { didTimeout: false, timeRemaining: () => 50 };
  replace(window, 'requestIdleCallback', (callback: IdleRequestCallback) => {
    if (typeof callback !== 'function') return requestIdleCallback.call(window, callback);
    return timers.requestIdle(() => callback.call(window, deadline));
  });
  replace(window, 'cancelIdleCallback', (handle: number) => timers.clear('idle', handle | 0));
}

/** Limits requests in virtual time. Only of use if requests are controlled too. */
export function installSignalTimeout(timers: Timers): void {
  const nativeTimeout = AbortSignal.timeout;
  replace(AbortSignal, 'timeout', (delayMs: number) => {
    // Checks the delay, and fails with the browser's own message.
    nativeTimeout.call(AbortSignal, delayMs);
    const controller = new AbortController();
    const reason = () => new DOMException('signal timed out', 'TimeoutError');
    timers.setTimeout(() => controller.abort(reason()), Math.trunc(delayMs));
    return controller.signal;
  });
}

/** Browsers still accept source code in place of a function. */
function toCallback(handler: unknown): (this: unknown, ...args: unknown[]) => unknown {
  if (typeof handler === 'function') return handler as () => unknown;
  const source = String(handler);
  const globalEval = eval;
  return () => globalEval(source) as unknown;
}
