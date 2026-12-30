import { defineConfig, devices } from '@playwright/test';

const baseURL = process.env.BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: 'e2e',
  // The page always shows the newest sale, so tests that start one cannot overlap.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: { ...devices['Desktop Chrome'], baseURL, trace: 'retain-on-failure' },
  // Tests whatever already runs there, for example Docker Compose.
  webServer: { command: 'npm run demo', url: `${baseURL}/readyz`, reuseExistingServer: true },
});
