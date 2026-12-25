import type { NodeId, RequestId } from '@frontquake/core/protocol';
import type { Apps } from './apps.js';
import { replace } from './replace.js';
import { isEventStream, type Arrival, type Requests } from './requests.js';
import type { Timers } from './timers.js';

export interface XhrContext {
  readonly apps: Apps;
  readonly requests: Requests;
  readonly timers: Timers;
  readonly unmanaged: (what: string) => void;
}

const EVENTS = [
  'readystatechange',
  'loadstart',
  'progress',
  'load',
  'error',
  'abort',
  'timeout',
  'loadend',
];
const [UNSENT, OPENED, HEADERS_RECEIVED, LOADING, DONE] = [0, 1, 2, 3, 4];

type Ending = 'error' | 'abort' | 'timeout';
type Size = Pick<ProgressEventInit, 'loaded' | 'total' | 'lengthComputable'>;

/**
 * Creates the class that replaces `XMLHttpRequest` in the page. The browser still does the
 * work, but the app sees the request move only when the coordinator says so.
 */
export function createXhrClass(
  Native: typeof XMLHttpRequest,
  { apps, requests, timers, unmanaged }: XhrContext,
): typeof XMLHttpRequest {
  const native = Native.prototype;
  const { addEventListener, dispatchEvent } = EventTarget.prototype;
  const read = (xhr: XMLHttpRequest, name: keyof XMLHttpRequest) =>
    Reflect.get(native, name, xhr) as never;

  /** What one object shows, as opposed to what the browser already knows. */
  class Control {
    /** Undefined: the same as the browser. */
    shown: { readonly state: number; readonly hasAnswer: boolean } | undefined;
    timeoutMs = 0;

    readonly #xhr: XMLHttpRequest;
    #upload: XMLHttpRequestUpload | undefined;
    readonly #ours = new WeakSet<Event>();
    #method = '';
    #url = '';
    #isAsync = true;
    #node: NodeId = '';
    /** Keeps the browser's own events from the app. */
    #isHolding = false;
    #id: RequestId | undefined;
    #timer: number | undefined;
    #hasBody = false;
    #isUploaded = false;
    #size: Size = {};
    #arrived: ((arrival: Arrival) => void) | undefined;

    constructor(xhr: XMLHttpRequest) {
      this.#xhr = xhr;
      this.#listen(xhr);
    }

    /**
     * Listeners here make the browser ask the server for permission first, if it is on another
     * origin. So there are none until the app is interested.
     */
    get upload(): XMLHttpRequestUpload {
      if (!this.#upload) {
        this.#upload = read(this.#xhr, 'upload') as XMLHttpRequestUpload;
        this.#listen(this.#upload);
      }
      return this.#upload;
    }

    get isWaiting(): boolean {
      return this.#id !== undefined;
    }

    open(args: [method: string, url: string | URL, isAsync?: boolean, ...rest: unknown[]]): void {
      const before = this.shown?.state;
      const wasHolding = this.#isHolding;
      // The browser announces the change from its own state, not from the one the app sees.
      this.#isHolding = before !== undefined;
      try {
        native.open.apply(this.#xhr, args as never);
      } catch (error) {
        this.#isHolding = wasHolding;
        throw error;
      }
      this.#giveUp();
      this.#isHolding = false;
      this.shown = undefined;
      const [method, url, isAsync = true] = args;
      const isStandard = /^(delete|get|head|options|post|put)$/i.test(method);
      this.#method = isStandard ? method.toUpperCase() : String(method);
      this.#url = new URL(url, document.baseURI).href;
      this.#isAsync = args.length < 3 || Boolean(isAsync);
      if (before !== undefined && before !== OPENED) this.#emit('readystatechange');
    }

    send(body: XMLHttpRequestBodyInit | Document | null): void {
      const xhr = this.#xhr;
      if (this.isWaiting) throw invalidState('send', "The object's state must be OPENED.");
      const isReady = read(xhr, 'readyState') === OPENED && !this.shown;
      if (!isReady || !this.#isAsync || !requests.controls(this.#url)) {
        if (isReady && !this.#isAsync) unmanaged('a synchronous XMLHttpRequest');
        native.send.call(xhr, body);
        return;
      }

      const isBodyAllowed = this.#method !== 'GET' && this.#method !== 'HEAD';
      const payload = isBodyAllowed ? copyBody(body) : null;
      this.#hasBody = payload !== null;
      this.#isUploaded = false;
      this.#isHolding = true;
      this.#size = {};
      this.shown = { state: OPENED, hasAnswer: false };
      this.#node = apps.current();
      this.#id = requests.add(this.#method, this.#url, {
        send: () => this.#transmit(payload),
        answer: () => this.#answer(),
        fail: () => this.#fail(),
      });
      if (this.timeoutMs > 0) {
        this.#timer = timers.setTimeout(() => this.#stop('timeout'), this.timeoutMs);
      }
      const id = this.#id;
      this.#emit('loadstart', { loaded: 0, total: 0 });
      if (this.#hasBody && this.#id === id) this.#emitUpload('loadstart', { loaded: 0 });
    }

    abort(): void {
      if (this.isWaiting) {
        this.#stop('abort');
        // Unless the app has started again in a listener.
        if (this.shown?.state === DONE) this.shown = { state: UNSENT, hasAnswer: false };
        return;
      }
      native.abort.call(this.#xhr);
      if (this.shown && this.shown.state !== OPENED) this.shown = { ...this.shown, state: UNSENT };
    }

    /** Real time must not end a request, so the browser gets no limit of its own. */
    #transmit(payload: XMLHttpRequestBodyInit | Document | null): Promise<Arrival> {
      return new Promise((resolve) => {
        this.#arrived = resolve;
        Reflect.set(native, 'timeout', 0, this.#xhr);
        native.send.call(this.#xhr, payload);
      });
    }

    #listen(target: EventTarget): void {
      for (const type of EVENTS) {
        addEventListener.call(target, type, (event) => {
          if (!this.#isHolding || this.#ours.has(event)) return;
          event.stopImmediatePropagation();
          if (target === this.#xhr) this.#notice(event);
        });
      }
    }

    #notice(event: Event): void {
      const status = () => read(this.#xhr, 'status') as number;
      if (event.type === 'readystatechange') {
        if (read(this.#xhr, 'readyState') !== HEADERS_RECEIVED) return;
        const type = native.getResponseHeader.call(this.#xhr, 'content-type');
        if (isEventStream(type)) this.#arrive({ status: status(), isStream: true });
      } else if (event.type === 'progress') {
        this.#size = sizeOf(event as ProgressEvent);
      } else if (event.type === 'load') {
        this.#size = sizeOf(event as ProgressEvent);
        this.#isUploaded = true;
        this.#arrive({ status: status() });
      } else if (event.type === 'loadend') {
        this.#arrive({ status: null });
      }
    }

    #arrive(arrival: Arrival): void {
      this.#arrived?.(arrival);
      this.#arrived = undefined;
    }

    #answer(): void {
      const id = this.#id;
      this.#clearTimer();
      // The app may abort or start again in any of its listeners.
      const isCurrent = () => this.#id === id;
      const show = (state: number) => {
        if (!isCurrent()) return;
        this.shown = { state, hasAnswer: true };
        this.#emit('readystatechange');
      };
      this.#emitUploaded();
      show(HEADERS_RECEIVED);
      if (isCurrent() && read(this.#xhr, 'readyState') !== DONE) {
        // An endless stream. From here on, the app sees what the browser does.
        this.#end();
        // Its first pieces may have come while the answer was held.
        if (read(this.#xhr, 'readyState') === LOADING) {
          this.#emit('readystatechange');
          this.#emit('progress', this.#size);
        }
        return;
      }
      if (this.#size.loaded) {
        show(LOADING);
        if (isCurrent()) this.#emit('progress', this.#size);
      }
      if (!isCurrent()) return;
      this.#end();
      this.#emit('readystatechange');
      // Starting again in a listener hides the end of the old request.
      if (read(this.#xhr, 'readyState') !== DONE) return;
      this.#emit('load', this.#size);
      this.#emit('loadend', this.#size);
    }

    #end(): void {
      this.#id = undefined;
      this.shown = undefined;
      this.#isHolding = false;
    }

    #fail(): void {
      if (this.#isUploaded) this.#emitUploaded();
      this.#break('error');
    }

    /** The app, or its time limit, ends the request. */
    #stop(how: Ending): void {
      requests.abort(this.#id!);
      this.#break(how);
    }

    #break(how: Ending): void {
      this.#clearTimer();
      this.#id = undefined;
      // Whatever the browser still does or knows stays hidden.
      native.abort.call(this.#xhr);
      this.shown = { state: DONE, hasAnswer: false };
      const isUploading = this.#hasBody && !this.#isUploaded;
      const nothing = { loaded: 0, total: 0 };
      this.#emit('readystatechange');
      // As in browsers, these follow even if the app has started again.
      if (isUploading) {
        this.#emitUpload(how, nothing);
        this.#emitUpload('loadend', nothing);
      }
      this.#emit(how, nothing);
      this.#emit('loadend', nothing);
    }

    #giveUp(): void {
      if (this.#id === undefined) return;
      requests.abort(this.#id);
      this.#clearTimer();
      this.#id = undefined;
      this.#arrive({ status: null });
    }

    #clearTimer(): void {
      if (this.#timer !== undefined) timers.clear('timeout', this.#timer);
      this.#timer = undefined;
    }

    #emitUploaded(): void {
      if (!this.#hasBody) return;
      for (const type of ['progress', 'load', 'loadend']) this.#emitUpload(type, {});
    }

    #emitUpload(type: string, size: Size): void {
      if (this.#upload) this.#emit(type, size, this.#upload);
    }

    #emit(type: string, size?: Size, target: EventTarget = this.#xhr): void {
      const event = size ? new ProgressEvent(type, size) : new Event(type);
      this.#ours.add(event);
      apps.run({ node: this.#node }, () => dispatchEvent.call(target, event));
    }
  }

  const controls = new WeakMap<object, Control>();
  const controlOf = (xhr: XMLHttpRequest) => controls.get(xhr)!;

  class ManagedRequest extends Native {
    constructor() {
      super();
      controls.set(this, new Control(this));
    }

    override open(...args: unknown[]): void {
      if (args.length < 2) return native.open.apply(this, args as never);
      controlOf(this).open(args as never);
    }

    override send(body: XMLHttpRequestBodyInit | Document | null = null): void {
      controlOf(this).send(body);
    }

    override abort(): void {
      controlOf(this).abort();
    }

    override setRequestHeader(name: string, value: string): void {
      if (controlOf(this).isWaiting) {
        throw invalidState('setRequestHeader', "The object's state must be OPENED.");
      }
      super.setRequestHeader(name, value);
    }

    override getResponseHeader(name: string): string | null {
      return hidesAnswer(this) ? null : super.getResponseHeader(name);
    }

    override getAllResponseHeaders(): string {
      return hidesAnswer(this) ? '' : super.getAllResponseHeaders();
    }
  }

  const hidesAnswer = (xhr: XMLHttpRequest) => controlOf(xhr).shown?.hasAnswer === false;
  const isText = ({ responseType }: XMLHttpRequest) =>
    responseType === '' || responseType === 'text';
  const text = (xhr: XMLHttpRequest, name: 'response' | 'responseText'): unknown => {
    const { shown } = controlOf(xhr);
    const isHidden = shown && (!shown.hasAnswer || shown.state < LOADING);
    return isHidden ? '' : read(xhr, name);
  };

  const define = (
    name: keyof XMLHttpRequest,
    get: (xhr: XMLHttpRequest) => unknown,
    set?: (xhr: XMLHttpRequest, value: never) => void,
  ) =>
    Object.defineProperty(ManagedRequest.prototype, name, {
      configurable: true,
      enumerable: true,
      get(this: XMLHttpRequest) {
        return get(this);
      },
      ...(set && {
        set(this: XMLHttpRequest, value: never) {
          set(this, value);
        },
      }),
    });
  define('readyState', (xhr) => controlOf(xhr).shown?.state ?? read(xhr, 'readyState'));
  define('status', (xhr) => (hidesAnswer(xhr) ? 0 : read(xhr, 'status')));
  define('statusText', (xhr) => (hidesAnswer(xhr) ? '' : read(xhr, 'statusText')));
  define('responseURL', (xhr) => (hidesAnswer(xhr) ? '' : read(xhr, 'responseURL')));
  // Asking for text or XML when the response is something else fails with the browser's error.
  define('responseText', (xhr) =>
    isText(xhr) ? text(xhr, 'responseText') : read(xhr, 'responseText'),
  );
  define('responseXML', (xhr) => {
    const isAllowed = xhr.responseType === '' || xhr.responseType === 'document';
    return isAllowed && controlOf(xhr).shown ? null : read(xhr, 'responseXML');
  });
  define('response', (xhr) => {
    if (isText(xhr)) return text(xhr, 'response');
    return controlOf(xhr).shown ? null : read(xhr, 'response');
  });
  define('upload', (xhr) => controlOf(xhr).upload);
  define(
    'timeout',
    (xhr) => controlOf(xhr).timeoutMs,
    (xhr, value) => {
      const control = controlOf(xhr);
      if (control.isWaiting) return;
      // Lets the browser check and convert it.
      Reflect.set(native, 'timeout', value, xhr);
      control.timeoutMs = read(xhr, 'timeout');
    },
  );

  Object.defineProperty(ManagedRequest, 'name', { value: 'XMLHttpRequest' });
  return ManagedRequest;
}

export function installXhr(context: XhrContext): void {
  replace(window, 'XMLHttpRequest', createXhrClass(window.XMLHttpRequest, context));
}

function sizeOf({ loaded, total, lengthComputable }: ProgressEvent): Size {
  return { loaded, total, lengthComputable };
}

function invalidState(method: string, reason: string): DOMException {
  const message = `Failed to execute '${method}' on 'XMLHttpRequest': ${reason}`;
  return new DOMException(message, 'InvalidStateError');
}

/** The app may change the body after sending it. */
function copyBody<T extends XMLHttpRequestBodyInit | Document | null>(body: T): T {
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return structuredClone(body);
  if (body instanceof URLSearchParams) return new URLSearchParams(body) as T;
  if (body instanceof FormData) {
    const copy = new FormData();
    body.forEach((value, name) => copy.append(name, value as string));
    return copy as T;
  }
  if (body instanceof Document) return body.cloneNode(true) as T;
  return body ?? (null as T);
}
