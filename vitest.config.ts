import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: 'test/global-setup.ts',
    testTimeout: 60_000,
    hookTimeout: 30_000,
    // All files share one PostgreSQL and one Redis.
    fileParallelism: false,
  },
});
