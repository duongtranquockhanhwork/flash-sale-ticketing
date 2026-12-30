import type { Redis } from 'ioredis';
import { AppError } from '../errors.ts';
import { LuaScript } from '../redis.ts';

const takeToken = new LuaScript('limit');

export interface Limit {
  /** Requests that may arrive at once. */
  burst: number;
  /** Requests per second after that. */
  perSecond: number;
}

/** Lets the request through, or tells the caller when to come back. */
export async function limit(redis: Redis, bucket: string, limit: Limit): Promise<void> {
  const args = [limit.burst, limit.perSecond];
  const waitMs = (await takeToken.run(redis, [`limit:${bucket}`], args)) as number;
  if (waitMs > 0) throw new AppError(429, 'TOO_MANY_REQUESTS', 'Slow down a little', waitMs);
}
