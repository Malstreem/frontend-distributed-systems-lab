import type { EndpointId, MessageId, NodeAction, NodeId } from '@frontquake/core/protocol';
import type { Apps } from './apps.js';
import { preview } from './preview.js';

/** What actually travels over the native channel. */
type Envelope =
  | { readonly kind: 'message'; readonly msgId: MessageId; readonly payload: unknown }
  /** Sent by an endpoint to itself, to learn when the browser has connected it. */
  | { readonly kind: 'ping'; readonly endpoint: EndpointId };

export interface ChannelContext {
  readonly apps: Apps;
  readonly runId: string;
  readonly endpoints: Map<EndpointId, Endpoint>;
  act(action: NodeAction): void;
  nextId(prefix: string): string;
  unmanaged(what: string, node: NodeId): void;
}

/** One open channel object. Holds what it receives until told to dispatch it. */
export class Endpoint {
  /** Resolves once messages from other pages can reach this endpoint, or it was closed. */
  readonly connected: Promise<void>;

  readonly #native: BroadcastChannel;
  readonly #foreign: BroadcastChannel;
  readonly #held = new Map<MessageId, { readonly payload: unknown }>();
  readonly #unwanted = new Set<MessageId>();
  readonly #arrivals = new Map<MessageId, () => void>();
  #setConnected!: () => void;

  constructor(
    Native: typeof BroadcastChannel,
    readonly id: EndpointId,
    readonly node: NodeId,
    readonly name: string,
    readonly dispatch: (payload: unknown) => void,
    { runId, unmanaged }: ChannelContext,
  ) {
    this.connected = new Promise((resolve) => (this.#setConnected = resolve));
    // Envelopes use a name of their own, so code we do not control never sees one.
    const wireName = `frontquake:${runId}:${name}`;
    this.#native = new Native(wireName);
    this.#native.onmessage = ({ data }: MessageEvent<Envelope>) => this.#receive(data);
    this.#foreign = new Native(name);
    this.#foreign.onmessage = () => unmanaged(`a sender on channel "${name}"`, node);

    const ping: Envelope = { kind: 'ping', endpoint: id };
    const pinger = new Native(wireName);
    pinger.postMessage(ping);
    void this.connected.then(() => pinger.close());
  }

  /** Throws `DataCloneError` for payloads that cannot be sent. */
  send(msgId: MessageId, payload: unknown): void {
    const envelope: Envelope = { kind: 'message', msgId, payload };
    this.#native.postMessage(envelope);
  }

  /** Resolves with a payload once it has arrived. */
  async take(msgId: MessageId, keep: boolean): Promise<unknown> {
    if (!this.#held.has(msgId)) {
      await new Promise<void>((resolve) => this.#arrivals.set(msgId, resolve));
    }
    const { payload } = this.#held.get(msgId)!;
    if (keep) return structuredClone(payload);
    this.#held.delete(msgId);
    return payload;
  }

  /** The message may not have arrived yet. */
  discard(msgId: MessageId): void {
    if (!this.#held.delete(msgId)) this.#unwanted.add(msgId);
  }

  close(): void {
    this.#native.close();
    this.#foreign.close();
    this.#setConnected();
  }

  #receive(envelope: Envelope): void {
    if (envelope.kind === 'ping') {
      if (envelope.endpoint === this.id) this.#setConnected();
      return;
    }
    const { msgId, payload } = envelope;
    if (this.#unwanted.delete(msgId)) return;
    this.#held.set(msgId, { payload });
    this.#arrivals.get(msgId)?.();
    this.#arrivals.delete(msgId);
  }
}

/** Creates the class that replaces `BroadcastChannel` in the page. */
export function createChannelClass(
  Native: typeof BroadcastChannel,
  context: ChannelContext,
): typeof BroadcastChannel {
  const { apps, endpoints, act, nextId } = context;
  // The page may record events later, but these are messages.
  const { dispatchEvent } = EventTarget.prototype;

  type Handler = ((this: BroadcastChannel, event: MessageEvent) => unknown) | null;

  class ManagedChannel extends EventTarget {
    readonly #endpoint: Endpoint;
    readonly #handlers = new Map<string, { current: Handler }>();

    constructor(...args: [name?: string]) {
      super();
      if (args.length === 0) {
        throw new TypeError(
          "Failed to construct 'BroadcastChannel': 1 argument required, but only 0 present.",
        );
      }
      const name = `${args[0]}`;
      const node = apps.current();
      const id = nextId(`${node}/ep`);
      const dispatch = (data: unknown) => {
        const event = new MessageEvent('message', { data, origin: location.origin });
        // The constructor turns undefined into null, but a native message keeps it.
        if (data === undefined) Object.defineProperty(event, 'data', { value: undefined });
        apps.run({ node }, () => dispatchEvent.call(this, event));
      };
      this.#endpoint = new Endpoint(Native, id, node, name, dispatch, context);
      endpoints.set(id, this.#endpoint);
      act({ type: 'open', endpoint: { id, node, channel: name } });
    }

    get name(): string {
      return this.#endpoint.name;
    }

    postMessage(...args: [message?: unknown]): void {
      if (args.length === 0) {
        throw new TypeError(
          "Failed to execute 'postMessage' on 'BroadcastChannel': 1 argument required, but only 0 present.",
        );
      }
      const { id, node, name } = this.#endpoint;
      if (!endpoints.has(id)) {
        throw new DOMException(
          "Failed to execute 'postMessage' on 'BroadcastChannel': Channel is closed",
          'InvalidStateError',
        );
      }
      const msgId = nextId(`${node}:`);
      this.#endpoint.send(msgId, args[0]);
      const send = { msgId, from: id, channel: name, preview: preview(args[0]) };
      act({ type: 'send', send });
    }

    close(): void {
      const { id } = this.#endpoint;
      if (!endpoints.delete(id)) return;
      this.#endpoint.close();
      act({ type: 'close', endpoint: id });
    }

    get onmessage(): Handler {
      return this.#handler('message');
    }
    set onmessage(handler: Handler) {
      this.#setHandler('message', handler);
    }

    get onmessageerror(): Handler {
      return this.#handler('messageerror');
    }
    set onmessageerror(handler: Handler) {
      this.#setHandler('messageerror', handler);
    }

    #handler(type: string): Handler {
      return this.#handlers.get(type)?.current ?? null;
    }

    /** As in browsers, a handler keeps its place among the listeners when replaced. */
    #setHandler(type: string, handler: Handler): void {
      const current = typeof handler === 'function' ? handler : null;
      const slot = this.#handlers.get(type);
      if (slot) {
        slot.current = current;
        return;
      }
      if (!current) return;
      const created: { current: Handler } = { current };
      this.#handlers.set(type, created);
      this.addEventListener(type, (event) =>
        created.current?.call(this as unknown as BroadcastChannel, event as MessageEvent),
      );
    }

    get [Symbol.toStringTag](): string {
      return 'BroadcastChannel';
    }
  }

  Object.defineProperty(ManagedChannel, 'name', { value: 'BroadcastChannel' });
  return ManagedChannel as unknown as typeof BroadcastChannel;
}
