import { defineConfig } from 'tsup';

/** Bundles the React page used by runtime.spec.ts. */
export default defineConfig({
  entry: { 'react-app': 'test/react-app.tsx' },
  outDir: 'test/.build',
  tsconfig: 'test/tsconfig.json',
  format: ['iife'],
  platform: 'browser',
  noExternal: [/.*/],
  env: { NODE_ENV: 'production' },
  silent: true,
});
