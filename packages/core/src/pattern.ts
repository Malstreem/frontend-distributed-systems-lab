/** `**` matches anything and `*` anything but a slash. */
export type UrlPattern = string | RegExp;

/** Source of a regular expression that matches the same URLs as the pattern. */
export function patternSource(pattern: UrlPattern): string {
  if (typeof pattern !== 'string') {
    if (pattern.flags !== '') throw new Error(`A URL pattern cannot use flags: ${pattern}`);
    return pattern.source;
  }
  const parts = pattern.split('**').map((part) => part.split('*').map(escape).join('[^/]*'));
  return `^${parts.join('.*')}$`;
}

/** Patterns are matched against URLs in this form, since a query often holds random values. */
export function withoutQuery(url: string): string {
  return url.replace(/[?#].*/, '');
}

function escape(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}
