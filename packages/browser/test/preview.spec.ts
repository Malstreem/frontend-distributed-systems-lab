import { expect, test } from '@playwright/test';
import { preview } from '../src/preview.js';

const cyclic: Record<string, unknown> = {};
cyclic['self'] = cyclic;

for (const [name, value, expected] of [
  ['plain data', { a: [1, 'x', null, true] }, { a: [1, 'x', null, true] }],
  [
    'values JSON would lose',
    [undefined, NaN, -Infinity, 10n],
    ['undefined', 'NaN', '-Infinity', '10n'],
  ],
  ['collections', [new Map([[1, 2]]), new Set([3])], [{ Map: [[1, 2]] }, { Set: [3] }]],
  ['binary', [new ArrayBuffer(4), new Uint8Array(2)], ['ArrayBuffer(4)', 'Uint8Array(2)']],
  ['dates and errors', [new Date(7), new TypeError('x')], ['Date(7)', 'TypeError: x']],
  ['cycles', cyclic, { self: { self: { self: { self: '…' } } } }],
  ['long text', 'x'.repeat(201), `${'x'.repeat(200)}…`],
  ['long lists', Array(25).fill(0), [...Array(20).fill(0), '… 5 more']],
] as const) {
  test(`previews ${name}`, () => expect(preview(value)).toEqual(expected));
}

test('previews large objects', () => {
  const large = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
  const result = preview(large) as Record<string, unknown>;
  expect(Object.keys(result)).toHaveLength(21);
  expect(result['…']).toBe('5 more');
});
