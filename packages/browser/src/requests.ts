import type { NodeAction, NodeId, RequestId } from '@frontquake/core/protocol';
import type { Apps } from './apps.js';
import { installBeacon } from './leaving.js';
import { replace } from './replace.js';

export interface RequestContext {
  readonly apps: Apps;
  readonly act: (action: NodeAction) => void;
  readonly nextId: (prefix: string) => string;
}

export interface Arrival {
  /** Null if there is no answer, for example because the server could not be reached. */
  readonly status: number | null;
  /** The answer never ends, so the app reads it as it comes. */
  readonly isStream?: boolean;
}

/** One request, on its way from the application to the server and back. */
export interface Exchange {
  /** Sends it, and resolves once the whole answer is here. Never rejects. */
  send(): Promise<Arrival>;
  answer(): void;
  fail(): void;
}

interface OpenRequest extends Exchange {
  readonly node: NodeId;
  readonly name: string;
}

/** Holds the page's requests, and their answers. Neither moves unless the coordinator says so. */
export class Requests {
  readonly #context: RequestContext;
  readonly #uncontrolled: RegExp | undefined;
  readonly #open = new Map<RequestId, OpenRequest>();
  readonly #local = new Set<Promise<unknown>>();
  #isLeaving = false;

  constructor(context: RequestContext, uncontrolled?: string) {
    this.#context = context;
    this.#uncontrolled = uncontrolled === undefined ? undefined : new RegExp(uncontrolled);
  }

  controls(url: string): boolean {
    return isRemote(url) && !this.#uncontrolled?.test(withoutQuery(url));
  }

  /** From now on requests with `keepalive` go out at once, and no others do. */
  startLeaving(): void {
    this.#isLeaving = true;
  }

  get isLeaving(): boolean {
    return this.#isLeaving;
  }

  /** Reports a request that the application wants to send. */
  add(method: string, url: string, exchange: Exchange, keepalive = false): RequestId {
    const { apps, act, nextId } = this.#context;
    const node: NodeId = apps.current();
    const id = nextId(`${node}/r`);
    act({ type: 'request', request: { id, node, method, url } });
    if (this.#isLeaving && keepalive) {
      const sending = exchange.send();
      // The app is gone before it could hear the answer, or change its mind.
      void this.addLocal(
        sending.then(({ status }) => act({ type: 'request-handled', request: id, status })),
      );
      return id;
    }
    this.#open.set(id, { ...exchange, node, name: `${method} ${withoutQuery(url)}` });
    return id;
  }

  /** Undefined if a stray action ended it that the coordinator has not seen yet. */
  get(id: RequestId): OpenRequest | undefined {
    return this.#open.get(id);
  }

  /** The application no longer waits for it. */
  abort(id: RequestId): void {
    if (this.#open.delete(id)) this.#context.act({ type: 'request-abort', request: id });
  }

  finish(id: RequestId, how: 'answer' | 'fail'): void {
    const request = this.#open.get(id);
    this.#open.delete(id);
    request?.[how]();
  }

  /** Reading a `data:` or `blob:` URL takes a moment too, and belongs to the step that did it. */
  addLocal<T>(reading: Promise<T>): Promise<T> {
    const done = () => void this.#local.delete(reading);
    this.#local.add(reading);
    reading.then(done, done);
    return reading;
  }

  /** Returns whether there was anything to wait for. */
  async localRead(): Promise<boolean> {
    if (this.#local.size === 0) return false;
    await Promise.allSettled(this.#local);
    return true;
  }
}

/** Puts a `fetch` in place that leaves every answer to `requests`. */
export function installFetch(requests: Requests): void {
  const nativeFetch = window.fetch.bind(window);
  const { addEventListener } = EventTarget.prototype;
  const markComplete = trackBodies(requests);

  const { fetch } = {
    async fetch(...args: [input: RequestInfo | URL, init?: RequestInit]): Promise<Response> {
      let request: Request;
      try {
        // Takes over the body and all options, so later changes by the app have no effect.
        request = new Request(...args);
      } catch {
        // Fails with the browser's own message.
        return nativeFetch(...args);
      }
      const { method, url, signal, keepalive } = request;
      signal.throwIfAborted();
      if (!isRemote(url))
        return requests.addLocal(readAhead(nativeFetch(request)).then(markComplete));
      if (!requests.controls(url)) return nativeFetch(request);

      return new Promise((resolve, reject) => {
        let answer: Response | undefined;
        const exchange: Exchange = {
          async send() {
            try {
              answer = await nativeFetch(request);
              if (isEventStream(answer.headers.get('content-type'))) {
                return { status: answer.status, isStream: true };
              }
              markComplete(await readAhead(answer));
              return { status: answer.status };
            } catch {
              return { status: null };
            }
          },
          answer: () => resolve(answer!),
          fail: () => reject(new TypeError('Failed to fetch')),
        };
        const id = requests.add(method, url, exchange, keepalive);
        addEventListener.call(signal, 'abort', () => {
          requests.abort(id);
          reject(signal.reason);
        });
      });
    },
  };
  Object.defineProperty(fetch, 'length', { value: 1 });
  replace(window, 'fetch', fetch);
}

/** Beacons are controlled only while the page closes. Before that, the browser sends them. */
export function installBeacons(requests: Requests): void {
  const nativeFetch = window.fetch.bind(window);
  const none = () => {};
  installBeacon((request) => {
    const { method, url } = request;
    if (!requests.isLeaving || !requests.controls(url)) return false;
    const send = async () => {
      try {
        return { status: (await readAhead(nativeFetch(request))).status };
      } catch {
        return { status: null };
      }
    };
    requests.add(method, url, { send, answer: none, fail: none }, true);
    return true;
  });
}

/**
 * Reading a large body takes a while even if all of it is here, and belongs to the step that
 * did it. Returns a function that marks an answer as being all here.
 */
function trackBodies(requests: Requests): (response: Response) => Response {
  const complete = new WeakSet<Response>();
  const markComplete = (response: Response) => {
    complete.add(response);
    return response;
  };
  const prototype = Response.prototype as unknown as Record<string, () => Promise<unknown>>;
  for (const name of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']) {
    const native = prototype[name];
    // Older browsers have no `bytes`.
    if (!native) continue;
    const { [name]: read } = {
      [name](this: Response) {
        const reading = native.call(this);
        if (!complete.has(this)) return reading;
        // A promise of its own, so that the browser still reports errors nobody handles.
        return requests.addLocal(reading).then((body) => body);
      },
    };
    replace(prototype, name, read);
  }
  const { clone } = Response.prototype;
  replace(
    Response.prototype,
    'clone',
    {
      clone(this: Response) {
        const copy = clone.call(this);
        return complete.has(this) ? markComplete(copy) : copy;
      },
    }.clone,
  );
  return markComplete;
}

/** Waits for the whole body, so that the app can read it within a step. */
async function readAhead(answer: Response | Promise<Response>): Promise<Response> {
  const response = await answer;
  // If the connection breaks halfway, the app finds out when it reads the body.
  await response
    .clone()
    .arrayBuffer()
    .catch(() => {});
  return response;
}

export function isEventStream(contentType: string | null): boolean {
  return /^text\/event-stream\b/i.test(contentType ?? '');
}

function isRemote(url: string): boolean {
  return /^https?:/i.test(url);
}

function withoutQuery(url: string): string {
  return url.replace(/[?#].*/, '');
}
