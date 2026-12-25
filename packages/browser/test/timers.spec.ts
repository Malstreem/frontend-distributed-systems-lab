import type { BrowserContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { expect, openNode, serve, START_DATE_MS as START, step, test, type Node } from './pages.js';

async function open(context: BrowserContext, files: Record<string, string> = {}): Promise<Node> {
  await serve(context, files);
  return openNode(context, 'a');
}

const set = (id: string, delayMs: number) => ({
  type: 'timer-set',
  timer: { id, node: 'a', delayMs },
});

const text = ({ page }: Node) => page.evaluate(() => document.title);

test('reports timers and leaves them waiting until told to fire', async ({ context }) => {
  const node = await open(context, {
    '/': '<!doctype html><title></title><script>setTimeout(() => (document.title += "boot"), 5)</script>',
  });
  expect(await node.runtime.endStep(0)).toEqual([set('a/t1', 5)]);
  const effects = await step(node, 1, () => {
    const cleared = setTimeout(() => (document.title += 'cleared'), 1);
    setTimeout(() => (document.title += 'later'), 300);
    clearTimeout(cleared);
  });
  expect(effects).toEqual([
    set('a/t2', 1),
    set('a/t3', 300),
    { type: 'timer-clear', timer: 'a/t2' },
  ]);
  await node.page.waitForTimeout(400);
  expect(await text(node)).toBe('');

  expect(await node.runtime.fire(2, 'a/t3', 300)).toEqual([]);
  expect(await node.runtime.fire(3, 'a/t1', 301)).toEqual([]);
  expect(await text(node)).toBe('laterboot');
});

test('gives every run of an interval an id of its own', async ({ context }) => {
  const node = await open(context);
  await node.runtime.endStep(0);
  await step(node, 1, () => {
    let runs = 0;
    const id = setInterval(() => {
      if (++runs === 2) clearInterval(id);
    }, 10);
  });
  expect(await node.runtime.fire(2, 'a/t1', 10)).toEqual([set('a/t2', 10)]);
  expect(await node.runtime.fire(3, 'a/t2', 20)).toEqual([
    set('a/t3', 10),
    { type: 'timer-clear', timer: 'a/t3' },
  ]);
});

test('counts what a fired timer does as part of its step', async ({ context }) => {
  const node = await open(context);
  await node.runtime.endStep(0);
  await step(node, 1, () => {
    const channel = new BroadcastChannel('c');
    setTimeout(async () => {
      await null;
      channel.postMessage('saved');
      throw new Error('late');
    }, 10);
  });
  const effects = await node.runtime.fire(2, 'a/t1', 10);
  expect(effects).toMatchObject([
    { type: 'send', send: { preview: 'saved' } },
    { type: 'error', message: 'Unhandled rejection: Error: late' },
  ]);
  expect(effects.some(({ stray }) => stray)).toBe(false);
});

test('shows virtual time, which stands still between steps', async ({ context }) => {
  const node = await open(context);
  const now = () =>
    node.page.evaluate(() => [Date.now(), +new Date(), performance.now(), performance.timeOrigin]);
  expect(await now()).toEqual([START, START, 0, START]);
  await node.runtime.endStep(0);
  await step(node, 1, () => {}, 250);
  await node.page.waitForTimeout(50);
  expect(await now()).toEqual([START + 250, START + 250, 250, START]);
});

test('moves the clock a little for every step, even at the same virtual time', async ({
  context,
}) => {
  const node = await open(context);
  await node.runtime.endStep(0);
  const shown: number[] = [];
  for (const [i, nowMs] of [0, 0, 0, 50, 50, 60].entries()) {
    await step(node, i + 1, () => {}, nowMs);
    shown.push(await node.page.evaluate(() => performance.now()));
  }
  expect(shown).toEqual([1, 2, 3, 50, 51, 60]);
});

test('puts animation callbacks on a fixed frame', async ({ context }) => {
  const node = await open(context);
  await node.runtime.endStep(0);
  const frame = () => void requestAnimationFrame(() => {});
  expect(await step(node, 1, frame, 0)).toEqual([set('a/t1', 16)]);
  expect(await step(node, 2, frame, 20)).toEqual([set('a/t2', 12)]);
  expect(await step(node, 3, frame, 32)).toEqual([set('a/t3', 16)]);
});

test('marks a timer set between steps as a stray', async ({ context }) => {
  const node = await open(context);
  await node.runtime.endStep(0);
  await node.page.evaluate(() => void setTimeout(() => {}, 10));
  expect(await node.runtime.takeActions()).toEqual([{ ...set('a/t1', 10), stray: true }]);
});

test('does not fire a timer that a stray has cleared, but reports it', async ({ context }) => {
  const node = await open(context);
  await node.runtime.endStep(0);
  await step(node, 1, () => {
    document.title = String(setTimeout(() => (document.title = 'fired'), 10));
  });
  await node.page.evaluate(() => clearTimeout(Number(document.title)));
  expect(await node.runtime.fire(2, 'a/t1', 10)).toEqual([
    { type: 'timer-clear', timer: 'a/t1', stray: true },
  ]);
  expect(await text(node)).not.toBe('fired');
  await node.runtime.beginStep(3, 10);
});

test('lets a debounce that reads the clock run exactly once', async ({ context }) => {
  const node = await open(context);
  await node.runtime.endStep(0);
  // Checks the clock when its timer fires and waits for the rest, as lodash does.
  await step(node, 1, () => {
    const wait = 300;
    let last = 0;
    let waiting = false;
    const expired = () => {
      const left = wait - (Date.now() - last);
      if (left > 0) return void setTimeout(expired, left);
      waiting = false;
      document.title += 'saved';
    };
    window.addEventListener('keydown', () => {
      last = Date.now();
      if (!waiting) setTimeout(expired, wait);
      waiting = true;
    });
  });
  const type = () => window.dispatchEvent(new KeyboardEvent('keydown'));
  expect(await step(node, 2, type, 0)).toEqual([set('a/t1', 300)]);
  expect(await step(node, 3, type, 200)).toEqual([]);
  expect(await node.runtime.fire(4, 'a/t1', 300)).toEqual([set('a/t2', 200)]);
  expect(await text(node)).not.toContain('saved');
  expect(await node.runtime.fire(5, 'a/t2', 500)).toEqual([]);
  expect((await text(node)).match(/saved/g)).toHaveLength(1);
});

test('does not stop Playwright from clicking and waiting for elements', async ({ context }) => {
  const node = await open(context, {
    '/': '<!doctype html><button onclick="this.after(\'done\')">Go</button><input>',
  });
  await node.runtime.endStep(0);
  await node.runtime.beginStep(1, 0);
  await node.page.getByRole('button').click();
  await node.page.getByText('done').waitFor();
  await node.page.locator('input').fill('text');
  await node.runtime.endStep(1);
  await expect(node.page.locator('input')).toHaveValue('text');
});

test('lets React render and run effects', async ({ context }) => {
  const app = readFileSync(new URL('./.build/react-app.global.js', import.meta.url), 'utf8');
  const node = await open(context, {
    '/': '<!doctype html><div id="root"></div><script src="/app.js"></script>',
    '/app.js': app,
  });
  await node.runtime.endStep(0);
  await node.runtime.beginStep(1, 0);
  await node.page.getByRole('button', { name: 'Ping' }).click();
  expect((await node.runtime.endStep(1)).map(({ type }) => type)).toContain('send');
});
