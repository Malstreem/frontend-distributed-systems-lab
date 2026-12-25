/** A text that grows line by line. Lines cannot be edited, which keeps the example small. */
export interface Draft {
  readonly lines: readonly string[];
  add(text: string): void;
  /** What to send to the other tabs. */
  save(): unknown;
  receive(saved: unknown): void;
}

/**
 * Sends the whole text and replaces it with what arrives. Broken: a line is lost if another
 * tab's text arrives before the line was saved.
 */
class WholeDraft implements Draft {
  lines: string[] = [];

  add(text: string) {
    this.lines.push(text);
  }
  save() {
    return this.lines;
  }
  receive(lines: string[]) {
    this.lines = lines;
  }
}

interface Line {
  readonly position: number;
  readonly tab: string;
  readonly text: string;
}

/**
 * Gives every line an identity and adds the lines that are new. Order and repetition of
 * messages do not matter, and a later message makes up for a lost one.
 */
class MergedDraft implements Draft {
  #lines: Line[] = [];

  constructor(readonly tab: string) {}

  get lines() {
    return this.#lines.map(({ text }) => text);
  }
  add(text: string) {
    const position = (this.#lines.at(-1)?.position ?? 0) + 1;
    this.#lines.push({ position, tab: this.tab, text });
  }
  save() {
    return this.#lines;
  }
  receive(lines: Line[]) {
    const isNew = (line: Line) =>
      !this.#lines.some(({ position, tab }) => position === line.position && tab === line.tab);
    // Two tabs can use the same position, so the tab decides. Every tab sorts alike.
    this.#lines = [...this.#lines, ...lines.filter(isNew)].sort(
      (a, b) => a.position - b.position || (a.tab < b.tab ? -1 : 1),
    );
  }
}

export function createDraft(variant: string, tab: string): Draft {
  switch (variant) {
    case 'whole':
      return new WholeDraft();
    case 'merged':
      return new MergedDraft(tab);
    default:
      throw new Error(`Unknown draft variant: ${variant}`);
  }
}
