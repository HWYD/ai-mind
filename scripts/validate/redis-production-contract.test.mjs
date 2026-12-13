import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const script = readFileSync(new URL('../../deploy/scripts/redis-production.sh', import.meta.url), 'utf8')
const developmentAcl = readFileSync(new URL('../../deploy/redis/users.dev.acl', import.meta.url), 'utf8')

test('production and development Redis ACLs retain bounded event and quota command permissions', () => {
    const productionAppAcl = script.split('\n').find(line => line.startsWith('user ai-mind-webapp '))
    const developmentAppAcl = developmentAcl.split('\n').find(line => line.startsWith('user app '))
    for (const acl of [productionAppAcl, developmentAppAcl]) {
        assert.ok(acl)
        assert.ok(acl.includes('~runtime-event:v1:*'))
        assert.ok(acl.includes('~rate-limit:v1:*'))
        for (const command of ['eval', 'type', 'get', 'mset', 'time', 'pexpireat', 'xadd', 'xrange', 'unlink']) {
            assert.ok(acl.split(' ').includes(`+${command}`), `missing ${command}`)
        }
        assert.ok(!acl.includes('+@all'))
        assert.ok(!acl.includes('~*'))
        assert.ok(!acl.includes('+config'))
    }
})

test('production verification executes quota Lua and rejects direct and scripted key escapes', () => {
    assert.match(script, /client\.eval\(quotaScript/)
    for (const command of ['TYPE', 'TIME', 'GET', 'MSET', 'PEXPIREAT']) {
        assert.ok(script.includes(`redis.call('${command}'`))
    }
    assert.ok(script.includes("['GET', 'outside:probe']"))
    assert.ok(script.includes("['EVAL', \"return redis.call('GET', KEYS[1])\", '1', 'outside:probe']"))
    assert.ok(script.includes("['CONFIG', 'GET', 'port']"))
    assert.ok(script.includes('await client.unlink(quotaKeys)'))
})
