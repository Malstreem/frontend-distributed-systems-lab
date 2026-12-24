import { RUNTIME_GLOBAL, type NodeRuntime, type RuntimeConfig } from '@fds/core/protocol';
import { createChannelClass } from './channel.js';
import { Runtime } from './runtime.js';

/**
 * Takes control of this page's messaging. Must run before any application code.
 *
 * From then on `BroadcastChannel` messages are held until something calls the returned
 * runtime's commands, so a page without a coordinator never receives any.
 */
export function install(config: RuntimeConfig): NodeRuntime {
  if (RUNTIME_GLOBAL in window) throw new Error('The runtime is already installed');
  const runtime = new Runtime(config);
  Object.defineProperty(window, RUNTIME_GLOBAL, { value: runtime });

  const NativeChannel = window.BroadcastChannel;
  replace(window, 'BroadcastChannel', createChannelClass(NativeChannel, runtime));
  reportConstruction(window, 'Worker', 'a Worker', runtime.unmanaged);
  reportConstruction(window, 'SharedWorker', 'a SharedWorker', runtime.unmanaged);
  markTimers(runtime);

  window.addEventListener('error', ({ error, message }) =>
    // Failed resource loads also fire `error`, but do not reach window without capture.
    runtime.error(error ? String(error) : message),
  );
  window.addEventListener('unhandledrejection', ({ reason }) =>
    runtime.error(`Unhandled rejection: ${String(reason)}`),
  );
  return runtime;
}

/** Entry point for injected scripts, which also run in every iframe. */
export function installInFrame(config: RuntimeConfig): void {
  if (window === window.top) {
    install(config);
    return;
  }
  // An iframe is a separate participant that nothing drives yet, so only report its use.
  const unmanaged = (what: string) => {
    try {
      (window.top as unknown as Record<string, Runtime>)[RUNTIME_GLOBAL]?.unmanaged(what);
    } catch {
      // A cross-origin frame cannot share a channel with the page either.
    }
  };
  reportConstruction(window, 'BroadcastChannel', 'a BroadcastChannel in an iframe', unmanaged);
}

type Constructor = new (...args: never[]) => object;

function reportConstruction(
  target: Window,
  name: 'BroadcastChannel' | 'Worker' | 'SharedWorker',
  what: string,
  report: (what: string) => void,
): void {
  const Native = (target as unknown as Record<string, Constructor | undefined>)[name];
  if (!Native) return;
  const Reporting = new Proxy(Native, {
    construct(constructor, args, newTarget) {
      const instance: object = Reflect.construct(constructor, args, newTarget);
      report(what);
      return instance;
    },
  });
  replace(target, name, Reporting);
}

function markTimers({ timerCallback }: Runtime): void {
  for (const name of [
    'setTimeout',
    'setInterval',
    'requestAnimationFrame',
    'requestIdleCallback',
  ] as const) {
    const native = window[name] as ((...args: unknown[]) => number) | undefined;
    if (!native) continue;
    replace(window, name, (callback: unknown, ...rest: unknown[]) =>
      native.call(
        window,
        typeof callback === 'function' ? timerCallback(callback as () => void) : callback,
        ...rest,
      ),
    );
  }
}

/** Keeps the property as the browser defined it, but with another value. */
function replace(target: Window, name: string, value: unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, {
    configurable: true,
    enumerable: descriptor?.enumerable ?? false,
    writable: true,
    value,
  });
}
