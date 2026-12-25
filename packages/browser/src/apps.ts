import type { AppConfig, EventId, NodeId } from '@frontquake/core/protocol';

/** Owner of code that belongs to no app we know. */
const UNKNOWN = 'unknown';
/** Name of the function every listener runs in. Frames beyond it belong to the sender. */
const BOUNDARY = '__frontquakeListener';
const MAX_FRAMES = 200;
/** Scripts in a line of a call stack, without line and column. Code from `eval` has several. */
const SCRIPT_URL = /[a-z][\w+.-]*:\/\/.+?(?=:\d+:\d+)/gi;

/** On whose behalf code runs until it returns. */
export interface Context {
  readonly node: NodeId;
  /** Set while a listener for this event runs. */
  readonly event?: EventId;
}

/** Tells which app on the page is acting. */
export class Apps {
  readonly #apps: readonly { readonly node: NodeId; readonly code: RegExp }[];
  /** Owner of all code that no pattern matches. */
  readonly #rest: NodeId | undefined;
  readonly #owners = new Map<string, NodeId | undefined>();
  #context: Context | undefined;
  #thrown: { readonly error: unknown; readonly context: Context } | undefined;

  constructor(apps: readonly AppConfig[]) {
    const rest = apps.filter(({ code }) => code === undefined);
    if (rest.length > 1) {
      throw new Error(`Only one app can go without code: ${rest.map(({ node }) => node)}`);
    }
    this.#rest = rest[0]?.node;
    this.#apps = apps.flatMap(({ node, code }) =>
      code === undefined ? [] : [{ node, code: new RegExp(code) }],
    );
  }

  get context(): Context | undefined {
    return this.#context;
  }

  /** The app whose code is running. */
  current(): NodeId {
    return this.#find(this.#apps.length === 0 ? undefined : callStack(), this.#context);
  }

  /** On whose behalf an uncaught error was thrown. */
  origin(error: unknown): Context {
    const context = this.#thrown?.error === error ? this.#thrown?.context : undefined;
    this.#thrown = undefined;
    const stack = error instanceof Error ? error.stack : undefined;
    return { ...context, node: this.#find(stack, context) };
  }

  run<T>(context: Context, work: () => T): T {
    const outer = this.#context;
    this.#context = context;
    try {
      return work();
    } catch (error) {
      // The browser reports it later, when the context is gone.
      this.#thrown = { error, context };
      throw error;
    } finally {
      this.#context = outer;
    }
  }

  /** Like `run`, for code that runs in the middle of another app's. */
  readonly runListener = {
    [BOUNDARY]: <T>(context: Context, work: () => T): T => this.run(context, work),
  }[BOUNDARY]!;

  /**
   * The innermost app on the stack, since it made the call, possibly through a shared library.
   * Without one, whoever the running callback belongs to: libraries also call themselves.
   */
  #find(stack: string | undefined, context: Context | undefined): NodeId {
    if (this.#apps.length > 0 && typeof stack === 'string') {
      for (const line of stack.split('\n')) {
        if (line.includes(BOUNDARY)) break;
        for (const [url] of line.matchAll(SCRIPT_URL)) {
          const owner = this.#ownerOf(url);
          if (owner !== undefined) return owner;
        }
      }
    }
    return context?.node ?? this.#rest ?? UNKNOWN;
  }

  #ownerOf(url: string): NodeId | undefined {
    if (!this.#owners.has(url)) {
      const script = url.replace(/[?#].*/, '');
      this.#owners.set(url, this.#apps.find(({ code }) => code.test(script))?.node);
    }
    return this.#owners.get(url);
  }
}

/** Not part of the standard, so browsers without them ignore both. */
const settings = Error as { stackTraceLimit?: unknown; prepareStackTrace?: unknown };

/** The page may have changed how errors describe their stack, so this undoes it for a moment. */
function callStack(): string | undefined {
  const { stackTraceLimit, prepareStackTrace } = settings;
  settings.stackTraceLimit = MAX_FRAMES;
  settings.prepareStackTrace = undefined;
  try {
    return new Error().stack;
  } finally {
    settings.stackTraceLimit = stackTraceLimit;
    settings.prepareStackTrace = prepareStackTrace;
  }
}
