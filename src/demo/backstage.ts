/**
 * Failures on demand, and a log of how the system recovers. The API asks, the
 * workers obey, and Redis carries the message. Only used if DEMO_MODE is on.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import type { PaymentGateway } from '../orders/gateway.ts';

const WORKERS = 'demo:workers';
const KILL = 'demo:kill';
const OUTAGE = 'demo:outage';
const LOG = 'demo:log';

/** A worker that has been silent for longer than this is gone. */
const WORKER_TIMEOUT_MS = 1_500;
const OUTAGE_MS = 10_000;

export const FAILURES = ['kill-worker', 'wipe-redis', 'bank-outage'] as const;

export interface LogEntry {
  id: string;
  at: number;
  event: string;
  count: number;
}

export async function record(redis: Redis, event: string, count = 1): Promise<void> {
  await redis.xadd(LOG, 'MAXLEN', '~', 200, '*', 'event', event, 'count', count);
}

export async function fail(redis: Redis, failure: (typeof FAILURES)[number]): Promise<void> {
  if (failure === 'kill-worker') {
    // Whichever worker takes it dies. It goes stale quickly, so that it cannot
    // hit one that has only just started.
    await redis.multi().lpush(KILL, 1).pexpire(KILL, WORKER_TIMEOUT_MS).exec();
  } else if (failure === 'wipe-redis') {
    await redis.flushdb();
    await record(redis, 'redis-wiped');
  } else {
    await redis.set(OUTAGE, 1, 'PX', OUTAGE_MS);
    await record(redis, 'bank-down', OUTAGE_MS / 1000);
    setTimeout(() => record(redis, 'bank-up').catch(() => {}), OUTAGE_MS).unref();
  }
}

/** What the demo page shows next to the counters. */
export async function backstage(redis: Redis) {
  const results = await redis
    .multi()
    .zcount(WORKERS, Date.now() - WORKER_TIMEOUT_MS, '+inf')
    .exists(OUTAGE)
    .xrevrange(LOG, '+', '-', 'COUNT', 40)
    .exec();
  const entries = (results?.[2]?.[1] ?? []) as [string, string[]][];
  return {
    workers: Number(results?.[0]?.[1] ?? 0),
    bankDown: results?.[1]?.[1] === 1,
    log: entries.reverse().map(([id, [, event, , count]]): LogEntry => {
      return { id, at: Number.parseInt(id, 10), event: String(event), count: Number(count) };
    }),
  };
}

/** Called often by every worker: "I am alive", and "is it my turn to die?" */
export async function pulse(redis: Redis, workerId: string): Promise<void> {
  const results = await redis.multi().zadd(WORKERS, Date.now(), workerId).lpop(KILL).exec();
  if (results?.[1]?.[1]) {
    await redis.zrem(WORKERS, workerId);
    await record(redis, 'worker-killed');
    // No clean shutdown: the jobs in progress are simply abandoned.
    process.kill(process.pid, 'SIGKILL');
  }
}

/** A bank that can be taken down from the demo page. */
export function fragile(gateway: PaymentGateway, redis: Redis): PaymentGateway {
  return {
    async charge(request) {
      if (await redis.exists(OUTAGE)) {
        await sleep(100);
        throw new Error('payment gateway is down');
      }
      return gateway.charge(request);
    },
  };
}
