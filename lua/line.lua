-- Take a place in the waiting room, or look it up again.
--
-- Everybody who comes before the sale opens gets a random place, so neither a
-- fast script nor an early alarm clock helps. Whoever comes later queues up
-- behind them. Nobody has to call people in: a place alone says when its turn is.
--
-- KEYS: meta, stock, holds, expiring, claimed, userqty, userhold, stats, line
-- ARGV: userId, random number in [0, 1), drawn by the caller because Redis
--       seeds Lua's own generator with the same number for every script
-- Returns: { code, place (0 before the opening), turnAtMs }
local meta, line = KEYS[1], KEYS[9]
local userId, lot = ARGV[1], ARGV[2]

local config = redis.call('HMGET', meta, 'opensAt', 'admitPerSecond', 'lineFrom')
if not config[1] then return { 'NOT_LOADED' } end
local opensAt, rate, lineFrom = tonumber(config[1]), tonumber(config[2]), tonumber(config[3])
if rate == 0 then return { 'NO_LINE' } end

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
if not redis.call('ZSCORE', line, userId) then
  -- Early scores are below 1 and nobody ever leaves, so the size of the line is a
  -- score behind everybody in it.
  redis.call('ZADD', line, now < opensAt and lot or redis.call('ZCARD', line), userId)
end

if now < opensAt then return { 'OK', 0, opensAt } end
local ahead = redis.call('ZRANK', line, userId)
return { 'OK', ahead + 1, math.ceil(lineFrom + ahead * 1000 / rate) }
