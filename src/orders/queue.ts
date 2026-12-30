import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';

const QUEUE = 'orders';

export interface OrderQueue {
  enqueue(orderId: string): Promise<void>;
  /** Whether the order is already waiting, running or about to be retried. */
  has(orderId: string): Promise<boolean>;
}

export class BullOrderQueue implements OrderQueue {
  readonly #queue: Queue;

  constructor(connection: Redis) {
    this.#queue = new Queue(QUEUE, { connection });
    this.#queue.on('error', (err) => console.error('queue:', err.message));
  }

  async enqueue(orderId: string): Promise<void> {
    await this.#queue.add(
      'process',
      { orderId },
      {
        // Enqueueing an order that is already waiting or running does nothing.
        jobId: orderId,
        attempts: 5,
        backoff: { type: 'exponential', delay: 200 },
        // Finished jobs must go away, or their id would block the reconciler from
        // enqueueing the order again. PostgreSQL keeps the history.
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  async has(orderId: string): Promise<boolean> {
    return (await this.#queue.getJobState(orderId)) !== 'unknown';
  }

  close(): Promise<void> {
    return this.#queue.close();
  }
}

export function startOrderWorker(
  connection: Redis,
  options: { concurrency: number; lockMs: number },
  handler: (orderId: string) => Promise<unknown>,
): Worker {
  const worker = new Worker<{ orderId: string }>(
    QUEUE,
    async (job) => {
      await handler(job.data.orderId);
    },
    {
      connection,
      concurrency: options.concurrency,
      lockDuration: options.lockMs,
      stalledInterval: options.lockMs,
    },
  );
  worker.on('error', (err) => console.error('worker:', err.message));
  worker.on('failed', (job, err) =>
    console.warn(`order ${job?.data.orderId}: attempt ${job?.attemptsMade} failed: ${err.message}`),
  );
  return worker;
}
