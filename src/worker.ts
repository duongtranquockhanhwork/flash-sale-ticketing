import { hostname } from 'node:os';
import { loadConfig } from './config.ts';
import { createDb, migrate } from './db.ts';
import { fragile, pulse, record } from './demo/backstage.ts';
import { every } from './every.ts';
import { Inventory } from './inventory/inventory.ts';
import { activeSaleIds, loadSale } from './inventory/sales.ts';
import { SimulatedGateway } from './orders/gateway.ts';
import { processOrder } from './orders/orders.ts';
import { BullOrderQueue, startOrderWorker } from './orders/queue.ts';
import { reconcile } from './orders/reconciler.ts';
import { createRedis, createWorkerRedis } from './redis.ts';

const config = loadConfig();
const db = createDb(config.DATABASE_URL, config.PG_POOL_SIZE);
const redis = createRedis(config.REDIS_URL);
const workerRedis = createWorkerRedis(config.REDIS_URL);
const inventory = new Inventory(redis);
const queue = new BullOrderQueue(redis);
const bank = new SimulatedGateway(db, config.GATEWAY_LATENCY_MS);
const gateway = config.DEMO_MODE ? fragile(bank, redis) : bank;

/** Repairs are worth knowing about: in the log always, and on the demo page. */
async function report(event: string, count = 1): Promise<void> {
  if (count === 0) return;
  console.log(`${event}: ${count}`);
  if (config.DEMO_MODE) await record(redis, event, count);
}

await migrate(db);

const worker = startOrderWorker(
  workerRedis,
  { concurrency: config.WORKER_CONCURRENCY, lockMs: config.JOB_LOCK_MS },
  (orderId) => processOrder({ db, inventory, gateway }, orderId),
);
// Another worker died in the middle of these orders. BullMQ hands them out again.
let recovered = 0;
worker.on('stalled', () => recovered++);

const stops = [
  every(config.SWEEP_INTERVAL_MS, 'sweeper', async () => {
    for (const saleId of await activeSaleIds(db)) {
      if (await inventory.isLoaded(saleId)) await inventory.expire(saleId);
      else if (await loadSale(db, inventory, saleId)) await report('counters-rebuilt');
    }
  }),
  every(1_000, 'recovered jobs', async () => {
    const count = recovered;
    recovered = 0;
    await report('jobs-recovered', count);
  }),
  every(config.RECONCILE_INTERVAL_MS, 'reconciler', async () => {
    const saleIds = await activeSaleIds(db);
    const fixed = await reconcile({ db, inventory, queue }, saleIds, config.RECONCILE_GRACE_MS);
    await report('orders-requeued', fixed.requeued);
    await report('holds-settled', fixed.settled);
    await report('checkouts-abandoned', fixed.abandoned);
  }),
];
if (config.DEMO_MODE) {
  stops.push(every(300, 'pulse', () => pulse(redis, `${hostname()}:${process.pid}`)));
}

await report('worker-started');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await Promise.all([...stops.map((stop) => stop()), worker.close()]);
    await queue.close();
    await db.end();
    redis.disconnect();
    workerRedis.disconnect();
  });
}
