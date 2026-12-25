import { replace } from './replace.js';

/** Makes the page's clock show virtual time. The page opened at `startMs`. */
export function installClock(nowMs: () => number, startDateMs: number, startMs: number): void {
  const NativeDate = Date;
  const now = () => startDateMs + nowMs();
  const VirtualDate = new Proxy(NativeDate, {
    // Without `new`, Date ignores its arguments and returns text.
    apply: () => new NativeDate(now()).toString(),
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget) as object,
  });
  replace(NativeDate, 'now', now);
  replace(NativeDate.prototype, 'constructor', VirtualDate);
  replace(window, 'Date', VirtualDate);

  replace(Performance.prototype, 'now', () => nowMs() - startMs);
  Object.defineProperty(Performance.prototype, 'timeOrigin', {
    configurable: true,
    enumerable: true,
    get: () => startDateMs + startMs,
  });
}
