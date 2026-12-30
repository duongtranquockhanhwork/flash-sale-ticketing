import type { ServerResponse } from 'node:http';
import { every } from '../every.ts';

const HEARTBEAT_MS = 15_000;

export interface Source {
  /** Name of the server-sent event. */
  event: string;
  everyMs: number;
  /** The current state, or null if there is none yet. */
  read: (saleId: number) => Promise<unknown>;
}

interface Room {
  /** The newest message of every source. */
  latest: Map<string, string>;
  /** Every browser, with the messages it already has. */
  watchers: Map<ServerResponse, Map<string, string>>;
}

/**
 * Server-sent events about a sale. Every source is read once per sale and round,
 * no matter how many browsers are watching, and only changes are sent.
 */
export class LiveFeed {
  readonly #sources: Source[];
  readonly #rooms = new Map<number, Room>();
  readonly #stops: (() => Promise<void>)[];

  constructor(sources: Source[]) {
    this.#sources = sources;
    this.#stops = sources.map((source) =>
      every(source.everyMs, `live ${source.event}`, async () => {
        for (const saleId of this.#rooms.keys()) await this.#publish(source, saleId);
      }),
    );
    // Keeps proxies from closing a quiet connection, and finds the ones that are gone.
    this.#stops.push(
      every(HEARTBEAT_MS, 'live heartbeat', async () => {
        for (const room of this.#rooms.values()) {
          for (const res of room.watchers.keys()) res.write(':\n\n');
        }
      }),
    );
  }

  watch(saleId: number, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');

    let room = this.#rooms.get(saleId);
    if (!room) {
      room = { latest: new Map(), watchers: new Map() };
      this.#rooms.set(saleId, room);
      for (const source of this.#sources) this.#publish(source, saleId).catch(() => {});
    }
    const { watchers } = room;
    watchers.set(res, new Map());
    deliver(room, res);
    res.on('error', () => res.destroy());
    res.on('close', () => {
      watchers.delete(res);
      if (watchers.size === 0) this.#rooms.delete(saleId);
    });
  }

  close(): void {
    for (const stop of this.#stops) void stop();
    for (const room of this.#rooms.values()) for (const res of room.watchers.keys()) res.end();
  }

  async #publish(source: Source, saleId: number): Promise<void> {
    const state = await source.read(saleId);
    const room = this.#rooms.get(saleId);
    if (!room || state === null) return;
    room.latest.set(source.event, `event: ${source.event}\ndata: ${JSON.stringify(state)}\n\n`);
    for (const res of room.watchers.keys()) deliver(room, res);
  }
}

/** Sends what this browser has not seen yet. */
function deliver(room: Room, res: ServerResponse): void {
  const seen = room.watchers.get(res);
  for (const [event, message] of room.latest) {
    // A slow client skips frames instead of growing a buffer, and catches up later.
    if (res.writableNeedDrain || seen?.get(event) === message) continue;
    res.write(message);
    seen?.set(event, message);
  }
}
