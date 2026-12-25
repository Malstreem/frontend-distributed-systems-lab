import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm'],
    platform: 'browser',
    target: 'es2022',
    dts: true,
    sourcemap: true,
  },
  {
    // One self-contained script, injected into pages before their own code runs.
    entry: { inject: 'src/index.ts' },
    format: ['iife'],
    globalName: '__frontquakeRuntime',
    platform: 'browser',
    target: 'es2022',
    noExternal: [/.*/],
  },
]);
