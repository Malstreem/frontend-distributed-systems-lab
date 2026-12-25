import type { NodeId } from '@fds/core';
import { LOAD_PATH, LOADED_ALL, type AppConfig } from '@fds/core/protocol';
import type { Page, Request, Route } from '@playwright/test';
import { setTimeout as sleep } from 'node:timers/promises';

/** `**` matches anything and `*` anything but a slash. A regular expression has no flags. */
export type CodePattern = string | RegExp;

export interface PageApp {
  /**
   * Scripts that hold only this app's code, by URL without query. They are held back until the
   * app may load, so a file that other apps need as well must not match. Add the names that a
   * development build reports for source files, such as `webpack://cart/./src/**`.
   *
   * One app can go without: it owns all other code and comes with the page.
   */
  readonly code?: CodePattern | readonly CodePattern[];
  /**
   * Waits until the app can be used, once its code has arrived. Default: until the page is quiet.
   * Timers do not fire yet, so it must not wait for anything that needs one.
   */
  readonly ready?: (page: Page) => Promise<unknown>;
}

export type PageApps = Readonly<Record<NodeId, PageApp>>;

/** Resources besides scripts that a page needs before its code can run. */
const AWAITED: readonly string[] = ['document', 'stylesheet'];
const POLL_MS = 2;

/** Describes the apps to the page. */
export function describeApps(apps: PageApps): readonly AppConfig[] {
  return Object.entries(apps).map(([node, { code }]) =>
    code === undefined ? { node } : { node, code: toSource(node, code) },
  );
}

/** Source of a regular expression for event types, in which `*` matches anything. */
export function describeEvents(events: readonly string[]): string {
  return `^(?:${events.map((name) => name.split('*').map(escape).join('.*')).join('|')})$`;
}

interface WaitingScript {
  /** The app that owns it, if any. */
  readonly node: NodeId | undefined;
  readonly route: Route;
}

/**
 * Decides when scripts load. Browsers fetch several at once, so their order would depend on the
 * network. Here they load one by one, in the order the page asked for them, and only when the
 * page says that it is quiet. The code of an app has to wait until the app may load.
 */
export class Loader {
  readonly #page: Page;
  readonly #apps: readonly { readonly node: NodeId; readonly code: RegExp }[];
  readonly #allowed = new Set<NodeId>();
  readonly #loaded = new Set<NodeId>();
  readonly #waiting: WaitingScript[] = [];
  readonly #pending = new Set<Request>();
  #problem: string | undefined;

  constructor(page: Page, apps: readonly AppConfig[]) {
    this.#page = page;
    this.#apps = apps.flatMap(({ node, code }) =>
      code === undefined ? [] : [{ node, code: new RegExp(code) }],
    );
  }

  /** Must be called before the page navigates. */
  async install(): Promise<void> {
    const done = (request: Request) => void this.#pending.delete(request);
    this.#page.on('requestfinished', done);
    this.#page.on('requestfailed', done);
    this.#page.on('request', (request) => {
      if (AWAITED.includes(request.resourceType())) this.#pending.add(request);
    });
    await this.#page.route('**/*', async (route) => {
      const request = route.request();
      if (new URL(request.url()).pathname === LOAD_PATH) {
        const status = (await this.#loadNext()) ? 200 : LOADED_ALL;
        // The page may have closed in the meantime.
        await route.fulfill({ status }).catch(() => {});
      } else if (request.resourceType() === 'script') {
        this.#waiting.push({ node: this.#ownerOf(request.url()), route });
      } else {
        // On to the routes of the test, which may serve or change the file.
        await route.fallback();
      }
    });
  }

  /** Lets the code of an app load from now on. */
  allow(node: NodeId): void {
    this.#allowed.add(node);
  }

  /** Whether code of the app has loaded. */
  has(node: NodeId): boolean {
    return this.#loaded.has(node);
  }

  check(): void {
    if (this.#problem !== undefined) throw new Error(this.#problem);
  }

  /** Returns false if there was nothing to load. */
  async #loadNext(): Promise<boolean> {
    const wasBusy = this.#pending.size > 0;
    await this.#untilArrived();
    if (wasBusy) return true;
    const index = this.#waiting.findIndex(
      ({ node }) => node === undefined || this.#allowed.has(node),
    );
    const [next] = index < 0 ? [] : this.#waiting.splice(index, 1);
    if (!next) return false;
    const { node, route } = next;
    if (node !== undefined) this.#loaded.add(node);
    this.#pending.add(route.request());
    await route.fallback();
    await this.#untilArrived();
    return true;
  }

  async #untilArrived(): Promise<void> {
    while (this.#pending.size > 0 && !this.#page.isClosed()) await sleep(POLL_MS);
  }

  #ownerOf(url: string): NodeId | undefined {
    const script = url.replace(/[?#].*/, '');
    const owners = this.#apps.filter(({ code }) => code.test(script)).map(({ node }) => node);
    if (owners.length > 1) {
      this.#problem ??= `${script} matches the code of several apps: ${owners.join(', ')}`;
    }
    return owners[0];
  }
}

function toSource(node: NodeId, code: NonNullable<PageApp['code']>): string {
  const patterns = [code].flat() as readonly CodePattern[];
  if (patterns.length === 0) throw new Error(`The code of ${node} has no patterns`);
  const sources = patterns.map((pattern) => {
    if (typeof pattern === 'string') {
      const parts = pattern.split('**').map((part) => part.split('*').map(escape).join('[^/]*'));
      return `^${parts.join('.*')}$`;
    }
    if (pattern.flags !== '') throw new Error(`The code of ${node} cannot use flags: ${pattern}`);
    return pattern.source;
  });
  return sources.map((source) => `(?:${source})`).join('|');
}

function escape(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}
