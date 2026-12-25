import { stableStringify } from './json.js';
import type { Json } from './protocol.js';
import { isTabOperation } from './tabs.js';
import type { Trace, TraceEvent } from './types.js';

const MAX_VALUE_LENGTH = 140;
/** Who acts when a request arrives. */
export const SERVER = 'server';
const LEAVES = { close: 'closes', crash: 'crashes', reload: 'reloads' };

export interface TimelineOptions {
  /** Shows only this many of the last lines. Default: all. */
  readonly last?: number;
  /** Stops before the event with this `seq`. */
  readonly before?: number;
}

export interface Line {
  readonly event: TraceEvent;
  readonly who: string;
  readonly text: string;
}

/** Tells in plain words what happened in a run, one line for each thing that matters. */
export function formatTimeline(
  { header, events }: Pick<Trace, 'header' | 'events'>,
  { last = Infinity, before = events.length }: TimelineOptions = {},
): string {
  const all = tellStory(events).filter(({ event }) => event.seq < before);
  const lines = all.slice(Math.max(0, all.length - last));
  const width = Math.max(...[...namesOf({ header }), SERVER].map(({ length }) => length));
  const left = all.length - lines.length;
  return [
    ...(left > 0 ? [`      ... ${left} earlier lines`] : []),
    ...lines.map(({ event: { seq, atMs }, who, text }, i) => {
      // Repeating the time would hide which things happened at once.
      const time = lines[i - 1]?.event.atMs === atMs ? '' : `${atMs}ms`;
      return `${`#${seq}`.padStart(5)} ${time.padStart(8)}  ${who.padEnd(width)}  ${text}`;
    }),
  ].join('\n');
}

/** One line for each event that matters. */
export function tellStory(events: readonly TraceEvent[]): Line[] {
  const story = new Story(events);
  return events.flatMap((event) => story.tell(event));
}

class Story {
  readonly #events: readonly TraceEvent[];
  readonly #senders = new Map<Json | undefined, string>();
  /** Timers that led to something worth telling. */
  readonly #usefulTimers = new Set<number>();

  constructor(events: readonly TraceEvent[]) {
    this.#events = events;
    for (const event of events) {
      if (event.type === 'message.sent' || event.type === 'message.stray') {
        this.#senders.set(field(event, 'msgId'), event.node ?? '');
      }
      const cause = this.#causeOf(event);
      if (cause?.type === 'timer.fired' && this.#describe(event) !== null) {
        this.#usefulTimers.add(cause.seq);
      }
    }
  }

  tell(event: TraceEvent): Line[] {
    // Messages of errors can have several lines.
    const text = this.#describe(event)?.replace(/\s*\n\s*/g, ' ') ?? null;
    if (text === null) return [];
    const isServer = event.type === 'request.handled' || event.type === 'server.changed';
    const stray = field(event, 'stray') === true || event.type === 'message.stray';
    return [
      {
        event,
        who: isServer ? SERVER : (event.node ?? ''),
        text: stray ? `${text} (outside a controlled step)` : text,
      },
    ];
  }

  /** Null for what only the engine cares about. */
  #describe(event: TraceEvent): string | null {
    const get = (name: string) => field(event, name);
    switch (event.type) {
      case 'node.registered':
        return 'opens';
      case 'node.opened': {
        const operation = this.#causeOf(event);
        return operation && field(operation, 'op') === 'reload' ? null : 'opens';
      }
      case 'node.closed':
        return LEAVES[get('how') as keyof typeof LEAVES];
      case 'node.error':
        return `throws ${String(get('error'))}`;
      case 'node.unmanaged':
        return `uses something that is not controlled: ${String(get('what'))}`;
      case 'op.invoked': {
        const [op, args] = [String(get('op')), get('args')];
        if (isTabOperation(op)) return null;
        return `does ${op}${args === null || args === undefined ? '' : ` ${show(args)}`}`;
      }
      case 'op.completed': {
        const { status, reason } = get('outcome') as { status: string; reason?: string };
        return status === 'ok' ? null : `fails to ${String(get('op'))}: ${reason ?? status}`;
      }
      case 'endpoint.opened':
        return `listens on "${String(get('channel'))}"`;
      case 'message.sent':
      case 'message.stray':
        return `sends ${String(get('msgId'))} ${show(get('preview'))}`;
      case 'message.dropped':
        return `never gets ${this.#message(event)}${because(event)}`;
      case 'message.duplicated':
        return `will get ${this.#message(event)} ${String(get('copies'))} times${because(event)}`;
      case 'message.received':
        return `gets ${this.#message(event)}${this.#lateness(event)}`;
      case 'message.undeliverable':
        return `no longer listens when ${this.#message(event)} arrives`;
      case 'timer.fired':
        return this.#usefulTimers.has(event.seq) ? `timer ${String(get('timer'))} fires` : null;
      case 'event.sent':
        return `emits ${String(get('name'))} ${show(get('preview'))}`;
      case 'event.received':
        return `hears ${String(get('name'))} from ${this.#causeOf(event)?.node ?? 'nobody'}`;
      case 'request.sent':
        return `sends ${request(event)}`;
      case 'request.aborted':
        return `gives up on ${request(event)}`;
      case 'request.handled':
        return get('status') === null
          ? `cannot be reached for ${request(event)}`
          : `answers ${request(event)} with ${String(get('status'))}${this.#lateness(event)}`;
      case 'request.answered':
        return `gets the answer to ${request(event)}: ${String(get('status'))}${this.#lateness(event)}`;
      case 'request.failed': {
        const decided = this.#causeOf(event);
        if (decided?.type !== 'request.dropped') return `gets an error for ${request(event)}`;
        const lost = field(decided, 'leg') === 'request' ? 'it' : 'the answer';
        return `gets an error for ${request(event)}: ${lost} was lost${because(decided)}`;
      }
      case 'state.changed':
      case 'server.changed':
        return `now has ${show(get('state'))}`;
      case 'phase.entered':
        return get('phase') === 'settling' ? 'Faults stop here' : null;
      case 'invariant.violated':
        return `${String(get('invariant'))} is broken: ${String(get('message'))}`;
      default:
        return null;
    }
  }

  #causeOf({ cause }: TraceEvent): TraceEvent | undefined {
    return cause === undefined ? undefined : this.#events[cause];
  }

  #message(event: TraceEvent): string {
    const id = field(event, 'msgId');
    return `${String(id)} from ${this.#senders.get(id) ?? 'nobody'}`;
  }

  #lateness(event: TraceEvent): string {
    const scheduled = this.#causeOf(event);
    const delayMs = scheduled && field(scheduled, 'delayMs');
    return delayMs ? `, ${String(delayMs)}ms late${because(scheduled)}` : '';
  }
}

function because(event: TraceEvent): string {
  const rules = field(event, 'by') as readonly string[] | undefined;
  return rules?.length ? ` (${rules.join(', ')})` : '';
}

/** Without the origin, which is nearly always the same. */
function request(event: TraceEvent): string {
  const path = String(field(event, 'url')).replace(/^\w+:\/\/[^/]*/, '');
  return `${String(field(event, 'method'))} ${path || '/'} (${String(field(event, 'request'))})`;
}

function show(value: Json | undefined): string {
  const text = stableStringify(value ?? null);
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}...` : text;
}

/** The nodes of a run. One with a broken configuration has none. */
export function namesOf({ header }: Pick<Trace, 'header'>): readonly string[] {
  return (header.config as { nodes?: readonly string[] } | null)?.nodes ?? [];
}

/** One of the values that belong to an event. */
export function field({ data }: TraceEvent, name: string): Json | undefined {
  return (data as { readonly [key: string]: Json } | null)?.[name];
}
