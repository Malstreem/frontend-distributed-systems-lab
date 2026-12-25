import type { Json } from '@frontquake/core/protocol';

const MAX_DEPTH = 4;
const MAX_ITEMS = 20;
const MAX_TEXT = 200;

/**
 * Short JSON rendering of a message for reports. Lossy, but deterministic: equal messages
 * always look equal, which trace comparison relies on.
 */
export function preview(value: unknown, depth = 0): Json {
  switch (typeof value) {
    case 'boolean':
      return value;
    case 'string':
      return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'bigint':
      return `${value}n`;
    case 'function':
      return `function ${value.name}`;
    case 'object':
      break;
    default:
      return String(value);
  }
  if (value === null) return null;
  if (value instanceof Date) return `Date(${value.getTime()})`;
  if (value instanceof Error) return String(value);
  // Frameworks store properties with random names on elements.
  if ('nodeType' in value && 'localName' in value) return `<${String(value.localName)}>`;
  if (value instanceof ArrayBuffer) return `ArrayBuffer(${value.byteLength})`;
  if (ArrayBuffer.isView(value)) return `${value.constructor.name}(${value.byteLength})`;
  if (depth === MAX_DEPTH) return '…';

  const items = (values: Iterable<unknown>, size: number): Json[] => {
    const shown: Json[] = [];
    for (const item of values) {
      if (shown.length === MAX_ITEMS) {
        shown.push(`… ${size - MAX_ITEMS} more`);
        break;
      }
      shown.push(preview(item, depth + 1));
    }
    return shown;
  };
  if (Array.isArray(value)) return items(value, value.length);
  if (value instanceof Map) return { Map: items(value, value.size) };
  if (value instanceof Set) return { Set: items(value, value.size) };

  const keys = Object.keys(value);
  const result: Record<string, Json> = {};
  for (const key of keys.slice(0, MAX_ITEMS)) {
    result[key] = preview((value as Record<string, unknown>)[key], depth + 1);
  }
  if (keys.length > MAX_ITEMS) result['…'] = `${keys.length - MAX_ITEMS} more`;
  return result;
}
