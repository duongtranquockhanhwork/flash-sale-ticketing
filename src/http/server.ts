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
import type { HoldResult, Inventory, LineResult } from '../inventory/inventory.ts';
import { getSale, type Sale } from '../inventory/sales.ts';
import { PAYMENT_TOKENS } from '../orders/gateway.ts';
import { getOrder, getOrders, placeOrder } from '../orders/orders.ts';
import type { OrderQueue } from '../orders/queue.ts';
import { type Shared, shared } from '../shared.ts';
import { limit } from './limiter.ts';
import { LiveFeed } from './live.ts';
import { issueToken, verifyToken } from './session.ts';

export interface AppDeps {
  config: Config;
  db: Db;
  redis: Redis;
  inventory: Inventory;
  queue: OrderQueue;
}

export type FindSale = Shared<number | 'current', Sale | null>;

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

const REFUSALS: Record<
  Exclude<HoldResult['code'] | LineResult['code'], 'OK'>,
  [status: number, message: string, retryAfterMs?: number]
> = {
  SOLD_OUT: [409, 'Not enough tickets left in this tier'],
  HOLD_EXISTS: [409, 'Finish or cancel your current hold first'],
  LIMIT_EXCEEDED: [409, 'This would exceed the ticket limit per buyer'],
  NOT_OPEN: [409, 'The sale has not opened yet'],
  NOT_IN_LINE: [409, 'Join the line first'],
  NOT_YOUR_TURN: [409, 'Other buyers are still ahead of you'],
  NO_LINE: [409, 'This sale has no waiting room'],
  UNKNOWN_TIER: [404, 'No such tier in this sale'],
  NOT_LOADED: [503, 'The sale is being prepared, try again in a moment', 300],
};

function refusal(code: keyof typeof REFUSALS): AppError {
  const [status, message, retryAfterMs] = REFUSALS[code];
  return new AppError(status, code, message, retryAfterMs);
}

export async function buildServer(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db, redis, inventory } = deps;
  const app = Fastify({ forceCloseConnections: true, trustProxy: config.TRUST_PROXY });
  const findSale: FindSale = shared(1000, (saleId) => getSale(db, saleId));

  /** Who is asking. Every request with a token also counts towards that buyer's limit. */
  const buyer = async (req: FastifyRequest): Promise<string> => {
    const userId = verifyToken(config.SESSION_SECRET, req.headers.authorization);
    const { BUYER_BURST: burst, BUYER_PER_SECOND: perSecond } = config;
    await limit(redis, `buyer:${userId}`, { burst, perSecond });
    return userId;
  };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      const { status, code, message, retryAfterMs } = err;
      if (retryAfterMs) reply.header('retry-after', Math.ceil(retryAfterMs / 1000));
      return reply.status(status).send({ error: code, message, retryAfterMs });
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

  const root = new URL('../../', import.meta.url);
  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('public/', root)),
    setHeaders: (reply) => {
      reply.header('content-security-policy', "default-src 'self'; img-src 'self' data:");
      reply.header('x-content-type-options', 'nosniff');
    },
  });
  for (const font of ['@fontsource/be-vietnam-pro', '@fontsource-variable/big-shoulders-display']) {
    await app.register(fastifyStatic, {
      root: fileURLToPath(new URL(`node_modules/${font}/`, root)),
      prefix: `/fonts/${font.split('/')[1]}/`,
      decorateReply: false,
      maxAge: '1d',
    });
  }

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => {
    await Promise.all([db.query('SELECT 1'), redis.ping()]);
    return { ok: true };
  });

  app.post('/api/session', async (req) => {
    // Tokens are free, so limiting buyers means little without limiting new ones.
    const { SESSION_BURST: burst, SESSION_PER_SECOND: perSecond } = config;
    await limit(redis, `address:${req.ip}`, { burst, perSecond });
    return { token: issueToken(config.SESSION_SECRET) };
  });

  app.get('/api/sales/current', async () => {
    const sale = await findSale('current');
    if (!sale) throw new AppError(404, 'NO_SALE', 'No sale has been created yet');
    return { ...sale, serverTime: Date.now(), demo: config.DEMO_MODE };
  });

  app.get('/api/sales/:saleId/live', async (req, reply) => {
    const { saleId } = saleParams.parse(req.params);
    if (!(await findSale(saleId))) throw new AppError(404, 'NO_SALE', 'No such sale');
    reply.hijack();
    live.watch(saleId, reply.raw);
    return reply;
  });

  app.get('/api/sales/:saleId/mine', async (req) => {
    const userId = await buyer(req);
    const { saleId } = saleParams.parse(req.params);
    const [hold, orders] = await Promise.all([
      inventory.openHold(saleId, userId),
      getOrders(db, saleId, userId),
    ]);
    return { hold, orders };
  });

  app.post('/api/sales/:saleId/line', async (req) => {
    const userId = await buyer(req);
    const { saleId } = saleParams.parse(req.params);
    const line = await inventory.joinLine(saleId, userId);
    if (line.code !== 'OK') throw refusal(line.code);
    return { place: line.place, turnAt: line.turnAt };
  });

  app.post('/api/sales/:saleId/holds', async (req, reply) => {
    const userId = await buyer(req);
    const { saleId } = saleParams.parse(req.params);
    const { tierId, quantity } = holdBody.parse(req.body);
    const hold = await inventory.hold(saleId, { holdId: randomUUID(), userId, tierId, quantity });
    if (hold.code !== 'OK') throw refusal(hold.code);
    return reply
      .status(201)
      .send({ holdId: hold.holdId, tierId, quantity, expiresAt: hold.expiresAt });
  });

  app.delete('/api/sales/:saleId/holds/:holdId', async (req, reply) => {
    const userId = await buyer(req);
    const { saleId, holdId } = holdParams.parse(req.params);
    await inventory.cancel(saleId, holdId, userId);
    return reply.status(204).send();
  });

  app.post('/api/orders', async (req, reply) => {
    const userId = await buyer(req);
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
    const userId = await buyer(req);
    const { orderId } = z.object({ orderId: z.uuid() }).parse(req.params);
    const order = await getOrder(db, orderId, userId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order for this buyer');
    return order;
  });

  const live = new LiveFeed([
    { event: 'counts', everyMs: 200, read: (saleId) => inventory.snapshot(saleId) },
    // Lets the page notice that a newer sale has replaced the one it shows.
    {
      event: 'current',
      everyMs: 1000,
      read: async () => (await findSale('current'))?.id ?? null,
    },
    ...(config.DEMO_MODE ? registerDemo(app, deps, findSale) : []),
  ]);
  app.addHook('onClose', async () => live.close());
  return app;
}
