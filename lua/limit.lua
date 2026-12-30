-- Token bucket. A full bucket allows a burst, then requests trickle through at
-- the refill rate. Kept in Redis, so the limit holds across all API instances.
--
-- KEYS: bucket
-- ARGV: burst (bucket size), refill per second
-- Returns: 0 if the request may pass, otherwise milliseconds until the next token
local burst, refill = tonumber(ARGV[1]), tonumber(ARGV[2])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + tonumber(time[2]) / 1000

local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens, at = tonumber(bucket[1] or burst), tonumber(bucket[2] or now)
tokens = math.min(burst, tokens + (now - at) / 1000 * refill)
if tokens < 1 then return math.ceil((1 - tokens) / refill * 1000) end

redis.call('HSET', KEYS[1], 'tokens', tokens - 1, 'at', now)
-- An untouched bucket is full again by then, which is the same as no bucket.
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / refill * 1000))
return 0
