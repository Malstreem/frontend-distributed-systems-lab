import { decide, DELIVER_NOW, type Decision } from './faults.js';
import { snapshot, stableStringify } from './json.js';
import {
  PROTOCOL_VERSION,
  type EndpointId,
  type EndpointRecord,
  type Json,
  type MessageId,
  type NodeAction,
  type NodeEffects,
  type NodeId,
  type SendRecord,
} from './protocol.js';
import { EventQueue } from './queue.js';
import { createRng } from './rng.js';
import { fingerprint, Recorder } from './trace.js';
import type {
  Experiment,
  History,
  Invariant,
  NodeHost,
  OpRecord,
  PlannedOp,
  RunResult,
  RunVerdict,
  TraceEventType,
  Violation,
} from './types.js';

const DEFAULT_MAX_STEPS = 10_000;

type Step =
  | { readonly type: 'op'; readonly op: PlannedOp }
  | {
      readonly type: 'delivery';
      readonly msgId: MessageId;
      readonly to: EndpointRecord;
      /** `seq` of the `message.scheduled` event. */
      readonly scheduled: number;
    };

/** Messages from one node to one endpoint. */
interface Lane {
  sent: number;
  lastDueMs: number;
}

/**
 * Runs one experiment. Always resolves: broken configuration and broken infrastructure both
 * give an `errored` result with whatever trace was collected.
 */
export async function runExperiment(experiment: Experiment, host: NodeHost): Promise<RunResult> {
  return new Run(experiment, host).execute();
}

class Run {
  readonly #experiment: Experiment;
  readonly #host: NodeHost;
  readonly #maxSteps: number;

  readonly #recorder = new Recorder();
  readonly #queue = new EventQueue<Step>();
  readonly #endpoints = new Map<EndpointId, EndpointRecord>();
  readonly #lanes = new Map<string, Lane>();
  /** Deliveries still queued, by endpoint and message. */
  readonly #copies = new Map<string, number>();
  /** Dropped messages the host is still holding. */
  readonly #discards: { readonly msgId: MessageId; readonly to: EndpointId }[] = [];

  readonly #states = new Map<NodeId, Json>();
  readonly #ops: OpRecord[] = [];
  readonly #history: History;

  readonly #violations: Violation[] = [];
  readonly #problems: string[] = [];
  #errored = false;
  #controlLost = false;
  #faultsActive = false;
  #nowMs = 0;
  #steps = 0;

  constructor(experiment: Experiment, host: NodeHost) {
    this.#experiment = experiment;
    this.#host = host;
    this.#maxSteps = experiment.maxSteps ?? DEFAULT_MAX_STEPS;
    this.#history = { states: this.#states, ops: this.#ops, events: this.#recorder.events };
  }

  async execute(): Promise<RunResult> {
    const { name, seed } = this.#experiment;
    const started: NodeId[] = [];
    let config: Json = null;
    try {
      const plan = this.#plan();
      config = this.#describe(plan);
      this.#record('experiment.started', { config: fingerprint(config) });
      await this.#drive(plan, started);
    } catch (error) {
      this.#errored = true;
      this.#problems.push(describeError(error));
    }

    this.#enter('collecting');
    let cleanupFailed = false;
    for (const node of started) {
      try {
        await this.#host.stop(node);
        this.#record('node.stopped', null, { node });
      } catch (error) {
        cleanupFailed = true;
        this.#problems.push(`Stopping ${node} failed: ${describeError(error)}`);
      }
    }

    const verdict = this.#verdict(cleanupFailed);
    this.#record('experiment.completed', { verdict });
    const environment = { host: this.#host.environment, protocol: PROTOCOL_VERSION };
    return {
      verdict,
      violations: this.#violations,
      problems: this.#problems,
      trace: this.#recorder.finish({ experiment: name, seed, config, environment }),
    };
  }

  // ---- Lifecycle --------------------------------------------------------------

  async #drive(plan: readonly PlannedOp[], started: NodeId[]): Promise<void> {
    const { nodes, settle } = this.#experiment;

    this.#enter('booting');
    for (const node of nodes) {
      started.push(node);
      const cause = this.#record('node.registered', null, { node });
      this.#apply(await this.#host.start(node), cause);
      await this.#observe(node, cause);
      await this.#flushDiscards();
    }

    this.#enter('running');
    this.#faultsActive = true;
    for (const op of plan) this.#queue.push(op.atMs, { type: 'op', op });
    let completed = this.#holds('always') && (await this.#drain());

    if (completed) {
      this.#enter('settling');
      this.#faultsActive = false;
      for (let round = 0; completed && round < (settle?.rounds ?? 0); round++) {
        for (const node of nodes) {
          const op = { atMs: this.#nowMs, node, op: settle!.op };
          this.#queue.push(op.atMs, { type: 'op', op });
        }
        completed = await this.#drain();
      }
    }

    this.#enter('checking');
    // A run that stopped early never settled, so final invariants would be meaningless.
    if (completed) this.#holds('final');
  }

  /** Runs steps until nothing is left. Returns false if the run must stop early. */
  async #drain(): Promise<boolean> {
    for (;;) {
      const next = this.#queue.pop();
      if (next === undefined) {
        const active = await this.#checkQuiet();
        if (!this.#holds('always')) return false;
        if (!active) return true;
      }
      if (this.#steps >= this.#maxSteps) {
        this.#loseControl(`Stopped after ${this.#maxSteps} steps`, 'budget');
        return false;
      }
      if (next === undefined) continue;
      // Strays are scheduled at the current time, so the clock never runs backwards.
      this.#nowMs = next.dueMs;
      const step = next.item;
      await (step.type === 'op' ? this.#invoke(step.op) : this.#deliver(step));
      await this.#flushDiscards();
      if (!this.#holds('always')) return false;
    }
  }

  #verdict(cleanupFailed: boolean): RunVerdict {
    if (this.#errored) return 'errored';
    if (this.#violations.length > 0) return 'failed';
    // Checked after violations: failing to close a page must not hide a bug that was found.
    if (cleanupFailed) return 'errored';
    return this.#controlLost ? 'inconclusive' : 'passed';
  }

  // ---- Steps ------------------------------------------------------------------

  async #invoke(op: PlannedOp): Promise<void> {
    const { node, op: name, args = null } = op;
    this.#steps++;
    const cause = this.#record('op.invoked', { op: name, args }, { node });
    const { outcome, effects } = await this.#host.invoke(node, name, args);
    this.#apply(effects, cause);
    this.#ops.push({ ...op, atMs: this.#nowMs, outcome });
    this.#record('op.completed', { op: name, outcome }, { node, cause });
    await this.#observe(node, cause);
  }

  async #deliver({ msgId, to, scheduled }: Extract<Step, { type: 'delivery' }>): Promise<void> {
    const key = `${to.id}<${msgId}`;
    const remaining = (this.#copies.get(key) ?? 1) - 1;
    if (remaining > 0) this.#copies.set(key, remaining);
    else this.#copies.delete(key);

    const data = { msgId, to: to.id };
    const origin = { node: to.node, cause: scheduled };
    if (!this.#endpoints.has(to.id)) {
      this.#record('message.undeliverable', data, origin);
      return;
    }
    this.#steps++;
    const cause = this.#record('message.received', data, origin);
    this.#apply(await this.#host.deliver(to.id, msgId, { keep: remaining > 0 }), cause);
    await this.#observe(to.node, cause);
  }

  #apply(effects: NodeEffects, cause?: number): void {
    for (const action of effects) {
      const stray = action.stray ?? false;
      const node = this.#act(action, stray, stray ? undefined : cause);
      if (stray) {
        // Counted as steps, so a page that sends forever still hits the budget.
        this.#steps++;
        this.#loseControl(`${node} acted outside a controlled step (${action.type})`, 'stray');
      }
    }
  }

  /** Records one action and returns the node it belongs to. */
  #act(action: NodeAction, stray: boolean, cause: number | undefined): NodeId {
    const origin = (node: NodeId) => (cause === undefined ? { node } : { node, cause });
    switch (action.type) {
      case 'open': {
        const { endpoint } = action;
        if (this.#endpoints.has(endpoint.id)) throw new Error(`Endpoint reused: ${endpoint.id}`);
        this.#endpoints.set(endpoint.id, endpoint);
        const data = { endpoint: endpoint.id, channel: endpoint.channel, stray };
        this.#record('endpoint.opened', data, origin(endpoint.node));
        return endpoint.node;
      }
      case 'close': {
        const endpoint = this.#endpoint(action.endpoint);
        this.#endpoints.delete(endpoint.id);
        this.#record('endpoint.closed', { endpoint: endpoint.id, stray }, origin(endpoint.node));
        return endpoint.node;
      }
      case 'error': {
        const { node, message } = action;
        this.#record('node.error', { error: message }, origin(node));
        return node;
      }
      case 'unmanaged': {
        const { node, what } = action;
        this.#record('node.unmanaged', { what }, origin(node));
        this.#loseControl(`${node}: ${what} is not controlled`, 'stray');
        return node;
      }
      case 'send': {
        const from = this.#endpoint(action.send.from);
        const type = stray ? 'message.stray' : 'message.sent';
        const sent = this.#record(type, action.send, origin(from.node));
        // Recipients are fixed now: a channel opened later never sees this message.
        for (const to of [...this.#endpoints.values()]) {
          if (to.channel === from.channel && to.id !== from.id) {
            this.#route(action.send, from, to, sent);
          }
        }
        return from.node;
      }
    }
  }

  /** Decides what happens to one message on its way to one endpoint. */
  #route({ msgId }: SendRecord, from: EndpointRecord, to: EndpointRecord, sent: number): void {
    const laneId = `${from.node}>${to.id}`;
    const lane = this.#lanes.get(laneId) ?? { sent: 0, lastDueMs: 0 };
    this.#lanes.set(laneId, lane);
    const context = {
      link: { from: from.node, to: to.node, channel: from.channel },
      index: lane.sent++,
      nowMs: this.#nowMs,
    };
    const { deliveries, mayOvertake, by }: Decision = this.#faultsActive
      ? decide(this.#experiment.faults, this.#experiment.seed, laneId, context)
      : { ...DELIVER_NOW, by: [] };

    const { guarantees } = this.#host;
    const origin = { node: to.node, cause: sent };
    const target = { msgId, to: to.id, by };
    if (deliveries.length === 0) {
      const exceedsTransport = guarantees.lossless;
      this.#record('message.dropped', { ...target, exceedsTransport }, origin);
      this.#discards.push({ msgId, to: to.id });
      return;
    }
    if (deliveries.length > 1) {
      const data = { ...target, copies: deliveries.length };
      const exceedsTransport = guarantees.noDuplicates;
      this.#record('message.duplicated', { ...data, exceedsTransport }, origin);
    }
    this.#copies.set(`${to.id}<${msgId}`, deliveries.length);
    for (const { delayMs } of deliveries) {
      let dueMs = this.#nowMs + delayMs;
      if (!mayOvertake) {
        dueMs = Math.max(dueMs, lane.lastDueMs);
        lane.lastDueMs = dueMs;
      }
      const data = { ...target, delayMs: dueMs - this.#nowMs, mayOvertake };
      const exceedsTransport = mayOvertake && guarantees.ordered;
      const scheduled = this.#record('message.scheduled', { ...data, exceedsTransport }, origin);
      this.#queue.push(dueMs, { type: 'delivery', msgId, to, scheduled });
    }
  }

  /**
   * With nothing left to run, looks for activity that no step caused. Returns whether nodes
   * did anything, in which case there may be new deliveries.
   */
  async #checkQuiet(): Promise<boolean> {
    const effects = await this.#host.quiet();
    this.#apply(effects);
    await this.#flushDiscards();
    for (const node of this.#experiment.nodes) {
      if (await this.#observe(node)) {
        this.#loseControl(`${node} changed state outside a controlled step`, 'stray');
      }
    }
    return effects.length > 0;
  }

  async #flushDiscards(): Promise<void> {
    for (const { msgId, to } of this.#discards.splice(0)) {
      if (this.#endpoints.has(to)) await this.#host.discard(to, msgId);
    }
  }

  /** Returns whether the state changed since it was last observed. */
  async #observe(node: NodeId, cause?: number): Promise<boolean> {
    const state = snapshot(await this.#host.observe(node));
    const previous = this.#states.get(node);
    if (previous !== undefined && stableStringify(previous) === stableStringify(state)) {
      return false;
    }
    this.#states.set(node, state);
    this.#record('state.changed', { state }, cause === undefined ? { node } : { node, cause });
    return true;
  }

  /** Evaluates every invariant of one kind. Returns whether all of them held. */
  #holds(when: Invariant['when']): boolean {
    let held = true;
    for (const invariant of this.#experiment.invariants) {
      if (invariant.when !== when) continue;
      const cause = this.#recorder.events.length - 1;
      const message = invariant.check(this.#history);
      if (message === null) continue;
      held = false;
      const data = { invariant: invariant.name, message };
      const seq = this.#record('invariant.violated', data, { cause });
      this.#violations.push({ ...data, seq });
    }
    return held;
  }

  // ---- Configuration -------------------------------------------------------------

  /** Validates the experiment and expands its workload. */
  #plan(): readonly PlannedOp[] {
    const { seed, nodes, workload, faults, settle } = this.#experiment;
    requireWhole('seed', seed, Number.MIN_SAFE_INTEGER);
    requireWhole('maxSteps', this.#maxSteps, 1);
    if (settle) requireWhole('settle.rounds', settle.rounds);
    if (nodes.length === 0) throw new Error('An experiment needs at least one node');
    if (new Set(nodes).size !== nodes.length) throw new Error('Node ids must be unique');
    for (const { window, match } of faults) {
      if (window && !(window.fromMs < window.untilMs)) {
        throw new Error('A fault window must end after it starts');
      }
      for (const node of [match?.from, match?.to]) {
        if (node !== undefined) this.#requireNode(node, 'A fault rule');
      }
    }
    const plan = workload(createRng(seed, 'workload'), nodes);
    for (const { node, op, atMs } of plan) {
      this.#requireNode(node, `Operation ${op}`);
      requireWhole(`atMs of operation ${op}`, atMs);
    }
    return plan;
  }

  #requireNode(node: NodeId, subject: string): void {
    if (!this.#experiment.nodes.includes(node)) {
      throw new Error(`${subject} refers to unknown node ${node}`);
    }
  }

  /** Everything about the experiment that is data rather than code. */
  #describe(plan: readonly PlannedOp[]): Json {
    const { name, seed, nodes, faults, settle, invariants, allowStrays } = this.#experiment;
    return snapshot({
      name,
      seed,
      nodes,
      plan,
      faults: faults.map(({ policy: { kind, params }, match, window }) => ({
        kind,
        params,
        match,
        window,
      })),
      settle,
      invariants: invariants.map((invariant) => invariant.name),
      maxSteps: this.#maxSteps,
      allowStrays: allowStrays ?? false,
    });
  }

  // ---- Helpers --------------------------------------------------------------------

  #record(
    type: TraceEventType,
    data: unknown,
    origin?: { readonly node?: NodeId; readonly cause?: number },
  ): number {
    return this.#recorder.record(type, this.#nowMs, data, origin);
  }

  #enter(phase: string): void {
    this.#record('phase.entered', { phase });
  }

  #endpoint(id: EndpointId): EndpointRecord {
    const endpoint = this.#endpoints.get(id);
    if (!endpoint) throw new Error(`Host reported an unknown endpoint: ${id}`);
    return endpoint;
  }

  #loseControl(problem: string, reason: 'stray' | 'budget'): void {
    if (reason === 'stray' && this.#experiment.allowStrays) return;
    this.#controlLost = true;
    if (!this.#problems.includes(problem)) this.#problems.push(problem);
  }
}

function requireWhole(name: string, value: number, min = 0): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be a whole number of at least ${min}, got ${value}`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
