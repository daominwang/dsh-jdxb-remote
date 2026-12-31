import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  httpRequest,
  makeSpyLog,
  makeFakeProxy,
  startIngress,
  newSecret,
  login,
  loginBody,
  parseSetCookie,
  FORM_HEADERS,
} from './helpers.js'
import { JdxbIngress, loadJdxbIngressConfig, SESSION_COOKIE_NAME } from '../../src/ingress/jdxb/index.js'

const PUBLIC = 'https://dsh.example.test'
const HOST = 'dsh.example.test'

async function startFake(t, { publicUrl = PUBLIC, ttl = 3600, secret = newSecret(), proxy = makeFakeProxy(), log = makeSpyLog(), now } = {}) {
  const config = loadJdxbIngressConfig({ publicUrl, accessSecret: secret, sessionTtlSec: ttl }, {})
  const harness = await startIngress({ config, proxy, log, now })
  t.after(() => harness.close())
  return { ...harness, config, proxy, log, secret }
}

test('未认证：只可访问 /__jdxb 最小端点，其他请求一律拒绝且不调用 proxy', async (t) => {
  const h = await startFake(t)
  const forged = {
    'x-uumit-caller-type': 'owner',
    'x-uumit-caller-id': 'aaaaaaaa-0000-4000-8000-00000000000a',
    'x-uumit-public-host': HOST,
    'x-uumit-public-proto': 'https',
    'x-forwarded-for': '6.6.6.6',
  }

  const nav = await httpRequest(h.port, { path: '/', headers: { accept: 'text/html', ...forged } })
  assert.equal(nav.status, 303)
  assert.equal(nav.headers.location, '/__jdxb/login')
  assert.equal(nav.headers['cache-control'], 'no-store')
  assert.equal(nav.headers['set-cookie'], undefined)
  assert.equal(h.proxy.requests.length, 0)

  const headNav = await httpRequest(h.port, { method: 'HEAD', path: '/', headers: { accept: 'text/html' } })
  assert.equal(headNav.status, 303)
  assert.equal(headNav.body, '')

  const api = await httpRequest(h.port, { path: '/api/session/list', headers: { accept: 'application/json', ...forged } })
  assert.equal(api.status, 401)
  assert.equal(api.headers['cache-control'], 'no-store')
  assert.equal(api.headers['set-cookie'], undefined)
  assert.equal(JSON.parse(api.body).code, 'JDXB_AUTH_REQUIRED')

  const noAccept = await httpRequest(h.port, { path: '/' })
  assert.equal(noAccept.status, 401)

  const postHtml = await httpRequest(h.port, { method: 'POST', path: '/api/x', headers: { accept: 'text/html', 'content-type': 'application/json', ...forged }, body: '{}' })
  assert.equal(postHtml.status, 401)
  assert.equal(h.proxy.requests.length, 0, 'no unauthenticated request may reach the proxy')

  const page = await httpRequest(h.port, { path: '/__jdxb/login', headers: { accept: 'text/html' } })
  assert.equal(page.status, 200)
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal(page.headers['x-content-type-options'], 'nosniff')
  assert.equal(page.headers['set-cookie'], undefined)
  const csp = page.headers['content-security-policy']
  for (const directive of ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) {
    assert.ok(csp.includes(directive), `CSP missing ${directive}: ${csp}`)
  }
  assert.ok(!/<script/i.test(page.body))
  assert.ok(!/src=/i.test(page.body) && !/href=/i.test(page.body))
  assert.ok(!/https?:\/\//i.test(page.body))
  assert.ok(page.body.includes('<form method="post" action="/__jdxb/session">'))
  assert.equal((page.body.match(/<input\b/gi) || []).length, 1)
  assert.equal((page.body.match(/<button\b/gi) || []).length, 1)
  assert.match(page.body, /<input[^>]*type="password"/)
  assert.match(page.body, /<input[^>]*name="access_secret"/)
  assert.match(page.body, /<button[^>]*type="submit"/)

  const wrongMethodLogin = await httpRequest(h.port, { method: 'POST', path: '/__jdxb/login', headers: FORM_HEADERS, body: loginBody(h.secret) })
  assert.equal(wrongMethodLogin.status, 405)
  assert.equal(wrongMethodLogin.headers.allow, 'GET')
  assert.equal(wrongMethodLogin.headers['cache-control'], 'no-store')
  assert.equal(wrongMethodLogin.headers['set-cookie'], undefined)

  const wrongMethodSession = await httpRequest(h.port, { path: '/__jdxb/session' })
  assert.equal(wrongMethodSession.status, 405)
  assert.equal(wrongMethodSession.headers.allow, 'POST')
  assert.equal(wrongMethodSession.headers['cache-control'], 'no-store')
  assert.equal(wrongMethodSession.headers['set-cookie'], undefined)

  for (const path of ['/__jdxb', '/__jdxb/', '/__jdxb/unknown', '/__jdxb/login/extra', '/__jdxb%2flogin-extra', '/%5f%5fjdxb/unknown']) {
    const res = await httpRequest(h.port, { path })
    assert.equal(res.status, 404, path)
    assert.equal(res.headers['cache-control'], 'no-store', path)
    assert.equal(res.headers['set-cookie'], undefined, path)
  }
  const encodedLogin = await httpRequest(h.port, { path: '/%5F%5Fjdxb/login' })
  assert.equal(encodedLogin.status, 200)
  assert.equal(h.proxy.requests.length, 0, 'nothing under /__jdxb reaches the proxy')
})

test('正确兑换：签发 HttpOnly/SameSite=Strict/Path=/ 的签名会话 Cookie（https 带 Secure、无 Domain）', async (t) => {
  const clock = { t: 1_800_000_000_000 }
  const h = await startFake(t, { ttl: 3600, now: () => clock.t })
  const res = await login(h.port, h.secret, { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' })
  assert.equal(res.status, 303)
  assert.equal(res.headers.location, '/')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.setCookies.length, 1)
  const cookie = parseSetCookie(res.setCookies[0])
  assert.equal(cookie.name, SESSION_COOKIE_NAME)
  assert.equal(cookie.name, 'jdxb_session')
  assert.ok(cookie.value.length > 0)
  assert.ok(!cookie.value.includes(h.secret))
  assert.ok(!res.setCookies[0].includes(h.secret))
  assert.ok(cookie.attrs.has('httponly'))
  assert.equal(cookie.attrs.get('samesite'), 'Strict')
  assert.equal(cookie.attrs.get('path'), '/')
  assert.equal(cookie.attrs.get('max-age'), '3600')
  assert.ok(cookie.attrs.has('secure'))
  assert.ok(!cookie.attrs.has('domain'))
  assert.ok(!/domain=/i.test(res.setCookies[0]))
  const [payloadPart, sigPart] = cookie.value.split('.')
  assert.equal(sigPart.length, 43)
  const claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'))
  assert.equal(claims.v, 1)
  assert.equal(claims.iat, clock.t)
  assert.equal(claims.exp, clock.t + 3600 * 1000)
  assert.ok(!JSON.stringify(claims).includes(h.secret))
  assert.equal(h.proxy.requests.length, 0)

  // 带其他 Cookie 的同一次请求只按 jdxb_session 验证。
  const ok = await httpRequest(h.port, { path: '/api/whoami', headers: { accept: 'application/json', cookie: `foo=1; jdxb_session=${cookie.value}; bar=2` } })
  assert.equal(ok.status, 200)
  assert.equal(h.proxy.requests.length, 1)
  assert.equal(h.proxy.requests[0].url, '/api/whoami')

  // http 回环联调配置不设置 Secure。
  const loopback = await startFake(t, { publicUrl: 'http://127.0.0.1:3080', ttl: 60 })
  const loopRes = await login(loopback.port, loopback.secret)
  assert.equal(loopRes.status, 303)
  const loopCookie = parseSetCookie(loopRes.setCookies[0])
  assert.ok(loopCookie.attrs.has('httponly'))
  assert.equal(loopCookie.attrs.get('samesite'), 'Strict')
  assert.equal(loopCookie.attrs.get('path'), '/')
  assert.equal(loopCookie.attrs.get('max-age'), '60')
  assert.ok(!loopCookie.attrs.has('secure'))
  assert.ok(!/;\s*secure/i.test(loopRes.setCookies[0]))
  assert.ok(!loopCookie.attrs.has('domain'))
  const loopOk = await httpRequest(loopback.port, { path: '/api/x', headers: { cookie: `jdxb_session=${loopCookie.value}` } })
  assert.equal(loopOk.status, 200)
  assert.equal(loopback.proxy.requests.length, 1)
})

test('错误凭证/格式非法：401 通用错误、无 Cookie、不回显候选值、不落日志', async (t) => {
  const h = await startFake(t, { ttl: 60 })
  const candidate = `wrong-${newSecret()}`
  const wrong = await login(h.port, candidate)
  assert.equal(wrong.status, 401)
  assert.equal(wrong.headers['cache-control'], 'no-store')
  assert.equal(wrong.headers['set-cookie'], undefined)
  assert.equal(JSON.parse(wrong.body).code, 'JDXB_AUTH_FAILED')
  assert.ok(!wrong.body.includes(candidate))
  assert.ok(!wrong.body.includes(h.secret))
  assert.equal(h.proxy.requests.length, 0)

  // 每种格式非法都单独起实例（避免连续失败退避干扰），一律 401 且不进入 proxy。
  const cases = [
    ['missing secret field', { headers: FORM_HEADERS, body: 'other=1' }],
    ['empty secret field', { headers: FORM_HEADERS, body: 'access_secret=' }],
    ['duplicate secret field', { headers: FORM_HEADERS, body: 'access_secret=aaaa&access_secret=bbbb' }],
    ['extra field', { headers: FORM_HEADERS, body: `${loginBody(newSecret())}&remember=1` }],
    ['wrong content-type json', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ access_secret: newSecret() }) }],
    ['no content-type', { headers: {}, body: loginBody(newSecret()) }],
    ['oversized body', { headers: FORM_HEADERS, body: `${loginBody(h.secret)}&pad=${'x'.repeat(5000)}` }],
  ]
  for (const [name, opts] of cases) {
    const fresh = await startFake(t, { ttl: 60 })
    const res = await httpRequest(fresh.port, { method: 'POST', path: '/__jdxb/session', ...opts })
    assert.equal(res.status, 401, name)
    assert.equal(res.headers['cache-control'], 'no-store', name)
    assert.equal(res.headers['set-cookie'], undefined, name)
    assert.equal(JSON.parse(res.body).code, 'JDXB_AUTH_FAILED', name)
    assert.equal(fresh.proxy.requests.length, 0, name)
  }

  // 超长 body 即使含正确秘密也不能绕过格式/大小限制。
  const huge = await startFake(t, { ttl: 60 })
  const hugeRes = await httpRequest(huge.port, { method: 'POST', path: '/__jdxb/session', headers: FORM_HEADERS, body: `access_secret=${encodeURIComponent(huge.secret)}&pad=${'y'.repeat(6000)}` })
  assert.equal(hugeRes.status, 401)
  assert.equal(hugeRes.headers['set-cookie'], undefined)
  assert.equal(huge.proxy.requests.length, 0)

  assert.ok(!h.log.text().includes(h.secret))
  assert.ok(!h.log.text().includes(candidate))
})

test('登录限速退避：前 3 次失败 401，其后错误 429+Retry-After；退避期内正确秘密仍可登录并复位；指数退避；close 清状态', async (t) => {
  const clock = { t: 1_800_000_000_000 }
  const h = await startFake(t, { ttl: 300, now: () => clock.t })
  const wrongA = `wrongA-${newSecret()}`
  const wrongB = `wrongB-${newSecret()}`

  for (let i = 0; i < 3; i++) {
    const r = await login(h.port, i % 2 === 0 ? wrongA : wrongB)
    assert.equal(r.status, 401, `failure ${i + 1}`)
    assert.equal(r.headers['set-cookie'], undefined)
  }
  const limitedWrong = await login(h.port, wrongA)
  assert.equal(limitedWrong.status, 429)
  assert.equal(limitedWrong.headers['retry-after'], '1')
  assert.equal(limitedWrong.headers['cache-control'], 'no-store')
  assert.equal(limitedWrong.headers['set-cookie'], undefined)
  assert.equal(JSON.parse(limitedWrong.body).code, 'JDXB_RATE_LIMITED')
  assert.ok(!limitedWrong.body.includes(wrongA) && !limitedWrong.body.includes(h.secret))

  // 新行为：退避期内正确秘密仍可登录，并复位失败计数与退避状态。
  const correctInBackoff = await login(h.port, h.secret)
  assert.equal(correctInBackoff.status, 303, 'correct secret must not be locked out by remote failures')
  assert.equal(correctInBackoff.headers.location, '/')
  assert.equal(correctInBackoff.setCookies.length, 1)
  const cookie = parseSetCookie(correctInBackoff.setCookies[0])
  assert.equal(cookie.attrs.get('max-age'), '300')
  const ok = await httpRequest(h.port, { path: '/api/ok', headers: { cookie: `jdxb_session=${cookie.value}` } })
  assert.equal(ok.status, 200)
  assert.equal(h.proxy.requests.length, 1)

  // 成功认证复位后：前 3 次错误仍是 401，第 4 次才 429；退避结束后错误推进到 2s 退避。
  assert.equal((await login(h.port, wrongA)).status, 401)
  assert.equal((await login(h.port, wrongB)).status, 401)
  assert.equal((await login(h.port, wrongA)).status, 401)
  assert.equal((await login(h.port, wrongB)).status, 429)
  clock.t += 1000
  const fourth = await login(h.port, wrongB)
  assert.equal(fourth.status, 401)
  const limited2 = await login(h.port, wrongA)
  assert.equal(limited2.status, 429)
  assert.equal(limited2.headers['retry-after'], '2')
  // 2s 退避窗口内正确秘密依旧可用。
  clock.t += 500
  assert.equal((await login(h.port, h.secret)).status, 303)
  assert.equal(h.proxy.requests.length, 1)

  // close() 清限速/退避状态且幂等；不关闭 proxy。
  assert.equal((await login(h.port, wrongA)).status, 401)
  assert.equal((await login(h.port, wrongA)).status, 401)
  assert.equal((await login(h.port, wrongA)).status, 401)
  assert.equal((await login(h.port, wrongA)).status, 429)
  h.ingress.close()
  h.ingress.close()
  assert.equal((await login(h.port, wrongA)).status, 401, 'close resets the limiter')
  assert.equal((await login(h.port, h.secret)).status, 303)
  assert.equal(h.proxy.requests.length, 1, 'close did not call or close proxy')
  assert.ok(!h.log.text().includes(h.secret))
  assert.ok(!h.log.text().includes(wrongA) && !h.log.text().includes(wrongB))
})

test('登录限速并发：同步登记尝试次数，并发错误请求最多 3 次 401，其余 429；正确秘密仍可登录', async (t) => {
  const clock = { t: 1_800_000_000_000 }
  const h = await startFake(t, { ttl: 300, now: () => clock.t })
  const wrong = `wrong-${newSecret()}`
  const results = await Promise.all(Array.from({ length: 8 }, () => login(h.port, wrong)))
  assert.equal(results.filter((r) => r.status === 401).length, 3)
  assert.equal(results.filter((r) => r.status === 429).length, 5)
  const correct = await login(h.port, h.secret)
  assert.equal(correct.status, 303)
  assert.equal(correct.setCookies.length, 1)
  assert.equal(h.proxy.requests.length, 0)
})

test('会话生命周期：过期、未来 iat、篡改、重复 Cookie、TTL 缩短、秘密轮换与同秘密重启', async (t) => {
  const clock = { t: 1_800_000_000_000 }
  const secret = newSecret()
  const now = () => clock.t
  const h = await startFake(t, { ttl: 60, secret, now })
  const loginRes = await login(h.port, secret)
  assert.equal(loginRes.status, 303)
  const token = parseSetCookie(loginRes.setCookies[0]).value
  const api = (cookieValue, extra = {}) => httpRequest(h.port, { path: '/api/data', headers: { accept: 'application/json', cookie: cookieValue, ...extra } })

  assert.equal((await api(`jdxb_session=${token}`)).status, 200)
  assert.equal(h.proxy.requests.length, 1)
  clock.t += 59_999
  assert.equal((await api(`jdxb_session=${token}`)).status, 200)
  assert.equal(h.proxy.requests.length, 2)

  clock.t += 1
  const expired = await api(`jdxb_session=${token}`)
  assert.equal(expired.status, 401)
  assert.equal(JSON.parse(expired.body).code, 'JDXB_AUTH_REQUIRED')
  assert.equal(expired.headers['cache-control'], 'no-store')
  const expiredNav = await httpRequest(h.port, { path: '/', headers: { accept: 'text/html', cookie: `jdxb_session=${token}` } })
  assert.equal(expiredNav.status, 303)
  assert.equal(expiredNav.headers.location, '/__jdxb/login')
  assert.equal(h.proxy.requests.length, 2)
  clock.t += 5000
  assert.equal((await api(`jdxb_session=${token}`)).status, 401)

  const fresh = await login(h.port, secret)
  const freshToken = parseSetCookie(fresh.setCookies[0]).value
  assert.equal((await api(`jdxb_session=${freshToken}`)).status, 200)
  const before = h.proxy.requests.length
  const [p, s] = freshToken.split('.')
  const tamperedPayload = (p[0] === 'A' ? 'B' : 'A') + p.slice(1)
  const tamperedSig = s.slice(0, -1) + (s[s.length - 1] === 'A' ? 'B' : 'A')
  for (const badCookie of [
    `jdxb_session=${tamperedPayload}.${s}`,
    `jdxb_session=${p}.${tamperedSig}`,
    `jdxb_session=${p}.${s}A`,
    `jdxb_session=${p}.${s}.extra`,
    'jdxb_session=not-a-token',
    'jdxb_session=',
    'other=' + freshToken,
    `jdxb_session=${freshToken}; jdxb_session=${freshToken}`,
    `jdxb_session=${freshToken}, jdxb_session=other`,
  ]) {
    const r = await api(badCookie)
    assert.equal(r.status, 401, badCookie)
    assert.equal(r.headers['set-cookie'], undefined)
  }
  assert.equal(h.proxy.requests.length, before, 'invalid cookies never reach proxy')

  clock.t -= 1
  assert.equal((await api(`jdxb_session=${freshToken}`)).status, 401)
  clock.t += 1
  assert.equal((await api(`jdxb_session=${freshToken}`)).status, 200)
  const afterFutureCheck = h.proxy.requests.length

  // 同秘密重启（新实例）：未过期令牌仍有效（无状态签名会话）。
  const restarted = await startFake(t, { ttl: 60, secret, now })
  const restartedOk = await httpRequest(restarted.port, { path: '/api/data', headers: { accept: 'application/json', cookie: `jdxb_session=${freshToken}` } })
  assert.equal(restartedOk.status, 200)
  assert.equal(restarted.proxy.requests.length, 1)

  // 秘密轮换：派生密钥变化 -> 旧令牌全部失效；新秘密的令牌也不被旧实例接受。
  const rotatedSecret = newSecret()
  const rotated = await startFake(t, { ttl: 60, secret: rotatedSecret, now })
  assert.equal((await httpRequest(rotated.port, { path: '/api/data', headers: { cookie: `jdxb_session=${freshToken}` } })).status, 401)
  assert.equal(rotated.proxy.requests.length, 0)
  const rotatedLogin = await login(rotated.port, rotatedSecret)
  assert.equal(rotatedLogin.status, 303)
  const rotatedToken = parseSetCookie(rotatedLogin.setCookies[0]).value
  assert.equal((await httpRequest(rotated.port, { path: '/api/data', headers: { cookie: `jdxb_session=${rotatedToken}` } })).status, 200)
  assert.equal((await api(`jdxb_session=${rotatedToken}`)).status, 401)
  assert.equal(h.proxy.requests.length, afterFutureCheck)

  // 缩短 TTL：同一秘密但 ttl=30 的新实例拒绝原先 exp-iat=60s 的令牌。
  const shortened = await startFake(t, { ttl: 30, secret, now })
  assert.equal((await httpRequest(shortened.port, { path: '/api/data', headers: { cookie: `jdxb_session=${freshToken}` } })).status, 401)
  assert.equal(shortened.proxy.requests.length, 0)
})

test('构造校验、handler 稳定对象、toJSON 安全摘要与日志不含秘密', async () => {
  const secret = newSecret()
  const proxy = makeFakeProxy()
  const config = loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, sessionTtlSec: 90 }, {})
  const ingress = new JdxbIngress({ config, proxy, log: makeSpyLog() })
  assert.equal(ingress.handler, ingress.handler)
  assert.equal(typeof ingress.handler.request, 'function')
  assert.equal(typeof ingress.handler.upgrade, 'function')
  assert.ok(Object.isFrozen(ingress.handler))
  const safe = JSON.stringify(ingress)
  assert.ok(!safe.includes(secret))
  assert.equal(JSON.parse(safe).publicUrl, PUBLIC)
  assert.equal(JSON.parse(safe).mode, 'private')
  assert.equal(JSON.parse(safe).sessionTtlSec, 90)
  ingress.close()
  ingress.close()
  assert.equal(proxy.requests.length, 0)

  assert.throws(() => new JdxbIngress(), /config/)
  assert.throws(() => new JdxbIngress({ config, proxy: {} }), /proxy/)
  assert.throws(() => new JdxbIngress({ config, proxy: { handleRequest() {} } }), /proxy/)
  assert.throws(() => new JdxbIngress({ config, proxy, now: 123 }), /now/)
  assert.throws(() => new JdxbIngress({ config: { publicUrl: 'http://public.example.test', accessSecret: secret }, proxy }), /publicUrl/)
  assert.throws(() => new JdxbIngress({ config: { publicUrl: PUBLIC, accessSecret: secret, tier: 'public' }, proxy }), /private/)
  assert.throws(() => new JdxbIngress({ config: { publicUrl: PUBLIC, accessSecret: 'a'.repeat(64) }, proxy }), /high-entropy/)
})
