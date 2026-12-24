import type { EndpointId, Json, MessageId, NodeEffects, NodeId, OpOutcome } from './protocol.js';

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
export interface Verdict {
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
  apply(current: Verdict, context: FaultContext, rng: Rng): Verdict;
}

export interface FaultRule {
  readonly policy: FaultPolicy;
  /** Omitted fields match everything. */
  readonly match?: Partial<Link>;
  /** Virtual-time window, end exclusive. Omit for the whole running phase. */
  readonly window?: { readonly fromMs: number; readonly untilMs: number };
}

// ---- Port implemented by each environment -----------------------------------

export interface TransportGuarantees {
  readonly ordered: boolean;
  readonly lossless: boolean;
  readonly noDuplicates: boolean;
}

/**
 * Runs the nodes. A rejected promise means the infrastructure broke, never that the
 * application misbehaved. Wall-clock timeouts are the host's job: core has no timers.
 */
export interface NodeHost {
  readonly guarantees: TransportGuarantees;
  /** Versions and similar facts, stored in the trace header. */
  readonly environment: Json;
  start(node: NodeId): Promise<NodeEffects>;
  invoke(
    node: NodeId,
    op: string,
    args: Json,
  ): Promise<{ readonly outcome: OpOutcome; readonly effects: NodeEffects }>;
  /** `keep` retains the held message because another copy is still to be delivered. */
  deliver(
    to: EndpointId,
    msgId: MessageId,
    options: { readonly keep: boolean },
  ): Promise<NodeEffects>;
  discard(to: EndpointId, msgId: MessageId): Promise<void>;
  observe(node: NodeId): Promise<Json>;
  /** Also called for a node whose `start` rejected. */
  stop(node: NodeId): Promise<void>;
  /** Waits long enough for late activity to show up, and returns it. */
  quiet(): Promise<NodeEffects>;
}

// ---- Experiment -------------------------------------------------------------

export interface PlannedOp {
  readonly atMs: number;
  readonly node: NodeId;
  readonly op: string;
  readonly args?: Json;
}

export interface OpRecord extends PlannedOp {
  readonly outcome: OpOutcome;
}

export interface History {
  /** Latest observed state of every node. A consistent snapshot. */
  readonly states: ReadonlyMap<NodeId, Json>;
  readonly ops: readonly OpRecord[];
  readonly events: readonly TraceEvent[];
}

export interface Invariant {
  readonly name: string;
  /** `always`: after every step. `final`: once, after settling. */
  readonly when: 'always' | 'final';
  /** Returns null when it holds, otherwise an explanation. */
  check(history: History): string | null;
}

export interface Experiment {
  readonly name: string;
  readonly seed: number;
  readonly nodes: readonly NodeId[];
  /** Expanded in full before the run, so the plan is plain data. */
  readonly workload: (rng: Rng, nodes: readonly NodeId[]) => readonly PlannedOp[];
  /** Applied in order, each transforming the previous rule's verdict. */
  readonly faults: readonly FaultRule[];
  readonly settle?: { readonly op: string; readonly rounds: number };
  readonly invariants: readonly Invariant[];
  /** Operations, deliveries and strays allowed before giving up. Default 10,000. */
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

export interface RunResult {
  readonly verdict: RunVerdict;
  readonly violations: readonly Violation[];
  /** Why control was lost, or what broke. */
  readonly problems: readonly string[];
  readonly trace: Trace;
}

// ---- Trace --------------------------------------------------------------------

export type TraceEventType =
  | 'experiment.started'
  | 'phase.entered'
  | 'experiment.completed'
  | 'node.registered'
  | 'node.stopped'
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
  | 'state.changed'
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
