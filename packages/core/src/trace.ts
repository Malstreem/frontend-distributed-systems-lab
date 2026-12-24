import { snapshot, stableStringify } from './json.js';
import type { NodeId } from './protocol.js';
import { hash32 } from './rng.js';
import type { Trace, TraceEvent, TraceEventType } from './types.js';

export function fingerprint(value: unknown): string {
  const text = stableStringify(value);
  return [1, 2].map((seed) => hash32(text, seed).toString(16).padStart(8, '0')).join('');
}

export class Recorder {
  readonly events: TraceEvent[] = [];

  /** Returns the new event's `seq`. */
  record(
    type: TraceEventType,
    atMs: number,
    data: unknown,
    origin: { readonly node?: NodeId; readonly cause?: number } = {},
  ): number {
    const seq = this.events.length;
    this.events.push({ seq, atMs, ...origin, type, data: snapshot(data) });
    return seq;
  }

  finish(header: Trace['header']): Trace {
    return { formatVersion: 1, header, events: this.events, hash: fingerprint(this.events) };
  }
}

export type TraceComparison =
  | { readonly identical: true }
  | {
      readonly identical: false;
      /** `seq` of the first difference. 0 means the configuration differs. */
      readonly at: number;
      /** Undefined when that trace ended first. */
      readonly expected: TraceEvent | undefined;
      readonly actual: TraceEvent | undefined;
    };

/** Checks a replay against the original and finds the first difference. */
export function compareTraces(expected: Trace, actual: Trace): TraceComparison {
  const length = Math.max(expected.events.length, actual.events.length);
  for (let at = 0; at < length; at++) {
    const a = expected.events[at];
    const b = actual.events[at];
    if (!a || !b || stableStringify(a) !== stableStringify(b)) {
      return { identical: false, at, expected: a, actual: b };
    }
  }
  return { identical: true };
}

/** One JSON document per line: the header, then each event. */
export function serializeTrace({ events, ...head }: Trace): string {
  return [head, ...events].map((line) => `${stableStringify(line)}\n`).join('');
}

export function parseTrace(text: string): Trace {
  const [head, ...events] = text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);
  const { formatVersion } = (head ?? {}) as Partial<Trace>;
  if (formatVersion !== 1) throw new Error(`Unsupported trace format: ${formatVersion}`);
  return { ...(head as Omit<Trace, 'events'>), events: events as TraceEvent[] };
}
