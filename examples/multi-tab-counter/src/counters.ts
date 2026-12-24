export interface Counter {
  readonly total: number;
  /** Counts one click and returns the message for the other tabs. */
  increment(): unknown;
  receive(message: unknown): void;
  /** Returns a message that brings other tabs up to date, if this design has one. */
  sync?(): unknown;
}

/** Broadcasts the new total. Broken: concurrent clicks overwrite each other. */
class AbsoluteCounter implements Counter {
  total = 0;

  increment() {
    return ++this.total;
  }
  receive(total: number) {
    this.total = total;
  }
}

/** Broadcasts "+1". Broken when a message is lost or arrives twice. */
class DeltaCounter implements Counter {
  total = 0;

  increment() {
    this.total++;
    return 1;
  }
  receive(delta: number) {
    this.total += delta;
  }
}

/**
 * Broadcasts how often every tab was clicked (a grow-only counter). Merging takes the
 * maximum per tab, so order and repetition do not matter, and a later message makes up for a
 * lost one.
 */
class GCounter implements Counter {
  readonly #counts = new Map<string, number>();

  constructor(readonly tab: string) {}

  get total() {
    return [...this.#counts.values()].reduce((sum, count) => sum + count, 0);
  }
  increment() {
    this.#counts.set(this.tab, (this.#counts.get(this.tab) ?? 0) + 1);
    return this.#counts;
  }
  receive(counts: Map<string, number>) {
    for (const [tab, count] of counts) {
      this.#counts.set(tab, Math.max(this.#counts.get(tab) ?? 0, count));
    }
  }
  sync() {
    return this.#counts;
  }
}

export function createCounter(variant: string, tab: string): Counter {
  switch (variant) {
    case 'absolute':
      return new AbsoluteCounter();
    case 'delta':
      return new DeltaCounter();
    case 'gcounter':
      return new GCounter(tab);
    default:
      throw new Error(`Unknown counter variant: ${variant}`);
  }
}
