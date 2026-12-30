-- Finish a hold, exactly once. Deleting the hold record is what makes repeated
-- calls (job retries, the reconciler, two workers) harmless: the second one
-- finds nothing to do.
--
-- KEYS: meta, stock, holds, expiring, claimed, userqty, userhold, stats, line
-- ARGV: holdId, expected state, outcome, [userId that must own the hold]
--   outcome 'sold'     the tickets were issued
--   outcome 'released' put the tickets back on sale
--   outcome 'dropped'  PostgreSQL says this stock never existed; do not return it
-- Returns: 1 if this call settled the hold, 0 otherwise
local stock, holds, expiring, claimed, userqty, userhold =
  KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6], KEYS[7]
local holdId, expected, outcome, owner = ARGV[1], ARGV[2], ARGV[3], ARGV[4]

local raw = redis.call('HGET', holds, holdId)
if not raw then return 0 end
local hold = cjson.decode(raw)
if hold.state ~= expected then return 0 end
if owner and hold.userId ~= owner then return 0 end

redis.call('HDEL', holds, holdId)
if hold.state == 'held' then
  redis.call('ZREM', expiring, holdId)
  redis.call('HDEL', userhold, hold.userId)
  redis.call('HINCRBY', stock, hold.tierId .. ':held', -hold.quantity)
else
  redis.call('ZREM', claimed, holdId)
  redis.call('HINCRBY', stock, hold.tierId .. ':processing', -hold.quantity)
end

if outcome == 'sold' then
  redis.call('HINCRBY', stock, hold.tierId .. ':sold', hold.quantity)
else
  redis.call('HINCRBY', userqty, hold.userId, -hold.quantity)
  if outcome == 'released' then
    redis.call('HINCRBY', stock, hold.tierId .. ':available', hold.quantity)
  end
end
return 1
