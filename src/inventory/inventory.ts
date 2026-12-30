import type { Redis } from 'ioredis';
import { LuaScript } from '../redis.ts';

const scripts = {
  line: new LuaScript('line'),
  hold: new LuaScript('hold'),
  claim: new LuaScript('claim'),
  settle: new LuaScript('settle'),
  expire: new LuaScript('expire'),
  load: new LuaScript('load'),
};

export type LineResult =
  { code: 'OK'; place: number | null; turnAt: number } | { code: 'NOT_LOADED' | 'NO_LINE' };

export type HoldResult =
  | { code: 'OK'; holdId: string; expiresAt: number }
  | { code: 'HOLD_EXISTS'; holdId: string; expiresAt: number }
  | {
      code:
        | 'NOT_LOADED'
        | 'NOT_OPEN'
        | 'NOT_IN_LINE'
        | 'NOT_YOUR_TURN'
        | 'LIMIT_EXCEEDED'
        | 'UNKNOWN_TIER'
        | 'SOLD_OUT';
    };

export type ClaimResult =
  | { code: 'OK'; tierId: number; quantity: number; epoch: number }
  | { code: 'NOT_FOUND' | 'EXPIRED' };

/** A hold the buyer can still pay for. */
export interface OpenHold {
  holdId: string;
  tierId: number;
  quantity: number;
  expiresAt: number;
}

export type Outcome = 'sold' | 'released' | 'dropped';

export interface StoredHold {
  holdId: string;
  userId: string;
  tierId: number;
  quantity: number;
}

export interface SaleState {
  epoch: number;
  opensAt: number;
  holdMs: number;
  maxPerUser: number;
  /** 0 means there is no waiting room. */
  admitPerSecond: number;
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
  /** Changes when the counters were rebuilt, and open holds and the line with them. */
  epoch: number;
  tiers: Record<number, TierCounts>;
  /** Everybody who ever joined, and when the first of them gets in. */
  line: { joined: number; from: number };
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

  /**
   * Joins the waiting room, or looks up the place of somebody who already has one.
   * Places are drawn when the sale opens; until then `place` is null.
   */
  async joinLine(saleId: number, userId: string): Promise<LineResult> {
    const [code, place, turnAt] = (await scripts.line.run(this.#redis, keys(saleId), [
      userId,
      Math.random(),
    ])) as [LineResult['code'], number, number];
    return code === 'OK' ? { code, place: place || null, turnAt } : { code };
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

  /** Lets a reloaded page pick up where the buyer left off. */
  async openHold(saleId: number, userId: string): Promise<OpenHold | null> {
    const holdId = await this.#redis.hget(key(saleId, 'userhold'), userId);
    const raw = holdId && (await this.#redis.hget(key(saleId, 'holds'), holdId));
    if (!raw) return null;
    const { tierId, quantity, expiresAt } = JSON.parse(raw);
    return { holdId, tierId: Number(tierId), quantity, expiresAt };
  }

  async claim(saleId: number, holdId: string, userId: string): Promise<ClaimResult> {
    const [code, tierId, quantity, epoch] = (await scripts.claim.run(this.#redis, keys(saleId), [
      holdId,
      userId,
    ])) as [ClaimResult['code'], string, number, number];
    return code === 'OK' ? { code, tierId: Number(tierId), quantity, epoch } : { code };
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

  /**
   * False if the counters are missing, and also if Redis restarted or failed over
   * since they were built: it may have come back without its last writes.
   */
  async isLoaded(saleId: number): Promise<boolean> {
    const [builtOn, server] = await Promise.all([
      this.#redis.hget(key(saleId, 'meta'), 'runId'),
      this.#redis.info('server'),
    ]);
    return builtOn !== null && server.includes(`run_id:${builtOn}`);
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
      .hmget(key(saleId, 'meta'), 'epoch', 'lineFrom')
      .zcard(key(saleId, 'line'))
      .exec();
    const stock = (results?.[0]?.[1] ?? {}) as Record<string, string>;
    const stats = (results?.[1]?.[1] ?? {}) as Record<string, string>;
    const [epoch, lineFrom] = (results?.[2]?.[1] ?? []) as (string | null)[];
    const joined = (results?.[3]?.[1] ?? 0) as number;
    if (!epoch) return null;

    const tiers: Snapshot['tiers'] = {};
    for (const [field, value] of Object.entries(stock)) {
      const [tierId, bucket] = field.split(':') as [string, keyof TierCounts];
      tiers[Number(tierId)] ??= { available: 0, held: 0, processing: 0, sold: 0 };
      (tiers[Number(tierId)] as TierCounts)[bucket] = Number(value);
    }
    return {
      epoch: Number(epoch),
      tiers,
      line: { joined, from: Number(lineFrom) },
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
  return [
    'meta',
    'stock',
    'holds',
    'expiring',
    'claimed',
    'userqty',
    'userhold',
    'stats',
    'line',
  ].map((name) => key(saleId, name));
}
