import { type Db, transaction } from '../db.ts';
import type { Inventory, SaleState } from './inventory.ts';

export interface NewSale {
  name: string;
  opensAt: Date;
  holdSeconds: number;
  maxPerUser: number;
  tiers: { name: string; priceVnd: number; capacity: number }[];
}

export interface Sale {
  id: number;
  name: string;
  opensAt: string;
  holdSeconds: number;
  maxPerUser: number;
  tiers: { id: number; name: string; priceVnd: number; capacity: number }[];
}

export async function createSale(db: Db, inventory: Inventory, input: NewSale): Promise<number> {
  const saleId = await transaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: number }>(
      `INSERT INTO sales (name, opens_at, hold_seconds, max_per_user)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [input.name, input.opensAt, input.holdSeconds, input.maxPerUser],
    );
    const id = (rows[0] as { id: number }).id;
    for (const tier of input.tiers) {
      await tx.query(
        'INSERT INTO tiers (sale_id, name, price_vnd, capacity) VALUES ($1, $2, $3, $4)',
        [id, tier.name, tier.priceVnd, tier.capacity],
      );
    }
    return id;
  });
  await loadSale(db, inventory, saleId);
  return saleId;
}

export async function getSale(db: Db, saleId: number | 'current'): Promise<Sale | null> {
  const { rows } = await db.query<Sale>(
    `SELECT s.id, s.name, s.opens_at AS "opensAt", s.hold_seconds AS "holdSeconds",
            s.max_per_user AS "maxPerUser",
            json_agg(json_build_object('id', t.id, 'name', t.name, 'priceVnd', t.price_vnd,
                                       'capacity', t.capacity) ORDER BY t.id) AS tiers
     FROM sales s JOIN tiers t ON t.sale_id = s.id
     WHERE s.id = COALESCE($1::int, (SELECT max(id) FROM sales))
     GROUP BY s.id`,
    [saleId === 'current' ? null : saleId],
  );
  return rows[0] ?? null;
}

/** Sales recent enough that somebody may still be holding or paying for a ticket. */
export async function activeSaleIds(db: Db): Promise<number[]> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT id FROM sales WHERE opens_at > now() - interval '1 day' ORDER BY id DESC`,
  );
  return rows.map((r) => r.id);
}

/**
 * Derives the Redis counters from PostgreSQL. Holds that never reached checkout
 * exist only in Redis; if it loses its data they are gone, their buyers have to
 * pick tickets again, and nothing that was paid for is affected.
 */
export async function loadSale(db: Db, inventory: Inventory, saleId: number): Promise<boolean> {
  // One consistent view of all tables, even while orders keep arriving.
  const state = await transaction(
    db,
    async (tx): Promise<SaleState | null> => {
      const sale = await tx.query<{ opens_at: Date; hold_seconds: number; max_per_user: number }>(
        'SELECT opens_at, hold_seconds, max_per_user FROM sales WHERE id = $1',
        [saleId],
      );
      const row = sale.rows[0];
      if (!row) return null;
      const tiers = await tx.query<SaleState['tiers'][number]>(
        `SELECT id::text, capacity - allocated AS available,
                allocated - issued AS processing, issued AS sold
         FROM tiers WHERE sale_id = $1`,
        [saleId],
      );
      const owned = await tx.query<SaleState['owned'][number]>(
        `SELECT user_id AS "userId", sum(quantity)::int AS quantity
         FROM orders WHERE sale_id = $1 AND status IN ('pending', 'paid') GROUP BY user_id`,
        [saleId],
      );
      const pending = await tx.query<SaleState['pending'][number]>(
        `SELECT hold_id AS "holdId", user_id AS "userId", tier_id::text AS "tierId", quantity
         FROM orders WHERE sale_id = $1 AND status = 'pending'`,
        [saleId],
      );
      return {
        opensAt: row.opens_at.getTime(),
        holdMs: row.hold_seconds * 1000,
        maxPerUser: row.max_per_user,
        tiers: tiers.rows,
        owned: owned.rows,
        pending: pending.rows,
      };
    },
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
  );
  return state ? inventory.load(saleId, state) : false;
}
