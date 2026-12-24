import type { Json } from './protocol.js';

/** JSON with sorted keys. Throws on anything JSON would silently change, such as NaN. */
export function stableStringify(value: unknown): string {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`Not valid JSON: ${value}`);
      return JSON.stringify(value);
    case 'object': {
      if (value === null) return 'null';
      if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
        throw new TypeError(`Not valid JSON: ${Object.prototype.toString.call(value)}`);
      }
      const fields = Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, field]) => `${JSON.stringify(key)}:${stableStringify(field)}`);
      return `{${fields.join(',')}}`;
    }
    default:
      throw new TypeError(`Not valid JSON: ${typeof value}`);
  }
}

/** Detached copy, so later mutation by the application cannot alter what was recorded. */
export function snapshot(value: unknown): Json {
  return JSON.parse(stableStringify(value)) as Json;
}
