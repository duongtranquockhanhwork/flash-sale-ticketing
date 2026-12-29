import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../errors.ts';
import type { AppDeps } from '../http/server.ts';
import { createSale, getSale } from '../inventory/sales.ts';
import { runBots } from './bots.ts';

const DEMO_TIERS = [
  { name: 'Front row', priceVnd: 1_800_000, capacity: 60 },
  { name: 'Floor', priceVnd: 950_000, capacity: 240 },
  { name: 'Balcony', priceVnd: 450_000, capacity: 300 },
];

export async function createDemoSale(
  deps: Pick<AppDeps, 'db' | 'inventory'>,
  startsInSeconds: number,
  holdSeconds: number,
): Promise<number> {
  return createSale(deps.db, deps.inventory, {
    name: 'Rooftop Session',
    opensAt: new Date(Date.now() + startsInSeconds * 1000),
    holdSeconds,
    maxPerUser: 4,
    tiers: DEMO_TIERS,
  });
}

/** Unauthenticated controls for the demo page. Never registered unless DEMO_MODE is on. */
export function registerDemo(app: FastifyInstance, deps: AppDeps): void {
  let botsRunning = false;

  app.post('/api/demo/sales', async (req, reply) => {
    const body = z
      .object({
        startsInSeconds: z.number().min(0).max(600).default(10),
        holdSeconds: z.number().int().min(1).max(600).default(20),
      })
      .parse(req.body ?? {});
    const saleId = await createDemoSale(deps, body.startsInSeconds, body.holdSeconds);
    return reply.status(201).send({ saleId });
  });

  app.post('/api/demo/bots', async (req, reply) => {
    const { count } = z.object({ count: z.number().int().min(1).max(10_000) }).parse(req.body);
    const sale = await getSale(deps.db, 'current');
    if (!sale) throw new AppError(404, 'NO_SALE', 'Start a sale first');
    if (botsRunning) throw new AppError(409, 'BOTS_BUSY', 'The last crowd is still buying');
    botsRunning = true;
    runBots({
      baseUrl: `http://127.0.0.1:${deps.config.PORT}`,
      secret: deps.config.SESSION_SECRET,
      sale,
      count,
    })
      .catch((err) => console.error('bots:', err))
      .finally(() => {
        botsRunning = false;
      });
    return reply.status(202).send({ count });
  });
}
