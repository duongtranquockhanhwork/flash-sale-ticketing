/**
 * Every buyer sends one hold request as fast as the API will take them; whoever
 * gets tickets pays, and every payment request is sent twice.
 *
 *   npm run loadtest -- --buyers 20000 --concurrency 200
 *
 * Needs a running API and worker with DEMO_MODE=true, and the same
 * SESSION_SECRET as the API (it signs the buyer tokens itself).
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Pool } from 'undici';
import { issueToken } from '../src/http/session.ts';
import type { Sale } from '../src/inventory/sales.ts';
import type { Audit } from '../src/orders/audit.ts';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:3000' },
    buyers: { type: 'string', default: '20000' },
    concurrency: { type: 'string', default: '200' },
  },
});
const buyers = Number(values.buyers);
const concurrency = Number(values.concurrency);
const secret = process.env.SESSION_SECRET ?? 'local-demo-only';
const pool = new Pool(values.url, { connections: concurrency });

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; data: T }> {
  const res = await pool.request({
    method,
    path,
    headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.statusCode, data: (await res.body.json()) as T };
}

function percentiles(samples: number[]): string {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (q: number) => (sorted[Math.floor((sorted.length - 1) * q)] ?? 0).toFixed(1);
  return `p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, p99 ${at(0.99)} ms`;
}

async function timed<T>(samples: number[], work: Promise<T>): Promise<T> {
  const start = performance.now();
  const result = await work;
  samples.push(performance.now() - start);
  return result;
}

await request('POST', '/api/demo/sales', { startsInSeconds: 0, holdSeconds: 60 });
const { data: sale } = await request<Sale>('GET', '/api/sales/current');
const tokens = Array.from({ length: buyers }, () => issueToken(secret));

const holdTimes: number[] = [];
const orderTimes: number[] = [];
const statuses: Record<string, number> = {};
const orders: (() => Promise<unknown>)[] = [];

let next = 0;
const started = performance.now();
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < buyers) {
      const i = next++;
      const headers = { authorization: `Bearer ${tokens[i]}` };
      const tier = sale.tiers[i % sale.tiers.length];
      const { status, data } = await timed(
        holdTimes,
        request<{ holdId?: string; error?: string }>(
          'POST',
          `/api/sales/${sale.id}/holds`,
          { tierId: tier?.id, quantity: 1 + (i % 2) },
          headers,
        ),
      );
      const outcome = data.error ?? String(status);
      statuses[outcome] = (statuses[outcome] ?? 0) + 1;
      if (data.holdId) {
        const key = { ...headers, 'idempotency-key': randomUUID() };
        const body = { saleId: sale.id, holdId: data.holdId, paymentToken: 'tok_ok' };
        const pay = () => timed(orderTimes, request('POST', '/api/orders', body, key));
        orders.push(() => Promise.all([pay(), pay()]));
      }
    }
  }),
);
const holdSeconds = (performance.now() - started) / 1000;

const checkoutStarted = performance.now();
await Promise.all(orders.map((order) => order()));
let audit: Audit;
do {
  await sleep(100);
  audit = (await request<Audit>('GET', `/api/sales/${sale.id}/audit`)).data;
} while (audit.orders.pending > 0);
const checkoutSeconds = (performance.now() - checkoutStarted) / 1000;

const total = (field: 'capacity' | 'tickets') => audit.tiers.reduce((n, t) => n + t[field], 0);
console.log(
  `Holds     ${buyers} requests, ${concurrency} connections, ${holdSeconds.toFixed(1)} s`,
);
console.log(`          ${Math.round(buyers / holdSeconds)} requests/s, ${percentiles(holdTimes)}`);
console.log(`          ${JSON.stringify(statuses)}`);
console.log(`Orders    ${orderTimes.length} requests sent at once, ${percentiles(orderTimes)}`);
console.log(`          all paid and ticketed after ${checkoutSeconds.toFixed(1)} s`);
console.log(
  `Audit     ${total('tickets')} of ${total('capacity')} tickets issued, ` +
    `${audit.orders.paid} orders paid, ${audit.approvedCharges} charges`,
);
console.log(`          ${audit.violations.length ? audit.violations.join('; ') : 'no violations'}`);
await pool.close();
if (audit.violations.length > 0) process.exitCode = 1;
