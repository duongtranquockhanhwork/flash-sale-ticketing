import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../errors.ts';
import type { Source } from '../http/live.ts';
import type { AppDeps, FindSale } from '../http/server.ts';
import { createSale } from '../inventory/sales.ts';
import { audit } from '../orders/audit.ts';
import { shared } from '../shared.ts';
import { backstage, FAILURES, fail } from './backstage.ts';
import { Crowd } from './crowd.ts';

const DEMO_TIERS = [
  { name: 'Front row', priceVnd: 1_800_000, capacity: 60 },
  { name: 'Floor', priceVnd: 950_000, capacity: 240 },
  { name: 'Balcony', priceVnd: 450_000, capacity: 300 },
];

const newSale = z.object({
  startsInSeconds: z.number().min(0).max(600).default(10),
  holdSeconds: z.number().int().min(1).max(600).default(20),
  admitPerSecond: z.number().int().min(1).max(10_000).nullable().default(null),
});

export async function createDemoSale(
  deps: Pick<AppDeps, 'db' | 'inventory'>,
  options: z.input<typeof newSale>,
): Promise<number> {
  const { startsInSeconds, holdSeconds, admitPerSecond } = newSale.parse(options);
  return createSale(deps.db, deps.inventory, {
    name: 'Rooftop Session',
    venue: 'Rooftop stage, Ho Chi Minh City',
    eventAt: showTime(),
    opensAt: new Date(Date.now() + startsInSeconds * 1000),
    holdSeconds,
    maxPerUser: 4,
    admitPerSecond,
    tiers: DEMO_TIERS,
  });
}

/** 19:30 in Ho Chi Minh City on the first Saturday that is at least a week away. */
function showTime(): Date {
  const date = new Date(Date.now() + 7 * 24 * 3600 * 1000);
  date.setUTCDate(date.getUTCDate() + ((6 - date.getUTCDay() + 7) % 7));
  date.setUTCHours(12, 30, 0, 0);
  return date;
}

/**
 * Controls and insights for the demo page. Nobody has to sign in for them, so they
 * are never registered unless DEMO_MODE is on.
 */
export function registerDemo(app: FastifyInstance, deps: AppDeps, findSale: FindSale): Source[] {
  const { config, db, redis } = deps;
  const crowd = new Crowd(`http://127.0.0.1:${config.PORT}`, config.SESSION_SECRET);
  const recount = shared(100, (saleId: number) => audit(db, saleId));
  app.addHook('onClose', async () => crowd.disperse());

  app.post('/api/demo/sales', async (req, reply) => {
    const saleId = await createDemoSale(deps, newSale.parse(req.body ?? {}));
    crowd.disperse();
    findSale.forget('current');
    return reply.status(201).send({ saleId });
  });

  app.post('/api/demo/crowd', async (req, reply) => {
    const { count } = z.object({ count: z.number().int().min(1).max(10_000) }).parse(req.body);
    const sale = await findSale('current');
    if (!sale) throw new AppError(404, 'NO_SALE', 'Start a sale first');
    crowd.send(sale, count);
    return reply.status(202).send(crowd.progress);
  });

  app.post('/api/demo/failures', async (req, reply) => {
    const { kind } = z.object({ kind: z.enum(FAILURES) }).parse(req.body);
    await fail(redis, kind);
    return reply.status(202).send({ kind });
  });

  app.get('/api/sales/:saleId/audit', async (req) => {
    const { saleId } = z.object({ saleId: z.coerce.number().int().positive() }).parse(req.params);
    return recount(saleId);
  });

  return [
    { event: 'audit', everyMs: 1000, read: recount },
    {
      event: 'backstage',
      everyMs: 300,
      read: async () => ({ ...(await backstage(redis)), crowd: crowd.progress }),
    },
  ];
}
