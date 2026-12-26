import { stableStringify } from './json.js';
import { createRng } from './rng.js';
import type { NodeId } from './protocol.js';
import type { FaultContext, FaultPolicy, FaultRule, Link, FaultVerdict } from './types.js';

export const DELIVER_NOW: FaultVerdict = { deliveries: [{ delayMs: 0 }], mayOvertake: false };

/**
 * Adds latency. Messages on one link still arrive in the order they were sent. With a
 * `probability`, only some are late, such as the rare slow answer of a fast server.
 */
export function delay(params: {
  readonly minMs: number;
  readonly maxMs: number;
  /** Default: every one is late. */
  readonly probability?: number;
}): FaultPolicy {
  const { minMs, maxMs, probability } = params;
  if (probability !== undefined) requireProbability(probability);
  requireDelay('minMs', minMs);
  requireDelay('maxMs', maxMs);
  if (maxMs < minMs) throw new RangeError('maxMs must not be less than minMs');
  return {
    kind: 'delay',
    params: { minMs, maxMs, ...(probability !== undefined && { probability }) },
    apply(current, _context, rng) {
      if (probability !== undefined && rng.next() >= probability) return current;
      return { ...current, deliveries: postpone(current, rng.int(minMs, maxMs)) };
    },
  };
}

/** Loses messages. */
export function drop(params: { readonly probability: number }): FaultPolicy {
  const { probability } = params;
  requireProbability(probability);
  return {
    kind: 'drop',
    params: { probability },
    apply: (current, _context, rng) =>
      rng.next() < probability ? { ...current, deliveries: [] } : current,
  };
}

/** Delivers a second copy `gapMs` after the first. Has no effect on a dropped message. */
export function duplicate(params: {
  readonly probability: number;
  readonly gapMs?: number;
}): FaultPolicy {
  const { probability, gapMs = 0 } = params;
  requireProbability(probability);
  requireDelay('gapMs', gapMs);
  return {
    kind: 'duplicate',
    params: { probability, gapMs },
    apply(current, _context, rng) {
      const first = current.deliveries[0];
      if (rng.next() >= probability || first === undefined) return current;
      return {
        ...current,
        deliveries: [...current.deliveries, { delayMs: first.delayMs + gapMs }],
      };
    },
  };
}

/** Holds a message back by up to `maxDelayMs` and lets later ones pass it. */
export function reorder(params: {
  readonly probability: number;
  readonly maxDelayMs: number;
}): FaultPolicy {
  const { probability, maxDelayMs } = params;
  requireProbability(probability);
  requireDelay('maxDelayMs', maxDelayMs);
  return {
    kind: 'reorder',
    params: { probability, maxDelayMs },
    apply(current, _context, rng) {
      if (rng.next() >= probability) return current;
      return { deliveries: postpone(current, rng.int(0, maxDelayMs)), mayOvertake: true };
    },
  };
}

/** Cuts a node off: during the window, nothing it sends arrives, and nothing reaches it. */
export function isolate(node: NodeId, window?: FaultRule['window']): readonly FaultRule[] {
  return [{ from: node }, { to: node }].map((match) => ({
    policy: drop({ probability: 1 }),
    match,
    ...(window && { window }),
  }));
}

export interface Decision extends FaultVerdict {
  /** Rules that changed the outcome, as `<rule index>:<policy kind>`. */
  readonly by: readonly string[];
  /** When a dropped message would have arrived, going by the rules before the drop. */
  readonly lostAfterMs: number;
}

/**
 * Applies the rules in order. Each rule gets a stream of its own for each message, so adding
 * a rule, or drawing more in one, never changes what another rule decides. The same goes for
 * leaving out what `allows` refuses, by `<rule index>:<policy kind>`.
 */
export function decide<Rule extends Pick<FaultRule, 'policy' | 'window'>>(
  rules: readonly Rule[],
  seed: number,
  lane: string,
  context: FaultContext,
  matches: (rule: Rule) => boolean,
  allows: (label: string) => boolean = () => true,
): Decision {
  let verdict = DELIVER_NOW;
  let lostAfterMs = 0;
  const by: string[] = [];
  rules.forEach((rule, i) => {
    if (!isOpen(rule.window, context.nowMs) || !matches(rule)) return;
    const rng = createRng(seed, `fault/${i}/${lane}/${context.index}`);
    const next = rule.policy.apply(verdict, context, rng);
    for (const { delayMs } of next.deliveries) requireDelay(`${rule.policy.kind} delay`, delayMs);
    if (stableStringify(next) === stableStringify(verdict)) return;
    const label = `${i}:${rule.policy.kind}`;
    if (!allows(label)) return;
    by.push(label);
    if (next.deliveries.length === 0) lostAfterMs = verdict.deliveries[0]?.delayMs ?? lostAfterMs;
    verdict = next;
  });
  return { ...verdict, by, lostAfterMs };
}

function isOpen(window: FaultRule['window'], nowMs: number): boolean {
  return !window || (nowMs >= window.fromMs && nowMs < window.untilMs);
}

export function matchesLink({ match = {} }: FaultRule, link: Link): boolean {
  return (['from', 'to', 'channel'] satisfies (keyof Link)[]).every(
    (field) => match[field] === undefined || match[field] === link[field],
  );
}

function postpone(verdict: FaultVerdict, byMs: number): FaultVerdict['deliveries'] {
  return verdict.deliveries.map(({ delayMs }) => ({ delayMs: delayMs + byMs }));
}

function requireProbability(value: number): void {
  if (!(value >= 0 && value <= 1)) {
    throw new RangeError(`probability must be between 0 and 1, got ${value}`);
  }
}

function requireDelay(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a whole number of milliseconds, got ${value}`);
  }
}
