import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { ZodError, z } from 'zod';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { registerDemo } from '../demo/routes.ts';
import { AppError } from '../errors.ts';
import type { HoldResult, Inventory } from '../inventory/inventory.ts';
import { getSale } from '../inventory/sales.ts';
import { audit } from '../orders/audit.ts';
import { PAYMENT_TOKENS } from '../orders/gateway.ts';
import { getOrder, placeOrder } from '../orders/orders.ts';
import type { OrderQueue } from '../orders/queue.ts';
import { LiveFeed } from './live.ts';
import { issueToken, verifyToken } from './session.ts';

export interface AppDeps {
  config: Config;
  db: Db;
  redis: Redis;
  inventory: Inventory;
  queue: OrderQueue;
}

const id = z.coerce.number().int().positive().max(2_147_483_647);
const saleParams = z.object({ saleId: id });
const holdParams = z.object({ saleId: id, holdId: z.uuid() });
const holdBody = z.object({ tierId: id, quantity: z.number().int().min(1).max(10) });
const orderBody = z.object({
  saleId: id,
  holdId: z.uuid(),
  paymentToken: z.enum(PAYMENT_TOKENS),
});
const idempotencyKey = z.string().min(8).max(100);

export async function buildServer(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db, redis, inventory } = deps;
  const app = Fastify({ forceCloseConnections: true });
  const live = new LiveFeed(inventory);
  app.addHook('onClose', async () => live.close());

  const buyer = (req: FastifyRequest) =>
    verifyToken(config.SESSION_SECRET, req.headers.authorization);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: err.code, message: err.message });
    }
    if (err instanceof ZodError) {
      return reply
        .status(400)
        .send({ error: 'INVALID_REQUEST', message: z.prettifyError(err), issues: err.issues });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status < 500) {
      return reply
        .status(status)
        .send({ error: 'INVALID_REQUEST', message: (err as Error).message });
    }
    console.error(err);
    return reply
      .status(503)
      .send({ error: 'UNAVAILABLE', message: 'Temporary failure, it is safe to retry' });
  });

  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../../public/', import.meta.url)),
  });

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => {
    await Promise.all([db.query('SELECT 1'), redis.ping()]);
    return { ok: true };
  });

  app.post('/api/session', async () => ({ token: issueToken(config.SESSION_SECRET) }));

  app.get('/api/sales/current', async () => {
    const sale = await getSale(db, 'current');
    if (!sale) throw new AppError(404, 'NO_SALE', 'No sale has been created yet');
    return { ...sale, serverTime: Date.now(), demo: config.DEMO_MODE };
  });

  app.get('/api/sales/:saleId/live', (req, reply) => {
    const { saleId } = saleParams.parse(req.params);
    reply.hijack();
    live.watch(saleId, reply.raw);
  });

  app.get('/api/sales/:saleId/audit', async (req) =>
    audit(db, saleParams.parse(req.params).saleId),
  );

  app.post('/api/sales/:saleId/holds', async (req, reply) => {
    const userId = buyer(req);
    const { saleId } = saleParams.parse(req.params);
    const { tierId, quantity } = holdBody.parse(req.body);
    const hold = await inventory.hold(saleId, { holdId: randomUUID(), userId, tierId, quantity });
    if (hold.code !== 'OK') throw holdError(hold);
    return reply
      .status(201)
      .send({ holdId: hold.holdId, tierId, quantity, expiresAt: hold.expiresAt });
  });

  app.delete('/api/sales/:saleId/holds/:holdId', async (req, reply) => {
    const userId = buyer(req);
    const { saleId, holdId } = holdParams.parse(req.params);
    await inventory.cancel(saleId, holdId, userId);
    return reply.status(204).send();
  });

  app.post('/api/orders', async (req, reply) => {
    const userId = buyer(req);
    const key = idempotencyKey.safeParse(req.headers['idempotency-key']);
    if (!key.success) {
      throw new AppError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Send an Idempotency-Key header of 8 to 100 characters',
      );
    }
    const body = orderBody.parse(req.body);
    const result = await placeOrder(deps, { ...body, userId, idempotencyKey: key.data });
    return reply
      .status(202)
      .header('location', `/api/orders/${result.order.id}`)
      .header('idempotent-replayed', String(result.replayed))
      .send(result.order);
  });

  app.get('/api/orders/:orderId', async (req) => {
    const userId = buyer(req);
    const { orderId } = z.object({ orderId: z.uuid() }).parse(req.params);
    const order = await getOrder(db, orderId, userId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order for this buyer');
    return order;
  });

  if (config.DEMO_MODE) registerDemo(app, deps);
  return app;
}

function holdError(hold: Exclude<HoldResult, { code: 'OK' }>): AppError {
  switch (hold.code) {
    case 'SOLD_OUT':
      return new AppError(409, hold.code, 'Not enough tickets left in this tier');
    case 'HOLD_EXISTS':
      return new AppError(409, hold.code, 'Finish or cancel your current hold first');
    case 'LIMIT_EXCEEDED':
      return new AppError(409, hold.code, 'This would exceed the ticket limit per buyer');
    case 'NOT_OPEN':
      return new AppError(409, hold.code, 'The sale has not opened yet');
    case 'UNKNOWN_TIER':
      return new AppError(404, hold.code, 'No such tier in this sale');
    case 'NOT_LOADED':
      return new AppError(503, hold.code, 'The sale is being prepared, try again in a moment');
  }
}
