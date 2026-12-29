export const DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://flash:flash@localhost:5433/flash_test';
export const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/15';
