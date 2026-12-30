import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { limit } from '../src/http/limiter.ts';
import { connect, countBy, times } from './helpers.ts';

const { redis, close } = connect();
afterAll(close);

const rule = { burst: 10, perSecond: 20 };
const attempt = (bucket: string) =>
  limit(redis, bucket, rule).then(
    () => 'passed',
    (err) => err.code as string,
  );

describe('rate limit', () => {
  it('lets exactly one burst through when everything arrives at once', async () => {
    const results = await Promise.all(times(200, () => attempt('burst')));
    const { passed } = countBy(results, String);
    // A token or two may trickle in while the 200 requests are on their way.
    expect(passed).toBeGreaterThanOrEqual(10);
    expect(passed).toBeLessThanOrEqual(13);
  });

  it('refills over time, up to one burst and no further', async () => {
    const bucket = randomUUID();
    await Promise.all(times(10, () => attempt(bucket)));
    expect(await attempt(bucket)).toBe('TOO_MANY_REQUESTS');
    await sleep(60);
    expect(await attempt(bucket)).toBe('passed');

    await sleep(1_000); // enough for 20 tokens, but the bucket holds 10
    const later = countBy(await Promise.all(times(50, () => attempt(bucket))), String);
    expect(later.passed).toBeLessThanOrEqual(12);
  });

  it('says how long to wait', async () => {
    const bucket = randomUUID();
    await Promise.all(times(10, () => attempt(bucket)));
    const err = await limit(redis, bucket, rule).catch((e) => e);
    expect(err).toMatchObject({ status: 429, code: 'TOO_MANY_REQUESTS' });
    expect(err.retryAfterMs).toBeGreaterThan(0);
    await sleep(err.retryAfterMs);
    expect(await attempt(bucket)).toBe('passed');
  });

  it('keeps buyers apart', async () => {
    await Promise.all(times(30, () => attempt('greedy')));
    expect(await attempt('patient')).toBe('passed');
  });
});
