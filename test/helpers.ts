import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'vitest';
import { createDb } from '../src/db.ts';
import { Inventory } from '../src/inventory/inventory.ts';
import { createSale, getSale, type NewSale } from '../src/inventory/sales.ts';
import { audit } from '../src/orders/audit.ts';
import type { OrderQueue } from '../src/orders/queue.ts';
import { createRedis } from '../src/redis.ts';
import { DATABASE_URL, REDIS_URL } from './env.ts';

export function connect() {
  const db = createDb(DATABASE_URL, 20);
  const redis = createRedis(REDIS_URL);
  const inventory = new Inventory(redis);
  return {
    db,
    redis,
    inventory,
    close: async () => {
      await db.end();
      redis.disconnect();
    },
  };
}

export type Connection = ReturnType<typeof connect>;

/** A one-tier sale that is already open. */
export async function newSale(
  { db, inventory }: Connection,
  capacity: number,
  overrides: Partial<NewSale> = {},
) {
  const saleId = await createSale(db, inventory, {
    name: 'Test sale',
    opensAt: new Date(Date.now() - 1000),
    holdSeconds: 60,
    maxPerUser: 4,
    tiers: [{ name: 'General', priceVnd: 100_000, capacity }],
    ...overrides,
  });
  const sale = await getSale(db, saleId);
  return { saleId, tierId: sale?.tiers[0]?.id as number };
}

/** Remembers order ids instead of processing them, so a test decides what happens next. */
export class ManualQueue implements OrderQueue {
  readonly orderIds = new Set<string>();

  async enqueue(orderId: string) {
    this.orderIds.add(orderId);
  }

  async has(orderId: string) {
    return this.orderIds.has(orderId);
  }
}

export function holdRequest(tierId: number, quantity = 1, userId: string = randomUUID()) {
  return { holdId: randomUUID(), userId, tierId, quantity };
}

export function times<T>(n: number, fn: (i: number) => T): T[] {
  return Array.from({ length: n }, (_, i) => fn(i));
}

export function countBy<T>(items: T[], fn: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[fn(item)] = (counts[fn(item)] ?? 0) + 1;
  return counts;
}

export async function counts({ inventory }: Connection, saleId: number, tierId: number) {
  return (await inventory.snapshot(saleId))?.tiers[tierId];
}

export async function waitFor(condition: () => Promise<boolean>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('waitFor: timed out');
    await sleep(100);
  }
}

/** PostgreSQL is consistent with itself, and Redis agrees with it. */
export async function expectConsistent(c: Connection, saleId: number) {
  const result = await audit(c.db, saleId);
  expect(result.violations).toEqual([]);
  const snapshot = await c.inventory.snapshot(saleId);
  for (const tier of result.tiers) {
    const redis = snapshot?.tiers[tier.tierId];
    expect(redis?.sold).toBe(tier.tickets);
    expect(
      (redis?.available ?? 0) + (redis?.held ?? 0) + (redis?.processing ?? 0) + (redis?.sold ?? 0),
    ).toBe(tier.capacity);
  }
  return result;
}
