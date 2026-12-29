import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { issueToken } from '../http/session.ts';
import type { Sale } from '../inventory/sales.ts';

const CONCURRENCY = 100;

/** Simulated buyers for the demo page. They use the same HTTP API as a browser. */
export async function runBots(options: {
  baseUrl: string;
  secret: string;
  sale: Sale;
  count: number;
}): Promise<void> {
  let remaining = options.count;
  const checkouts: Promise<void>[] = [];

  const lane = async () => {
    while (remaining-- > 0) {
      const checkout = await grabTickets(options).catch(() => null);
      // Buyers think before they pay, without keeping the next bot waiting.
      if (checkout) checkouts.push(checkout().catch(() => undefined));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  await Promise.all(checkouts);
}

async function grabTickets({ baseUrl, secret, sale }: Parameters<typeof runBots>[0]) {
  const headers = {
    authorization: `Bearer ${issueToken(secret)}`,
    'content-type': 'application/json',
  };
  const tier = sale.tiers[Math.floor(Math.random() * sale.tiers.length)];
  const res = await fetch(`${baseUrl}/api/sales/${sale.id}/holds`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tierId: tier?.id, quantity: 1 + Math.floor(Math.random() * 3) }),
  });
  const { holdId } = (await res.json()) as { holdId?: string };
  if (!holdId) return null;

  return async () => {
    const mood = Math.random();
    if (mood < 0.15) return; // walks away, the hold expires
    await sleep(500 + Math.random() * 5_000);
    const pay = () =>
      fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ saleId: sale.id, holdId, paymentToken }),
      }).then((r) => r.arrayBuffer());
    const key = randomUUID();
    const paymentToken = mood < 0.25 ? 'tok_decline' : mood < 0.35 ? 'tok_timeout' : 'tok_ok';
    // Some people double-click.
    await (mood > 0.85 ? Promise.all([pay(), pay()]) : pay());
  };
}
