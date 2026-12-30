import { randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from '../errors.ts';
import { issueToken } from '../http/session.ts';
import type { Sale } from '../inventory/sales.ts';

const MAX_BUYERS = 20_000;
const MAX_REQUESTS = 100;

type Answer = { error?: string; holdId?: string; turnAt?: number };

/** Simulated buyers for the demo page. They use the same HTTP API as a browser. */
export class Crowd {
  readonly #baseUrl: string;
  readonly #secret: string;
  readonly #inTurn = queue(MAX_REQUESTS);
  #home = new AbortController();
  #size = 0;
  #gone = 0;

  constructor(baseUrl: string, secret: string) {
    this.#baseUrl = baseUrl;
    this.#secret = secret;
  }

  /** How many came, and how many of them have bought something or given up. */
  get progress() {
    return { size: this.#size, gone: this.#gone };
  }

  send(sale: Sale, count: number): void {
    if (this.#size - this.#gone + count > MAX_BUYERS) {
      throw new AppError(409, 'CROWD_TOO_BIG', `At most ${MAX_BUYERS} buyers at a time`);
    }
    if (this.#size === this.#gone) this.disperse();
    this.#size += count;
    const { signal } = this.#home;
    for (let i = 0; i < count; i++) {
      this.#buyer(sale, signal)
        .catch(() => {}) // sent home, or met an error it did not expect
        .finally(() => {
          if (signal === this.#home.signal) this.#gone++;
        });
    }
  }

  /** Sends everybody home. */
  disperse(): void {
    this.#home.abort();
    this.#home = new AbortController();
    setMaxListeners(0, this.#home.signal);
    this.#size = 0;
    this.#gone = 0;
  }

  async #buyer(sale: Sale, signal: AbortSignal): Promise<void> {
    const authorization = `Bearer ${issueToken(this.#secret)}`;
    const wait = (ms: number) => sleep(Math.max(0, ms), undefined, { signal });
    const post = (path: string, body: object = {}, headers: Record<string, string> = {}) =>
      this.#inTurn(async () => {
        signal.throwIfAborted();
        const res = await fetch(this.#baseUrl + path, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        });
        return (await res.json()) as Answer;
      });
    const untilOpen = () => Date.parse(sale.opensAt) - Date.now();

    const tier = sale.tiers[Math.floor(Math.random() * sale.tiers.length)];
    const quantity = 1 + Math.floor(Math.random() * 3);
    // Most people look once. Some keep refreshing until a ticket comes back.
    let looks = Math.random() < 0.15 ? 15 : 1;
    let queued = !sale.admitPerSecond;

    // A third of them is late.
    if (Math.random() < 0.35) await wait(untilOpen() + Math.random() * 5_000);

    for (let attempt = 0; attempt < 30 && looks > 0; attempt++) {
      if (attempt > 0) await wait(500 + Math.random() * 2_500);
      if (!queued) {
        await post(`/api/sales/${sale.id}/line`);
        await wait(untilOpen());
        const { turnAt = 0 } = await post(`/api/sales/${sale.id}/line`);
        await wait(turnAt - Date.now());
        queued = true;
      }
      await wait(untilOpen());

      const hold = await post(`/api/sales/${sale.id}/holds`, { tierId: tier?.id, quantity });
      if (hold.error === 'SOLD_OUT') looks--;
      if (hold.error === 'NOT_IN_LINE') queued = false; // Redis lost the line
      if (!hold.holdId) continue;

      const mood = Math.random();
      if (mood < 0.15) return; // walks away, the hold expires
      await wait(500 + Math.random() * 5_000);
      const paymentToken = mood < 0.25 ? 'tok_decline' : mood < 0.35 ? 'tok_timeout' : 'tok_ok';
      const order = { saleId: sale.id, holdId: hold.holdId, paymentToken };
      const key = { 'idempotency-key': randomUUID() };
      const pay = () => post('/api/orders', order, key);
      // Some people double-click.
      const [answer] = await Promise.all(mood > 0.85 ? [pay(), pay()] : [pay()]);
      if (!answer.error) return;
    }
  }
}

/** Runs at most `free` jobs at a time and keeps the others waiting in order. */
function queue(free: number) {
  const waiting: (() => void)[] = [];
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}
