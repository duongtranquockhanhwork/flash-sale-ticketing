-- Put the tickets of abandoned holds back on sale. Safe to run from any number
-- of workers at once: a hold is removed in the same atomic step that returns it.
--
-- KEYS: meta, stock, holds, expiring, claimed, userqty, userhold, stats, line
-- ARGV: max holds to process in this call (keeps the script short)
-- Returns: number of holds expired
local stock, holds, expiring, userqty, userhold, stats =
  KEYS[2], KEYS[3], KEYS[4], KEYS[6], KEYS[7], KEYS[8]

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local due = redis.call('ZRANGE', expiring, '-inf', now, 'BYSCORE', 'LIMIT', 0, tonumber(ARGV[1]))

for _, holdId in ipairs(due) do
  local hold = cjson.decode(redis.call('HGET', holds, holdId))
  redis.call('HDEL', holds, holdId)
  redis.call('ZREM', expiring, holdId)
  redis.call('HDEL', userhold, hold.userId)
  redis.call('HINCRBY', userqty, hold.userId, -hold.quantity)
  redis.call('HINCRBY', stock, hold.tierId .. ':held', -hold.quantity)
  redis.call('HINCRBY', stock, hold.tierId .. ':available', hold.quantity)
end
if #due > 0 then redis.call('HINCRBY', stats, 'expired', #due) end
return #due
