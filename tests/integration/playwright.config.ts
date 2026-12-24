import { defineConfig } from '@playwright/test';

const baseURL = 'http://localhost:4317';

export default defineConfig({
  // The seed searches run many experiments per test.
  timeout: 60_000,
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  reporter: 'list',
  use: { baseURL },
  webServer: {
    command: 'npx vite preview --port 4317 --strictPort',
    cwd: '../../examples/multi-tab-counter',
    url: baseURL,
  },
});
