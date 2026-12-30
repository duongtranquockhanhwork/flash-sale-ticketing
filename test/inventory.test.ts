import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { keys, type LineResult } from '../src/inventory/inventory.ts';
import { loadSale } from '../src/inventory/sales.ts';
import { connect, countBy, counts, holdRequest, newSale, times } from './helpers.ts';

const c = connect();
const { redis, inventory } = c;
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

describe('the waiting room', () => {
  const join = (saleId: number, userIds: string[]) =>
    Promise.all(userIds.map((userId) => inventory.joinLine(saleId, userId)));
  const buyers = (n: number) => times(n, () => randomUUID());

  it('draws places at random for everybody who came before the opening', async () => {
    const { saleId } = await newSale(c, 10, {
      opensAt: new Date(Date.now() + 600),
      admitPerSecond: 1000,
    });
    const early = buyers(200);
    const before = await join(saleId, early);
    expect(before.every((r) => r.code === 'OK' && r.place === null)).toBe(true);
    await sleep(700);

    const places = (await join(saleId, early)).map((r) => (r.code === 'OK' ? r.place : null));
    expect(places.toSorted((a, b) => Number(a) - Number(b))).toEqual(times(200, (i) => i + 1));
    // Coming first is worth nothing: the first half did not get the first half of the places.
    const firstHalf = places.slice(0, 100).reduce<number>((sum, p) => sum + Number(p), 0) / 100;
    expect(firstHalf).toBeGreaterThan(75);
    expect(firstHalf).toBeLessThan(126);

    // Late buyers queue up behind them, in order, and nobody's place ever moves.
    const late = buyers(3);
    for (const [i, userId] of late.entries()) {
      expect(await inventory.joinLine(saleId, userId)).toMatchObject({ place: 201 + i });
    }
    expect(await inventory.joinLine(saleId, early[0] as string)).toMatchObject({
      place: places[0],
    });
  });

  it('lets nobody hold a ticket before their turn', async () => {
    const { saleId, tierId } = await newSale(c, 100, {
      opensAt: new Date(Date.now() - 1),
      admitPerSecond: 20,
    });
    const users = buyers(40);
    const line: LineResult[] = [];
    for (const userId of users) line.push(await inventory.joinLine(saleId, userId));
    const hold = (userId: string) => inventory.hold(saleId, holdRequest(tierId, 1, userId));

    expect((await hold(randomUUID())).code).toBe('NOT_IN_LINE');
    await sleep(1000);
    const now = Date.now();
    const results = await Promise.all(users.map(hold));
    results.forEach(({ code }, i) => {
      const { turnAt } = line[i] as { turnAt: number };
      // Within a few milliseconds of the turn, either answer is fine.
      if (turnAt < now - 50) expect(code).toBe('OK');
      if (turnAt > now + 50) expect(code).toBe('NOT_YOUR_TURN');
    });
    const { OK, NOT_YOUR_TURN } = countBy(results, (r) => r.code);
    expect(OK).toBeGreaterThan(15);
    expect(NOT_YOUR_TURN).toBeGreaterThan(10);
  });

  it('starts a new line if Redis loses the old one', async () => {
    const { saleId, tierId } = await newSale(c, 100, {
      opensAt: new Date(Date.now() - 60_000), // long ago: the old line would be through
      admitPerSecond: 10,
    });
    const [userId] = buyers(1) as [string];
    expect(await inventory.joinLine(saleId, userId)).toMatchObject({ place: 1 });
    await redis.del(...keys(saleId));
    await loadSale(c.db, inventory, saleId);
    expect((await inventory.hold(saleId, holdRequest(tierId, 1, userId))).code).toBe('NOT_IN_LINE');

    const line = await join(saleId, buyers(50));
    const last = Math.max(...line.map((r) => (r.code === 'OK' ? r.turnAt : 0)));
    expect(last).toBeGreaterThan(Date.now() + 4_000); // not everybody at once
  });

  it('does not exist for a sale without one', async () => {
    const { saleId } = await newSale(c, 10);
    expect((await inventory.joinLine(saleId, randomUUID())).code).toBe('NO_LINE');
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
