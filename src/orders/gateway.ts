import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '../db.ts';

export interface PaymentGateway {
  /**
   * Charges once per idempotency key, however often it is called.
   * Throws when the outcome is unknown, which is not the same as a decline.
   */
  charge(request: {
    idempotencyKey: string;
    amountVnd: number;
    token: string;
  }): Promise<{ approved: boolean }>;
}

export const PAYMENT_TOKENS = ['tok_ok', 'tok_decline', 'tok_timeout'] as const;

/**
 * A payment provider that moves no money. `tok_timeout` reproduces the worst
 * case: the card is charged but the first response never arrives.
 */
export class SimulatedGateway implements PaymentGateway {
  readonly #db: Db;
  readonly #latencyMs: number;

  constructor(db: Db, latencyMs: number) {
    this.#db = db;
    this.#latencyMs = latencyMs;
  }

  async charge(request: { idempotencyKey: string; amountVnd: number; token: string }) {
    await sleep(this.#latencyMs * (0.5 + Math.random()));
    const { rows } = await this.#db.query<{ approved: boolean; requests: number }>(
      `INSERT INTO fake_gateway_charges (idempotency_key, amount_vnd, approved)
       VALUES ($1, $2, $3)
       ON CONFLICT (idempotency_key) DO UPDATE SET requests = fake_gateway_charges.requests + 1
       RETURNING approved, requests`,
      [request.idempotencyKey, request.amountVnd, request.token !== 'tok_decline'],
    );
    const charge = rows[0] as { approved: boolean; requests: number };
    if (request.token === 'tok_timeout' && charge.requests === 1) {
      throw new Error('payment gateway timed out');
    }
    return { approved: charge.approved };
  }
}
