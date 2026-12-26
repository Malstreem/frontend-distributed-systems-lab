/**
 * Packs the packages, installs them with npm in an empty folder and follows the README there. This
 * finds what tests inside the repository cannot: files that are missing from a package, types that
 * do not resolve, and instructions that no longer work.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 4330;
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');

interface Manifest {
  readonly name: string;
  readonly exports: Record<string, string | { readonly types: string }>;
  readonly devDependencies: Record<string, string>;
}
const manifest = (path: string) => JSON.parse(read(`${path}/package.json`)) as Manifest;

const names = readdirSync(join(root, 'packages'));
// A folder inside the repository would find the repository's own dependencies.
const folder = mkdtempSync(join(tmpdir(), 'frontquake-install-'));

function run(command: string, cwd = folder): { readonly ok: boolean; readonly output: string } {
  // A shell, because npm and pnpm are scripts on Windows.
  const { status, stdout, stderr } = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  return { ok: status === 0, output: stdout + stderr };
}

function mustRun(what: string, command: string, cwd?: string): void {
  const { ok, output } = run(command, cwd);
  if (!ok) throw new Error(`${what} failed: ${command}\n${output}`);
  console.log(`ok  ${what}`);
}

/** A piece of code or a sample from a README, by the text before it. */
function sample(after: string, readme = 'README.md'): string {
  const [, rest] = read(readme).split(after);
  const code = rest && /```\w+\n([\s\S]*?)```/.exec(rest)?.[1];
  if (!code) throw new Error(`${readme} has no sample after "${after}"`);
  return code;
}

function install(): void {
  for (const name of names) {
    mustRun(
      `pack ${name}`,
      `pnpm pack --out "${join(folder, `${name}.tgz`)}"`,
      join(root, 'packages', name),
    );
  }
  const { devDependencies: used } = manifest('packages/playwright');
  const { devDependencies: tools } = JSON.parse(read('package.json')) as Manifest;
  writeFileSync(
    join(folder, 'package.json'),
    JSON.stringify({
      type: 'module',
      devDependencies: {
        '@frontquake/playwright': 'file:playwright.tgz',
        '@playwright/test': used['@playwright/test'],
        '@types/node': tools['@types/node'],
        typescript: tools['typescript'],
      },
      // Users do not install these themselves. They have to come with the first.
      overrides: {
        '@frontquake/browser': 'file:browser.tgz',
        '@frontquake/core': 'file:core.tgz',
      },
    }),
  );
  mustRun('install with npm', 'npm install --no-audit --no-fund');
  for (const name of names) {
    for (const file of ['README.md', 'LICENSE']) {
      const path = join(folder, 'node_modules/@frontquake', name, file);
      if (!existsSync(path)) throw new Error(`The package ${name} has no ${file}`);
    }
  }
}

function checkTypes(): void {
  const entries = names.flatMap((name) => {
    const { name: scope, exports } = manifest(`packages/${name}`);
    return Object.entries(exports)
      .filter(([, target]) => typeof target !== 'string')
      .map(([path]) => scope + path.slice(1));
  });
  writeFileSync(
    join(folder, 'entries.ts'),
    entries.map((entry, i) => `export * as entry${i} from '${entry}';\n`).join(''),
  );
  writeFileSync(
    join(folder, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'nodenext',
        target: 'es2022',
        lib: ['es2022', 'dom', 'dom.iterable'],
        types: ['node'],
        strict: true,
        noEmit: true,
      },
      include: ['*.ts', 'tests'],
    }),
  );
  mustRun(`types of ${entries.join(', ')} and of the tests in the READMEs`, 'npx tsc');
}

function followReadme(): void {
  const test = sample('Save this as `tests/integration/first.spec.ts`');
  const broken = test.replace('variant=gcounter', 'variant=absolute');
  if (broken === test) throw new Error('The README no longer tells to change variant=gcounter');
  mkdirSync(join(folder, 'tests'));
  writeFileSync(join(folder, 'tests/first.spec.ts'), test);
  writeFileSync(join(folder, 'tests/broken.spec.ts'), broken);
  // Only its types are checked, because the app that it describes does not exist.
  writeFileSync(
    join(folder, 'cart.ts'),
    sample('## A first test', 'packages/playwright/README.md'),
  );
  // A copy, because Vite does not serve a project twice and other tests may be running.
  const counter = join(root, 'examples/multi-tab-counter');
  const site = join(folder, 'site');
  cpSync(join(counter, 'dist'), join(site, 'dist'), { recursive: true });
  const server = {
    command: `node node_modules/vite/bin/vite.js preview "${site}" --port ${PORT} --strictPort`,
    cwd: counter,
    url: `http://localhost:${PORT}`,
  };
  writeFileSync(
    join(folder, 'playwright.config.ts'),
    `import { defineConfig } from '@playwright/test';
export default defineConfig(${JSON.stringify({ testDir: 'tests', reporter: 'line', use: { baseURL: server.url }, webServer: server })});
`,
  );
  checkTypes();
  mustRun("the README's first test passes", 'npx playwright test first');

  const { ok, output } = run('npx playwright test broken');
  if (ok) throw new Error('The broken counter in the README passes');
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const report = sample('but the test now fails with a report');
  if (!flat(output).includes(flat(report))) {
    throw new Error(`The README shows another report than the real one:\n${output}`);
  }
  console.log("ok  the README's broken counter fails with the report it shows");
}

function followCoreReadme(): void {
  const readme = 'packages/core/README.md';
  writeFileSync(join(folder, 'demo.mjs'), sample('Save this as `demo.mjs`', readme));
  const { output } = run('node demo.mjs');
  const expected = sample('Run it with `node demo.mjs`', readme);
  if (output.trim() !== expected.trim()) {
    throw new Error(`${readme} shows another output than the real one:\n${output}`);
  }
  console.log('ok  the example of core prints what its README shows');
}

try {
  install();
  followCoreReadme();
  followReadme();
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
