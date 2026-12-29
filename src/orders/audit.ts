import type { Db } from '../db.ts';

export interface AuditRow {
  tierId: number;
  name: string;
  capacity: number;
  allocated: number;
  issued: number;
  tickets: number;
  highestSerial: number;
  paidQuantity: number;
  pendingQuantity: number;
}

export interface Audit {
  tiers: AuditRow[];
  orders: { paid: number; pending: number; failed: number; abandoned: number };
  approvedCharges: number;
  violations: string[];
}

/**
 * Recounts the sale from the individual rows in PostgreSQL, trusting none of the
 * counters. The tests, the load test and the demo page all judge a sale with it.
 */
export async function audit(db: Db, saleId: number): Promise<Audit> {
  const tiers = await db.query<AuditRow>(
    `SELECT t.id AS "tierId", t.name, t.capacity, t.allocated, t.issued,
            (SELECT count(*)::int FROM tickets k WHERE k.tier_id = t.id) AS tickets,
            (SELECT COALESCE(max(serial), 0) FROM tickets k WHERE k.tier_id = t.id) AS "highestSerial",
            (SELECT COALESCE(sum(quantity), 0)::int FROM orders o
              WHERE o.tier_id = t.id AND o.status = 'paid') AS "paidQuantity",
            (SELECT COALESCE(sum(quantity), 0)::int FROM orders o
              WHERE o.tier_id = t.id AND o.status = 'pending') AS "pendingQuantity"
     FROM tiers t WHERE t.sale_id = $1 ORDER BY t.id`,
    [saleId],
  );
  const orders = await db.query<Audit['orders'] & { charges: number; mismatched: number }>(
    `SELECT count(*) FILTER (WHERE status = 'paid')::int AS paid,
            count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'failed')::int AS failed,
            count(*) FILTER (WHERE status = 'abandoned')::int AS abandoned,
            count(*) FILTER (WHERE c.approved)::int AS charges,
            count(*) FILTER (WHERE (status = 'paid' AND c.approved IS NOT TRUE)
                                OR (status IN ('failed', 'abandoned') AND c.approved))::int AS mismatched
     FROM orders o LEFT JOIN fake_gateway_charges c ON c.idempotency_key = o.id::text
     WHERE o.sale_id = $1`,
    [saleId],
  );
  const { charges, mismatched, ...counts } = orders.rows[0] as (typeof orders.rows)[number];

  const violations: string[] = [];
  for (const t of tiers.rows) {
    if (t.tickets > t.capacity) violations.push(`${t.name}: oversold by ${t.tickets - t.capacity}`);
    if (t.tickets !== t.paidQuantity) {
      violations.push(`${t.name}: ${t.tickets} tickets for ${t.paidQuantity} paid`);
    }
    if (t.tickets !== t.issued) violations.push(`${t.name}: issued counter is off`);
    if (t.highestSerial !== t.tickets) violations.push(`${t.name}: gap in ticket serials`);
    if (t.allocated !== t.paidQuantity + t.pendingQuantity) {
      violations.push(`${t.name}: allocated counter is off`);
    }
  }
  if (mismatched > 0) violations.push(`${mismatched} orders disagree with the payment gateway`);
  return { tiers: tiers.rows, orders: counts, approvedCharges: charges, violations };
}
