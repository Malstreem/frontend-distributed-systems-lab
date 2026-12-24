import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test',
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  reporter: 'list',
});
