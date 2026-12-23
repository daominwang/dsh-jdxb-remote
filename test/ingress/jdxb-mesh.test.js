import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadJdxbIngressConfig, describeJdxbIngressConfig, JdxbIngress } from '../../src/ingress/jdxb/index.js'
import { newSecret, makeSpyLog, makeFakeProxy, startIngress, httpRequest, login, parseSetCookie } from './helpers.js'

const PUBLIC = 'http://100.64.1.2:18443'
const isConfigError = (field) => (err) => err && err.code === 'JDXB_INGRESS_CONFIG_INVALID' && String(err.field).startsWith(field)

test('mesh 入口配置：显式 opt-in 接受组网 IPv4 HTTP origin，原生/不可信范围仍拒绝', () => {
  const secret = newSecret()
  const config = loadJdxbIngressConfig({ network: 'jdxb-mesh', publicUrl: PUBLIC + '/', accessSecret: secret, sessionTtlSec: 60 }, {})
  assert.equal(config.publicUrl, PUBLIC)
  assert.equal(config.scheme, 'http')
  assert.equal(config.host, '100.64.1.2:18443')
  assert.equal(config.network, 'jdxb-mesh')
  const summary = describeJdxbIngressConfig(config)
  assert.deepEqual(summary, { mode: 'private', publicUrl: PUBLIC, scheme: 'http', host: '100.64.1.2:18443', sessionTtlSec: 60, secureCookie: false, network: 'jdxb-mesh' })
  assert.equal(JSON.parse(JSON.stringify(config)).network, 'jdxb-mesh')
  assert.ok(!JSON.stringify(config).includes(secret))
  assert.equal(loadJdxbIngressConfig({ publicUrl: 'https://dsh.example.test', accessSecret: secret, network: 'jdxb-mesh' }, {}).network, 'jdxb-mesh')
  const fromEnv = loadJdxbIngressConfig({ publicUrl: 'https://ignored.example', accessSecret: secret }, { JDXB_NETWORK: 'jdxb-mesh', JDXB_PUBLIC_URL: PUBLIC })
  assert.equal(fromEnv.publicUrl, PUBLIC)
  assert.equal(fromEnv.network, 'jdxb-mesh')
  assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret }, {}), isConfigError('publicUrl'))
  for (const bad of ['http://100.63.255.255:18443', 'http://100.128.0.1:18443', 'http://192.168.1.5:18443', 'http://100.64.1.2.evil.example:18443']) {
    assert.throws(() => loadJdxbIngressConfig({ network: 'jdxb-mesh', publicUrl: bad, accessSecret: secret }, {}), isConfigError('publicUrl'), bad)
  }
  for (const bad of ['', 'mesh', 'public', null, 3]) {
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, network: bad }, {}), isConfigError('network'))
  }
  for (const bad of ['mesh', 'public', 3]) {
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret }, { JDXB_NETWORK: bad }), isConfigError('network'))
  }
  assert.equal(loadJdxbIngressConfig({ publicUrl: 'https://dsh.example.test', accessSecret: secret }, { JDXB_NETWORK: '' }).network, undefined)
})

test('mesh 会话：组网 HTTP origin 登录签发非 Secure 的 HttpOnly/SameSite=Strict 会话并交给原规则 private', async (t) => {
  const secret = newSecret()
  const config = loadJdxbIngressConfig({ network: 'jdxb-mesh', publicUrl: PUBLIC, accessSecret: secret, sessionTtlSec: 60 }, {})
  const proxy = makeFakeProxy()
  const log = makeSpyLog()
  const started = await startIngress({ config, proxy, log })
  t.after(started.close)
  const wrong = await login(started.port, 'wrong-secret')
  assert.equal(wrong.status, 401)
  assert.equal(wrong.setCookies.length, 0)
  const ok = await login(started.port, secret)
  assert.equal(ok.status, 303)
  assert.equal(ok.headers.location, '/')
  assert.equal(ok.setCookies.length, 1)
  const cookie = parseSetCookie(ok.setCookies[0])
  assert.equal(cookie.name, 'jdxb_session')
  assert.equal(cookie.attrs.get('httponly'), '')
  assert.equal(cookie.attrs.get('samesite'), 'Strict')
  assert.equal(cookie.attrs.get('path'), '/')
  assert.equal(cookie.attrs.has('secure'), false)
  assert.equal(cookie.attrs.has('domain'), false)
  const response = await httpRequest(started.port, { path: '/', headers: { cookie: cookie.name + '=' + cookie.value, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } })
  assert.equal(response.status, 200)
  assert.equal(proxy.requests.length, 1)
  assert.equal(proxy.requests[0].rule.tier, 'private')
  assert.equal(proxy.requests[0].rule.entry.scheme, 'http')
  assert.equal(proxy.requests[0].rule.entry.aliasHost, '100.64.1.2:18443')
  assert.equal(proxy.requests[0].headersDistinct['x-uumit-public-host'][0], '100.64.1.2:18443')
  assert.equal(proxy.requests[0].headersDistinct['x-uumit-public-proto'][0], 'http')
  assert.ok(log.entries.every((e) => !e.text.includes(secret)))
})
