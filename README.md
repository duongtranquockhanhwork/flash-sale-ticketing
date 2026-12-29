# Flash-sale ticketing

A ticketing backend for the moment when thousands of people want the same few
hundred tickets. It never sells a ticket twice and never charges a card twice,
even when buyers double-click, payments time out or a worker is killed halfway.

TypeScript, Fastify, PostgreSQL, Redis, BullMQ. Payments are simulated; no real
provider is involved.

<!-- Screenshot: run the demo, save one as docs/demo.jpg, then remove this comment's first and last line.
![Demo page during a sale: a grid of tickets per tier, coloured by state, next to a checkout with a countdown and totals recounted from the database](docs/demo.jpg)

_The demo page while 3,000 simulated buyers compete for 600 tickets._
-->

## Try it

With Docker:

```sh
docker compose up --build
```

Open <http://localhost:3000>, press **Start a new sale**, then **Send the crowd**.
Hold some tickets yourself and try the declined card and the bank timeout.
If port 3000 is taken, set `API_PORT`.

## How a ticket is sold

```mermaid
sequenceDiagram
    actor Buyer
    participant API
    participant Redis
    participant PG as PostgreSQL
    participant Worker
    participant Bank as Simulated bank

    Buyer->>API: POST /api/sales/1/holds
    API->>Redis: hold.lua: check and take stock in one step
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

## What can go wrong, and what happens then

| Situation                                      | What happens                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------- |
| Two buyers want the last ticket                | `hold.lua` checks and decrements atomically; one gets it                  |
| The buyer walks away                           | The hold expires and a worker puts the tickets back                       |
| The hold would expire during payment           | Checkout claims it first, which takes it off the clock                    |
| Double click, or a retry after a lost response | Same `Idempotency-Key`, same order                                        |
| The bank charges, but its answer is lost       | The order stays pending and is retried with the same charge key           |
| A worker is killed mid-job                     | BullMQ hands the job to another worker; every step can be repeated        |
| The API dies between Redis and PostgreSQL      | The reconciler finds the claimed hold and finishes or releases it         |
| Redis loses all its data                       | Counters are rebuilt from PostgreSQL; open holds are lost, orders are not |
| Redis offers stock that does not exist         | PostgreSQL refuses the order **before** the card is charged               |

The last line of defence is a constraint that no application bug can get past:

```sql
CONSTRAINT no_oversell CHECK (issued >= 0 AND issued <= allocated AND allocated <= capacity)
```

There is no transaction across Redis, PostgreSQL and the queue. Two rules replace it:

1. **Order of writes.** Stock is taken in Redis before PostgreSQL and returned in
   PostgreSQL before Redis. A crash in between leaves tickets unavailable for a
   moment, never sold twice.
2. **A reconciler** ([`reconciler.ts`](src/orders/reconciler.ts)) repairs what a
   crash left behind. Before it releases an interrupted checkout it writes a
   tombstone order with the same unique `hold_id`. If the API was only slow, one of
   the two inserts fails, so the tickets cannot go to two people.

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
- Redis is made to offer ten times the real stock: PostgreSQL stops at capacity.
- A full sale over HTTP with 2 API processes, 2 workers, 1,500 buyers, declined
  cards, lost bank responses, and a worker killed with `SIGKILL` every few seconds.

After a sale, [`audit.ts`](src/orders/audit.ts) recounts the individual rows instead of trusting
any counter. The tests, the load test and the demo page all use it.

## Measurements

All on one 4-vCPU cloud VM (Intel Xeon 2.1 GHz, 15 GB RAM) running everything at
once: load generator, one API process, two workers, PostgreSQL and Redis in Docker.
Three runs each; treat them as comparisons, not as capacity planning.

**`npm run loadtest`**: 20,000 buyers, 200 connections, 600 tickets, every payment sent twice.

|                                                        | Result                                        |
| ------------------------------------------------------ | --------------------------------------------- |
| Hold requests                                          | 8,000 to 10,400 per second                    |
| Hold latency                                           | p50 19 to 21 ms, p99 33 to 48 ms              |
| Checkout, about 800 order requests at the same instant | p50 353 to 541 ms, p99 668 to 981 ms          |
| Tickets issued                                         | 600 of 600 in every run, one charge per order |

**`npm run bench`**: is Redis worth it? 20,000 attempts at 500 tickets, 200 at a
time, without HTTP. PostgreSQL gets 20 connections.

| Strategy                          | Oversold     | Attempts per second |
| --------------------------------- | ------------ | ------------------- |
| Read the stock, then write it     | **18 to 19** | 10,300 to 10,900    |
| One atomic `UPDATE` in PostgreSQL | 0            | 11,200 to 12,100    |
| Lua script in Redis               | 0            | 40,600 to 43,000    |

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
- **The demo polls and streams snapshots.** Redis is read five times per second per
  sale, however many browsers are watching.

Not included: sign-in (buyers are anonymous, signed tokens), rate limiting and bot
protection, a waiting room, refunds. A real sale needs all of them.

## API

| Method   | Path                           |                                                             |
| -------- | ------------------------------ | ----------------------------------------------------------- |
| `POST`   | `/api/session`                 | Get a buyer token, sent as `Authorization: Bearer`          |
| `GET`    | `/api/sales/current`           | The latest sale and its tiers                               |
| `GET`    | `/api/sales/:id/live`          | Live counters (server-sent events)                          |
| `GET`    | `/api/sales/:id/audit`         | Recount from PostgreSQL                                     |
| `POST`   | `/api/sales/:id/holds`         | `{ tierId, quantity }`                                      |
| `DELETE` | `/api/sales/:id/holds/:holdId` | Give the tickets back                                       |
| `POST`   | `/api/orders`                  | `{ saleId, holdId, paymentToken }`, needs `Idempotency-Key` |
| `GET`    | `/api/orders/:id`              | Status and ticket numbers                                   |

Payment tokens: `tok_ok`, `tok_decline`, `tok_timeout`. The endpoints under
`/api/demo` start sales and simulated buyers and exist only if `DEMO_MODE=true`.

## Code map

```
lua/                  the five atomic inventory operations
migrations/           schema and constraints
src/inventory/        Redis gate, sales, rebuilding from PostgreSQL
src/orders/           placing, paying, reconciling, auditing
src/http/             routes, buyer tokens, live feed
src/api.ts            web process
src/worker.ts         order worker, hold sweeper, reconciler
test/                 concurrency, crash and full-system tests
scripts/              load test and strategy benchmark
```

For development: `npm run infra`, then `npm run dev:api` and `npm run dev:worker`.

## License

MIT
