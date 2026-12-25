import { formatHtmlReport, type Invariant } from '@frontquake/core';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { expect, test, type PageExperiment } from '../src/index.js';

const html = `<!doctype html><title>notes</title><button>Add</button><output></output><script>
  const output = document.querySelector('output');
  const channel = new BroadcastChannel('notes');
  channel.onmessage = ({ data }) => { output.textContent += data; };
  document.querySelector('button').onclick = () => {
    output.textContent += '<i>1</i>';
    channel.postMessage('<i>2</i>');
  };
</script>`;

const never: Invariant = { name: 'never', when: 'final', check: () => '<b>no</b>' };

const notes: PageExperiment = {
  name: 'notes',
  seed: 7,
  url: 'http://notes.test/',
  nodes: ['a', 'b'],
  prepareContext: (context) =>
    context.route('http://notes.test/', (route) =>
      route.fulfill({ contentType: 'text/html', body: html }),
    ),
  operations: { add: (page) => page.getByRole('button').click() },
  observe: (page) => page.locator('output').textContent(),
  workload: () => [{ atMs: 5, node: 'a', op: 'add' }],
  faults: [],
  invariants: [never],
};

test('a failed run gets a page that shows what happened', async ({ frontquake, page }, info) => {
  const result = await frontquake.run(notes);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => errors.push(message.text()));
  await page.goto(pathToFileURL(result.reportFile!).href);

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('failed notes seed 7');
  await expect(page.locator('.problems')).toHaveText('never <b>no</b>');
  await expect(page.locator('.lanes span')).toHaveText(['a', 'b']);
  const details = page.locator('aside');
  const steps = page.locator('.story').getByRole('button');

  // It starts at the problem, with what everyone had then.
  await expect(details.getByRole('heading', { level: 2 })).toHaveText('never is broken: <b>no</b>');
  await expect(details).toContainText('a: "<i>1</i>"');
  await expect(details).toContainText('b: "<i>2</i>"');
  await expect(details).not.toContainText('What led to this');

  await steps.filter({ hasText: 'b gets a:1 from a' }).click();
  await expect(details.getByRole('button')).toHaveText(['5ms a does add', /^5ms a sends a:1 /]);
  await expect(details).toContainText('b: ""');
  await expect(page.locator('.arrow.why')).toHaveCount(1);
  await expect(page.locator('circle.why')).toHaveCount(3);

  await details.getByRole('button', { name: 'a does add' }).click();
  await expect(details.getByRole('heading', { level: 2 })).toHaveText('a does add');
  await expect(page.locator('.arrow.why')).toHaveCount(0);

  await steps.filter({ hasText: 'a does add' }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(steps.filter({ hasText: 'a sends a:1' })).toBeFocused();
  await expect(page.locator('.story [aria-current]')).toHaveText('a sends a:1 "<i>2</i>"');

  expect(errors).toEqual([]);
  expect(info.attachments.at(-1)).toMatchObject({
    name: 'notes seed 7, open in a browser',
    path: result.reportFile,
    contentType: 'text/html',
  });
});

test('a run that passes gets no page, but one can be made', async ({ frontquake, page }, info) => {
  const result = await frontquake.run({ ...notes, invariants: [] });
  expect(result.verdict).toBe('passed');
  expect(result.reportFile).toBeUndefined();
  expect(info.attachments).toEqual([]);
  expect(await readFile(result.traceFile, 'utf8')).toContain('"message.sent"');

  await page.setContent(formatHtmlReport(result));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('passed notes seed 7');
  await expect(page.locator('aside h2')).toHaveText('Faults stop here');
});

test('a rule that is checked all the time shows the step that broke it', async ({
  frontquake,
  page,
}) => {
  const quiet: Invariant = {
    name: 'quiet',
    when: 'always',
    check: ({ states }) => (states.get('b') ? 'b heard something' : null),
  };
  const result = await frontquake.run({ ...notes, invariants: [quiet] });
  await page.goto(pathToFileURL(result.reportFile!).href);
  await expect(page.locator('aside h2')).toHaveText('quiet is broken: b heard something');
  await expect(page.locator('aside').getByRole('button')).toContainText([
    'a does add',
    'a sends a:1',
    'b gets a:1 from a',
    'b now has "<i>2</i>"',
  ]);
});
