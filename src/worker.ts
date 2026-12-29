import { loadConfig } from './config.ts';
import { createDb, migrate } from './db.ts';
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
const gateway = new SimulatedGateway(db, config.GATEWAY_LATENCY_MS);

await migrate(db);

const worker = startOrderWorker(
  workerRedis,
  { concurrency: config.WORKER_CONCURRENCY, lockMs: config.JOB_LOCK_MS },
  (orderId) => processOrder({ db, inventory, gateway }, orderId),
);

/** Runs a task again and again, one run at a time, surviving failures. */
function every(ms: number, name: string, task: () => Promise<void>): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout;
  let running = Promise.resolve();
  const run = () => {
    running = task()
      .catch((err) => console.error(`${name}:`, err instanceof Error ? err.message : err))
      .then(() => {
        if (!stopped) timer = setTimeout(run, ms);
      });
  };
  run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    return running;
  };
}

const stopSweeper = every(config.SWEEP_INTERVAL_MS, 'sweeper', async () => {
  for (const saleId of await activeSaleIds(db)) {
    if (await inventory.isLoaded(saleId)) await inventory.expire(saleId);
    else if (await loadSale(db, inventory, saleId)) {
      console.warn(`sale ${saleId}: counters rebuilt from PostgreSQL`);
    }
  }
});

const stopReconciler = every(config.RECONCILE_INTERVAL_MS, 'reconciler', async () => {
  const saleIds = await activeSaleIds(db);
  const fixed = await reconcile({ db, inventory, queue }, saleIds, config.RECONCILE_GRACE_MS);
  if (fixed.requeued + fixed.settled + fixed.abandoned > 0) console.warn('reconciled:', fixed);
});

console.log('worker ready');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await Promise.all([stopSweeper(), stopReconciler(), worker.close()]);
    await queue.close();
    await db.end();
    redis.disconnect();
    workerRedis.disconnect();
  });
}
