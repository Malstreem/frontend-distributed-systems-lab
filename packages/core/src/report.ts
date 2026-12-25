import { stableStringify } from './json.js';
import { field, formatTimeline, namesOf } from './timeline.js';
import type { TraceComparison } from './trace.js';
import type { FaultId, PlannedOp, RunResult, TraceEvent } from './types.js';

const TIMELINE_LINES = 20;
const UNHEARD_EVENTS = 3;
const LISTED_ITEMS = 10;

export interface ReportOptions {
  readonly traceFile?: string;
  /** How many lines to show of what happened before the problem. Default 20. */
  readonly lines?: number;
}

/** Plain-text summary of a run: what went wrong, and what led up to it. */
export function formatReport(result: RunResult, options: ReportOptions = {}): string {
  const { verdict, violations, problems, trace } = result;
  const { experiment, seed } = trace.header;
  const lines = [
    `${verdict.toUpperCase()}  ${experiment}  seed=${seed}`,
    ...describeOverview(result),
  ];
  for (const { invariant, message } of violations) lines.push('', `  ${invariant}: ${message}`);
  if (problems.length > 0) lines.push('', ...problems.map((problem) => `  ! ${problem}`));
  lines.push(...describeRest(result));

  if (verdict !== 'passed') {
    const end = violations[0]?.seq ?? trace.events.length;
    const { lines: last = TIMELINE_LINES } = options;
    const timeline = formatTimeline(trace, { last, before: end });
    lines.push('', '  What happened:', timeline.replace(/^/gm, '  '));
  }
  lines.push('', `  Trace ${trace.hash}${options.traceFile ? `  ${options.traceFile}` : ''}`);
  return lines.join('\n');
}

/** How much happened, and which part of an experiment this was. */
export function describeOverview(result: RunResult): string[] {
  const { trace } = result;
  const count = (type: TraceEvent['type']) => trace.events.filter((e) => e.type === type).length;
  const fired = count('timer.fired');
  const [requests, lost] = [count('request.sent'), count('request.dropped')];
  return [
    `  ${namesOf(trace).length} nodes, ${count('op.invoked')} operations, ${count('message.received')} deliveries, ` +
      `${count('message.dropped')} drops, ${count('message.duplicated')} duplications` +
      (fired > 0 ? `, ${fired} timers fired` : '') +
      (requests > 0 ? `, ${requests} requests (${lost} lost)` : ''),
    ...describePart(result),
  ];
}

/** What a verdict does not say. */
export function describeRest({ trace, waitingTimers, unheardEvents }: RunResult): string[] {
  const lines: string[] = [];
  const unnatural = trace.events.filter((e) => field(e, 'exceedsTransport') === true).length;
  if (unnatural > 0) {
    lines.push('', `  ${unnatural} injected faults go beyond what this transport normally does.`);
  }

  if (unheardEvents.length > 0) {
    lines.push('', `  Events that nobody was listening for: ${unheardEvents.length}.`);
    for (const { seq, atMs, node, name, nextListener } of unheardEvents.slice(0, UNHEARD_EVENTS)) {
      const next = nextListener
        ? `${nextListener.node} started to listen at ${nextListener.atMs}ms`
        : 'nobody listened later either';
      lines.push(`    #${seq} ${name} from ${node} at ${atMs}ms, ${next}`);
    }
    const more = unheardEvents.length - UNHEARD_EVENTS;
    if (more > 0) lines.push(`    and ${more} more`);
  }

  const [next] = waitingTimers;
  if (next) {
    lines.push(
      '',
      `  Timers still waiting at the end: ${waitingTimers.length}. ` +
        `The next one was due at ${next.dueMs}ms on ${next.node}.`,
    );
  }
  return lines;
}

/** What is left of a run that was made smaller, or that only repeats a part of one. */
function describePart({ trace, faults, shrunkFrom }: RunResult): string[] {
  const config = trace.header.config as unknown as {
    readonly plan: readonly PlannedOp[];
    readonly only?: { readonly faults: readonly FaultId[] };
  } | null;
  // A run with a broken configuration has none.
  if (!config) return [];
  const { plan, only } = config;
  const lines: string[] = [];
  if (shrunkFrom) {
    const { operations, faults: before, runs, stoppedEarly } = shrunkFrom;
    lines.push(
      `  Shrunk in ${runs} runs: operations ${operations} → ${plan.length}, ` +
        `faults ${before} → ${faults.length}.` +
        (stoppedEarly ? ' It reached maxRuns, so a smaller one may exist.' : ''),
    );
  }
  if (only) {
    const list = (title: string, items: readonly string[]) => {
      const shown = items.slice(0, LISTED_ITEMS);
      const more = items.length > shown.length ? [`and ${items.length - shown.length} more`] : [];
      lines.push(`  ${title} ${[...shown, ...more].join(', ') || 'none'}`);
    };
    const operations = plan.map(
      ({ atMs, node, op, args }) =>
        `${atMs}ms ${node} ${op}${args === undefined ? '' : ` ${stableStringify(args)}`}`,
    );
    list('Operations:', operations);
    list('Faults:    ', faults);
    const missing = only.faults.filter((id) => !faults.includes(id));
    if (missing.length > 0) list('! Faults in only that never happened:', missing);
  }
  return lines.length > 0 ? ['', ...lines] : [];
}

/** Describes the outcome of `compareTraces` in one or a few lines. */
export function formatComparison(comparison: TraceComparison): string {
  if (comparison.identical) return 'Replay is identical.';
  const { at, expected, actual } = comparison;
  if (at === 0) return 'Replay used a different configuration.';
  const show = (event: TraceEvent | undefined) => (event ? formatEvent(event) : '(ended)');
  return [
    `Replay diverged at event ${at}.`,
    `  recorded  ${show(expected)}`,
    `  replayed  ${show(actual)}`,
  ].join('\n');
}

/** Throws an error containing the report unless the run passed. */
export function assertPassed(result: RunResult, options?: ReportOptions): void {
  if (result.verdict !== 'passed') throw new Error(formatReport(result, options));
}

function formatEvent(event: TraceEvent): string {
  const { seq, atMs, node, cause, type } = event;
  return [
    `#${seq}`.padStart(5),
    `t=${atMs}ms`.padEnd(8),
    (node ?? '').padEnd(4),
    type.padEnd(22),
    describe(event) + (cause === undefined ? '' : `  (from #${cause})`),
  ]
    .join(' ')
    .trimEnd();
}

function describe(event: TraceEvent): string {
  const rules = field(event, 'by') as readonly string[] | undefined;
  const because = rules?.length ? ` by ${rules.join(', ')}` : '';
  switch (event.type) {
    case 'node.closed':
      return String(field(event, 'how'));
    case 'op.invoked':
      return String(field(event, 'op'));
    case 'message.sent':
    case 'message.stray':
      return `${field(event, 'msgId')} ${stableStringify(field(event, 'preview') ?? null)}`;
    case 'message.scheduled':
      return `${field(event, 'msgId')} +${field(event, 'delayMs')}ms${because}`;
    case 'message.dropped':
    case 'message.duplicated':
    case 'message.received':
    case 'message.undeliverable':
      return `${field(event, 'msgId')}${because}`;
    case 'request.sent':
    case 'request.aborted':
    case 'request.failed':
      return describeRequest(event);
    case 'request.scheduled':
    case 'request.dropped':
      return `${describeRequest(event)}, ${field(event, 'leg')} +${field(event, 'delayMs')}ms${because}`;
    case 'request.handled':
    case 'request.answered':
      return `${describeRequest(event)} ${field(event, 'status') ?? 'unreachable'}`;
    case 'timer.set':
      return `${field(event, 'timer')} +${field(event, 'delayMs')}ms`;
    case 'timer.cleared':
    case 'timer.fired':
      return String(field(event, 'timer'));
    case 'event.sent':
      return `${field(event, 'name')} ${stableStringify(field(event, 'preview') ?? null)}`;
    case 'event.received':
    case 'listener.added':
      return String(field(event, 'name'));
    case 'state.changed':
    case 'server.changed':
      return stableStringify(field(event, 'state') ?? null);
    default:
      return stableStringify(event.data);
  }
}

/** Without the origin, which is nearly always the same. */
function describeRequest(event: TraceEvent): string {
  const path = String(field(event, 'url')).replace(/^\w+:\/\/[^/]*/, '');
  return `${field(event, 'request')} ${field(event, 'method')} ${path || '/'}`;
}
