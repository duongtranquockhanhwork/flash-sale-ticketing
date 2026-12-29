import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().default('postgres://flash:flash@localhost:5433/flash'),
  REDIS_URL: z.string().default('redis://localhost:6380'),
  /** Signs the anonymous buyer tokens. Must be the same on every API instance. */
  SESSION_SECRET: z.string().min(8).default('dev-only-not-a-secret'),
  /** Enables the endpoints that start sales and launch simulated buyers. */
  DEMO_MODE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  PG_POOL_SIZE: z.coerce.number().int().default(10),
  WORKER_CONCURRENCY: z.coerce.number().int().default(20),
  /** How long the simulated payment provider takes to answer. */
  GATEWAY_LATENCY_MS: z.coerce.number().int().default(150),
  /** How long BullMQ waits before giving a dead worker's job to another one. */
  JOB_LOCK_MS: z.coerce.number().int().default(15_000),
  SWEEP_INTERVAL_MS: z.coerce.number().int().default(250),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().default(2_000),
  /** Work younger than this is assumed to be in progress and left alone. */
  RECONCILE_GRACE_MS: z.coerce.number().int().default(10_000),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = schema.parse(env);
  if (config.NODE_ENV === 'production' && !env.SESSION_SECRET) {
    throw new Error('SESSION_SECRET is required in production');
  }
  return config;
}
