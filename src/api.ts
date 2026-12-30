import { loadConfig } from './config.ts';
import { createDb, migrate } from './db.ts';
import { createDemoSale } from './demo/routes.ts';
import { buildServer } from './http/server.ts';
import { Inventory } from './inventory/inventory.ts';
import { getSale } from './inventory/sales.ts';
import { BullOrderQueue } from './orders/queue.ts';
import { createRedis } from './redis.ts';

const config = loadConfig();
const db = createDb(config.DATABASE_URL, config.PG_POOL_SIZE);
const redis = createRedis(config.REDIS_URL);
const inventory = new Inventory(redis);
const queue = new BullOrderQueue(redis);

await migrate(db);
if (config.DEMO_MODE && !(await getSale(db, 'current'))) {
  await createDemoSale({ db, inventory }, { startsInSeconds: 0, holdSeconds: 60 });
}

const app = await buildServer({ config, db, redis, inventory, queue });
await app.listen({ port: config.PORT, host: '0.0.0.0' });
console.log(`api listening on http://localhost:${config.PORT}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close(); // finishes requests in progress
    await queue.close();
    await db.end();
    redis.disconnect();
  });
}
