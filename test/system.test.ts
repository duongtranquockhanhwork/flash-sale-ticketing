import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { audit } from '../src/orders/audit.ts';
import { DATABASE_URL, REDIS_URL } from './env.ts';
import { connect, counts, expectConsistent, newSale, times, waitFor } from './helpers.ts';

/** Real processes: two API instances and two workers, talked to over HTTP. */
const c = connect();
const PORTS = [3901, 3902];
const processes: ChildProcess[] = [];

function start(entry: string, env: Record<string, string> = {}): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      DEMO_MODE: 'false',
      JOB_LOCK_MS: '1000',
      RECONCILE_INTERVAL_MS: '500',
      RECONCILE_GRACE_MS: '3000',
      GATEWAY_LATENCY_MS: '50',
      ...env,
    },
    // Deliberate failures are logged by the workers; set DEBUG_TEST to see them.
    stdio: process.env.DEBUG_TEST ? 'inherit' : 'ignore',
  });
  processes.push(child);
  return child;
}

beforeAll(async () => {
  for (const port of PORTS) start('src/api.ts', { PORT: String(port) });
  await waitFor(async () => {
    const ready = await Promise.all(
      PORTS.map((p) =>
        fetch(`http://127.0.0.1:${p}/readyz`).then(
          (r) => r.ok,
          () => false,
        ),
      ),
    );
    return ready.every(Boolean);
  });
});

afterAll(async () => {
  for (const child of processes) child.kill('SIGKILL');
  await c.close();
});

async function call(
  method: string,
  path: string,
  options: { token?: string; key?: string; body?: unknown } = {},
) {
  const port = PORTS[Math.floor(Math.random() * PORTS.length)];
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(options.token && { authorization: `Bearer ${options.token}` }),
      ...(options.key && { 'idempotency-key': options.key }),
      ...(options.body !== undefined && { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

async function newBuyer(): Promise<string> {
  return (await call('POST', '/api/session')).body.token;
}

describe('HTTP API', () => {
  it('sells a ticket from hold to paid order', async () => {
    const worker = start('src/worker.ts');
    const { saleId, tierId } = await newSale(c, 5);
    const token = await newBuyer();
    const hold = await call('POST', `/api/sales/${saleId}/holds`, {
      token,
      body: { tierId, quantity: 2 },
    });
    expect(hold.status).toBe(201);

    const body = { saleId, holdId: hold.body.holdId, paymentToken: 'tok_ok' };
    const key = randomUUID();
    const first = await call('POST', '/api/orders', { token, key, body });
    expect(first.status).toBe(202);
    const second = await call('POST', '/api/orders', { token, key, body });
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(second.body.id).toBe(first.body.id);

    const path = `/api/orders/${first.body.id}`;
    await waitFor(async () => (await call('GET', path, { token })).body.status === 'paid');
    expect((await call('GET', path, { token })).body.tickets).toEqual([1, 2]);
    expect((await call('GET', path, { token: await newBuyer() })).status).toBe(404);
    await waitFor(async () => (await counts(c, saleId, tierId))?.sold === 2);
    worker.kill('SIGTERM');
  });

  it('rejects bad requests with stable error codes', async () => {
    const { saleId, tierId } = await newSale(c, 5);
    const token = await newBuyer();
    const path = `/api/sales/${saleId}/holds`;
    const order = { saleId, holdId: randomUUID(), paymentToken: 'tok_ok' };
    const forged = `${randomUUID()}.${token.split('.')[1]}`;

    const cases: [Promise<Awaited<ReturnType<typeof call>>>, number, string][] = [
      [call('POST', path, { body: { tierId, quantity: 1 } }), 401, 'UNAUTHENTICATED'],
      [
        call('POST', path, { token: forged, body: { tierId, quantity: 1 } }),
        401,
        'UNAUTHENTICATED',
      ],
      [call('POST', path, { token, body: { tierId, quantity: 0 } }), 400, 'INVALID_REQUEST'],
      [call('POST', path, { token, body: { tierId, quantity: 1.5 } }), 400, 'INVALID_REQUEST'],
      [call('POST', path, { token, body: { tierId, quantity: 5 } }), 409, 'LIMIT_EXCEEDED'],
      [call('POST', path, { token, body: { tierId: 999999, quantity: 1 } }), 404, 'UNKNOWN_TIER'],
      [call('POST', '/api/orders', { token, body: order }), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
      [
        call('POST', '/api/orders', { token, key: randomUUID(), body: order }),
        404,
        'HOLD_NOT_FOUND',
      ],
      [call('POST', '/api/demo/sales', { body: {} }), 404, 'Not Found'],
    ];
    for (const [response, status, error] of cases) {
      expect(await response).toMatchObject({ status, body: { error } });
    }
  });
});

describe('a full sale', () => {
  it('1,500 buyers, 200 tickets, retries, declines, walk-aways and killed workers', async () => {
    const { saleId, tierId } = await newSale(c, 200, { holdSeconds: 2 });
    start('src/worker.ts');
    let victim = start('src/worker.ts');

    let done = false;
    let kills = 0;
    const chaos = (async () => {
      while (!done) {
        await sleep(700);
        victim.kill('SIGKILL');
        kills++;
        victim = start('src/worker.ts');
        await sleep(1500);
      }
    })();

    const buyer = async (i: number) => {
      const token = await newBuyer();
      const deadline = Date.now() + 8_000;
      await sleep(Math.random() * 500);
      while (Date.now() < deadline) {
        const hold = await call('POST', `/api/sales/${saleId}/holds`, {
          token,
          body: { tierId, quantity: 1 + (i % 3) },
        });
        if (hold.status === 201) {
          if (i % 7 === 0) return; // walks away
          const request = {
            token,
            key: randomUUID(),
            body: {
              saleId,
              holdId: hold.body.holdId,
              paymentToken: i % 5 === 0 ? 'tok_decline' : i % 6 === 0 ? 'tok_timeout' : 'tok_ok',
            },
          };
          await Promise.all(times(1 + (i % 3), () => call('POST', '/api/orders', request)));
          return;
        }
        await sleep(500 + Math.random() * 500); // sold out: keep trying for returned tickets
      }
    };
    await Promise.all(times(1500, buyer));

    // Let abandoned holds expire and killed jobs be picked up again.
    await waitFor(async () => {
      const { orders } = await audit(c.db, saleId);
      const now = await counts(c, saleId, tierId);
      return orders.pending === 0 && now?.held === 0 && now.processing === 0;
    });
    done = true;
    await chaos;

    const result = await expectConsistent(c, saleId);
    expect(kills).toBeGreaterThan(0);
    expect(result.orders.failed).toBeGreaterThan(0);
    expect(result.approvedCharges).toBe(result.orders.paid);
    expect(result.tiers[0]?.tickets).toBeLessThanOrEqual(200);
    expect(result.tiers[0]?.tickets).toBeGreaterThan(150);
  });
});
