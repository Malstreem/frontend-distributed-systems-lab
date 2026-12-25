import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CODE = /^```[\s\S]*?^```/gm;

/** The names GitHub gives to the headings of a document, which links can point at. */
export function anchorsIn(markdown: string): Set<string> {
  const anchors = new Set<string>();
  for (const [, heading] of markdown.replace(CODE, '').matchAll(/^#+ (.*)$/gm)) {
    const name = heading!
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/\s/g, '-');
    let anchor = name;
    for (let i = 1; anchors.has(anchor); i++) anchor = `${name}-${i}`;
    anchors.add(anchor);
  }
  return anchors;
}

/**
 * Links to files or headings that do not exist. Other websites are not visited. The packages'
 * READMEs also appear on npm, so they link to `repository`, which stands for the folder `root`.
 */
export function brokenLinks(file: string, repository?: string, root = ''): string[] {
  const markdown = readFileSync(file, 'utf8')
    .replace(CODE, '')
    .replace(/`[^`\n]*`/g, '');
  const links = [...markdown.matchAll(/\]\(([^)\s]+)[^)]*\)/g)].map(([, link]) => link!);
  return links.filter((link) => {
    const isInside = repository !== undefined && link.startsWith(repository);
    if (!isInside && /^\w+:/.test(link)) return false;
    const from = isInside ? root : dirname(file);
    const [path, anchor] = (isInside ? link.slice(repository.length) : link).split('#') as [
      string,
      string?,
    ];
    const target = path ? join(from, decodeURI(path)) : file;
    if (!existsSync(target)) return true;
    return anchor !== undefined && !anchorsIn(readFileSync(target, 'utf8')).has(anchor);
  });
}
