import {
  BOOT_STEP,
  PROTOCOL_VERSION,
  type EndpointId,
  type MessageId,
  type NodeAction,
  type NodeEffects,
  type NodeRuntime,
  type RuntimeConfig,
  type TimerId,
} from '@fds/core/protocol';
import type { ChannelContext, Endpoint } from './channel.js';
import { Timers } from './timers.js';

/**
 * Consecutive tasks without activity before a page counts as quiet. Frameworks split one
 * update over several tasks. A small React app with chained effects was measured to need 4.
 */
const QUIET_TASKS = 10;
/** A page still busy after this many tasks is reported instead of waited for. */
const MAX_TASKS = 1000;
/** Continuations of a timer callback, such as code after an `await`, still belong to it. */
const TIMER_MICROTASKS = 50;

export class Runtime implements NodeRuntime, ChannelContext {
  readonly version = PROTOCOL_VERSION;
  readonly node: string;
  readonly runId: string;
  readonly endpoints = new Map<EndpointId, Endpoint>();
  readonly timers = new Timers(this);

  readonly #arrivalTimeoutMs: number;
  readonly #setTimeout = window.setTimeout.bind(window);
  readonly #clearTimeout = window.clearTimeout.bind(window);
  readonly #taskChannel = new MessageChannel();

  /** Everything since the last reply. */
  #actions: NodeAction[] = [];
  #actionCount = 0;
  readonly #unmanaged = new Set<string>();
  /** Open from installation, so what a page does while loading belongs to a step. */
  #step: number | null = BOOT_STEP;
  #timerCallbacks = 0;

  constructor({ node, runId, arrivalTimeoutMs }: RuntimeConfig) {
    this.node = node;
    this.runId = runId;
    this.#arrivalTimeoutMs = arrivalTimeoutMs;
  }

  // ---- Reported by the page ---------------------------------------------------------

  readonly act = (action: NodeAction): void => {
    this.#actionCount++;
    const stray = this.#step === null || this.#timerCallbacks > 0;
    this.#actions.push(stray ? { ...action, stray } : action);
  };

  /** Reported once per kind, since a worker may send any number of messages. */
  readonly unmanaged = (what: string): void => {
    if (this.#unmanaged.has(what)) return;
    this.#unmanaged.add(what);
    this.act({ type: 'unmanaged', node: this.node, what });
  };

  error(message: string): void {
    this.act({ type: 'error', node: this.node, message });
  }

  /** Marks everything a timer callback does as uncontrolled, even while a step is open. */
  readonly timerCallback = <A extends unknown[], R>(callback: (...args: A) => R) => {
    const { enterTimer } = this;
    return function (this: unknown, ...args: A): R {
      enterTimer();
      return callback.apply(this, args);
    };
  };

  readonly enterTimer = (): void => {
    this.#timerCallbacks++;
    // Microtasks all run before the next task, so this cannot affect unrelated code.
    const leave = (remaining: number): void => {
      if (remaining === 0) this.#timerCallbacks--;
      else void Promise.resolve(remaining - 1).then(leave);
    };
    leave(TIMER_MICROTASKS);
  };

  // ---- Commands ---------------------------------------------------------------------

  beginStep(step: number, nowMs: number): void {
    this.#requireNoStep();
    this.#step = step;
    this.timers.nowMs = nowMs;
  }

  async endStep(step: number): Promise<NodeEffects> {
    if (this.#step !== step) {
      throw new Error(`${this.node} is in step ${this.#step}, not ${step}. ${RELOADED}`);
    }
    await this.#untilQuiet();
    this.#step = null;
    return this.takeActions();
  }

  async deliver(
    step: number,
    to: EndpointId,
    msgId: MessageId,
    keep: boolean,
    nowMs: number,
  ): Promise<NodeEffects> {
    this.#requireNoStep();
    const endpoint = this.endpoints.get(to);
    // Closed by a stray action the coordinator has not seen yet. This reply reports it.
    if (!endpoint) return this.takeActions();
    const payload = await this.#withTimeout(
      endpoint.take(msgId, keep),
      `Message ${msgId} did not arrive at ${to}`,
    );
    this.beginStep(step, nowMs);
    if (this.endpoints.has(to)) endpoint.dispatch(payload);
    return this.endStep(step);
  }

  async fire(step: number, timer: TimerId, nowMs: number): Promise<NodeEffects> {
    this.beginStep(step, nowMs);
    this.timers.fire(timer);
    return this.endStep(step);
  }

  discard(to: EndpointId, msgId: MessageId): void {
    this.endpoints.get(to)?.discard(msgId);
  }

  takeActions(): NodeEffects {
    return this.#actions.splice(0);
  }

  #requireNoStep(): void {
    if (this.#step === null) return;
    throw new Error(`${this.node} is still in step ${this.#step}. ${RELOADED}`);
  }

  // ---- Waiting ----------------------------------------------------------------------

  async #untilQuiet(): Promise<void> {
    let seen = this.#actionCount;
    const connected = new Set<Endpoint>();
    for (let task = 0, quiet = 0; quiet < QUIET_TASKS; task++) {
      if (task === MAX_TASKS) {
        this.unmanaged('a page that never goes quiet');
        return;
      }
      for (const endpoint of this.endpoints.values()) {
        if (connected.has(endpoint)) continue;
        // Another page may send in the very next step, so the browser must know this one.
        await this.#withTimeout(endpoint.connected, `${endpoint.id} did not connect`);
        connected.add(endpoint);
      }
      await this.#nextTask();
      quiet = this.#actionCount === seen ? quiet + 1 : 0;
      seen = this.#actionCount;
    }
  }

  #nextTask(): Promise<void> {
    const { port1, port2 } = this.#taskChannel;
    return new Promise((resolve) => {
      port1.onmessage = () => resolve();
      port2.postMessage(null);
    });
  }

  #withTimeout<T>(promise: Promise<T>, problem: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = this.#setTimeout(
        () => reject(new Error(`${problem} within ${this.#arrivalTimeoutMs} ms`)),
        this.#arrivalTimeoutMs,
      );
      promise.then(resolve, reject).finally(() => this.#clearTimeout(timer));
    });
  }
}

const RELOADED = 'Did the page navigate or reload? That is not supported during a run.';
