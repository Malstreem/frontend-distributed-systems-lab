import { ESLint } from 'eslint';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));

interface Manifest {
  readonly version: string;
  readonly private?: boolean;
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
}
const manifest = (path: string) =>
  JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8')) as Manifest;

describe('packages', () => {
  // Adding a package or dependency is an architecture decision: record it in
  // docs/architecture/DECISIONS.md, then update this list.
  const allowed: Record<string, { dependencies: string[]; peerDependencies: string[] }> = {
    browser: { dependencies: ['@frontquake/core'], peerDependencies: [] },
    core: { dependencies: [], peerDependencies: [] },
    playwright: {
      dependencies: ['@frontquake/browser', '@frontquake/core'],
      peerDependencies: ['@playwright/test'],
    },
  };

  it('are exactly the agreed ones', () => {
    expect(readdirSync(join(root, 'packages')).sort()).toEqual(Object.keys(allowed));
  });

  it.each(Object.entries(allowed))('%s has only the agreed dependencies', (name, expected) => {
    const { dependencies = {}, peerDependencies = {} } = manifest(`packages/${name}`);
    expect({
      dependencies: Object.keys(dependencies).sort(),
      peerDependencies: Object.keys(peerDependencies).sort(),
    }).toEqual(expected);
  });
});

describe('releases', () => {
  const manifests = readdirSync(join(root, 'packages')).map((name) => manifest(`packages/${name}`));

  it('have one version for all packages, which the changelog describes', () => {
    const [version, ...others] = new Set(manifests.map((each) => each.version));
    expect(others).toEqual([]);
    expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toContain(`\n## ${version}\n`);
  });

  it('contain only the packages', () => {
    expect(manifests.some((each) => each.private)).toBe(false);
    const others = ['examples', 'tests'].flatMap((folder) =>
      readdirSync(join(root, folder)).map((name) => `${folder}/${name}`),
    );
    expect(['.', ...others].filter((path) => !manifest(path).private)).toEqual([]);
  });
});

describe('compiler settings', () => {
  const settings = (path: string) => {
    const file = join(root, path, 'tsconfig.json');
    const { config } = ts.readConfigFile(file, ts.sys.readFile) as { config: unknown };
    const { lib, types } = ts.parseJsonConfigFileContent(config, ts.sys, join(root, path)).options;
    return { lib, types };
  };

  it('keep browser and Node.js APIs out of core', () => {
    expect(settings('packages/core')).toEqual({ lib: ['lib.es2022.d.ts'], types: [] });
  });

  it('keep Node.js APIs out of the browser runtime', () => {
    expect(settings('packages/browser')).toEqual({
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      types: [],
    });
  });
});

describe('lint rules', () => {
  const eslint = new ESLint({ cwd: root });
  const boundaryRules = [
    'no-restricted-imports',
    'no-restricted-properties',
    'no-restricted-globals',
    'no-restricted-syntax',
  ];
  const violations = async (file: string, code: string) => {
    const [result] = await eslint.lintText(code, { filePath: join(root, file) });
    return result!.messages
      .filter(({ ruleId, fatal }) => fatal || boundaryRules.includes(ruleId ?? ''))
      .map(({ message }) => message);
  };
  const importing = (name: string) => `import { x } from '${name}';\nexport const y = x;\n`;

  const core = 'packages/core/src/example.ts';
  const protocol = 'packages/core/src/protocol.ts';
  const browser = 'packages/browser/src/example.ts';
  const playwright = 'packages/playwright/src/example.ts';
  const example = 'examples/multi-tab-counter/src/example.ts';

  it.each([
    [core, './rng.js'],
    [browser, './preview.js'],
    [browser, '@frontquake/core/protocol'],
    [playwright, './host.js'],
    [playwright, 'node:fs'],
    [playwright, '@frontquake/core'],
    [playwright, '@frontquake/core/host'],
    [playwright, '@frontquake/core/protocol'],
    [playwright, '@playwright/test'],
    [example, './counters.js'],
  ])('%s may import %s', async (file, name) => {
    expect(await violations(file, importing(name))).toEqual([]);
  });

  it.each([
    [core, 'node:fs'],
    [core, '@frontquake/browser'],
    [core, '@playwright/test'],
    [core, 'react'],
    [core, '../../browser/src/runtime.js'],
    [protocol, './rng.js'],
    [protocol, 'react'],
    [browser, '@frontquake/core'],
    [browser, '@frontquake/core/host'],
    [browser, '@frontquake/core/testing'],
    [browser, '@frontquake/playwright'],
    [browser, '@playwright/test'],
    [browser, 'node:fs'],
    [browser, '../../core/src/run.js'],
    [playwright, '@frontquake/browser'],
    [playwright, '@frontquake/core/testing'],
    [playwright, 'react'],
    [playwright, '../../browser/dist/index.js'],
    [example, '@frontquake/core'],
    [example, '@frontquake/playwright'],
  ])('%s may not import %s', async (file, name) => {
    expect(await violations(file, importing(name))).not.toEqual([]);
    expect(await violations(file, `import type { x } from '${name}';`)).not.toEqual([]);
    expect(await violations(file, `export * from '${name}';`)).not.toEqual([]);
  });

  it.each([core, browser, playwright])(
    '%s may not add randomness or hide imports',
    async (file) => {
      for (const code of [
        'export const x = Math.random();',
        'export const x = crypto.randomUUID();',
        "export const x = import('./other.js');",
        "export type X = import('./other.js').X;",
      ]) {
        expect(await violations(file, code), code).toHaveLength(1);
      }
    },
  );

  it('core may not read the real time', async () => {
    expect(await violations(core, 'export const x = Date.now();')).toEqual([
      expect.stringContaining('Use virtual time'),
    ]);
  });
});
