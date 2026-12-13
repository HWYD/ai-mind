export const admitRateLimitScript = `
local expiry = tonumber(ARGV[1])
local ipLimit = tonumber(ARGV[2])
local sessionLimit = tonumber(ARGV[3])
local token = ARGV[4]
if not expiry or expiry ~= math.floor(expiry) or not ipLimit or ipLimit < 1 or ipLimit ~= math.floor(ipLimit)
    or not sessionLimit or sessionLimit < 1 or sessionLimit ~= math.floor(sessionLimit)
    or not token or string.len(token) ~= 36 then
    return {'invalid'}
end
for _, key in ipairs(KEYS) do
    local kind = redis.call('TYPE', key).ok
    if kind ~= 'none' and kind ~= 'string' then return {'invalid'} end
end
local admission = redis.call('GET', KEYS[3])
if admission then
    if string.match(admission, '^charged:') or string.match(admission, '^rolled_back:') then
        return {'duplicate'}
    end
    return {'invalid'}
end
local time = redis.call('TIME')
if tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000) >= expiry then
    return {'expired'}
end
local function count(key)
    local value = redis.call('GET', key)
    if not value then return 0 end
    if not string.match(value, '^%d+$') then return nil end
    local number = tonumber(value)
    if not number or number > 9007199254740990 then return nil end
    return number
end
local ipCount = count(KEYS[1])
local sessionCount = count(KEYS[2])
if not ipCount or not sessionCount then return {'invalid'} end
if ipCount >= ipLimit then return {'denied', 'ip', tostring(ipCount), tostring(ipLimit)} end
if sessionCount >= sessionLimit then return {'denied', 'session', tostring(sessionCount), tostring(sessionLimit)} end
redis.call('MSET', KEYS[1], tostring(ipCount + 1), KEYS[2], tostring(sessionCount + 1), KEYS[3], 'charged:' .. token)
for _, key in ipairs(KEYS) do redis.call('PEXPIREAT', key, expiry) end
return {'admitted'}
`

export const rollbackRateLimitScript = `
local expiry = tonumber(ARGV[1])
local token = ARGV[2]
if not expiry or not token then return 0 end
local time = redis.call('TIME')
if tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000) >= expiry then return 0 end
for _, key in ipairs(KEYS) do
    if redis.call('TYPE', key).ok ~= 'string' then return 0 end
end
if redis.call('GET', KEYS[3]) ~= 'charged:' .. token then return 0 end
local function count(key)
    local value = redis.call('GET', key)
    if not value or not string.match(value, '^%d+$') then return nil end
    local number = tonumber(value)
    if not number or number < 1 or number > 9007199254740990 then return nil end
    return number
end
local ipCount = count(KEYS[1])
local sessionCount = count(KEYS[2])
if not ipCount or not sessionCount then return 0 end
redis.call('MSET', KEYS[1], tostring(ipCount - 1), KEYS[2], tostring(sessionCount - 1), KEYS[3], 'rolled_back:' .. token)
for _, key in ipairs(KEYS) do redis.call('PEXPIREAT', key, expiry) end
return 1
`
