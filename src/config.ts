import { z } from 'zod';

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().default('postgres://flash:flash@localhost:5433/flash'),
  REDIS_URL: z.string().default('redis://localhost:6380'),
  /** Signs the anonymous buyer tokens. Must be the same on every API instance. */
  SESSION_SECRET: z.string().min(8).default('dev-only-not-a-secret'),
  /** Lets anybody start sales, send simulated buyers and break things. Off in production. */
  DEMO_MODE: flag.optional(),
  /** Set behind a load balancer, or every buyer seems to have the same address. */
  TRUST_PROXY: flag.default(false),
  PG_POOL_SIZE: z.coerce.number().int().default(10),
  WORKER_CONCURRENCY: z.coerce.number().int().default(20),
  /** Requests one buyer may send at once, and per second after that. */
  BUYER_BURST: z.coerce.number().int().min(1).default(20),
  BUYER_PER_SECOND: z.coerce.number().positive().default(10),
  /** The same for new buyer tokens from one address. */
  SESSION_BURST: z.coerce.number().int().min(1).default(60),
  SESSION_PER_SECOND: z.coerce.number().positive().default(5),
  /** How long the simulated payment provider takes to answer. */
  GATEWAY_LATENCY_MS: z.coerce.number().int().default(150),
  /** How long BullMQ waits before giving a dead worker's job to another one. */
  JOB_LOCK_MS: z.coerce.number().int().default(15_000),
  SWEEP_INTERVAL_MS: z.coerce.number().int().default(250),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().default(2_000),
  /** Work younger than this is assumed to be in progress and left alone. */
  RECONCILE_GRACE_MS: z.coerce.number().int().default(10_000),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const config = schema.parse(env);
  const production = config.NODE_ENV === 'production';
  if (production && !env.SESSION_SECRET) {
    throw new Error('SESSION_SECRET is required in production');
  }
  return { ...config, DEMO_MODE: config.DEMO_MODE ?? !production };
}
