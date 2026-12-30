-- Checkout started: take the hold off the expiry clock and hand it to an order.
-- Without this step a hold could expire while its payment is in flight, and the
-- same ticket would be sold to somebody else.
--
-- KEYS: meta, stock, holds, expiring, claimed, userqty, userhold, stats, line
-- ARGV: holdId, userId
-- Returns: { code, tierId, quantity, epoch }
local meta, stock, holds, expiring = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local claimed, userhold = KEYS[5], KEYS[7]
local holdId, userId = ARGV[1], ARGV[2]

local raw = redis.call('HGET', holds, holdId)
if not raw then return { 'NOT_FOUND' } end
local hold = cjson.decode(raw)
if hold.userId ~= userId then return { 'NOT_FOUND' } end
local epoch = tonumber(redis.call('HGET', meta, 'epoch'))

-- Already claimed by an earlier attempt of the same user. Let the caller go on:
-- the unique constraints in PostgreSQL decide which attempt owns the order.
if hold.state == 'claimed' then return { 'OK', hold.tierId, hold.quantity, epoch } end

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
if hold.expiresAt <= now then return { 'EXPIRED' } end

hold.state = 'claimed'
redis.call('HSET', holds, holdId, cjson.encode(hold))
redis.call('ZREM', expiring, holdId)
redis.call('ZADD', claimed, now, holdId)
redis.call('HDEL', userhold, userId)
redis.call('HINCRBY', stock, hold.tierId .. ':held', -hold.quantity)
redis.call('HINCRBY', stock, hold.tierId .. ':processing', hold.quantity)
return { 'OK', hold.tierId, hold.quantity, epoch }
