import { RUNTIME_GLOBAL, type NodeRuntime, type RuntimeConfig } from '@frontquake/core/protocol';
import { createChannelClass } from './channel.js';
import { installClock } from './clock.js';
import { installEvents } from './events.js';
import { replace } from './replace.js';
import { holdBackClosing } from './leaving.js';
import { installBeacons, installFetch } from './requests.js';
import { Runtime } from './runtime.js';
import { installSignalTimeout, installTimers } from './timers.js';
import { installXhr } from './xhr.js';

/**
 * Takes control of this page's messages, timers, clock and, if asked to, requests. Must run before any application code.
 *
 * From then on messages and timers wait until something calls the returned runtime's commands,
 * so in a page without a coordinator nothing arrives and no timer fires.
 */
export function install(config: RuntimeConfig): NodeRuntime {
  if (RUNTIME_GLOBAL in window) throw new Error('The runtime is already installed');
  const runtime = new Runtime(config);
  Object.defineProperty(window, RUNTIME_GLOBAL, { value: runtime });

  const NativeChannel = window.BroadcastChannel;
  replace(window, 'BroadcastChannel', createChannelClass(NativeChannel, runtime));
  reportConstruction(window, 'Worker', 'a Worker', (what) => runtime.unmanaged(what));
  reportConstruction(window, 'SharedWorker', 'a SharedWorker', (what) => runtime.unmanaged(what));
  installTimers(runtime.timers);
  holdBackClosing();
  if (config.network) {
    // Before `fetch` is replaced, because it needs the browser's own.
    installBeacons(runtime.requests);
    installFetch(runtime.requests);
    installXhr(runtime);
    installSignalTimeout(runtime.timers);
  }
  installClock(() => runtime.timers.clockMs, config.startDateMs, config.startMs ?? 0);

  window.addEventListener('error', ({ error, message }) =>
    // Failed resource loads also fire `error`, but do not reach window without capture.
    runtime.error(error ? String(error) : message, error),
  );
  window.addEventListener('unhandledrejection', ({ reason }) =>
    runtime.error(`Unhandled rejection: ${String(reason)}`, reason),
  );
  // Last, so that nothing of our own is recorded.
  if (config.events !== undefined) installEvents(new RegExp(config.events), runtime);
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
