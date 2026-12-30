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
const DEMO_PORT = 3903;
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
      SESSION_BURST: '100000', // all buyers of these tests share one address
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
  start('src/api.ts', { PORT: String(DEMO_PORT), DEMO_MODE: 'true' });
  await waitFor(async () => {
    const ready = await Promise.all(
      [...PORTS, DEMO_PORT].map((p) =>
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
  options: { token?: string; key?: string; body?: unknown; port?: number } = {},
) {
  const port = options.port ?? PORTS[Math.floor(Math.random() * PORTS.length)];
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

/** Collects the server-sent events of a sale, the newest of each kind. */
async function watch(saleId: number, port = PORTS[0]) {
  const connection = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/sales/${saleId}/live`, {
    signal: connection.signal,
  });
  // biome-ignore lint/suspicious/noExplicitAny: whatever JSON the server sends
  const events: Record<string, any> = {};
  /** What happened backstage since then; the server only repeats the latest entries. */
  const log = new Set<string>();
  const read = async () => {
    let text = '';
    for await (const chunk of res.body?.pipeThrough(new TextDecoderStream()) ?? []) {
      const messages = (text + chunk).split('\n\n');
      text = messages.pop() ?? '';
      for (const message of messages) {
        const [, event, data] = message.match(/^event: (.+)\ndata: (.+)$/) ?? [];
        if (event && data) events[event] = JSON.parse(data);
        if (event === 'backstage') for (const entry of events.backstage.log) log.add(entry.event);
      }
    }
  };
  read().catch(() => {}); // closed by the test
  return { events, log, close: () => connection.abort() };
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

describe('coming back', () => {
  it('finds the open hold of a buyer, and later the order', async () => {
    const { saleId, tierId } = await newSale(c, 5);
    const token = await newBuyer();
    const mine = async () => (await call('GET', `/api/sales/${saleId}/mine`, { token })).body;
    expect(await mine()).toEqual({ hold: null, orders: [] });

    const body = { tierId, quantity: 2 };
    const hold = (await call('POST', `/api/sales/${saleId}/holds`, { token, body })).body;
    expect(await mine()).toEqual({ hold, orders: [] });

    const order = { saleId, holdId: hold.holdId, paymentToken: 'tok_ok' };
    await call('POST', '/api/orders', { token, key: randomUUID(), body: order });
    expect(await mine()).toMatchObject({
      hold: null,
      orders: [{ status: 'pending', quantity: 2 }],
    });
  });
});

describe('waiting room', () => {
  it('lets nobody buy before their turn, whichever API they ask', async () => {
    const opensAt = new Date(Date.now() + 1000);
    const { saleId, tierId } = await newSale(c, 50, { opensAt, admitPerSecond: 4 });
    const line = (token: string) => call('POST', `/api/sales/${saleId}/line`, { token });
    const hold = (token: string) =>
      call('POST', `/api/sales/${saleId}/holds`, { token, body: { tierId, quantity: 1 } });

    const buyers = await Promise.all(times(6, newBuyer));
    for (const token of buyers) expect((await line(token)).body.place).toBeNull();
    await sleep(opensAt.getTime() - Date.now() + 50);

    const latecomer = await newBuyer();
    expect((await hold(latecomer)).body.error).toBe('NOT_IN_LINE');
    expect((await line(latecomer)).body.place).toBe(7);
    const places = await Promise.all(buyers.map(async (t) => (await line(t)).body.place));
    expect(places.toSorted()).toEqual([1, 2, 3, 4, 5, 6]);

    const last = buyers[places.indexOf(6)] as string;
    expect((await hold(last)).body.error).toBe('NOT_YOUR_TURN');
    await sleep((await line(last)).body.turnAt - Date.now() + 20);
    expect((await hold(last)).status).toBe(201);
  });
});

describe('rate limit', () => {
  it('slows down one buyer and nobody else', async () => {
    const { saleId } = await newSale(c, 5);
    const path = `/api/sales/${saleId}/mine`;
    const token = await newBuyer();
    const answers = await Promise.all(times(60, () => call('GET', path, { token })));
    const refused = answers.filter((answer) => answer.status === 429);
    expect(refused.length).toBeGreaterThanOrEqual(30);
    expect(refused[0]?.body).toMatchObject({ error: 'TOO_MANY_REQUESTS' });
    expect(refused[0]?.body.retryAfterMs).toBeGreaterThan(0);
    expect(Number(refused[0]?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await call('GET', path, { token: await newBuyer() })).status).toBe(200);
  });
});

describe('live feed', () => {
  it('sends the counters, and tells when a newer sale has started', async () => {
    const { saleId, tierId } = await newSale(c, 5);
    expect((await call('GET', '/api/sales/999999/live')).status).toBe(404);

    const { events, close } = await watch(saleId);
    await waitFor(async () => events.counts?.tiers[tierId].available === 5);
    const body = { tierId, quantity: 2 };
    await call('POST', `/api/sales/${saleId}/holds`, { token: await newBuyer(), body });
    await waitFor(async () => events.counts.tiers[tierId].held === 2);
    const newer = await newSale(c, 5);
    await waitFor(async () => events.current === newer.saleId);
    expect(events.backstage).toBeUndefined(); // for the demo only
    close();
  });
});

describe('the demo', () => {
  it('sells every ticket once while a worker dies, Redis is wiped and the bank is down', async () => {
    const demo = (path: string, body: object) =>
      call('POST', `/api/demo/${path}`, { body, port: DEMO_PORT });
    const env = { DEMO_MODE: 'true' };
    const workers = times(2, () => start('src/worker.ts', env));

    const sale = { startsInSeconds: 1, holdSeconds: 8, admitPerSecond: 150 };
    const { saleId } = (await demo('sales', sale)).body;
    expect((await demo('crowd', { count: 1200 })).status).toBe(202);
    const { events, log, close } = await watch(saleId, DEMO_PORT);
    const paid = () => events.audit?.orders.paid ?? 0;

    await waitFor(async () => paid() > 20);
    await demo('failures', { kind: 'kill-worker' });
    await waitFor(async () => workers.some((worker) => worker.signalCode === 'SIGKILL'));
    start('src/worker.ts', env);
    await waitFor(async () => paid() > 60);
    await demo('failures', { kind: 'wipe-redis' });
    await waitFor(async () => events.counts.epoch > 1);
    await demo('failures', { kind: 'bank-outage' });

    await waitFor(async () => {
      const { audit, counts, backstage } = events;
      const open = Object.values<{ held: number; processing: number }>(counts.tiers);
      return (
        backstage.crowd.gone === 1200 &&
        audit.orders.pending === 0 &&
        open.every((tier) => tier.held + tier.processing === 0)
      );
    }, 90_000);
    expect([...log]).toEqual(
      expect.arrayContaining(['redis-wiped', 'counters-rebuilt', 'bank-down', 'bank-up']),
    );
    close();
    const { tiers } = await expectConsistent(c, saleId);
    expect(tiers.reduce((sum, tier) => sum + tier.tickets, 0)).toBeGreaterThan(400);
  }, 120_000);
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
