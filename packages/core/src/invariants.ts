import { stableStringify } from './json.js';
import type { Json } from './protocol.js';
import type { Invariant } from './types.js';

/** After settling, every node reports the same state, or the same selected part of it. */
export function converged(select: (state: Json) => Json = (state) => state): Invariant {
  return {
    name: 'converged',
    when: 'final',
    check({ states }) {
      const values = [...states].map(([node, state]) => ({
        node,
        value: stableStringify(select(state)),
      }));
      if (new Set(values.map(({ value }) => value)).size <= 1) return null;
      return `nodes disagree: ${values.map(({ node, value }) => `${node}=${value}`).join(' ')}`;
    },
  };
}

/** No node reports an uncaught application error. */
export function noUncaughtErrors(): Invariant {
  return {
    name: 'noUncaughtErrors',
    when: 'always',
    check({ events }) {
      const error = events.find(({ type }) => type === 'node.error');
      return error ? `${error.node}: ${stableStringify(error.data)}` : null;
    },
  };
}
