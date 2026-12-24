import type { Rng } from './types.js';

/** MurmurHash3-style hash of a string's UTF-16 code units. Not cryptographic. */
export function hash32(text: string, seed: number): number {
  let h = seed | 0;
  for (let i = 0; i < text.length; i++) {
    let k = Math.imul(text.charCodeAt(i), 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    h ^= Math.imul(k, 0x1b873593);
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  h ^= text.length;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Creates the stream for a label. Streams with different labels are independent, so drawing
 * more from one never shifts another. Changing this algorithm invalidates recorded seeds.
 */
export function createRng(seed: number, label: string): Rng {
  const key = `${seed}/${label}`;
  // sfc32, a small generator with 128 bits of state.
  let a = hash32(key, 1);
  let b = hash32(key, 2);
  let c = hash32(key, 3);
  let counter = 1;
  const next32 = (): number => {
    const result = (((a + b) | 0) + counter) | 0;
    counter = (counter + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (((c << 21) | (c >>> 11)) + result) | 0;
    return result >>> 0;
  };
  for (let i = 0; i < 12; i++) next32();

  return {
    next: () => next32() / 2 ** 32,
    int(min, max) {
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min) {
        throw new RangeError(`Invalid integer range: ${min} to ${max}`);
      }
      return min + Math.floor((next32() / 2 ** 32) * (max - min + 1));
    },
  };
}
