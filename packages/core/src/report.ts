import { stableStringify } from './json.js';
import type { Json } from './protocol.js';
import type { TraceComparison } from './trace.js';
import type { RunResult, TraceEvent } from './types.js';

const CONTEXT_EVENTS = 8;
const UNHEARD_EVENTS = 3;
/** Left out of the events that led up to a problem. */
const ROUTINE: readonly TraceEvent['type'][] = [
  'phase.entered',
  'node.stopped',
  'timer.set',
  'timer.cleared',
  'listener.added',
  'request.scheduled',
];

/** Plain-text summary of a run: what went wrong, and what led up to it. */
export function formatReport(
  { verdict, violations, problems, waitingTimers, unheardEvents, trace }: RunResult,
  options: { readonly traceFile?: string } = {},
): string {
  const { experiment, seed, config } = trace.header;
  const count = (type: TraceEvent['type']) => trace.events.filter((e) => e.type === type).length;
  const nodes = (config as { nodes?: readonly string[] } | null)?.nodes ?? [];
  const nodeWidth = Math.max(4, ...nodes.map(({ length }) => length));
  const fired = count('timer.fired');
  const [requests, lost] = [count('request.sent'), count('request.dropped')];
  const lines = [
    `${verdict.toUpperCase()}  ${experiment}  seed=${seed}`,
    `  ${nodes.length} nodes, ${count('op.invoked')} operations, ${count('message.received')} deliveries, ` +
      `${count('message.dropped')} drops, ${count('message.duplicated')} duplications` +
      (fired > 0 ? `, ${fired} timers fired` : '') +
      (requests > 0 ? `, ${requests} requests (${lost} lost)` : ''),
  ];
  for (const { invariant, message } of violations) lines.push('', `  ${invariant}: ${message}`);
  if (problems.length > 0) lines.push('', ...problems.map((problem) => `  ! ${problem}`));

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

  if (verdict !== 'passed') {
    const end = violations[0]?.seq ?? trace.events.length;
    const relevant = trace.events.slice(0, end).filter((event) => !isRoutine(event));
    lines.push('', '  Leading up to it:');
    for (const event of relevant.slice(-CONTEXT_EVENTS)) {
      lines.push(`   ${formatEvent(event, nodeWidth)}`);
    }
  }
  lines.push('', `  Trace ${trace.hash}${options.traceFile ? `  ${options.traceFile}` : ''}`);
  return lines.join('\n');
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
export function assertPassed(result: RunResult, options?: { readonly traceFile?: string }): void {
  if (result.verdict !== 'passed') throw new Error(formatReport(result, options));
}

function isRoutine(event: TraceEvent): boolean {
  if (event.type === 'op.completed') {
    return (field(event, 'outcome') as { status: string }).status === 'ok';
  }
  return ROUTINE.includes(event.type);
}

function formatEvent(event: TraceEvent, nodeWidth = 4): string {
  const { seq, atMs, node, cause, type } = event;
  return [
    `#${seq}`.padStart(5),
    `t=${atMs}ms`.padEnd(8),
    (node ?? '').padEnd(nodeWidth),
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

function field({ data }: TraceEvent, name: string): Json | undefined {
  return (data as { readonly [key: string]: Json } | null)?.[name];
}
