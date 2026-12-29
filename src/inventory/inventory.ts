import type { Redis } from 'ioredis';
import { LuaScript } from '../redis.ts';

const scripts = {
  hold: new LuaScript('hold'),
  claim: new LuaScript('claim'),
  settle: new LuaScript('settle'),
  expire: new LuaScript('expire'),
  load: new LuaScript('load'),
};

export type HoldResult =
  | { code: 'OK'; holdId: string; expiresAt: number }
  | { code: 'HOLD_EXISTS'; holdId: string; expiresAt: number }
  | { code: 'NOT_LOADED' | 'NOT_OPEN' | 'LIMIT_EXCEEDED' | 'UNKNOWN_TIER' | 'SOLD_OUT' };

export type ClaimResult =
  { code: 'OK'; tierId: number; quantity: number } | { code: 'NOT_FOUND' | 'EXPIRED' };

export type Outcome = 'sold' | 'released' | 'dropped';

export interface StoredHold {
  holdId: string;
  userId: string;
  tierId: number;
  quantity: number;
}

export interface SaleState {
  opensAt: number;
  holdMs: number;
  maxPerUser: number;
  tiers: { id: string; available: number; processing: number; sold: number }[];
  owned: { userId: string; quantity: number }[];
  pending: { holdId: string; userId: string; tierId: string; quantity: number }[];
}

export interface TierCounts {
  available: number;
  held: number;
  processing: number;
  sold: number;
}

export interface Snapshot {
  tiers: Record<number, TierCounts>;
  stats: { held: number; soldOut: number; limited: number; expired: number };
}

const EXPIRE_BATCH = 200;

/**
 * The admission gate. Redis runs each Lua script as one atomic step, so checking
 * the stock and taking it cannot interleave with another buyer.
 *
 * Every ticket is in exactly one bucket: available, held, processing or sold.
 */
export class Inventory {
  readonly #redis: Redis;

  constructor(redis: Redis) {
    this.#redis = redis;
  }

  async hold(
    saleId: number,
    request: { holdId: string; userId: string; tierId: number; quantity: number },
  ): Promise<HoldResult> {
    const args = [request.holdId, request.userId, request.tierId, request.quantity];
    for (;;) {
      const [code, holdId, expiresAt] = (await scripts.hold.run(
        this.#redis,
        keys(saleId),
        args,
      )) as [HoldResult['code'] | 'RETRY', string, number];
      if (code === 'RETRY') {
        // The user's previous hold has lapsed; collect it and try again.
        await this.expire(saleId);
        continue;
      }
      if (code === 'OK' || code === 'HOLD_EXISTS') return { code, holdId, expiresAt };
      return { code };
    }
  }

  async claim(saleId: number, holdId: string, userId: string): Promise<ClaimResult> {
    const [code, tierId, quantity] = (await scripts.claim.run(this.#redis, keys(saleId), [
      holdId,
      userId,
    ])) as [ClaimResult['code'], string, number];
    return code === 'OK' ? { code, tierId: Number(tierId), quantity } : { code };
  }

  /** The buyer gives up a hold that has not reached checkout. */
  async cancel(saleId: number, holdId: string, userId: string): Promise<boolean> {
    const args = [holdId, 'held', 'released', userId];
    return (await scripts.settle.run(this.#redis, keys(saleId), args)) === 1;
  }

  /** Finishes a claimed hold. Returns false if it was already finished. */
  async settle(saleId: number, holdId: string, outcome: Outcome): Promise<boolean> {
    const args = [holdId, 'claimed', outcome];
    return (await scripts.settle.run(this.#redis, keys(saleId), args)) === 1;
  }

  async expire(saleId: number): Promise<number> {
    let total = 0;
    for (;;) {
      const count = (await scripts.expire.run(this.#redis, keys(saleId), [EXPIRE_BATCH])) as number;
      total += count;
      if (count < EXPIRE_BATCH) return total;
    }
  }

  async isLoaded(saleId: number): Promise<boolean> {
    return (await this.#redis.exists(key(saleId, 'meta'))) === 1;
  }

  async load(saleId: number, state: SaleState): Promise<boolean> {
    return (await scripts.load.run(this.#redis, keys(saleId), [JSON.stringify(state)])) === 1;
  }

  /** Claimed holds that have been waiting for an outcome longer than `ageMs`. */
  async staleClaims(saleId: number, ageMs: number, limit = 500): Promise<StoredHold[]> {
    const [seconds, micros] = await this.#redis.time();
    const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
    const ids = await this.#redis.zrangebyscore(
      key(saleId, 'claimed'),
      '-inf',
      now - ageMs,
      'LIMIT',
      0,
      limit,
    );
    if (ids.length === 0) return [];
    const raw = await this.#redis.hmget(key(saleId, 'holds'), ...ids);
    return raw.flatMap((json, i) => {
      if (!json) return [];
      const hold = JSON.parse(json) as { userId: string; tierId: string; quantity: number };
      return [{ ...hold, holdId: ids[i] as string, tierId: Number(hold.tierId) }];
    });
  }

  async snapshot(saleId: number): Promise<Snapshot | null> {
    const results = await this.#redis
      .multi()
      .hgetall(key(saleId, 'stock'))
      .hgetall(key(saleId, 'stats'))
      .exec();
    const stock = (results?.[0]?.[1] ?? {}) as Record<string, string>;
    const stats = (results?.[1]?.[1] ?? {}) as Record<string, string>;
    if (Object.keys(stock).length === 0) return null;

    const tiers: Snapshot['tiers'] = {};
    for (const [field, value] of Object.entries(stock)) {
      const [tierId, bucket] = field.split(':') as [string, keyof TierCounts];
      tiers[Number(tierId)] ??= { available: 0, held: 0, processing: 0, sold: 0 };
      (tiers[Number(tierId)] as TierCounts)[bucket] = Number(value);
    }
    return {
      tiers,
      stats: {
        held: Number(stats.held ?? 0),
        soldOut: Number(stats.soldOut ?? 0),
        limited: Number(stats.limited ?? 0),
        expired: Number(stats.expired ?? 0),
      },
    };
  }
}

/** The {braces} keep all keys of one sale on the same Redis Cluster node. */
function key(saleId: number, name: string): string {
  return `sale:{${saleId}}:${name}`;
}

export function keys(saleId: number): string[] {
  return ['meta', 'stock', 'holds', 'expiring', 'claimed', 'userqty', 'userhold', 'stats'].map(
    (name) => key(saleId, name),
  );
}
