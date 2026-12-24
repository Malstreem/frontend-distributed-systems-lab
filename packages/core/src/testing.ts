import { snapshot } from './json.js';
import type {
  EndpointId,
  EndpointRecord,
  Json,
  MessageId,
  NodeAction,
  NodeEffects,
  NodeId,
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

export interface MemoryNodeContext {
  readonly node: NodeId;
  open(channel: string, onMessage: (message: Json) => void): MemoryChannel;
  /** Virtual time of the current step. */
  now(): number;
  setTimer(work: () => void, delayMs: number): MemoryTimer;
  /** Runs work outside any step, the way a network callback would. */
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

interface Endpoint extends EndpointRecord {
  readonly onMessage: (message: Json) => void;
  readonly inbox: Map<MessageId, Json>;
}

/**
 * Runs nodes in this process, with `BroadcastChannel` semantics. For testing application
 * logic and the engine over many seeds. It does not replace tests on real pages.
 */
export function createMemoryHost(
  createApp: (context: MemoryNodeContext) => MemoryApp,
  guarantees: TransportGuarantees = { ordered: true, lossless: true, noDuplicates: true },
): MemoryHost {
  const apps = new Map<NodeId, MemoryApp>();
  const endpoints = new Map<EndpointId, Endpoint>();
  const counters = new Map<string, number>();
  const timers = new Map<TimerId, { readonly node: NodeId; readonly work: () => void }>();
  const deferred: (() => void)[] = [];
  let now = 0;
  /** Actions of the current step. */
  let actions: NodeAction[] = [];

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
    actions.push({ type: 'open', endpoint: { id, node, channel } });
    return {
      post(message) {
        if (!endpoints.has(id)) throw new Error('Channel is closed');
        const msgId = nextId(`${node}:`);
        for (const other of endpoints.values()) {
          if (other.channel === channel && other.id !== id) {
            other.inbox.set(msgId, snapshot(message));
          }
        }
        actions.push({
          type: 'send',
          send: { msgId, from: id, channel, preview: snapshot(message) },
        });
      },
      close() {
        if (endpoints.delete(id)) actions.push({ type: 'close', endpoint: id });
      },
    };
  };

  const setTimer = (node: NodeId, work: () => void, delayMs: number): MemoryTimer => {
    const id = nextId(`${node}/t`);
    timers.set(id, { node, work });
    actions.push({ type: 'timer-set', timer: { id, node, delayMs } });
    return {
      clear() {
        if (timers.delete(id)) actions.push({ type: 'timer-clear', timer: id });
      },
    };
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
    async start(node) {
      const { effects, error } = step(() => {
        const context: MemoryNodeContext = {
          node,
          open: (channel, onMessage) => open(node, channel, onMessage),
          now: () => now,
          setTimer: (work, delayMs) => setTimer(node, work, delayMs),
          defer: (work) => deferred.push(work),
        };
        apps.set(node, createApp(context));
      });
      if (!apps.has(node)) throw new Error(`${node} failed to start: ${error}`);
      return effects;
    },
    async invoke(node, op, args, nowMs) {
      now = nowMs;
      const run = app(node).ops[op];
      if (!run) throw new Error(`Unknown operation: ${op}`);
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
    async discard(to, msgId) {
      held(to, msgId).endpoint.inbox.delete(msgId);
    },
    async observe(node) {
      return app(node).observe();
    },
    async stop(node) {
      apps.delete(node);
      for (const endpoint of [...endpoints.values()]) {
        if (endpoint.node === node) endpoints.delete(endpoint.id);
      }
      for (const [id, timer] of [...timers]) if (timer.node === node) timers.delete(id);
    },
    async quiet() {
      const { effects } = step(() => {
        for (const work of deferred.splice(0)) work();
      });
      return effects.map((action) => ({ ...action, stray: true }));
    },
  };
}
