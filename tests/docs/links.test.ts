import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { anchorsIn, brokenLinks } from './links.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const git = ['ls-files', '--cached', '--others', '--exclude-standard', '*.md'];
const documents = execFileSync('git', git, { cwd: root, encoding: 'utf8' }).trim().split('\n');

describe('documents', () => {
  it('are found', () => {
    expect(documents).toContain('README.md');
    expect(documents).toContain('docs/architecture/ARCHITECTURE.md');
  });

  it.each(documents)('%s has no broken links', (document) => {
    expect(brokenLinks(join(root, document))).toEqual([]);
  });
});

describe('the check itself', () => {
  it('finds links to missing files and headings', () => {
    const folder = mkdtempSync(join(tmpdir(), 'frontquake-docs-'));
    try {
      writeFileSync(join(folder, 'other.md'), '## A `b` c?\n```\n## Code\n```\n');
      const links = ['other.md', 'other.md#a-b-c', '#here', 'https://example.com/#x'];
      const broken = ['none.md', 'other.md#nope', 'other.md#code', '#there'];
      const text = [...links, ...broken].map((link) => `[text](${link})`).join('\n');
      const file = join(folder, 'index.md');
      writeFileSync(file, `# Here\n${text}\n\`[a](b)\`\n\`\`\`\n[a](b)\n\`\`\`\n`);
      expect(brokenLinks(file)).toEqual(broken);
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it('numbers headings that appear twice', () => {
    expect([...anchorsIn('# Same\n## Same\n')]).toEqual(['same', 'same-1']);
  });
});
