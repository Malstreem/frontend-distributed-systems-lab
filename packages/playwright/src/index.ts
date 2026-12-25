// So that a test needs only this package.
export * from '@frontquake/core';
export { expect } from '@playwright/test';
export {
  test,
  type Frontquake,
  type PageExperiment,
  type PageRunResult,
  type PageShrunk,
} from './fixture.js';
export type { PageApp, PageApps } from './loader.js';
export type { PageHostOptions } from './host.js';
