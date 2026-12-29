import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { connect, countBy, counts, holdRequest, newSale, times } from './helpers.ts';

const c = connect();
const { inventory } = c;
afterAll(c.close);

describe('holding tickets', () => {
  it('gives 100 tickets to exactly 100 of 5,000 simultaneous buyers', async () => {
    const { saleId, tierId } = await newSale(c, 100);
    const results = await Promise.all(
      times(5000, () => inventory.hold(saleId, holdRequest(tierId))),
    );
    expect(countBy(results, (r) => r.code)).toEqual({ OK: 100, SOLD_OUT: 4900 });
    expect(await counts(c, saleId, tierId)).toEqual({
      available: 0,
      held: 100,
      processing: 0,
      sold: 0,
    });
  });

  it('never goes below zero when buyers want different quantities', async () => {
    const { saleId, tierId } = await newSale(c, 101);
    const results = await Promise.all(
      times(1000, async (i) => {
        const quantity = 1 + (i % 4);
        const { code } = await inventory.hold(saleId, holdRequest(tierId, quantity));
        return code === 'OK' ? quantity : 0;
      }),
    );
    const held = results.reduce((a, b) => a + b, 0);
    expect(held).toBe(101); // single-ticket buyers fill the last gap
    expect((await counts(c, saleId, tierId))?.available).toBe(0);
  });

  it('gives one buyer one hold, no matter how often they click', async () => {
    const { saleId, tierId } = await newSale(c, 100);
    const userId = randomUUID();
    const results = await Promise.all(
      times(50, () => inventory.hold(saleId, holdRequest(tierId, 2, userId))),
    );
    expect(new Set(results.map((r) => 'holdId' in r && r.holdId)).size).toBe(1);
    expect((await counts(c, saleId, tierId))?.held).toBe(2);
    expect((await inventory.hold(saleId, holdRequest(tierId, 1, userId))).code).toBe('HOLD_EXISTS');
  });

  it('counts tickets already in checkout towards the buyer limit', async () => {
    const { saleId, tierId } = await newSale(c, 100);
    const request = holdRequest(tierId, 3);
    await inventory.hold(saleId, request);
    await inventory.claim(saleId, request.holdId, request.userId);
    const again = (quantity: number) =>
      inventory.hold(saleId, holdRequest(tierId, quantity, request.userId));
    expect((await again(2)).code).toBe('LIMIT_EXCEEDED');
    expect((await again(1)).code).toBe('OK');
  });

  it('refuses to sell before the opening time', async () => {
    const { saleId, tierId } = await newSale(c, 10, { opensAt: new Date(Date.now() + 700) });
    expect((await inventory.hold(saleId, holdRequest(tierId))).code).toBe('NOT_OPEN');
    await sleep(900);
    expect((await inventory.hold(saleId, holdRequest(tierId))).code).toBe('OK');
  });

  it('rejects tiers of another sale', async () => {
    const a = await newSale(c, 10);
    const b = await newSale(c, 10);
    expect((await inventory.hold(a.saleId, holdRequest(b.tierId))).code).toBe('UNKNOWN_TIER');
  });
});

describe('releasing tickets', () => {
  it('returns expired holds once, even with ten sweepers racing', async () => {
    const { saleId, tierId } = await newSale(c, 500, { holdSeconds: 1 });
    await Promise.all(times(500, () => inventory.hold(saleId, holdRequest(tierId))));
    await sleep(1100);
    const swept = await Promise.all(times(10, () => inventory.expire(saleId)));
    expect(swept.reduce((a, b) => a + b, 0)).toBe(500);
    expect(await counts(c, saleId, tierId)).toMatchObject({ available: 500, held: 0 });
  });

  it('refuses checkout after expiry, even before the sweeper has run', async () => {
    const { saleId, tierId } = await newSale(c, 1, { holdSeconds: 1 });
    const request = holdRequest(tierId);
    await inventory.hold(saleId, request);
    await sleep(1100);
    expect((await inventory.claim(saleId, request.holdId, request.userId)).code).toBe('EXPIRED');
  });

  it('lets a buyer hold again as soon as their old hold lapsed', async () => {
    const { saleId, tierId } = await newSale(c, 1, { holdSeconds: 1 });
    const userId = randomUUID();
    await inventory.hold(saleId, holdRequest(tierId, 1, userId));
    await sleep(1100);
    expect((await inventory.hold(saleId, holdRequest(tierId, 1, userId))).code).toBe('OK');
  });

  it('does not expire a hold whose payment is in progress', async () => {
    const { saleId, tierId } = await newSale(c, 1, { holdSeconds: 1 });
    const request = holdRequest(tierId);
    await inventory.hold(saleId, request);
    await inventory.claim(saleId, request.holdId, request.userId);
    await sleep(1100);
    expect(await inventory.expire(saleId)).toBe(0);
    expect((await inventory.hold(saleId, holdRequest(tierId))).code).toBe('SOLD_OUT');
  });

  it('only lets the owner cancel, only once, and not during checkout', async () => {
    const { saleId, tierId } = await newSale(c, 5);
    const request = holdRequest(tierId, 2);
    await inventory.hold(saleId, request);
    expect(await inventory.cancel(saleId, request.holdId, randomUUID())).toBe(false);
    const cancels = await Promise.all(
      times(10, () => inventory.cancel(saleId, request.holdId, request.userId)),
    );
    expect(cancels.filter(Boolean)).toHaveLength(1);
    expect((await counts(c, saleId, tierId))?.available).toBe(5);

    const second = holdRequest(tierId, 2);
    await inventory.hold(saleId, second);
    await inventory.claim(saleId, second.holdId, second.userId);
    expect(await inventory.cancel(saleId, second.holdId, second.userId)).toBe(false);
  });
});
