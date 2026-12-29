import type { ServerResponse } from 'node:http';
import type { Inventory } from '../inventory/inventory.ts';

const TICK_MS = 200;

/**
 * Server-sent events with the live counters. Redis is read once per sale and
 * tick, no matter how many browsers are watching or how fast tickets move.
 */
export class LiveFeed {
  readonly #inventory: Inventory;
  readonly #watchers = new Map<number, Set<ServerResponse>>();
  readonly #last = new Map<number, string>();
  readonly #timer: NodeJS.Timeout;
  #busy = false;

  constructor(inventory: Inventory) {
    this.#inventory = inventory;
    this.#timer = setInterval(() => void this.#tick(), TICK_MS);
  }

  watch(saleId: number, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(this.#last.get(saleId) ?? ': connected\n\n');
    const watchers = this.#watchers.get(saleId) ?? new Set();
    this.#watchers.set(saleId, watchers.add(res));
    res.on('close', () => {
      watchers.delete(res);
      if (watchers.size === 0 && this.#watchers.get(saleId) === watchers) {
        this.#watchers.delete(saleId);
        this.#last.delete(saleId);
      }
    });
  }

  close(): void {
    clearInterval(this.#timer);
    for (const watchers of this.#watchers.values()) for (const res of watchers) res.end();
  }

  async #tick(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      for (const [saleId, watchers] of this.#watchers) {
        const snapshot = await this.#inventory.snapshot(saleId);
        if (!snapshot) continue;
        const event = `data: ${JSON.stringify(snapshot)}\n\n`;
        if (event === this.#last.get(saleId)) continue;
        this.#last.set(saleId, event);
        for (const res of watchers) {
          // A slow client skips a frame instead of growing a buffer.
          if (!res.writableNeedDrain) res.write(event);
        }
      }
    } catch (err) {
      console.error('live feed:', err instanceof Error ? err.message : err);
    } finally {
      this.#busy = false;
    }
  }
}
