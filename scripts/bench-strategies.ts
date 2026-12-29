/**
 * Three ways to hand out 500 tickets to 20,000 buyers, without HTTP in between.
 * Shows why the check and the decrement must be one step, and what it costs to
 * do that step in PostgreSQL compared with Redis.
 *
 *   npm run bench
 */
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { createDb, migrate, transaction } from '../src/db.ts';
import { Inventory } from '../src/inventory/inventory.ts';
import { createSale, getSale } from '../src/inventory/sales.ts';
import { createRedis } from '../src/redis.ts';

const CAPACITY = 500;
const BUYERS = 20_000;
const CONCURRENCY = 200;
const PG_CONNECTIONS = 20;

const config = loadConfig();
const db = createDb(config.DATABASE_URL, PG_CONNECTIONS);
const redis = createRedis(config.REDIS_URL);
const inventory = new Inventory(redis);
await migrate(db);

await db.query('DROP TABLE IF EXISTS bench_holds, bench_stock');
await db.query('CREATE TABLE bench_stock (id int PRIMARY KEY, available int NOT NULL)');
await db.query(
  'CREATE TABLE bench_holds (id uuid PRIMARY KEY, user_id uuid NOT NULL, expires_at timestamptz NOT NULL)',
);
await db.query('INSERT INTO bench_stock VALUES (1, $1), (2, $1)', [CAPACITY]);

const INSERT_HOLD = `INSERT INTO bench_holds VALUES ($1, $2, now() + interval '1 minute')`;

/** Read, decide in the application, write. The classic overselling bug. */
async function naive(): Promise<boolean> {
  return transaction(db, async (tx) => {
    const { rows } = await tx.query('SELECT available FROM bench_stock WHERE id = 1');
    if (rows[0].available < 1) return false;
    await tx.query('UPDATE bench_stock SET available = available - 1 WHERE id = 1');
    await tx.query(INSERT_HOLD, [randomUUID(), randomUUID()]);
    return true;
  });
}

/** Correct: the database checks and decrements in one statement. */
async function postgres(): Promise<boolean> {
  return transaction(db, async (tx) => {
    const { rowCount } = await tx.query(
      'UPDATE bench_stock SET available = available - 1 WHERE id = 2 AND available >= 1',
    );
    if (rowCount === 0) return false;
    await tx.query(INSERT_HOLD, [randomUUID(), randomUUID()]);
    return true;
  });
}

const saleId = await createSale(db, inventory, {
  name: 'Benchmark',
  opensAt: new Date(Date.now() - 1000),
  holdSeconds: 60,
  maxPerUser: 1,
  tiers: [{ name: 'General', priceVnd: 1, capacity: CAPACITY }],
});
const tierId = (await getSale(db, saleId))?.tiers[0]?.id as number;

/** What this project does. */
async function redisGate(): Promise<boolean> {
  const hold = { holdId: randomUUID(), userId: randomUUID(), tierId, quantity: 1 };
  return (await inventory.hold(saleId, hold)).code === 'OK';
}

const results = [];
for (const [name, attempt] of [
  ['read, then write', naive],
  ['atomic UPDATE in PostgreSQL', postgres],
  ['Lua script in Redis', redisGate],
] as const) {
  let next = 0;
  let granted = 0;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next++ < BUYERS) if (await attempt()) granted++;
    }),
  );
  const seconds = (performance.now() - start) / 1000;
  results.push({
    strategy: name,
    granted,
    oversold: Math.max(0, granted - CAPACITY),
    'attempts/s': Math.round(BUYERS / seconds),
  });
}
console.table(results);

await db.query('DROP TABLE bench_holds, bench_stock');
await db.query('DELETE FROM tiers WHERE sale_id = $1', [saleId]);
await db.query('DELETE FROM sales WHERE id = $1', [saleId]);
await db.end();
redis.disconnect();
