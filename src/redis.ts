import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Redis } from 'ioredis';

/** For request handlers: fail fast when Redis is down instead of queueing commands. */
export function createRedis(url: string): Redis {
  return withLogging(new Redis(url, { maxRetriesPerRequest: 1, commandTimeout: 5_000 }));
}

/** BullMQ workers block on Redis and must keep retrying through an outage. */
export function createWorkerRedis(url: string): Redis {
  return withLogging(new Redis(url, { maxRetriesPerRequest: null }));
}

function withLogging(redis: Redis): Redis {
  redis.on('error', (err: Error) => console.error('redis:', err.message));
  return redis;
}

export class LuaScript {
  readonly #source: string;
  readonly #sha: string;

  constructor(name: string) {
    this.#source = readFileSync(new URL(`../lua/${name}.lua`, import.meta.url), 'utf8');
    this.#sha = createHash('sha1').update(this.#source).digest('hex');
  }

  async run(redis: Redis, keys: string[], args: (string | number)[]): Promise<unknown> {
    try {
      return await redis.evalsha(this.#sha, keys.length, ...keys, ...args);
    } catch (err) {
      // First use on this server, or its script cache was cleared.
      if (!(err instanceof Error) || !err.message.startsWith('NOSCRIPT')) throw err;
      return redis.eval(this.#source, keys.length, ...keys, ...args);
    }
  }
}
