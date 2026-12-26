import type {
  EndpointId,
  Json,
  MessageId,
  NodeEffects,
  NodeId,
  OpOutcome,
  RequestId,
  TimerId,
} from './protocol.js';
import type { UrlPattern } from './pattern.js';

/** Independent stream derived from the seed and a label. */
export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform integer, both ends inclusive. */
  int(min: number, max: number): number;
}

// ---- Faults ---------------------------------------------------------------

export interface Link {
  readonly from: NodeId;
  readonly to: NodeId;
  readonly channel: string;
}

/** Zero deliveries = drop. Two or more = duplicate. */
export interface FaultVerdict {
  readonly deliveries: readonly { readonly delayMs: number }[];
  /** False keeps per-link order. True lets later messages pass this one. */
  readonly mayOvertake: boolean;
}

export interface FaultContext {
  readonly link: Link;
  /** Position of this message on the link, from 0. */
  readonly index: number;
  readonly nowMs: number;
}

/** Pure: same inputs and same RNG stream give the same verdict. */
export interface FaultPolicy {
  readonly kind: string;
  /** Plain data, stored in the trace so a run can be described and replayed. */
  readonly params: Json;
  apply(current: FaultVerdict, context: FaultContext, rng: Rng): FaultVerdict;
}

/**
 * One change that one rule made to one message or request, such as `messages/1:drop/a>b/ep1/0`
 * or `network/1:drop/a/response/0`: the rule, the link, and the position on that link.
 */
export type FaultId = string;

export interface FaultRule {
  readonly policy: FaultPolicy;
  /** Omitted fields match everything. */
  readonly match?: Partial<Link>;
  /** Virtual-time window, end exclusive. Omit for the whole running phase. */
  readonly window?: { readonly fromMs: number; readonly untilMs: number };
}

/** The way of a request to the server, or of its answer back to the app. */
export type RequestLeg = 'request' | 'response';

/**
 * A policy sees `server` as the other end of the link, and the method and URL as its channel.
 * Dropping either leg gives the app an error, at the time the leg would have arrived.
 */
export interface NetworkRule extends Omit<FaultRule, 'match'> {
  /** Omitted fields match everything. */
  readonly match?: {
    readonly node?: NodeId;
    /** Default: both. */
    readonly leg?: RequestLeg;
    readonly method?: string;
    /** Compared with the whole URL, but without its query. */
    readonly url?: UrlPattern;
  };
}

// ---- Port implemented by each environment -----------------------------------

export interface TransportGuarantees {
  readonly ordered: boolean;
  readonly lossless: boolean;
  readonly noDuplicates: boolean;
}

/** `crash`: the app is not told. `reload`: what belongs to the tab itself is kept. */
export type Leaving = 'close' | 'crash' | 'reload';

export interface StartOptions {
  /**
   * The workload has a `load` operation for this node. A host whose nodes share a page then waits
   * for it before it loads the node's app. Other hosts ignore this.
   */
  readonly loadLater: boolean;
  readonly nowMs: number;
  /**
   * How many times this node has started, from 1. Later lives need ids of their own, such as
   * `a/2.ep1` after `a/ep1`.
   */
  readonly life: number;
}

/**
 * Runs the nodes. A rejected promise means the infrastructure broke, never that the
 * application misbehaved. Wall-clock timeouts are the host's job: core cannot wait.
 *
 * `nowMs` is the virtual time of a step. A node's clock stands still between steps.
 */
export interface NodeHost {
  readonly guarantees: TransportGuarantees;
  /** Versions and similar facts, stored in the trace header. */
  readonly environment: Json;
  /** Starts a node, or starts it again after `leave`. */
  start(node: NodeId, options: StartOptions): Promise<NodeEffects>;
  /**
   * Takes a tab away as a complete step, and returns what the app did when it was told. After a
   * `reload`, `start` follows at once. Requests that outlive the tab reach the server before
   * this resolves, and the reply contains `request-handled` for them.
   */
  leave(node: NodeId, how: Leaving, nowMs: number): Promise<NodeEffects>;
  /** The nodes on the same page, including this one. A step can change the state of each. */
  sharing(node: NodeId): readonly NodeId[];
  invoke(
    node: NodeId,
    op: string,
    args: Json,
    nowMs: number,
  ): Promise<{ readonly outcome: OpOutcome; readonly effects: NodeEffects }>;
  /** `keep` retains the held message because another copy is still to be delivered. */
  deliver(
    to: EndpointId,
    msgId: MessageId,
    options: { readonly keep: boolean; readonly nowMs: number },
  ): Promise<NodeEffects>;
  /** Runs the callback of a waiting timer as a complete step. */
  fire(timer: TimerId, nowMs: number): Promise<NodeEffects>;
  /**
   * Sends a waiting request to the server and waits for the answer, without telling the app.
   * The reply contains `request-handled`, unless a stray had aborted the request.
   */
  send(request: RequestId, nowMs: number): Promise<NodeEffects>;
  /** Gives the app the answer that arrived, as a complete step. */
  answer(request: RequestId, nowMs: number): Promise<NodeEffects>;
  /** Gives the app a network error instead, as a complete step. */
  fail(request: RequestId, nowMs: number): Promise<NodeEffects>;
  discard(to: EndpointId, msgId: MessageId): Promise<void>;
  /** Null for a node whose app is not loaded yet. */
  observe(node: NodeId): Promise<Json>;
  /** What the server knows. Called after every step, if present. */
  observeServer?(): Promise<Json>;
  /** Also called for a node whose `start` rejected. */
  stop(node: NodeId): Promise<void>;
  /** Waits long enough for late activity to show up, and returns it. */
  quiet(): Promise<NodeEffects>;
}

// ---- Experiment -------------------------------------------------------------

export interface PlannedOp {
  readonly atMs: number;
  readonly node: NodeId;
  /**
   * An operation of the app, or one that every tab has: `close`, `crash`, `reload` or `open`. A
   * tab whose first of these is `open` starts closed.
   */
  readonly op: string;
  readonly args?: Json;
}

export interface OpRecord extends PlannedOp {
  readonly outcome: OpOutcome;
}

export interface RunHistory {
  /** Latest observed state of every node, without closed tabs. A consistent snapshot. */
  readonly states: ReadonlyMap<NodeId, Json>;
  /** Latest observed state of the server. Null without `observeServer`. */
  readonly server: Json;
  readonly operations: readonly OpRecord[];
  readonly events: readonly TraceEvent[];
}

export interface Invariant {
  readonly name: string;
  /** `always`: after every step. `final`: once, after settling. */
  readonly when: 'always' | 'final';
  /** Returns null when it holds, otherwise an explanation. */
  check(history: RunHistory): string | null;
}

export interface Only {
  /** Replaces the workload. */
  readonly operations: readonly PlannedOp[];
  /**
   * The only faults that may happen, named as in `RunResult.faults`. The rules must stay as they
   * were, because they decide what a fault does.
   */
  readonly faults: readonly FaultId[];
}

export interface Experiment {
  readonly name: string;
  readonly seed: number;
  readonly nodes: readonly NodeId[];
  /** Expanded in full before the run, so the plan is plain data. */
  readonly workload: (rng: Rng, nodes: readonly NodeId[]) => readonly PlannedOp[];
  /** Applied in order, each transforming the previous rule's verdict. Default: none. */
  readonly faults?: readonly FaultRule[];
  readonly network?: {
    /**
     * Like `faults`, but for HTTP requests. Requests may always overtake each other, and
     * `duplicate` is not allowed, since browsers never send a request twice.
     */
    readonly faults?: readonly NetworkRule[];
  };
  readonly settle?: { readonly op: string; readonly rounds: number };
  /** Repeats a small part of a run, usually one that `shrinkExperiment` found. */
  readonly only?: Only;
  /** How long timers keep firing, since an app that polls never finishes by itself. */
  readonly timers?: {
    /** Virtual time after the last planned operation, with faults active. Default 5,000. */
    readonly runForMs?: number;
    /** Virtual time after the `settle` rounds, without faults. Default 5,000. */
    readonly settleForMs?: number;
  };
  readonly invariants: readonly Invariant[];
  /** Operations, deliveries, timers, requests, answers and strays allowed before giving up. Default 10,000. */
  readonly maxSteps?: number;
  /** Lets a run pass even though nodes acted outside controlled steps. Default false. */
  readonly allowStrays?: boolean;
}

export type RunVerdict = 'passed' | 'failed' | 'inconclusive' | 'errored';

export interface Violation {
  readonly invariant: string;
  readonly message: string;
  /** `seq` of the `invariant.violated` event. */
  readonly seq: number;
}

export interface WaitingTimer {
  readonly timer: TimerId;
  readonly node: NodeId;
  readonly dueMs: number;
}

export interface UnheardEvent {
  /** `seq` of the `event.sent` event. */
  readonly seq: number;
  readonly atMs: number;
  readonly node: NodeId;
  readonly name: string;
  /** Who started to listen for it next, too late for this one. */
  readonly nextListener: { readonly node: NodeId; readonly atMs: number } | null;
}

export interface ShrunkFrom {
  readonly operations: number;
  readonly faults: number;
  /** Runs it took. */
  readonly runs: number;
  /** Whether it stopped at `maxRuns`, so that a smaller run may exist. */
  readonly stoppedEarly: boolean;
}

export interface RunResult {
  readonly verdict: RunVerdict;
  readonly violations: readonly Violation[];
  /** Why control was lost, or what broke. */
  readonly problems: readonly string[];
  /** Timers that had not fired when the run ended, earliest first. */
  readonly waitingTimers: readonly WaitingTimer[];
  /** Events between apps on one page that had no listener, in order. */
  readonly unheardEvents: readonly UnheardEvent[];
  /** Every fault that happened, in order. */
  readonly faults: readonly FaultId[];
  /** Set by `shrinkExperiment`: what the run was before. */
  readonly shrunkFrom?: ShrunkFrom;
  readonly trace: Trace;
}

// ---- Trace --------------------------------------------------------------------

export type TraceEventType =
  | 'experiment.started'
  | 'phase.entered'
  | 'experiment.completed'
  | 'node.registered'
  | 'node.stopped'
  | 'node.closed'
  | 'node.opened'
  | 'node.error'
  | 'node.unmanaged'
  | 'endpoint.opened'
  | 'endpoint.closed'
  | 'op.invoked'
  | 'op.completed'
  | 'message.sent'
  | 'message.scheduled'
  | 'message.dropped'
  | 'message.duplicated'
  | 'message.received'
  | 'message.undeliverable'
  | 'message.stray'
  | 'timer.set'
  | 'timer.cleared'
  | 'timer.fired'
  | 'event.sent'
  | 'event.received'
  | 'listener.added'
  | 'request.sent'
  | 'request.scheduled'
  | 'request.dropped'
  | 'request.handled'
  | 'request.answered'
  | 'request.failed'
  | 'request.aborted'
  | 'state.changed'
  | 'server.changed'
  | 'invariant.violated';

export interface TraceEvent {
  readonly seq: number;
  /** Virtual time. */
  readonly atMs: number;
  readonly node?: NodeId;
  /** `seq` of the event that caused this one. */
  readonly cause?: number;
  readonly type: TraceEventType;
  readonly data: Json;
}

export interface Trace {
  readonly formatVersion: 1;
  readonly header: {
    readonly experiment: string;
    readonly seed: number;
    readonly config: Json;
    /** Host-reported versions. Not part of the hash. */
    readonly environment: Json;
  };
  readonly events: readonly TraceEvent[];
  /**
   * 64-bit fingerprint of the events. Different hashes prove different executions. Equal
   * hashes make an identical execution overwhelmingly likely; `compareTraces` is exact.
   */
  readonly hash: string;
}
