ALTER TABLE sales
  -- Printed on the ticket.
  ADD COLUMN venue            text,
  ADD COLUMN event_at         timestamptz,
  -- Buyers let in per second. NULL means there is no waiting room.
  ADD COLUMN admit_per_second integer CHECK (admit_per_second > 0),
  -- Goes up each time the Redis counters are built. PostgreSQL only accepts an
  -- order for a hold made under the current epoch, see loadSale() in sales.ts.
  ADD COLUMN epoch            integer NOT NULL DEFAULT 0;
