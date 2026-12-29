CREATE TABLE sales (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text        NOT NULL,
  opens_at     timestamptz NOT NULL,
  hold_seconds integer     NOT NULL CHECK (hold_seconds > 0),
  max_per_user integer     NOT NULL CHECK (max_per_user > 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tiers (
  id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sale_id   integer NOT NULL REFERENCES sales (id),
  name      text    NOT NULL,
  price_vnd integer NOT NULL CHECK (price_vnd >= 0),
  capacity  integer NOT NULL CHECK (capacity > 0),
  -- Tickets promised to pending and paid orders.
  allocated integer NOT NULL DEFAULT 0,
  -- Tickets actually issued; doubles as the serial number generator.
  issued    integer NOT NULL DEFAULT 0,
  -- The last line of defence: whatever the application does, PostgreSQL refuses
  -- to promise more tickets than exist.
  CONSTRAINT no_oversell CHECK (issued >= 0 AND issued <= allocated AND allocated <= capacity)
);
CREATE INDEX tiers_sale_id ON tiers (sale_id);

CREATE TABLE orders (
  id              uuid        PRIMARY KEY,
  sale_id         integer     NOT NULL REFERENCES sales (id),
  tier_id         integer     NOT NULL REFERENCES tiers (id),
  user_id         uuid        NOT NULL,
  -- One hold can become at most one order.
  hold_id         uuid        NOT NULL UNIQUE,
  idempotency_key text        NOT NULL,
  payment_token   text        NOT NULL,
  quantity        integer     NOT NULL CHECK (quantity > 0),
  amount_vnd      integer     NOT NULL,
  -- 'abandoned' is a tombstone written by the reconciler, see reconciler.ts.
  status          text        NOT NULL CHECK (status IN ('pending', 'paid', 'failed', 'abandoned')),
  failure_reason  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  settled_at      timestamptz,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX orders_pending ON orders (created_at) WHERE status = 'pending';
CREATE INDEX orders_sale_id ON orders (sale_id);

CREATE TABLE tickets (
  id       uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid    NOT NULL REFERENCES orders (id),
  tier_id  integer NOT NULL REFERENCES tiers (id),
  serial   integer NOT NULL CHECK (serial > 0),
  UNIQUE (tier_id, serial)
);
CREATE INDEX tickets_order_id ON tickets (order_id);

-- Stands in for the payment provider's own database. Application code only talks
-- to it through the PaymentGateway interface.
CREATE TABLE fake_gateway_charges (
  idempotency_key text        PRIMARY KEY,
  amount_vnd      integer     NOT NULL,
  approved        boolean     NOT NULL,
  requests        integer     NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now()
);
