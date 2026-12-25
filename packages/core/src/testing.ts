import { snapshot } from './json.js';
import type {
  EndpointId,
  EndpointRecord,
  EventId,
  Json,
  MessageId,
  NodeAction,
  NodeEffects,
  NodeId,
  RequestId,
  TimerId,
} from './protocol.js';
import type { NodeHost, TransportGuarantees } from './types.js';

export interface MemoryChannel {
  /** Throws if the channel is closed, like `BroadcastChannel`. */
  post(message: Json): void;
  close(): void;
}

export interface MemoryTimer {
  /** Does nothing once the timer has fired, like `clearTimeout`. */
  clear(): void;
}

export interface MemoryRequest {
  readonly url: string;
  /** Default `GET`. */
  readonly method?: string;
  readonly body?: Json;
}

export interface MemoryAnswer {
  readonly status: number;
  readonly body?: Json;
}

export interface MemoryPendingRequest {
  /** Neither callback runs any more. Does nothing once one of them has. */
  abort(): void;
}

export interface MemoryNodeContext {
  readonly node: NodeId;
  open(channel: string, onMessage: (message: Json) => void): MemoryChannel;
  /** Virtual time of the current step. */
  now(): number;
  setTimer(work: () => void, delayMs: number): MemoryTimer;
  /** Calls the listeners on this page before it returns, like `window.dispatchEvent`. */
  emit(name: string, detail?: Json): void;
  /** Returns a function that stops listening. */
  listen(name: string, listener: (detail: Json) => void): () => void;
  /** Like `fetch`: an error status is an answer too, only a broken connection is an error. */
  request(
    request: MemoryRequest,
    onAnswer: (answer: MemoryAnswer) => void,
    onError?: () => void,
  ): MemoryPendingRequest;
  /** Runs work outside any step, as a source that is not controlled would. */
  defer(work: () => void): void;
}

export interface MemoryApp {
  readonly ops: Readonly<Record<string, (args: Json) => Json | void>>;
  observe(): Json;
}

export interface MemoryHost extends NodeHost {
  /** Messages held for delivery. Zero after a run that delivered or dropped everything. */
  readonly heldCount: number;
}

interface Listener {
  readonly node: NodeId;
  readonly name: string;
  readonly run: (detail: Json) => void;
}

interface OpenRequest {
  readonly node: NodeId;
  readonly request: MemoryRequest;
  readonly onAnswer: (answer: MemoryAnswer) => void;
  readonly onError: () => void;
  answer?: MemoryAnswer;
}

interface Endpoint extends EndpointRecord {
  readonly onMessage: (message: Json) => void;
  readonly inbox: Map<MessageId, Json>;
}

const unhandled = (): void => {
  throw new Error('Nothing handles the failed request');
};

/**
 * Runs nodes in this process, with `BroadcastChannel` semantics. For testing application
 * logic and the engine over many seeds. It does not replace tests on real pages.
 */
export function createMemoryHost(
  createApp: (context: MemoryNodeContext) => MemoryApp,
  guarantees: TransportGuarantees = { ordered: true, lossless: true, noDuplicates: true },
  options: {
    /** All nodes are apps on one page: they hear each other's events and can `load` later. */
    readonly sharedPage?: boolean;
    /** Answers requests. Without it, the server cannot be reached. */
    readonly server?: (request: MemoryRequest, nowMs: number) => MemoryAnswer;
  } = {},
): MemoryHost {
  const { sharedPage = false, server } = options;
  const started: NodeId[] = [];
  const apps = new Map<NodeId, MemoryApp>();
  const endpoints = new Map<EndpointId, Endpoint>();
  const counters = new Map<string, number>();
  const timers = new Map<TimerId, { readonly node: NodeId; readonly work: () => void }>();
  const requests = new Map<RequestId, OpenRequest>();
  const listeners = new Set<Listener>();
  const deferred: (() => void)[] = [];
  let now = 0;
  /** Actions of the current step. */
  let actions: NodeAction[] = [];
  /** The event whose listener is running. */
  let within: EventId | undefined;

  const act = (action: NodeAction): void => {
    actions.push(within === undefined ? action : { ...action, within });
  };

  const nextId = (prefix: string): string => {
    const count = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, count);
    return `${prefix}${count}`;
  };

  const step = <T>(work: () => T): { result?: T; error?: string; effects: NodeEffects } => {
    const effects: NodeAction[] = [];
    actions = effects;
    try {
      return { result: work(), effects };
    } catch (error) {
      return { error: String(error), effects };
    }
  };

  const uncaught = (node: NodeId, error?: string): NodeEffects =>
    error === undefined ? [] : [{ type: 'error', node, message: error }];

  const open = (node: NodeId, channel: string, onMessage: Endpoint['onMessage']): MemoryChannel => {
    const id = nextId(`${node}/ep`);
    endpoints.set(id, { id, node, channel, onMessage, inbox: new Map() });
    act({ type: 'open', endpoint: { id, node, channel } });
    return {
      post(message) {
        if (!endpoints.has(id)) throw new Error('Channel is closed');
        const msgId = nextId(`${node}:`);
        for (const other of endpoints.values()) {
          if (other.channel === channel && other.id !== id) {
            other.inbox.set(msgId, snapshot(message));
          }
        }
        act({
          type: 'send',
          send: { msgId, from: id, channel, preview: snapshot(message) },
        });
      },
      close() {
        if (endpoints.delete(id)) act({ type: 'close', endpoint: id });
      },
    };
  };

  const setTimer = (node: NodeId, work: () => void, delayMs: number): MemoryTimer => {
    const id = nextId(`${node}/t`);
    timers.set(id, { node, work });
    act({ type: 'timer-set', timer: { id, node, delayMs } });
    return {
      clear() {
        if (timers.delete(id)) act({ type: 'timer-clear', timer: id });
      },
    };
  };

  const sendRequest = (
    node: NodeId,
    request: MemoryRequest,
    onAnswer: OpenRequest['onAnswer'],
    onError: OpenRequest['onError'],
  ): MemoryPendingRequest => {
    const id = nextId(`${node}/r`);
    const { method = 'GET', url, body = null } = request;
    requests.set(id, { node, request: { method, url, body: snapshot(body) }, onAnswer, onError });
    act({ type: 'request', request: { id, node, method, url } });
    return {
      abort() {
        if (requests.delete(id)) act({ type: 'request-abort', request: id });
      },
    };
  };

  const openRequest = (id: RequestId): OpenRequest => {
    const request = requests.get(id);
    if (!request) throw new Error(`${id} is not waiting`);
    return request;
  };

  const onPageOf = (node: NodeId): readonly NodeId[] => (sharedPage ? started : [node]);

  const emit = (node: NodeId, name: string, detail: Json): void => {
    const id = nextId(`${node}/e`);
    act({ type: 'event', event: { id, node, name, preview: snapshot(detail) } });
    const outer = within;
    within = id;
    for (const listener of [...listeners]) {
      // An earlier listener may have removed it.
      if (listener.name !== name || !listeners.has(listener)) continue;
      if (!onPageOf(node).includes(listener.node)) continue;
      act({ type: 'event-received', event: id, node: listener.node });
      try {
        listener.run(detail);
      } catch (error) {
        // As in browsers, it stops neither the sender nor the other listeners.
        act({ type: 'error', node: listener.node, message: String(error) });
      }
    }
    within = outer;
  };

  const listen = (node: NodeId, name: string, run: Listener['run']): (() => void) => {
    const listener = { node, name, run };
    listeners.add(listener);
    act({ type: 'listen', node, name });
    return () => void listeners.delete(listener);
  };

  const load = (node: NodeId): void => {
    const context: MemoryNodeContext = {
      node,
      open: (channel, onMessage) => open(node, channel, onMessage),
      now: () => now,
      setTimer: (work, delayMs) => setTimer(node, work, delayMs),
      emit: (name, detail = null) => emit(node, name, detail),
      listen: (name, listener) => listen(node, name, listener),
      request: (request, onAnswer, onError = unhandled) =>
        sendRequest(node, request, onAnswer, onError),
      defer: (work) => deferred.push(work),
    };
    apps.set(node, createApp(context));
  };

  const app = (node: NodeId): MemoryApp => {
    const found = apps.get(node);
    if (!found) throw new Error(`Node ${node} is not running`);
    return found;
  };

  const held = (to: EndpointId, msgId: MessageId): { endpoint: Endpoint; message: Json } => {
    const endpoint = endpoints.get(to);
    const message = endpoint?.inbox.get(msgId);
    if (!endpoint || message === undefined) throw new Error(`${to} is not holding ${msgId}`);
    return { endpoint, message };
  };

  return {
    guarantees,
    environment: { host: 'memory' },
    get heldCount() {
      return [...endpoints.values()].reduce((sum, { inbox }) => sum + inbox.size, 0);
    },
    async start(node, { loadLater }) {
      started.push(node);
      if (sharedPage && loadLater) return [];
      const { effects, error } = step(() => load(node));
      if (!apps.has(node)) throw new Error(`${node} failed to start: ${error}`);
      return effects;
    },
    sharing: onPageOf,
    async invoke(node, op, args, nowMs) {
      now = nowMs;
      let run: (args: Json) => Json | void;
      if (sharedPage && op === 'load') {
        if (apps.has(node)) throw new Error(`${node} is already loaded`);
        run = () => load(node);
      } else if (sharedPage && !apps.has(node)) {
        return { outcome: { status: 'failed', reason: `${node} is not loaded` }, effects: [] };
      } else {
        const found = app(node).ops[op];
        if (!found) throw new Error(`Unknown operation: ${op}`);
        run = found;
      }
      const { result, error, effects } = step(() => run(args));
      if (error !== undefined) return { outcome: { status: 'failed', reason: error }, effects };
      return {
        outcome: result === undefined ? { status: 'ok' } : { status: 'ok', value: result },
        effects,
      };
    },
    async deliver(to, msgId, { keep, nowMs }) {
      now = nowMs;
      const { endpoint, message } = held(to, msgId);
      if (!keep) endpoint.inbox.delete(msgId);
      const { effects, error } = step(() => endpoint.onMessage(snapshot(message)));
      return [...effects, ...uncaught(endpoint.node, error)];
    },
    async fire(id, nowMs) {
      now = nowMs;
      const timer = timers.get(id);
      if (!timer) throw new Error(`${id} is not waiting`);
      timers.delete(id);
      const { effects, error } = step(timer.work);
      return [...effects, ...uncaught(timer.node, error)];
    },
    async send(id, nowMs) {
      now = nowMs;
      const request = openRequest(id);
      const answer = server?.(request.request, nowMs);
      if (answer) request.answer = snapshot(answer) as unknown as MemoryAnswer;
      return [{ type: 'request-handled', request: id, status: answer?.status ?? null }];
    },
    async answer(id, nowMs) {
      now = nowMs;
      const { node, answer, onAnswer } = openRequest(id);
      if (!answer) throw new Error(`${id} has no answer yet`);
      requests.delete(id);
      const { effects, error } = step(() => onAnswer(answer));
      return [...effects, ...uncaught(node, error)];
    },
    async fail(id, nowMs) {
      now = nowMs;
      const { node, onError } = openRequest(id);
      requests.delete(id);
      const { effects, error } = step(onError);
      return [...effects, ...uncaught(node, error)];
    },
    async discard(to, msgId) {
      held(to, msgId).endpoint.inbox.delete(msgId);
    },
    async observe(node) {
      return sharedPage && !apps.has(node) ? null : app(node).observe();
    },
    async stop(node) {
      apps.delete(node);
      for (const endpoint of [...endpoints.values()]) {
        if (endpoint.node === node) endpoints.delete(endpoint.id);
      }
      for (const listener of [...listeners]) if (listener.node === node) listeners.delete(listener);
      for (const [id, timer] of [...timers]) if (timer.node === node) timers.delete(id);
      for (const [id, request] of [...requests]) if (request.node === node) requests.delete(id);
    },
    async quiet() {
      const { effects } = step(() => {
        for (const work of deferred.splice(0)) work();
      });
      return effects.map((action) => ({ ...action, stray: true }));
    },
  };
}
