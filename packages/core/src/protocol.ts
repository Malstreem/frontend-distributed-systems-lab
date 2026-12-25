/**
 * Contract shared by the coordinator and whatever runs the nodes.
 * Kept free of engine code so the browser runtime can import it cheaply.
 */
export const PROTOCOL_VERSION = 7;

export type NodeId = string;
export type EndpointId = string;
export type MessageId = string;
export type TimerId = string;
export type EventId = string;
export type RequestId = string;

export type Json =
  null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export interface SendRecord {
  readonly msgId: MessageId;
  readonly from: EndpointId;
  readonly channel: string;
  /** Bounded, lossy JSON rendering, for reports only. */
  readonly preview: Json;
}

export interface EndpointRecord {
  readonly id: EndpointId;
  readonly node: NodeId;
  readonly channel: string;
}

export interface TimerRecord {
  /** Never reused, so each run of an interval is a timer of its own. */
  readonly id: TimerId;
  readonly node: NodeId;
  readonly delayMs: number;
}

/** An event between apps on one page. Its listeners run before the sender continues. */
export interface EventRecord {
  readonly id: EventId;
  readonly node: NodeId;
  readonly name: string;
  /** Bounded, lossy JSON rendering, for reports only. */
  readonly preview: Json;
}

/** An HTTP request that a node wants to send. It waits until the coordinator lets it go. */
export interface RequestRecord {
  readonly id: RequestId;
  readonly node: NodeId;
  readonly method: string;
  readonly url: string;
}

export type NodeAction = {
  /** The action did not result from the step being run, so its timing is uncontrolled. */
  readonly stray?: boolean;
  /** The event whose listener did this, if it was one. */
  readonly within?: EventId;
} & (
  | { readonly type: 'send'; readonly send: SendRecord }
  | { readonly type: 'open'; readonly endpoint: EndpointRecord }
  | { readonly type: 'close'; readonly endpoint: EndpointId }
  | { readonly type: 'timer-set'; readonly timer: TimerRecord }
  /** Reported only for a timer that was still waiting. */
  | { readonly type: 'timer-clear'; readonly timer: TimerId }
  | { readonly type: 'event'; readonly event: EventRecord }
  /** A listener starts to run. Reported once for each listener. */
  | { readonly type: 'event-received'; readonly event: EventId; readonly node: NodeId }
  | { readonly type: 'listen'; readonly node: NodeId; readonly name: string }
  | { readonly type: 'request'; readonly request: RequestRecord }
  /**
   * The server has answered, and the app does not know yet. The status is null if there is no
   * answer, for example because the server could not be reached.
   */
  | {
      readonly type: 'request-handled';
      readonly request: RequestId;
      readonly status: number | null;
    }
  /** Reported only for a request that the app was still waiting for. */
  | { readonly type: 'request-abort'; readonly request: RequestId }
  /** An uncaught application error. */
  | { readonly type: 'error'; readonly node: NodeId; readonly message: string }
  /** Something the framework can see but not control, such as a worker. */
  | { readonly type: 'unmanaged'; readonly node: NodeId; readonly what: string }
);

/** Everything a node did since its last reply, in order. */
export type NodeEffects = readonly NodeAction[];

/** `unknown`: the operation may or may not have taken effect, e.g. a timeout. */
export type OpOutcome =
  | { readonly status: 'ok'; readonly value?: Json }
  | { readonly status: 'failed' | 'unknown'; readonly reason: string };

// ---- Commands to a page -----------------------------------------------------------

/** Name of the global through which the coordinator reaches the runtime in a page. */
export const RUNTIME_GLOBAL = '__frontquake';

/** Id of the step that is open from the moment the runtime is installed. */
export const BOOT_STEP = 0;

/**
 * Path a page requests when it is quiet, if the coordinator controls its scripts. The answer
 * comes once there is nothing more to load (`LOADED_ALL`), or after something was loaded.
 */
export const LOAD_PATH = '/__frontquake/load';
export const LOADED_ALL = 204;

export interface AppConfig {
  readonly node: NodeId;
  /**
   * Source of a regular expression for the URLs, without query, of scripts that hold only this
   * app's code. One app can go without: it owns all code that belongs to no other app.
   */
  readonly code?: string;
}

export interface RuntimeConfig {
  /** The apps on this page, each a node of its own. */
  readonly apps: readonly AppConfig[];
  /** Source of a regular expression for the types of the events to record. Default: none. */
  readonly events?: string;
  /** Take control of requests. Default: they reach the server and the app as they normally do. */
  readonly network?: {
    /** Source of a regular expression for URLs, without query, to leave alone. */
    readonly uncontrolled?: string;
  };
  /** The coordinator decides when scripts load, so ask it before a step ends. Default false. */
  readonly controlsScripts?: boolean;
  /** Separates experiments that share a browser context. */
  readonly runId: string;
  /** How long a message may take to arrive natively before the run is abandoned. */
  readonly arrivalTimeoutMs: number;
  /** What `Date` shows at virtual time 0, in milliseconds since 1970. */
  readonly startDateMs: number;
  /** Virtual time at which the page opens. Default 0. */
  readonly startMs?: number;
  /**
   * How many times the node has started, counting this one. From the second time on, its ids
   * contain the number, such as `a/2.ep1` after `a/ep1`. Default 1.
   */
  readonly life?: number;
}

/**
 * Commands a page accepts. A command rejects when the framework lost track of the page,
 * for example after a reload. Application errors are reported as actions instead.
 *
 * `nowMs` is the virtual time a step runs at.
 */
export interface NodeRuntime {
  readonly version: number;
  beginStep(step: number, nowMs: number): void;
  /** Waits until the page is quiet, but leaves the step open. */
  settle(): Promise<void>;
  /** Waits until the page is quiet, then closes the step. */
  endStep(step: number): Promise<NodeEffects>;
  /** Dispatches one held message as a complete step. */
  deliver(
    step: number,
    to: EndpointId,
    msgId: MessageId,
    keep: boolean,
    nowMs: number,
  ): Promise<NodeEffects>;
  /** Runs one waiting timer as a complete step. */
  fire(step: number, timer: TimerId, nowMs: number): Promise<NodeEffects>;
  /**
   * Sends a waiting request and waits for the whole answer. The app does not notice. Rejects if
   * the server takes longer than `arrivalTimeoutMs`.
   */
  send(step: number, request: RequestId, nowMs: number): Promise<NodeEffects>;
  /** Gives the app the answer that arrived, as a complete step. */
  answer(step: number, request: RequestId, nowMs: number): Promise<NodeEffects>;
  /** Gives the app a network error instead, as a complete step. */
  fail(step: number, request: RequestId, nowMs: number): Promise<NodeEffects>;
  /**
   * Tells the app that its page is about to close or reload, as a complete step. Requests that
   * outlive the page reach the server before this resolves. The page is of no use afterwards.
   */
  leave(step: number, nowMs: number): Promise<NodeEffects>;
  discard(to: EndpointId, msgId: MessageId): void;
  /** Reports what happened since the last step. */
  takeActions(): NodeEffects;
}
