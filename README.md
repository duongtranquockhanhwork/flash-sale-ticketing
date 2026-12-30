# Flash-sale ticketing

A box office for the moment when thousands of people want the same few hundred
tickets. It never sells a ticket twice and never charges a card twice, even when
buyers double-click, the bank stops answering, a worker is killed halfway or Redis
loses everything.

TypeScript, Fastify, PostgreSQL, Redis, BullMQ, and a page in plain JavaScript.
Payments are simulated; no real provider is involved.

<!-- Screenshot: run the demo, save one as docs/demo.jpg, then remove this comment's first and last line.
![The box office during a sale: a plan of the venue with 600 lights that go on as tickets are sold, a ticket stub to buy from, and a chart of the sale below](docs/demo.jpg)

_The demo page while 3,000 simulated buyers compete for 600 tickets._
-->

## Try it

With Docker:

```sh
docker compose up --build
```

Then open <http://localhost:3000>. If the port is taken, set `API_PORT`. Without
Docker on your computer: **Code > Codespaces > Create codespace on main** starts the
same thing on GitHub and opens the page.

1. Buy a ticket. Reload in the middle of it, let the time run out, or pay with the
   card that is declined or the bank that times out.
2. Go **Backstage** and press **Start a new sale**, then **Send the crowd**. You wait
   in line with 3,000 simulated buyers who use the same API as you.
3. While they are paying, kill a worker, wipe Redis or close the bank. The chart shows
   the damage, the log shows the repairs, and the totals next to it are counted again
   from the rows in PostgreSQL every second.

The page is in English and Vietnamese and works on a phone.

## How a ticket is sold

```mermaid
sequenceDiagram
    actor Buyer
    participant API
    participant Redis
    participant PG as PostgreSQL
    participant Worker
    participant Bank as Simulated bank

    Buyer->>API: POST /api/sales/1/line
    API->>Redis: line.lua: draw or look up a place
    Redis-->>Buyer: place 353, your turn at 20:00:08
    Buyer->>API: POST /api/sales/1/holds
    API->>Redis: hold.lua: check the turn, take stock in one step
    Redis-->>Buyer: hold, expires in 60 s (or SOLD_OUT)
    Buyer->>API: POST /api/orders + Idempotency-Key
    API->>Redis: claim.lua: stop the expiry clock
    API->>PG: insert order, reserve tickets
    API->>Redis: queue the order
    API-->>Buyer: 202 pending
    Worker->>Bank: charge, keyed by order id
    Worker->>PG: mark paid, issue numbered tickets
    Worker->>Redis: settle.lua: processing becomes sold
```

**Redis is the gate, PostgreSQL is the truth.** Most requests in a flash sale end
in "sold out", and those are answered from Redis without a database query. Only
buyers who got a hold reach PostgreSQL, so its load depends on the number of
tickets rather than the size of the crowd.

Every ticket is in one of four buckets: available, held, processing or sold. Each
move between them is one Lua script, which Redis runs without interleaving.

**The waiting room needs no doorman.** Everybody who arrives before the opening gets a
random place, so being early or quick gains nothing; later arrivals queue behind
them. With a fixed number of people let in per second, a place alone says when its
turn is. Nothing has to run, or can fail, to move the line forward, and `hold.lua`
checks the turn itself, so no request can get around it.

## What can go wrong, and what happens then

| Situation                                      | What happens                                                                       |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- |
| Two buyers want the last ticket                | `hold.lua` checks and decrements atomically; one gets it                           |
| The buyer walks away                           | The hold expires and a worker puts the tickets back                                |
| The buyer reloads the page                     | The server still knows the place in line, the hold and the orders                  |
| The hold would expire during payment           | Checkout claims it first, which takes it off the clock                             |
| Double click, or a retry after a lost response | Same `Idempotency-Key`, same order                                                 |
| The bank charges, but its answer is lost       | The order stays pending and is retried with the same charge key                    |
| The bank is down                               | Payments are retried, then picked up by the reconciler; the tickets stay reserved  |
| A worker is killed mid-job                     | BullMQ hands the job to another worker; every step can be repeated                 |
| The API dies between Redis and PostgreSQL      | The reconciler finds the claimed hold and finishes or releases it                  |
| Redis loses all its data, or restarts          | Counters are rebuilt from PostgreSQL; open holds are lost, orders are not          |
| A checkout is under way during that rebuild    | PostgreSQL refuses it, because its hold is from an older epoch                     |
| Redis offers stock that does not exist         | PostgreSQL refuses the order **before** the card is charged                        |
| Somebody floods the API                        | A token bucket per buyer, and one per address for new buyers: `429`, `Retry-After` |

The last line of defence is a constraint that no application bug can get past:

```sql
CONSTRAINT no_oversell CHECK (issued >= 0 AND issued <= allocated AND allocated <= capacity)
```

There is no transaction across Redis, PostgreSQL and the queue. Three rules replace it:

1. **Order of writes.** Stock is taken in Redis before PostgreSQL and returned in
   PostgreSQL before Redis. A crash in between leaves tickets unavailable for a
   moment, never sold twice.
2. **A reconciler** ([`reconciler.ts`](src/orders/reconciler.ts)) repairs what a
   crash left behind. Before it releases an interrupted checkout it writes a
   tombstone order with the same unique `hold_id`. If the API was only slow, one of
   the two inserts fails, so the tickets cannot go to two people.
3. **An epoch per sale.** Every rebuild of the counters starts a new one, first in
   PostgreSQL. Orders carry the epoch of their hold and are refused if it is not the
   current one. Without this fence, a checkout could slip in after the rebuild has
   counted the orders, and the counters would be wrong for the rest of the sale.

## Tests

```sh
npm ci
npm run infra    # PostgreSQL and Redis in Docker
npm test
```

They run against real PostgreSQL and Redis, with no mocks of either. Some of them:

- 5,000 simultaneous holds for 100 tickets: exactly 100 succeed.
- 50 identical order requests at once: one order, one charge.
- An API that stalls mid-checkout races three reconcilers; both sides win some.
- Redis is wiped again and again during a rush of checkouts, and every counter is
  still right afterwards.
- Redis is made to offer ten times the real stock: PostgreSQL stops at capacity.
- A full sale over HTTP with 2 API processes, 2 workers, 1,500 buyers, declined
  cards, lost bank responses, and a worker killed with `SIGKILL` every few seconds.

`npm run test:e2e` drives the page itself with Playwright: buying, reloading, a lost
answer to a payment, the waiting room, losing Redis with a hold in hand, keyboard only,
a small phone. It uses whatever runs on port 3000, or starts the system from source.

After a sale, [`audit.ts`](src/orders/audit.ts) recounts the individual rows instead of trusting
any counter. The tests, the load test and the demo page all use it.

## Measurements

All on one 4-vCPU cloud VM (Intel Xeon 2.1 GHz, 15 GB RAM) running everything at
once: load generator, one API process, two workers, PostgreSQL and Redis in Docker.
Three runs each; treat them as comparisons, not as capacity planning.

**`npm run loadtest`**: 20,000 buyers, 200 connections, 600 tickets, every payment sent twice.

|                                                        | Result                                        |
| ------------------------------------------------------ | --------------------------------------------- |
| Hold requests                                          | 8,300 to 13,100 per second                    |
| Hold latency                                           | p50 14 to 17 ms, p99 40 to 97 ms              |
| Checkout, about 800 order requests at the same instant | p50 489 to 896 ms, p99 840 to 1,400 ms        |
| Tickets issued                                         | 600 of 600 in every run, one charge per order |

**`npm run bench`**: is Redis worth it? 20,000 attempts at 500 tickets, 200 at a
time, without HTTP. PostgreSQL gets 20 connections.

| Strategy                          | Oversold | Attempts per second |
| --------------------------------- | -------- | ------------------- |
| Read the stock, then write it     | **19**   | 9,900 to 10,400     |
| One atomic `UPDATE` in PostgreSQL | 0        | 10,400 to 10,800    |
| Lua script in Redis               | 0        | 38,400 to 39,100    |

The Redis script also enforces the opening time and the limit per buyer, which the
other two skip.

## Trade-offs

- **PostgreSQL alone would be correct too**, and simpler. For a few thousand
  requests per second I would start there. Redis pays for itself when the crowd is
  much larger than the stock, and it costs the reconciler and the rebuild logic.
- **Tickets of a tier are interchangeable.** Choosing an exact seat would need one
  record per seat instead of a counter.
- **When in doubt, undersell.** An interrupted checkout keeps its tickets off sale
  for about ten seconds instead of risking a double sale.
- **Holds live only in Redis.** Losing them makes some buyers pick again, which is
  a fair price for keeping the busiest step off the database.
- **The live numbers are snapshots.** Redis is read five times per second per sale,
  however many browsers are watching, and only changes are sent.
- **Losing Redis also loses the line.** Buyers join again and wait again. Saving every
  place in PostgreSQL would bring back the load the waiting room is there to avoid.

Not included: sign-in (buyers are anonymous, signed tokens), stronger protection
against bots than limits per buyer and address, choosing an exact seat, refunds. A
real sale needs most of them.

## API

| Method   | Path                           |                                                             |
| -------- | ------------------------------ | ----------------------------------------------------------- |
| `POST`   | `/api/session`                 | Get a buyer token, sent as `Authorization: Bearer`          |
| `GET`    | `/api/sales/current`           | The latest sale and its tiers                               |
| `GET`    | `/api/sales/:id/live`          | Live counters (server-sent events)                          |
| `GET`    | `/api/sales/:id/mine`          | The open hold and the orders of this buyer                  |
| `POST`   | `/api/sales/:id/line`          | Join the waiting room, or look up the place and the turn    |
| `POST`   | `/api/sales/:id/holds`         | `{ tierId, quantity }`                                      |
| `DELETE` | `/api/sales/:id/holds/:holdId` | Give the tickets back                                       |
| `POST`   | `/api/orders`                  | `{ saleId, holdId, paymentToken }`, needs `Idempotency-Key` |
| `GET`    | `/api/orders/:id`              | Status and ticket numbers                                   |

Errors have a stable code: `{ "error": "SOLD_OUT", "message": "…" }`. Payment tokens:
`tok_ok`, `tok_decline`, `tok_timeout`.

With `DEMO_MODE=true` there are also `GET /api/sales/:id/audit`, the recount, and
`/api/demo`, which starts sales, sends simulated buyers and breaks things. Anybody may
use them, so they are off by default in production. All settings are in
[`config.ts`](src/config.ts).

## Code map

```
lua/                  the seven atomic operations in Redis
migrations/           schema and constraints
src/inventory/        Redis gate, waiting room, rebuilding from PostgreSQL
src/orders/           placing, paying, reconciling, auditing
src/http/             routes, buyer tokens, rate limits, live feed
src/demo/             simulated buyers, failures on demand
src/api.ts            web process
src/worker.ts         order worker, hold sweeper, reconciler
public/               the page: app.js is the buyer, backstage.js the demo
test/, e2e/           concurrency, crash, full-system and browser tests
scripts/              load test, strategy benchmark, running from source
```

For development: `npm ci`, `npm run infra`, then `npm run demo` starts an API and two
workers from source.

## License

MIT
