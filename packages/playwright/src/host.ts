import type { EndpointId, Json, NodeEffects, NodeHost, NodeId, OpOutcome } from '@fds/core';
import {
  BOOT_STEP,
  PROTOCOL_VERSION,
  RUNTIME_GLOBAL,
  type NodeRuntime,
  type RuntimeConfig,
  type TimerId,
} from '@fds/core/protocol';
import type { BrowserContext, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

export interface PageHostOptions {
  /** Page to open for each node. Relative URLs use the context's `baseURL`. */
  readonly url: string | ((node: NodeId) => string);
  /**
   * What the experiment can do on a page, by name. A thrown error is recorded as a failed
   * operation, and a Playwright timeout as one that may or may not have taken effect.
   *
   * Timers do not fire during an operation, so it should act and not wait for a delayed result.
   */
  readonly operations: Readonly<Record<string, (page: Page, args: Json) => Promise<unknown>>>;
  /** Reads the state that invariants see. Must return plain JSON. */
  readonly observe: (page: Page) => Promise<Json>;
  /**
   * Waits until a freshly loaded page can be used. Default: the `load` event is enough.
   * Timers do not fire yet, so it must not wait for anything that needs one.
   */
  readonly ready?: (page: Page) => Promise<unknown>;
  /**
   * What the pages' clock shows when the run starts. The same in every run, so that replays
   * match. Default `2025-01-01T00:00:00Z`.
   */
  readonly startDate?: string | Date;
  /** Real-time limit for each action on a page. Default 10,000. */
  readonly timeoutMs?: number;
  /** Real time to wait for late activity before a run counts as quiet. Default 50. */
  readonly quietMs?: number;
}

interface PageNode {
  readonly page: Page;
  step: number;
}

/** Time for Playwright's own timeout to fire first, since its errors say more. */
const TIMEOUT_MARGIN_MS = 1000;
const DEFAULT_START_DATE = '2025-01-01T00:00:00Z';

const runtimeScript = readFileSync(
  createRequire(import.meta.url).resolve('@fds/browser/inject'),
  'utf8',
);
let runs = 0;

/** Runs each node as a page of its own, all in one browser context. Use a host for one run. */
export function createPageHost(context: BrowserContext, options: PageHostOptions): NodeHost {
  const { url, operations, observe, ready, timeoutMs = 10_000, quietMs = 50 } = options;
  const startDate = new Date(options.startDate ?? DEFAULT_START_DATE);
  if (Number.isNaN(startDate.getTime())) {
    throw new RangeError(`startDate is not a date: ${String(options.startDate)}`);
  }
  const nodes = new Map<NodeId, PageNode>();
  const runId = `run${++runs}`;
  const browser = context.browser();

  const limit = <T>(work: Promise<T>, what: string): Promise<T> => {
    const abort = new AbortController();
    const expired = sleep(timeoutMs + TIMEOUT_MARGIN_MS, null, { signal: abort.signal }).then(
      () => {
        throw new Error(`${what} did not finish within ${timeoutMs + TIMEOUT_MARGIN_MS} ms`);
      },
    );
    return Promise.race([work, expired]).finally(() => {
      abort.abort();
      expired.catch(() => {});
    });
  };

  const command = <K extends Exclude<keyof NodeRuntime, 'version'>>(
    { page }: PageNode,
    name: K,
    ...args: Parameters<NodeRuntime[K]>
  ): Promise<Awaited<ReturnType<NodeRuntime[K]>>> =>
    limit(
      page.evaluate(
        ([global, method, values]) => {
          const runtime = (globalThis as unknown as Record<string, NodeRuntime>)[global];
          if (!runtime) throw new Error('The page has no runtime. Did it navigate elsewhere?');
          return (runtime[method] as (...values: unknown[]) => never)(...values);
        },
        [RUNTIME_GLOBAL, name, args as unknown[]] as const,
      ),
      `${name} on ${page.url()}`,
    );

  const find = (node: NodeId): PageNode => {
    const found = nodes.get(node);
    if (!found) throw new Error(`Node ${node} is not running`);
    return found;
  };

  return {
    // What BroadcastChannel provides between open pages.
    guarantees: { ordered: true, lossless: true, noDuplicates: true },
    environment: {
      host: 'playwright',
      browser: browser ? `${browser.browserType().name()} ${browser.version()}` : null,
      startDate: startDate.toISOString(),
    },

    async start(node) {
      const page = await context.newPage();
      const pageNode: PageNode = { page, step: BOOT_STEP };
      nodes.set(node, pageNode);
      page.setDefaultTimeout(timeoutMs);
      const config: RuntimeConfig = {
        apps: [{ node }],
        runId,
        arrivalTimeoutMs: timeoutMs,
        startDateMs: startDate.getTime(),
      };
      await page.addInitScript({
        content: `(() => {${runtimeScript};__fdsRuntime.installInFrame(${JSON.stringify(config)});})();`,
      });

      const response = await page.goto(typeof url === 'string' ? url : url(node));
      if (response && response.status() >= 400) {
        throw new Error(`${response.url()} responded with status ${response.status()}`);
      }
      const version = await page.evaluate(
        (global) => (globalThis as unknown as Record<string, NodeRuntime>)[global]?.version,
        RUNTIME_GLOBAL,
      );
      if (version !== PROTOCOL_VERSION) {
        throw new Error(`The page speaks protocol ${version}, expected ${PROTOCOL_VERSION}`);
      }
      if (ready) await limit(ready(page), `ready() for ${node}`);
      return command(pageNode, 'endStep', BOOT_STEP);
    },

    // One page for each node, so far.
    sharing: (node) => [node],

    async invoke(node, op, args, nowMs) {
      const operation = operations[op];
      if (!operation) throw new Error(`Unknown operation: ${op}`);
      const pageNode = find(node);
      const step = ++pageNode.step;
      await command(pageNode, 'beginStep', step, nowMs);
      const outcome = await limit(attempt(operation(pageNode.page, args)), `${op} on ${node}`);
      if (pageNode.page.isClosed()) throw new Error(`The page of ${node} closed during ${op}`);
      return { outcome, effects: await command(pageNode, 'endStep', step) };
    },

    async deliver(to, msgId, { keep, nowMs }) {
      const pageNode = find(nodeOf(to));
      return command(pageNode, 'deliver', ++pageNode.step, to, msgId, keep, nowMs);
    },

    async fire(timer, nowMs) {
      const pageNode = find(nodeOf(timer));
      return command(pageNode, 'fire', ++pageNode.step, timer, nowMs);
    },

    async discard(to, msgId) {
      await command(find(nodeOf(to)), 'discard', to, msgId);
    },

    observe: (node) => limit(observe(find(node).page), `observe() on ${node}`),

    async stop(node) {
      const pageNode = nodes.get(node);
      nodes.delete(node);
      if (pageNode) await limit(pageNode.page.close(), `Closing ${node}`);
    },

    async quiet() {
      await sleep(quietMs);
      const effects = await Promise.all(
        [...nodes.values()].map((node) => command(node, 'takeActions')),
      );
      return effects.flat() satisfies NodeEffects;
    },
  };
}

async function attempt(work: Promise<unknown>): Promise<OpOutcome> {
  try {
    const value = await work;
    return value === undefined ? { status: 'ok' } : { status: 'ok', value: value as Json };
  } catch (error) {
    const { name, message } = error instanceof Error ? error : new Error(String(error));
    // Later lines hold Playwright's call log, whose timings differ between runs.
    const reason = stripVTControlCharacters(message).split('\n')[0]!;
    return { status: name === 'TimeoutError' ? 'unknown' : 'failed', reason };
  }
}

/** Ids of endpoints and timers start with their node. */
function nodeOf(id: EndpointId | TimerId): NodeId {
  return id.slice(0, id.lastIndexOf('/'));
}
