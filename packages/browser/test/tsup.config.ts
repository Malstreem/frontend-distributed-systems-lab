import { defineConfig } from 'tsup';

/** Bundles the pages that use a framework. */
export default defineConfig({
  entry: { 'react-app': 'test/react-app.tsx', 'vue-app': 'test/vue-app.ts' },
  outDir: 'test/.build',
  tsconfig: 'test/tsconfig.json',
  format: ['iife'],
  platform: 'browser',
  noExternal: [/.*/],
  env: { NODE_ENV: 'production' },
  silent: true,
});
