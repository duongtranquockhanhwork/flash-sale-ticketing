import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import type { Inventory, StoredHold } from '../inventory/inventory.ts';
import type { OrderQueue } from './queue.ts';

/**
 * Repairs whatever a crash left half done between Redis, PostgreSQL and the
 * queue. There is no transaction across the three, so this is what makes the
 * system converge.
 */
export async function reconcile(
  deps: { db: Db; inventory: Inventory; queue: OrderQueue },
  saleIds: number[],
  graceMs: number,
): Promise<{ requeued: number; settled: number; abandoned: number }> {
  const { db, inventory, queue } = deps;
  const result = { requeued: 0, settled: 0, abandoned: 0 };

  // 1. Order saved but never queued, or its job ran out of attempts.
  const pending = await db.query<{ id: string }>(
    `SELECT id FROM orders
     WHERE status = 'pending' AND created_at < now() - $1 * interval '1 millisecond'
     ORDER BY created_at LIMIT 500`,
    [graceMs],
  );
  for (const { id } of pending.rows) {
    if (await queue.has(id)) continue;
    await queue.enqueue(id);
    result.requeued++;
  }

  // 2. Hold claimed for checkout, but Redis never heard how it ended.
  for (const saleId of saleIds) {
    for (const hold of await inventory.staleClaims(saleId, graceMs)) {
      const status = (await orderStatus(db, hold.holdId)) ?? (await abandon(db, saleId, hold));
      if (status === 'pending') continue; // step 1 takes care of it
      const outcome = status === 'paid' ? 'sold' : 'released';
      if (await inventory.settle(saleId, hold.holdId, outcome)) {
        if (status === 'abandoned') result.abandoned++;
        else result.settled++;
      }
    }
  }
  return result;
}

async function orderStatus(db: Db, holdId: string): Promise<string | undefined> {
  const { rows } = await db.query<{ status: string }>(
    'SELECT status FROM orders WHERE hold_id = $1',
    [holdId],
  );
  return rows[0]?.status;
}

/**
 * The API claimed a hold and vanished before saving the order. It may only be
 * slow, so releasing the hold right away could give the tickets to two people.
 * Writing a tombstone with the same hold_id first makes PostgreSQL the referee:
 * either the late order is refused by the unique constraint, or ours is.
 */
async function abandon(db: Db, saleId: number, hold: StoredHold): Promise<string | undefined> {
  const id = randomUUID();
  const { rowCount } = await db.query(
    `INSERT INTO orders (id, sale_id, tier_id, user_id, hold_id, idempotency_key, payment_token,
                         quantity, amount_vnd, status, failure_reason, settled_at)
     VALUES ($1, $2, $3, $4, $5, $6, '', $7, 0, 'abandoned', 'checkout_interrupted', now())
     ON CONFLICT DO NOTHING`,
    [id, saleId, hold.tierId, hold.userId, hold.holdId, `abandoned:${id}`, hold.quantity],
  );
  return rowCount === 1 ? 'abandoned' : orderStatus(db, hold.holdId);
}
