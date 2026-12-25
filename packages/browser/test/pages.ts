import { test as base, type BrowserContext, type Page } from '@playwright/test';
import type { NodeEffects, NodeRuntime, RuntimeConfig } from '@frontquake/core/protocol';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ORIGIN = 'http://frontquake.test';
export const START_DATE_MS = Date.UTC(2025, 0, 1);
const script = readFileSync(
  fileURLToPath(new URL('../dist/inject.global.js', import.meta.url)),
  'utf8',
);

export type Runtime = {
  [K in keyof NodeRuntime]: NodeRuntime[K] extends (...args: infer A) => unknown
    ? (...args: A) => Promise<NodeEffects>
    : never;
};

export interface Node {
  readonly page: Page;
  readonly runtime: Runtime;
}

/** Serves files from memory, so tests need no server. */
export async function serve(context: BrowserContext, files: Record<string, string>) {
  await context.route(`${ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    const contentType = path.endsWith('.js') ? 'text/javascript' : 'text/html';
    const body = files[path] ?? (path === '/' ? '<!doctype html><title>test</title>' : undefined);
    return body === undefined
      ? route.fulfill({ status: 404 })
      : route.fulfill({ contentType, body });
  });
}

/** Opens a page with the runtime installed. The boot step is still open. */
export async function openNode(
  context: BrowserContext,
  node: string,
  options: Partial<RuntimeConfig> = {},
  url = ORIGIN,
): Promise<Node> {
  const page = await context.newPage();
  const config = {
    apps: [{ node }],
    runId: 'test',
    arrivalTimeoutMs: 2000,
    startDateMs: START_DATE_MS,
    ...options,
  };
  await page.addInitScript({
    content: `(() => { ${script}; __frontquakeRuntime.installInFrame(${JSON.stringify(config)}); })()`,
  });
  await page.goto(url);
  const runtime = new Proxy({} as Runtime, {
    get:
      (_target, command: string) =>
      (...args: unknown[]) =>
        page.evaluate(
          ([name, values]) =>
            (globalThis as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>)[
              '__frontquake'
            ]![name]!(...values),
          [command, args] as const,
        ),
  });
  return { page, runtime };
}

/** Runs code in a page as one step. */
export async function step(
  { page, runtime }: Node,
  id: number,
  code: () => unknown,
  nowMs = 0,
): Promise<NodeEffects> {
  await runtime.beginStep(id, nowMs);
  await page.evaluate(code);
  return runtime.endStep(id);
}

/** Parity cases run on the browser's own API and on ours, and must log exactly the same. */
export type Log = (...values: unknown[]) => void;
export type Cases = Record<string, (log: Log) => unknown>;

export async function runCase(page: Page, code: Cases[string]): Promise<void> {
  await page.evaluate(
    `window.logged = []; void (${code.toString()})((...values) => window.logged.push(values));`,
  );
}

export const logged = (page: Page) =>
  page.evaluate(() => (window as unknown as { logged: unknown[] }).logged);

export const test = base;
export { expect } from '@playwright/test';
