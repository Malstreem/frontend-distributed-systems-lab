import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = (path: string) => join(root, 'packages', path).replaceAll('\\', '/');

/** What CHANGELOG.md promises to keep. Other entries can change in every release. */
const frozen = {
  core: source('core/src/index.ts'),
  testing: source('core/src/testing.ts'),
  playwright: source('playwright/src/index.ts'),
};
/** Types that frozen ones mention, although users only pass their values on. */
const opaque = ['NodeHost', 'TransportGuarantees', 'TraceEventType'];

const program = ts.createProgram(Object.values(frozen), {
  strict: true,
  noEmit: true,
  types: ['node'],
  typeRoots: [join(root, 'node_modules/@types')],
  skipLibCheck: true,
  exactOptionalPropertyTypes: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  // Sources instead of build output, so that this needs no build.
  paths: {
    '@frontquake/core': [source('core/src/index.ts')],
    '@frontquake/core/*': [source('core/src/*.ts')],
  },
});
const checker = program.getTypeChecker();
const printer = ts.createPrinter({ removeComments: true });

const resolve = (symbol: ts.Symbol) =>
  symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
const exportsOf = (file: string) =>
  checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!);
const isType = (node: ts.Node) =>
  ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
const isOurs = (node: ts.Node) => /\/packages\/\w+\/src\//.test(node.getSourceFile().fileName);

function print(symbol: ts.Symbol): string {
  const declaration = resolve(symbol).declarations![0]!;
  if (isType(declaration)) {
    return printer.printNode(ts.EmitHint.Unspecified, declaration, declaration.getSourceFile());
  }
  const type = checker.getTypeOfSymbol(resolve(symbol));
  const text = checker.typeToString(type, declaration, ts.TypeFormatFlags.NoTruncation);
  return `export ${symbol.name}: ${text};`;
}

/** Everything a test can use from an entry, as text. */
function describeEntry(file: string): string {
  return exportsOf(file)
    .map((symbol) => {
      const from = relative(root, resolve(symbol).declarations![0]!.getSourceFile().fileName);
      if (!isOurs(resolve(symbol).declarations![0]!))
        return `export ${symbol.name}; // Playwright's`;
      const isCores = file === frozen.playwright && /core/.test(from.split(/[\\/]/)[1]!);
      return isCores ? `export ${symbol.name}; // as in core` : print(symbol);
    })
    .sort()
    .join('\n\n');
}

/** Types that an entry mentions but that nothing exports, so that users could not name them. */
function unnamed(file: string): string[] {
  const exported = new Set(Object.values(frozen).flatMap(exportsOf).map(resolve));
  const missing = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isBlock(node)) return;
    if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)) {
      const name = ts.isTypeReferenceNode(node) ? node.typeName : node.expression;
      const symbol = resolve(checker.getSymbolAtLocation(name)!);
      const [declaration] = symbol.declarations ?? [];
      if (declaration && isType(declaration) && isOurs(declaration) && !exported.has(symbol)) {
        missing.add(symbol.name);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const symbol of exportsOf(file)) {
    const [declaration] = resolve(symbol).declarations!;
    if (isOurs(declaration!)) visit(declaration!);
  }
  return [...missing].sort();
}

describe('the public API', () => {
  it('can be read', () => {
    const errors = ts.getPreEmitDiagnostics(program).map(({ messageText }) => messageText);
    expect(errors).toEqual([]);
  });

  // If a change is intended, describe it in CHANGELOG.md and update the files with
  // `pnpm --filter @frontquake-tests/architecture exec vitest run -u`.
  it.each(Object.entries(frozen))('of %s is what was agreed', async (name, file) => {
    await expect(`${describeEntry(file)}\n`).toMatchFileSnapshot(`api/${name}.txt`);
  });

  it.each(Object.entries(frozen))('of %s names all of its types', (_, file) => {
    expect(unnamed(file).filter((name) => !opaque.includes(name))).toEqual([]);
  });
});
