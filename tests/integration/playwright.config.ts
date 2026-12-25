import { defineConfig } from '@playwright/test';

/** Serves the built version of an example app. */
const serve = (example: string, port: number) => ({
  command: `npx vite preview --port ${port} --strictPort`,
  cwd: `../../examples/${example}`,
  url: `http://localhost:${port}`,
});

export default defineConfig({
  // The seed searches run many experiments per test.
  timeout: 60_000,
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  reporter: 'list',
  use: { baseURL: 'http://localhost:4317' },
  webServer: [
    serve('multi-tab-counter', 4317),
    serve('shared-draft', 4318),
    serve('federated-shop', 4319),
    serve('order-form', 4320),
  ],
});
