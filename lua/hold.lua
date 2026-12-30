-- Reserve stock for a user for a limited time.
-- This is the only step every buyer hits, so it touches Redis and nothing else.
--
-- KEYS: meta, stock, holds, expiring, claimed, userqty, userhold, stats, line
-- ARGV: holdId, userId, tierId, quantity
-- Returns: { code, holdId, expiresAtMs }
local meta, stock, holds, expiring = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local userqty, userhold, stats, line = KEYS[6], KEYS[7], KEYS[8], KEYS[9]
local holdId, userId, tierId = ARGV[1], ARGV[2], ARGV[3]
local quantity = tonumber(ARGV[4])

local config = redis.call('HMGET', meta, 'opensAt', 'holdMs', 'maxPerUser', 'admitPerSecond', 'lineFrom')
if not config[1] then return { 'NOT_LOADED' } end

-- Redis' own clock: every API instance agrees on when the sale opens.
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
if now < tonumber(config[1]) then return { 'NOT_OPEN' } end

-- Checked here and not in the API, so that no request can get around the line.
local rate = tonumber(config[4])
if rate > 0 then
  local ahead = redis.call('ZRANK', line, userId)
  if not ahead then return { 'NOT_IN_LINE' } end
  if now < tonumber(config[5]) + ahead * 1000 / rate then return { 'NOT_YOUR_TURN' } end
end

-- A user has at most one open hold. Asking again for the same thing returns the
-- same hold, which makes a retry after a lost response harmless.
local existingId = redis.call('HGET', userhold, userId)
if existingId then
  local existing = cjson.decode(redis.call('HGET', holds, existingId))
  if existing.expiresAt > now then
    if existing.tierId == tierId and existing.quantity == quantity then
      return { 'OK', existingId, existing.expiresAt }
    end
    return { 'HOLD_EXISTS', existingId, existing.expiresAt }
  end
  -- Expired, but the sweeper has not collected it yet.
  return { 'RETRY' }
end

local owned = tonumber(redis.call('HGET', userqty, userId) or '0')
if owned + quantity > tonumber(config[3]) then
  redis.call('HINCRBY', stats, 'limited', 1)
  return { 'LIMIT_EXCEEDED' }
end

local available = redis.call('HGET', stock, tierId .. ':available')
if not available then return { 'UNKNOWN_TIER' } end
if tonumber(available) < quantity then
  redis.call('HINCRBY', stats, 'soldOut', 1)
  return { 'SOLD_OUT' }
end

local expiresAt = now + tonumber(config[2])
redis.call('HINCRBY', stock, tierId .. ':available', -quantity)
redis.call('HINCRBY', stock, tierId .. ':held', quantity)
redis.call('HSET', holds, holdId, cjson.encode({
  userId = userId, tierId = tierId, quantity = quantity, expiresAt = expiresAt, state = 'held'
}))
redis.call('ZADD', expiring, expiresAt, holdId)
redis.call('HINCRBY', userqty, userId, quantity)
redis.call('HSET', userhold, userId, holdId)
redis.call('HINCRBY', stats, 'held', 1)
return { 'OK', holdId, expiresAt }
