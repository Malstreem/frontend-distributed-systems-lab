import { replace } from './replace.js';

/** `visibilitychange` also has other causes, so it counts only once the page is on its way out. */
const NATIVE_EVENTS = ['beforeunload', 'pagehide', 'unload', 'visibilitychange'];

/**
 * Keeps the browser's own events about closing from the app, which would otherwise act outside
 * any step, and even in a tab that is supposed to crash. Must run before any application code.
 */
export function holdBackClosing(): void {
  let isClosing = false;
  const holdBack = (event: Event) => {
    // Events that the app, a test or `tellClosing` creates are not the browser's.
    if (!event.isTrusted) return;
    if (event.type === 'pagehide') isClosing = true;
    if (event.type === 'visibilitychange' && !isClosing) return;
    event.stopImmediatePropagation();
  };
  for (const type of NATIVE_EVENTS) window.addEventListener(type, holdBack, { capture: true });
}

/**
 * Tells the app that its page goes away, as the browser does: `beforeunload` could open a dialog
 * and is left out, and Chromium no longer sends `unload`.
 */
export async function tellClosing(
  dispatch: (target: EventTarget, event: Event) => void,
  nextTask: () => Promise<void>,
): Promise<void> {
  const options = { persisted: false, bubbles: true, cancelable: true };
  dispatch(window, new PageTransitionEvent('pagehide', options));
  // What the listeners left for later in their task comes before the next event.
  await nextTask();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  dispatch(document, new Event('visibilitychange', { bubbles: true }));
}

/** Browsers refuse larger ones. */
const MAX_BEACON_BYTES = 65_536;
const SIMPLE_TYPE =
  /^\s*(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\s*(;|$)/i;

/**
 * Lets `send` see beacons, which reports whether it took one. Nobody hears the answer to a
 * beacon, so without this we could not tell when it has arrived.
 */
export function installBeacon(send: (request: Request) => boolean): void {
  const native = Navigator.prototype.sendBeacon;
  const { sendBeacon } = {
    sendBeacon(this: Navigator, ...args: [url: string | URL, data?: BodyInit | null]): boolean {
      // Without a URL, this one would ask for `undefined`.
      const request = (args as unknown[]).length === 0 ? undefined : toRequest(...args);
      return (request !== undefined && send(request)) || native.apply(this, args);
    },
  };
  Object.defineProperty(sendBeacon, 'length', { value: 1 });
  replace(Navigator.prototype, 'sendBeacon', sendBeacon);
}

/** Undefined for what the browser should refuse itself, in its own words. */
function toRequest(url: string | URL, data: BodyInit | null = null): Request | undefined {
  if (sizeOf(data) > MAX_BEACON_BYTES) return undefined;
  const needsPermission = data instanceof Blob && data.type !== '' && !SIMPLE_TYPE.test(data.type);
  try {
    return new Request(url, {
      method: 'POST',
      body: data,
      keepalive: true,
      credentials: 'include',
      mode: needsPermission ? 'cors' : 'no-cors',
    });
  } catch {
    return undefined;
  }
}

/** Only for the kinds of data whose size is known at once. */
function sizeOf(data: BodyInit | null): number {
  if (data instanceof Blob) return data.size;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof data === 'string' || data instanceof URLSearchParams) {
    return new TextEncoder().encode(String(data)).length;
  }
  return 0;
}
