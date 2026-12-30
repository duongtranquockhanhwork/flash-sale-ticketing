import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { keys } from '../src/inventory/inventory.ts';
import { loadSale } from '../src/inventory/sales.ts';
import { audit } from '../src/orders/audit.ts';
import { SimulatedGateway } from '../src/orders/gateway.ts';
import { getOrder, type PlaceOrder, placeOrder, processOrder } from '../src/orders/orders.ts';
import { reconcile } from '../src/orders/reconciler.ts';
import {
  connect,
  countBy,
  counts,
  expectConsistent,
  holdRequest,
  ManualQueue,
  newSale,
  times,
} from './helpers.ts';

const c = connect();
const { db, redis, inventory } = c;
const gateway = new SimulatedGateway(db, 5);
afterAll(c.close);

/** Holds tickets and returns the order request a buyer would send next. */
async function checkout(
  saleId: number,
  tierId: number,
  options: { quantity?: number; paymentToken?: string } = {},
): Promise<PlaceOrder> {
  const request = holdRequest(tierId, options.quantity);
  expect((await inventory.hold(saleId, request)).code).toBe('OK');
  return {
    saleId,
    holdId: request.holdId,
    userId: request.userId,
    idempotencyKey: randomUUID(),
    paymentToken: options.paymentToken ?? 'tok_ok',
  };
}

const deps = () => ({ db, inventory, gateway, queue: new ManualQueue() });

describe('idempotency', () => {
  it('creates one order and one charge from 50 identical requests', async () => {
    const { saleId, tierId } = await newSale(c, 10);
    const request = await checkout(saleId, tierId, { quantity: 2 });
    const d = deps();
    const results = await Promise.all(times(50, () => placeOrder(d, request)));

    expect(new Set(results.map((r) => r.order.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);

    const orderId = results[0]?.order.id as string;
    await Promise.all(times(10, () => processOrder(d, orderId)));
    const result = await expectConsistent(c, saleId);
    expect(result.orders.paid).toBe(1);
    expect(result.approvedCharges).toBe(1);
    expect((await getOrder(db, orderId, request.userId))?.tickets).toEqual([1, 2]);

    // A retry long after the fact still gets the original order.
    const late = await placeOrder(d, request);
    expect(late).toMatchObject({ replayed: true, order: { id: orderId, status: 'paid' } });
  });

  it('turns one hold into one order even with different keys', async () => {
    const { saleId, tierId } = await newSale(c, 10);
    const request = await checkout(saleId, tierId);
    const d = deps();
    const results = await Promise.allSettled(
      times(20, () => placeOrder(d, { ...request, idempotencyKey: randomUUID() })),
    );
    expect(countBy(results, (r) => (r.status === 'fulfilled' ? 'ok' : r.reason.code))).toEqual({
      ok: 1,
      HOLD_ALREADY_USED: 19,
    });
  });

  it('rejects a key that is reused for something else', async () => {
    const { saleId, tierId } = await newSale(c, 10);
    const request = await checkout(saleId, tierId);
    await placeOrder(deps(), request);
    await expect(placeOrder(deps(), { ...request, holdId: randomUUID() })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it("does not accept another buyer's hold", async () => {
    const { saleId, tierId } = await newSale(c, 10);
    const request = await checkout(saleId, tierId);
    await expect(placeOrder(deps(), { ...request, userId: randomUUID() })).rejects.toMatchObject({
      code: 'HOLD_NOT_FOUND',
    });
  });
});

describe('payment', () => {
  it('puts tickets back on sale when the card is declined', async () => {
    const { saleId, tierId } = await newSale(c, 2);
    const request = await checkout(saleId, tierId, { quantity: 2, paymentToken: 'tok_decline' });
    const d = deps();
    const { order } = await placeOrder(d, request);
    expect((await counts(c, saleId, tierId))?.available).toBe(0);
    await processOrder(d, order.id);
    expect(await getOrder(db, order.id, request.userId)).toMatchObject({
      status: 'failed',
      failureReason: 'card_declined',
      tickets: [],
    });
    expect((await counts(c, saleId, tierId))?.available).toBe(2);
    await expectConsistent(c, saleId);
  });

  it('charges once when the gateway charges but its answer is lost', async () => {
    const { saleId, tierId } = await newSale(c, 1);
    const request = await checkout(saleId, tierId, { paymentToken: 'tok_timeout' });
    const d = deps();
    const { order } = await placeOrder(d, request);
    await expect(processOrder(d, order.id)).rejects.toThrow('timed out');
    // Unknown is not declined: the tickets stay reserved.
    expect((await getOrder(db, order.id, request.userId))?.status).toBe('pending');
    expect(await counts(c, saleId, tierId)).toMatchObject({ available: 0, processing: 1 });

    await processOrder(d, order.id);
    const result = await expectConsistent(c, saleId);
    expect(result.orders.paid).toBe(1);
    expect(result.approvedCharges).toBe(1);
  });
});

describe('crash recovery', () => {
  it('API dies after claiming the hold, before saving the order', async () => {
    const { saleId, tierId } = await newSale(c, 1);
    const request = await checkout(saleId, tierId);
    await inventory.claim(saleId, request.holdId, request.userId);

    // Two workers reconcile at the same time; the tickets come back once.
    const fixed = await Promise.all(times(2, () => reconcile(deps(), [saleId], 0)));
    expect(fixed.reduce((n, r) => n + r.abandoned, 0)).toBe(1);
    expect((await counts(c, saleId, tierId))?.available).toBe(1);

    // The API was only slow after all: its order must not go through now.
    await expect(placeOrder(deps(), request)).rejects.toMatchObject({ code: 'HOLD_NOT_FOUND' });
    await expectConsistent(c, saleId);
  });

  it('a slow API racing the reconciler never sells the same ticket twice', async () => {
    const { saleId, tierId } = await newSale(c, 100);
    const requests = await Promise.all(times(100, () => checkout(saleId, tierId)));
    const d = deps();
    // How long the API stalls between claiming a hold and saving the order. With a
    // grace of 200 ms a third is in time, a third collides, a third is too late.
    const graceMs = 200;
    let claims = 0;
    const stall = () => [0, graceMs - 25 + Math.random() * 50, graceMs * 5][claims++ % 3];
    const stalling = Object.create(inventory, {
      claim: {
        value: async (...args: Parameters<typeof inventory.claim>) => {
          const claim = await inventory.claim(...args);
          await sleep(stall());
          return claim;
        },
      },
    });
    let done = false;
    const reconcilers = times(3, async () => {
      while (!done) await reconcile(d, [saleId], graceMs);
    });
    const orders = await Promise.allSettled(
      requests.map((r) => placeOrder({ ...d, inventory: stalling }, r)),
    );
    done = true;
    await Promise.all(reconcilers);
    const outcomes = countBy(orders, (r) => (r.status === 'fulfilled' ? 'ok' : r.reason.code));
    // Both sides must have won some, or this test proves nothing.
    expect(outcomes.ok).toBeGreaterThan(0);
    expect(outcomes.HOLD_ALREADY_USED).toBeGreaterThan(0);
    // Whatever was released goes to new buyers straight away.
    await Promise.all(times(200, () => inventory.hold(saleId, holdRequest(tierId))));
    await Promise.all([...d.queue.orderIds].map((id) => processOrder(d, id)));
    const placed = outcomes.ok as number;
    const result = await expectConsistent(c, saleId);
    expect(result.orders.paid).toBe(placed);
    expect((await counts(c, saleId, tierId))?.held).toBe(100 - placed);
  });

  it('API dies after saving the order, before queueing it', async () => {
    const { saleId, tierId } = await newSale(c, 1);
    const request = await checkout(saleId, tierId);
    const broken = {
      enqueue: async () => {
        throw new Error('redis is gone');
      },
      has: async () => false,
    };
    const { order } = await placeOrder({ db, inventory, queue: broken }, request);
    const d = deps();
    await reconcile(d, [saleId], 0);
    expect(d.queue.orderIds.has(order.id)).toBe(true);
  });

  it('worker dies after issuing tickets, before telling Redis', async () => {
    const { saleId, tierId } = await newSale(c, 1);
    const request = await checkout(saleId, tierId);
    const d = deps();
    const { order } = await placeOrder(d, request);
    const deaf = Object.create(inventory, { settle: { value: async () => false } });
    await processOrder({ ...d, inventory: deaf }, order.id);
    expect(await counts(c, saleId, tierId)).toMatchObject({ processing: 1, sold: 0 });

    expect(await reconcile(d, [saleId], 0)).toMatchObject({ settled: 1 });
    await expectConsistent(c, saleId);
  });
});

describe('when Redis is wrong', () => {
  it('rebuilds the counters from PostgreSQL after losing everything', async () => {
    const { saleId, tierId } = await newSale(c, 10);
    const d = deps();
    const paid = await placeOrder(d, await checkout(saleId, tierId, { quantity: 3 }));
    await processOrder(d, paid.order.id);
    const pending = await placeOrder(
      d,
      await checkout(saleId, tierId, { quantity: 2, paymentToken: 'tok_decline' }),
    );
    const heldOnly = await checkout(saleId, tierId, { quantity: 1 });

    await redis.del(...keys(saleId));
    expect((await inventory.hold(saleId, holdRequest(tierId))).code).toBe('NOT_LOADED');
    // Several workers may notice at once. The newest rebuild wins.
    await Promise.all(times(5, () => loadSale(db, inventory, saleId)));
    expect(await counts(c, saleId, tierId)).toEqual({
      available: 5,
      held: 0,
      processing: 2,
      sold: 3,
    });
    await expect(placeOrder(d, heldOnly)).rejects.toMatchObject({ code: 'HOLD_NOT_FOUND' });

    // The order in flight still ends normally and returns its tickets.
    await processOrder(d, pending.order.id);
    expect((await counts(c, saleId, tierId))?.available).toBe(7);

    // And the sale goes on.
    const next = await placeOrder(d, await checkout(saleId, tierId, { quantity: 4 }));
    await processOrder(d, next.order.id);
    await expectConsistent(c, saleId);
  });

  it('refuses a checkout that was overtaken by a rebuild', async () => {
    const { saleId, tierId } = await newSale(c, 10);
    const request = await checkout(saleId, tierId, { quantity: 2 });
    // Redis loses everything after the hold was claimed and before the order is saved,
    // so the rebuilt counters cannot know about this checkout.
    const unlucky = Object.create(inventory, {
      claim: {
        value: async (...args: Parameters<typeof inventory.claim>) => {
          const claim = await inventory.claim(...args);
          await redis.del(...keys(saleId));
          await loadSale(db, inventory, saleId);
          return claim;
        },
      },
    });
    await expect(placeOrder({ ...deps(), inventory: unlucky }, request)).rejects.toMatchObject({
      code: 'HOLD_LOST',
    });
    expect((await counts(c, saleId, tierId))?.available).toBe(10);
    await expectConsistent(c, saleId);
  });

  it('stays in step with PostgreSQL when it is wiped again and again during a rush', async () => {
    const { saleId, tierId } = await newSale(c, 300);
    const d = deps();
    // A little time between claiming a hold and saving the order, for a wipe to land in.
    const slow = Object.create(inventory, {
      claim: {
        value: async (...args: Parameters<typeof inventory.claim>) => {
          const claim = await inventory.claim(...args);
          await sleep(Math.random() * 30);
          return claim;
        },
      },
    });
    let rushing = true;
    let wipes = 0;
    const sabotage = (async () => {
      while (rushing) {
        await sleep(40);
        await redis.del(...keys(saleId));
        wipes++;
        await Promise.all(times(2, () => loadSale(db, inventory, saleId)));
      }
    })();
    const outcomes = await Promise.all(
      times(400, async (i) => {
        await sleep(i);
        const hold = holdRequest(tierId, 1 + (i % 3));
        if ((await inventory.hold(saleId, hold)).code !== 'OK') return 'no hold';
        const { holdId, userId } = hold;
        const paymentToken = i % 4 === 0 ? 'tok_decline' : 'tok_ok';
        const request = { saleId, holdId, userId, idempotencyKey: randomUUID(), paymentToken };
        try {
          const { order } = await placeOrder({ ...d, inventory: slow }, request);
          await processOrder(d, order.id);
          return 'ordered';
        } catch (err) {
          return (err as { code: string }).code;
        }
      }),
    );
    rushing = false;
    await sabotage;
    const seen = countBy(outcomes, String);
    expect(wipes).toBeGreaterThan(3);
    expect(seen.ordered).toBeGreaterThan(0);
    expect(seen.HOLD_LOST).toBeGreaterThan(0); // the race this test is about did happen

    // Payments that settled during a rebuild are the reconciler's job.
    await reconcile(d, [saleId], 0);
    await expectConsistent(c, saleId);
    expect(await counts(c, saleId, tierId)).toMatchObject({ held: 0, processing: 0 });
  });

  it('is not trusted after a restart, even if the counters are still there', async () => {
    const { saleId, tierId } = await newSale(c, 10);
    expect(await inventory.isLoaded(saleId)).toBe(true);
    // Redis comes back from an old copy: a sold ticket looks available again.
    const d = deps();
    const { order } = await placeOrder(d, await checkout(saleId, tierId));
    await processOrder(d, order.id);
    await redis
      .multi()
      .hset(keys(saleId)[0] as string, 'runId', 'the process before the restart')
      .hset(keys(saleId)[1] as string, `${tierId}:available`, 10, `${tierId}:sold`, 0)
      .exec();
    expect(await inventory.isLoaded(saleId)).toBe(false);

    const stale = await checkout(saleId, tierId);
    expect(await loadSale(db, inventory, saleId)).toBe(true);
    expect(await inventory.isLoaded(saleId)).toBe(true);
    await expect(placeOrder(d, stale)).rejects.toMatchObject({ code: 'HOLD_NOT_FOUND' });
    await expectConsistent(c, saleId);
  });

  it('PostgreSQL refuses to oversell when Redis offers ten times the stock', async () => {
    const { saleId, tierId } = await newSale(c, 20);
    await redis.hset(keys(saleId)[1] as string, `${tierId}:available`, 200);
    const requests = await Promise.all(times(200, () => checkout(saleId, tierId)));
    const d = deps();
    const results = await Promise.allSettled(requests.map((r) => placeOrder(d, r)));
    expect(countBy(results, (r) => (r.status === 'fulfilled' ? 'ok' : r.reason.code))).toEqual({
      ok: 20,
      SOLD_OUT: 180,
    });
    await Promise.all([...d.queue.orderIds].map((id) => processOrder(d, id)));
    const result = await audit(db, saleId);
    expect(result.violations).toEqual([]);
    expect(result.approvedCharges).toBe(20); // nobody paid for a ticket that did not exist
    // The phantom stock is gone from Redis as well.
    expect(await counts(c, saleId, tierId)).toMatchObject({ available: 0, processing: 0 });
  });
});
