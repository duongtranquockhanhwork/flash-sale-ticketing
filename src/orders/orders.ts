import { randomUUID } from 'node:crypto';
import { type Db, transaction } from '../db.ts';
import { AppError } from '../errors.ts';
import type { Inventory } from '../inventory/inventory.ts';
import type { PaymentGateway } from './gateway.ts';
import type { OrderQueue } from './queue.ts';

export interface PlaceOrder {
  saleId: number;
  holdId: string;
  userId: string;
  idempotencyKey: string;
  paymentToken: string;
}

export interface Order {
  id: string;
  saleId: number;
  tierId: number;
  holdId: string;
  quantity: number;
  amountVnd: number;
  status: 'pending' | 'paid' | 'failed' | 'abandoned';
  failureReason: string | null;
  tickets: number[];
}

type OrderRow = Order & { userId: string; paymentToken: string };

/** Why PostgreSQL did not take an order, see placeOrder(). */
type Refusal = 'exists' | 'outdated' | 'sold-out';

const COLUMNS = `
  id, sale_id AS "saleId", tier_id AS "tierId", hold_id AS "holdId", user_id AS "userId",
  quantity, amount_vnd AS "amountVnd", payment_token AS "paymentToken", status,
  failure_reason AS "failureReason",
  ARRAY(SELECT serial FROM tickets WHERE order_id = orders.id ORDER BY serial) AS tickets`;

/**
 * Turns a hold into a pending order and queues it for payment.
 *
 * Safe to call any number of times with the same idempotency key, including
 * concurrently and after a crash at any point.
 */
export async function placeOrder(
  deps: { db: Db; inventory: Inventory; queue: OrderQueue },
  request: PlaceOrder,
): Promise<{ order: Order; replayed: boolean }> {
  const { db, inventory, queue } = deps;

  const previous = await findReplay(db, request);
  if (previous) return { order: previous, replayed: true };

  const claim = await inventory.claim(request.saleId, request.holdId, request.userId);
  if (claim.code !== 'OK') {
    // A concurrent request with the same key may have finished in the meantime.
    const winner = await findReplay(db, request);
    if (winner) return { order: winner, replayed: true };
    if (claim.code === 'EXPIRED') {
      throw new AppError(410, 'HOLD_EXPIRED', 'The hold expired and its tickets are back on sale');
    }
    throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold for this buyer');
  }

  const order = await transaction(db, async (tx): Promise<Order | Refusal> => {
    // Orders share this lock with each other, but not with loadSale(): once the
    // counters are being rebuilt, only holds the new ones know about may pass.
    const tier = await tx.query<{ price: number }>(
      `SELECT t.price_vnd AS price FROM tiers t JOIN sales s ON s.id = t.sale_id
       WHERE t.id = $1 AND s.id = $2 AND s.epoch = $3 FOR SHARE OF s`,
      [claim.tierId, request.saleId, claim.epoch],
    );
    if (!tier.rows[0]) return 'outdated';

    // Waits for a concurrent insert of the same key or hold, then yields no row.
    const inserted = await tx.query<OrderRow>(
      `INSERT INTO orders (id, sale_id, tier_id, user_id, hold_id, idempotency_key,
                           payment_token, quantity, amount_vnd, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
       ON CONFLICT DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        randomUUID(),
        request.saleId,
        claim.tierId,
        request.userId,
        request.holdId,
        request.idempotencyKey,
        request.paymentToken,
        claim.quantity,
        tier.rows[0].price * claim.quantity,
      ],
    );
    const row = inserted.rows[0];
    if (!row) return 'exists';

    // Reserve the tickets before anyone is charged. This is last in the transaction
    // because it locks the one row every buyer of the tier needs.
    const allocated = await tx.query(
      `UPDATE tiers SET allocated = allocated + $2 WHERE id = $1 AND allocated + $2 <= capacity`,
      [claim.tierId, claim.quantity],
    );
    if (allocated.rowCount === 0) {
      await tx.query('DELETE FROM orders WHERE id = $1', [row.id]);
      return 'sold-out';
    }
    return toOrder(row);
  });

  if (order === 'exists' || order === 'outdated') {
    const winner = await findReplay(db, request);
    if (winner) return { order: winner, replayed: true };
    throw order === 'exists'
      ? new AppError(409, 'HOLD_ALREADY_USED', 'This hold already belongs to another order')
      : new AppError(409, 'HOLD_LOST', 'This hold was lost in a restart, nothing was charged');
  }

  if (order === 'sold-out') {
    // Only possible if Redis lost recent writes and offered stock that was already
    // sold. Dropping the hold instead of releasing it removes the phantom stock.
    await inventory.settle(request.saleId, request.holdId, 'dropped');
    throw new AppError(409, 'SOLD_OUT', 'These tickets are no longer available');
  }

  try {
    await queue.enqueue(order.id);
  } catch (err) {
    // The order is safe in PostgreSQL and the reconciler will queue it.
    console.error(`order ${order.id}: enqueue failed:`, err);
  }
  return { order, replayed: false };
}

async function findReplay(db: Db, request: PlaceOrder): Promise<Order | null> {
  const { rows } = await db.query<OrderRow>(
    `SELECT ${COLUMNS} FROM orders WHERE user_id = $1 AND idempotency_key = $2`,
    [request.userId, request.idempotencyKey],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.holdId !== request.holdId || row.paymentToken !== request.paymentToken) {
    throw new AppError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different order',
    );
  }
  return toOrder(row);
}

export async function getOrder(db: Db, orderId: string, userId: string): Promise<Order | null> {
  const { rows } = await db.query<OrderRow>(
    `SELECT ${COLUMNS} FROM orders WHERE id = $1 AND user_id = $2`,
    [orderId, userId],
  );
  return rows[0] ? toOrder(rows[0]) : null;
}

/** Everything a buyer ordered in a sale, oldest first. */
export async function getOrders(db: Db, saleId: number, userId: string): Promise<Order[]> {
  const { rows } = await db.query<OrderRow>(
    `SELECT ${COLUMNS} FROM orders
     WHERE sale_id = $1 AND user_id = $2 AND status <> 'abandoned' ORDER BY created_at`,
    [saleId, userId],
  );
  return rows.map(toOrder);
}

function toOrder({ userId: _u, paymentToken: _p, ...order }: OrderRow): Order {
  return order;
}

/**
 * Charges a pending order and issues its tickets. The queue delivers at least
 * once, so every step tolerates being repeated:
 *  - the charge is keyed by order id
 *  - only the call that moves the order out of 'pending' issues tickets
 *  - settling the hold twice is a no-op
 *
 * PostgreSQL commits before Redis is told. A crash in between leaves Redis
 * offering too few tickets for a moment, never too many.
 */
export async function processOrder(
  deps: { db: Db; inventory: Inventory; gateway: PaymentGateway },
  orderId: string,
): Promise<void> {
  const { db, inventory, gateway } = deps;
  const { rows } = await db.query<OrderRow>(`SELECT ${COLUMNS} FROM orders WHERE id = $1`, [
    orderId,
  ]);
  const order = rows[0];
  if (!order) return;

  let status = order.status;
  if (status === 'pending') {
    // An exception here means "outcome unknown": the order stays pending and the
    // queue retries. Treating it as a decline could lose a charged buyer's tickets.
    const { approved } = await gateway.charge({
      idempotencyKey: order.id,
      amountVnd: order.amountVnd,
      token: order.paymentToken,
    });
    await (approved ? issueTickets(db, order) : failOrder(db, order, 'card_declined'));
    status = approved ? 'paid' : 'failed';
  }
  await inventory.settle(order.saleId, order.holdId, status === 'paid' ? 'sold' : 'released');
}

async function issueTickets(db: Db, order: OrderRow): Promise<void> {
  await transaction(db, async (tx) => {
    const moved = await tx.query(
      `UPDATE orders SET status = 'paid', settled_at = now() WHERE id = $1 AND status = 'pending'`,
      [order.id],
    );
    if (moved.rowCount === 0) return;
    await tx.query(
      `WITH tier AS (
         UPDATE tiers SET issued = issued + $3 WHERE id = $2 RETURNING issued
       )
       INSERT INTO tickets (order_id, tier_id, serial)
       SELECT $1, $2, tier.issued - $3::int + n FROM tier, generate_series(1, $3::int) AS n`,
      [order.id, order.tierId, order.quantity],
    );
  });
}

async function failOrder(db: Db, order: OrderRow, reason: string): Promise<void> {
  await transaction(db, async (tx) => {
    const moved = await tx.query(
      `UPDATE orders SET status = 'failed', failure_reason = $2, settled_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [order.id, reason],
    );
    if (moved.rowCount === 0) return;
    await tx.query('UPDATE tiers SET allocated = allocated - $2 WHERE id = $1', [
      order.tierId,
      order.quantity,
    ]);
  });
}
