/**
 * What people who write tests use. All of it is covered by the promise in CHANGELOG.md, and
 * tests/architecture notices every change.
 */
export type { Json, NodeId, OpOutcome, TimerId } from './protocol.js';
export type {
  Experiment,
  FaultContext,
  FaultId,
  FaultPolicy,
  FaultRule,
  FaultVerdict,
  Invariant,
  Link,
  NetworkRule,
  Only,
  OpRecord,
  PlannedOp,
  RequestLeg,
  Rng,
  RunHistory,
  RunResult,
  RunVerdict,
  ShrunkFrom,
  Trace,
  TraceEvent,
  TraceEventType,
  UnheardEvent,
  Violation,
  WaitingTimer,
} from './types.js';
export { delay, drop, duplicate, isolate, reorder } from './faults.js';
export { converged, noUncaughtErrors } from './invariants.js';
export { formatHtmlReport } from './page.js';
export type { UrlPattern } from './pattern.js';
export { assertPassed, formatComparison, formatReport, type ReportOptions } from './report.js';
export { runExperiment } from './run.js';
export { shrinkExperiment, type ShrinkOptions, type Shrunk } from './shrink.js';
export { formatTimeline, type TimelineOptions } from './timeline.js';
export { compareTraces, parseTrace, serializeTrace, type TraceComparison } from './trace.js';
