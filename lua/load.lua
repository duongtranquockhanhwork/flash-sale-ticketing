-- Build a sale's counters from PostgreSQL state. Runs when a sale is created and
-- again if Redis lost data. If several workers do it at once, the newest epoch
-- wins, because PostgreSQL refuses orders from any older one.
--
-- KEYS: meta, stock, holds, expiring, claimed, userqty, userhold, stats, line
-- ARGV: JSON { epoch, opensAt, holdMs, maxPerUser, admitPerSecond, tiers[], owned[], pending[] }
-- Returns: 1 if loaded, 0 if a newer epoch was already there
local meta, stock, holds, claimed, userqty = KEYS[1], KEYS[2], KEYS[3], KEYS[5], KEYS[6]
local sale = cjson.decode(ARGV[1])
if tonumber(redis.call('HGET', meta, 'epoch') or '-1') >= sale.epoch then return 0 end

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

-- A partial loss (for example an evicted key) must not leave stale leftovers.
redis.call('DEL', unpack(KEYS))

for _, tier in ipairs(sale.tiers) do
  redis.call('HSET', stock,
    tier.id .. ':available', tier.available, tier.id .. ':held', 0,
    tier.id .. ':processing', tier.processing, tier.id .. ':sold', tier.sold)
end
for _, row in ipairs(sale.owned) do
  redis.call('HSET', userqty, row.userId, row.quantity)
end
-- Orders still being paid need their claimed hold back, so that a declined card
-- can return the tickets to sale.
for _, order in ipairs(sale.pending) do
  redis.call('HSET', holds, order.holdId, cjson.encode({
    userId = order.userId, tierId = order.tierId, quantity = order.quantity,
    expiresAt = now, state = 'claimed'
  }))
  redis.call('ZADD', claimed, now, order.holdId)
end
redis.call('HSET', meta,
  'epoch', sale.epoch, 'opensAt', sale.opensAt, 'holdMs', sale.holdMs,
  'maxPerUser', sale.maxPerUser, 'admitPerSecond', sale.admitPerSecond,
  -- When the first in line gets in. A lost line starts again from now.
  'lineFrom', math.max(sale.opensAt, now),
  -- Changes when Redis restarts or fails over, see Inventory.isLoaded().
  'runId', string.match(redis.call('INFO', 'server'), 'run_id:(%w+)'))
return 1
