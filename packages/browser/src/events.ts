import type { EventId, NodeAction, NodeId } from '@frontquake/core/protocol';
import type { Apps } from './apps.js';
import { preview } from './preview.js';
import { replace } from './replace.js';

export interface EventContext {
  readonly apps: Apps;
  readonly act: (action: NodeAction) => void;
  readonly nextId: (prefix: string) => string;
}

/**
 * Records events whose type matches `types`, on any target. The browser still delivers them:
 * `dispatchEvent` runs all listeners before it returns, and apps rely on that.
 */
export function installEvents(types: RegExp, { apps, act, nextId }: EventContext): void {
  const { addEventListener, removeEventListener, dispatchEvent } = EventTarget.prototype;
  const sent = new WeakMap<Event, EventId>();
  /**
   * One wrapper for each listener, whoever adds it. So the browser itself can tell duplicates,
   * and `once`, `signal`, `capture` and removal need no work from us.
   */
  const wrappers = new WeakMap<object, Wrapper>();

  const wrap = (listener: object): Wrapper => {
    const existing = wrappers.get(listener);
    if (existing) return existing;
    const owners = new WeakMap<EventTarget, Map<string, NodeId>>();
    const wrapper: Wrapper = {
      owners,
      run(this: unknown, event: Event) {
        const node = owners.get(event.currentTarget!)!.get(event.type)!;
        const id = sent.get(event);
        if (id !== undefined) act({ type: 'event-received', event: id, node });
        apps.runListener({ node, ...(id !== undefined && { event: id }) }, () => {
          if (typeof listener === 'function') listener.call(this, event);
          else (listener as EventListenerObject).handleEvent(event);
        });
      },
    };
    wrappers.set(listener, wrapper);
    return wrapper;
  };
  const isRecorded = (type: unknown, listener: unknown): listener is object =>
    types.test(String(type)) &&
    (typeof listener === 'function' || (typeof listener === 'object' && listener !== null));

  replace(
    EventTarget.prototype,
    'addEventListener',
    function (this: EventTarget | undefined, ...args: Parameters<typeof addEventListener>) {
      const [type, listener, options, ...rest] = args;
      if (!isRecorded(type, listener)) return addEventListener.apply(this, args);
      const { owners, run } = wrap(listener);
      const node = apps.current();
      addEventListener.apply(this, [type, run, options, ...rest] as never);
      if (typeof options === 'object' && options?.signal?.aborted) return;
      const target = this ?? window;
      const byType = owners.get(target) ?? new Map<string, NodeId>();
      owners.set(target, byType.set(String(type), node));
      act({ type: 'listen', node, name: String(type) });
    },
  );

  replace(
    EventTarget.prototype,
    'removeEventListener',
    function (this: EventTarget | undefined, ...args: Parameters<typeof removeEventListener>) {
      const [type, listener, ...rest] = args;
      if (!isRecorded(type, listener)) return removeEventListener.apply(this, args);
      removeEventListener.apply(this, [type, wrap(listener).run, ...rest] as never);
    },
  );

  replace(
    EventTarget.prototype,
    'dispatchEvent',
    function (this: EventTarget | undefined, ...args: [event: Event]) {
      const [event] = args;
      // The browser refuses an event that is still being dispatched.
      const isNew = event instanceof Event && event.eventPhase === Event.NONE;
      if (isNew && types.test(event.type)) {
        const node = apps.current();
        const id = nextId(`${node}/e`);
        sent.set(event, id);
        const detail = event instanceof CustomEvent ? preview(event.detail) : null;
        act({ type: 'event', event: { id, node, name: event.type, preview: detail } });
      }
      return dispatchEvent.apply(this as EventTarget, args);
    },
  );
}

interface Wrapper {
  /** Who added the listener, for each target and event type. */
  readonly owners: WeakMap<EventTarget, Map<string, NodeId>>;
  readonly run: (this: unknown, event: Event) => void;
}
