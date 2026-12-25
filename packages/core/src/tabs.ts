/**
 * Operations that every experiment with a page per node has. Closing and reloading tell the app
 * beforehand, crashing does not.
 */
export const TAB_OPERATIONS = ['close', 'crash', 'reload', 'open'] as const;

export type TabOperation = (typeof TAB_OPERATIONS)[number];

export function isTabOperation(op: string): op is TabOperation {
  return (TAB_OPERATIONS as readonly string[]).includes(op);
}

/** Throws if an app has an operation of its own with the name of a built-in one. */
export function requireNoTabOperations(names: readonly string[]): void {
  const taken = names.find(isTabOperation);
  if (taken !== undefined) throw new Error(`The operation ${taken} is built in`);
}
