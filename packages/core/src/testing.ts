import { snapshot } from './json.js';
import { requireNoTabOperations } from './tabs.js';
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
  /** Reaches the server even if the tab closes in the same step, like `fetch` with this option. */
  readonly keepalive?: boolean;
}

export interface MemoryAnswer {
  readonly status: number;
  readonly body?: Json;
}

export interface MemoryPendingRequest {
  /** Neither callback runs any more. Does nothing once one of them has. */
  abort(): void;
}

/** Keeps copies, as real storage does. */
export interface MemoryStorage {
  get(key: string): Json | undefined;
  set(key: string, value: Json): void;
  delete(key: string): void;
}

export interface MemoryNodeContext {
  readonly node: NodeId;
  /** Shared by all nodes and never lost, like `localStorage`. */
  readonly storage: MemoryStorage;
  /** Survives only a reload, like `sessionStorage`. */
  readonly session: MemoryStorage;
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
  readonly operations: Readonly<Record<string, (args: Json) => Json | void>>;
  observe(): Json;
  /** Runs before the tab closes or reloads, but not if it crashes. Like `pagehide`. */
  leave?(): void;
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
  readonly keepalive: boolean;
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
  options: {
    /** What reports take as normal for messages. Default: what `BroadcastChannel` promises. */
    readonly guarantees?: TransportGuarantees;
    /** All nodes are apps on one page: they hear each other's events and can `load` later. */
    readonly sharedPage?: boolean;
    /** Answers requests. Without it, the server cannot be reached. */
    readonly server?: (request: MemoryRequest, nowMs: number) => MemoryAnswer;
    /** What invariants see as the state of the server. */
    readonly observeServer?: () => Json;
  } = {},
): MemoryHost {
  const { sharedPage = false, server, observeServer } = options;
  const { guarantees = { ordered: true, lossless: true, noDuplicates: true } } = options;
  const started = new Set<NodeId>();
  /** What precedes the number in the ids of a node's current life. */
  const lives = new Map<NodeId, string>();
  const storage = createStorage();
  const sessions = new Map<NodeId, MemoryStorage>();
  const apps = new Map<NodeId, MemoryApp>();
  const endpoints = new Map<EndpointId, Endpoint>();
  const counters = new Map<string, number>();
  const timers = new Map<TimerId, { readonly node: NodeId; readonly work: () => void }>();
  const requests = new Map<RequestId, OpenRequest>();
  const listeners = new Set<Listener>();
  const deferred: { readonly node: NodeId; readonly work: () => void }[] = [];
  let now = 0;
  /** Actions of the current step. */
  let actions: NodeAction[] = [];
  /** The event whose listener is running. */
  let within: EventId | undefined;

  const act = (action: NodeAction): void => {
    actions.push(within === undefined ? action : { ...action, within });
  };

  const nextId = (node: NodeId, kind: string): string => {
    const prefix =
      kind === ':' ? `${node}:${lives.get(node)}` : `${node}/${lives.get(node)}${kind}`;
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
    const id = nextId(node, 'ep');
    endpoints.set(id, { id, node, channel, onMessage, inbox: new Map() });
    act({ type: 'open', endpoint: { id, node, channel } });
    return {
      post(message) {
        if (!endpoints.has(id)) throw new Error('Channel is closed');
        const msgId = nextId(node, ':');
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
    const id = nextId(node, 't');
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
    const id = nextId(node, 'r');
    const { method = 'GET', url, body = null, keepalive = false } = request;
    const copy = { method, url, body: snapshot(body) };
    requests.set(id, { node, request: copy, keepalive, onAnswer, onError });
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

  /** Lets a request reach the server. */
  const handle = (id: RequestId, open: OpenRequest): NodeAction => {
    const answer = server?.(open.request, now);
    if (answer) open.answer = snapshot(answer) as unknown as MemoryAnswer;
    return { type: 'request-handled', request: id, status: answer?.status ?? null };
  };

  const onPageOf = (node: NodeId): readonly NodeId[] => (sharedPage ? [...started] : [node]);

  const emit = (node: NodeId, name: string, detail: Json): void => {
    const id = nextId(node, 'e');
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
      storage,
      session: sessions.get(node)!,
      open: (channel, onMessage) => open(node, channel, onMessage),
      now: () => now,
      setTimer: (work, delayMs) => setTimer(node, work, delayMs),
      emit: (name, detail = null) => emit(node, name, detail),
      listen: (name, listener) => listen(node, name, listener),
      request: (request, onAnswer, onError = unhandled) =>
        sendRequest(node, request, onAnswer, onError),
      defer: (work) => deferred.push({ node, work }),
    };
    const created = createApp(context);
    requireNoTabOperations(Object.keys(created.operations));
    apps.set(node, created);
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

  /** Drops all that lives in the memory of a tab. */
  const unload = (node: NodeId): void => {
    apps.delete(node);
    for (const endpoint of [...endpoints.values()]) {
      if (endpoint.node === node) endpoints.delete(endpoint.id);
    }
    for (const listener of [...listeners]) if (listener.node === node) listeners.delete(listener);
    for (const [id, timer] of [...timers]) if (timer.node === node) timers.delete(id);
    for (const [id, request] of [...requests]) if (request.node === node) requests.delete(id);
    deferred.splice(0, Infinity, ...deferred.filter((work) => work.node !== node));
  };

  return {
    guarantees,
    environment: { host: 'memory' },
    get heldCount() {
      return [...endpoints.values()].reduce((sum, { inbox }) => sum + inbox.size, 0);
    },
    async start(node, { loadLater, nowMs, life }) {
      now = nowMs;
      started.add(node);
      lives.set(node, life === 1 ? '' : `${life}.`);
      if (!sessions.has(node)) sessions.set(node, createStorage());
      if (sharedPage && loadLater) return [];
      const { effects, error } = step(() => load(node));
      if (!apps.has(node)) throw new Error(`${node} failed to start: ${error}`);
      return effects;
    },
    async leave(node, how, nowMs) {
      now = nowMs;
      const waiting = new Set(requests.keys());
      const { effects, error } = step(() => how !== 'crash' && app(node).leave?.());
      const outliving = [...requests].filter(
        ([id, { keepalive }]) => keepalive && !waiting.has(id),
      );
      const handled = outliving.map(([id, request]) => handle(id, request));
      unload(node);
      if (how !== 'reload') sessions.delete(node);
      return [...effects, ...uncaught(node, error), ...handled];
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
        const found = app(node).operations[op];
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
      return [handle(id, openRequest(id))];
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
    ...(observeServer && { observeServer: async () => observeServer() }),
    async stop(node) {
      unload(node);
    },
    async quiet() {
      const { effects } = step(() => {
        for (const { work } of deferred.splice(0)) work();
      });
      return effects.map((action) => ({ ...action, stray: true }));
    },
  };
}

function createStorage(): MemoryStorage {
  const values = new Map<string, Json>();
  return {
    get: (key) => (values.has(key) ? snapshot(values.get(key)!) : undefined),
    set: (key, value) => void values.set(key, snapshot(value)),
    delete: (key) => void values.delete(key),
  };
}
