import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createJdxbManagementHandler, JDXB_ACCESS_KEY_PATH, JDXB_MANAGEMENT_PREFIX, localOwnerRejection } from '../../src/ingress/jdxb/jdxb-management.js'
import { readyKeyView, NOT_READY_KEY_VIEW, UNAVAILABLE_KEY_VIEW } from '../../src/ingress/jdxb/access-key.js'
import { serve, newSecret, makeLog } from './helpers.js'

const OWNER = { cookie: 'dsh-auth-x=1' }
const authed03 = {
  admit: (r) => {
    const c = String(r.headers.cookie || '')
    if (c.includes('dsh-auth-x=1')) return { peer: { principal: { kind: 'owner' } } }
    if (c.includes('dsh-guest=1')) return { peer: { principal: { kind: 'guest' } } }
    return { rejection: 401 }
  },
}
const statusOf = () => ({ mode: 'jdxb', state: 'listening', last_error: null })

function makeHandler(options = {}) {
  const log = options.log || makeLog()
  const handler = createJdxbManagementHandler({
    status: options.status || statusOf,
    connection: Object.prototype.hasOwnProperty.call(options, 'connection') ? options.connection : authed03,
    accessKey: options.accessKey,
    log,
  })
  return { handler, log }
}

test('access-key：GET/HEAD 成功 200 返回当前密钥与来源，响应头完整且 no-store；仅成功响应含明文', async (t) => {
  const key = newSecret()
  for (const source of ['managed', 'legacy-env', 'legacy-config']) {
    const log = makeLog()
    const { handler } = makeHandler({ accessKey: () => readyKeyView({ secret: key, source }), log })
    const s = await serve(handler)
    t.after(() => s.close())
    const get = await s.call('GET', JDXB_ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(get.status, 200)
    assert.equal(get.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(get.headers['cache-control'], 'no-store')
    assert.equal(get.headers['x-content-type-options'], 'nosniff')
    assert.equal(get.headers['x-frame-options'], 'DENY')
    assert.equal(get.headers['referrer-policy'], 'no-referrer')
    assert.equal(get.headers['content-length'], String(Buffer.byteLength(get.text)))
    assert.equal(get.headers['set-cookie'], undefined)
    assert.deepEqual(get.json, { ok: true, data: { key, source } })
    assert.deepEqual(get.json.data.key, key)
    const head = await s.call('HEAD', JDXB_ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(head.status, 200)
    assert.equal(head.body.length, 0)
    assert.equal(head.headers['content-length'], get.headers['content-length'])
    assert.equal(head.headers['cache-control'], 'no-store')
    assert.equal(head.headers['x-content-type-options'], 'nosniff')
    assert.ok(!log.text().includes(key), '成功读取不得写日志')
    assert.equal(JDXB_ACCESS_KEY_PATH, '/jdxb-remote/api/access-key')
    assert.equal(JDXB_ACCESS_KEY_PATH, JDXB_MANAGEMENT_PREFIX + '/api/access-key')
  }
})

test('access-key：503 KEY_NOT_READY（带 retry-after:1）与 503 KEY_UNAVAILABLE 的精确形状；无密钥/异常不泄露', async (t) => {
  const key = newSecret()
  let view = NOT_READY_KEY_VIEW
  const log = makeLog()
  const { handler } = makeHandler({ accessKey: () => view, log })
  const s = await serve(handler)
  t.after(() => s.close())
  const ready503 = await s.call('GET', JDXB_ACCESS_KEY_PATH, { headers: OWNER })
  assert.equal(ready503.status, 503)
  assert.deepEqual(ready503.json, { ok: false, error: { code: 'JDXB_KEY_NOT_READY', message: 'access key is not ready' } })
  assert.equal(ready503.headers['retry-after'], '1')
  assert.equal(ready503.headers['cache-control'], 'no-store')
  assert.equal(ready503.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(ready503.headers['x-content-type-options'], 'nosniff')
  const head503 = await s.call('HEAD', JDXB_ACCESS_KEY_PATH, { headers: OWNER })
  assert.equal(head503.status, 503)
  assert.equal(head503.headers['retry-after'], '1')
  assert.equal(head503.body.length, 0)
  view = UNAVAILABLE_KEY_VIEW
  const unavailable = await s.call('GET', JDXB_ACCESS_KEY_PATH, { headers: OWNER })
  assert.equal(unavailable.status, 503)
  assert.deepEqual(unavailable.json, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE', message: 'access key is unavailable' } })
  assert.equal(unavailable.headers['retry-after'], undefined)
  assert.equal(unavailable.headers['cache-control'], 'no-store')
  // 无 provider / provider 异常 / provider 返回空值：一律 503 不可用，不泄露异常消息或候选值。
  for (const accessKey of [undefined, null, () => { throw new Error('SENSITIVE_PROVIDER_DETAIL_' + key) }, () => ({ status: 'ready', key: '', source: 'managed' }), () => ({ status: 'ready', key: 42, source: 'managed' }), () => null]) {
    const h = makeHandler({ accessKey })
    const srv = await serve(h.handler)
    try {
      const r = await srv.call('GET', JDXB_ACCESS_KEY_PATH, { headers: OWNER })
      assert.equal(r.status, 503)
      assert.deepEqual(r.json, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE', message: 'access key is unavailable' } })
      assert.ok(!r.text.includes(key) && !r.text.includes('SENSITIVE_PROVIDER_DETAIL'))
    } finally { await srv.close() }
  }
  // status 路由内部异常固定 500 通用形状。
  const broken = makeHandler({ status: () => { throw new Error('SENSITIVE_STATUS_DETAIL_' + key) }, accessKey: () => readyKeyView({ secret: key, source: 'managed' }) })
  const srv2 = await serve(broken.handler)
  t.after(() => srv2.close())
  const err500 = await srv2.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
  assert.equal(err500.status, 500)
  assert.deepEqual(err500.json, { ok: false, error: { code: 'JDXB_MANAGEMENT_ERROR', message: 'status unavailable' } })
  assert.ok(!err500.text.includes(key) && !err500.text.includes('SENSITIVE_STATUS_DETAIL'))
  assert.ok(!broken.log.text().includes(key) && !broken.log.text().includes('SENSITIVE_STATUS_DETAIL'))
  assert.ok(!log.text().includes(key))
})

test('access-key：先鉴权后方法判断；POST/PUT/DELETE/PATCH/OPTIONS 一律 405 allow GET，无密钥回显', async (t) => {
  const key = newSecret()
  const { handler } = makeHandler({ accessKey: () => readyKeyView({ secret: key, source: 'managed' }) })
  const s = await serve(handler)
  t.after(() => s.close())
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const r = await s.call(method, JDXB_ACCESS_KEY_PATH, { headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' })
    assert.equal(r.status, 405, method)
    assert.equal(r.headers.allow, 'GET')
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.deepEqual(r.json, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'only GET is supported' } })
    assert.ok(!r.text.includes(key))
    const anon = await s.call(method, JDXB_ACCESS_KEY_PATH, { headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(anon.status, 401, method + ' 无凭据必须先 401 而不是 405')
    assert.ok(!anon.text.includes(key))
  }
})

test('access-key：本机主人拒绝矩阵（无/错凭据 401、非 owner/远程标记/非回环/跨源/连接异常 403）均不含密钥', async (t) => {
  const key = newSecret()
  const { handler, log } = makeHandler({ accessKey: () => readyKeyView({ secret: key, source: 'managed' }) })
  const s = await serve(handler)
  t.after(() => s.close())
  const expectReject = async (status, code, opts) => {
    const r = await s.call(opts.method || 'GET', opts.path || JDXB_ACCESS_KEY_PATH, { headers: opts.headers || {} })
    assert.equal(r.status, status, opts.label)
    assert.deepEqual(r.json, { ok: false, error: { code, message: 'local owner only' } }, opts.label)
    assert.equal(r.headers['cache-control'], 'no-store', opts.label)
    assert.equal(r.headers['x-content-type-options'], 'nosniff', opts.label)
    assert.ok(!r.text.includes(key), opts.label + ' 不得包含密钥')
  }
  // DSH 0.3 admit：无 cookie 401；guest 403；远程标记 403；非回环 Host 403；非 owner admission 403。
  await expectReject(401, 'UNAUTHORIZED', { label: '无凭据' })
  await expectReject(403, 'FORBIDDEN', { label: '非 owner principal', headers: { cookie: 'dsh-guest=1' } })
  await expectReject(403, 'FORBIDDEN', { label: '远程标记', headers: { ...OWNER, 'x-uumit-dsh-remote': '1' } })
  await expectReject(403, 'FORBIDDEN', { label: '非回环 Host', headers: { ...OWNER, host: 'dsh.example.test' } })
  await expectReject(401, 'UNAUTHORIZED', { label: '无凭据的非 GET 先 401', method: 'POST', headers: { 'content-type': 'application/json' } })
  // 跨源：显式 Origin 不匹配、null、跨站 Sec-Fetch-Site；同源与 DSH Desktop 外壳允许。
  await expectReject(403, 'FORBIDDEN', { label: '跨源 Origin', headers: { ...OWNER, origin: 'https://evil.example.test' } })
  await expectReject(403, 'FORBIDDEN', { label: 'Origin null', headers: { ...OWNER, origin: 'null' } })
  await expectReject(403, 'FORBIDDEN', { label: 'Origin 同主机不同端口', headers: { ...OWNER, origin: 'http://127.0.0.1:1' } })
  await expectReject(403, 'FORBIDDEN', { label: 'Sec-Fetch-Site cross-site', headers: { ...OWNER, 'sec-fetch-site': 'cross-site' } })
  await expectReject(403, 'FORBIDDEN', { label: 'Sec-Fetch-Site same-site', headers: { ...OWNER, 'sec-fetch-site': 'same-site' } })
  await expectReject(403, 'FORBIDDEN', { label: '跨源 POST 先于方法判断', method: 'POST', headers: { ...OWNER, origin: 'https://evil.example.test', 'content-type': 'application/json' } })
  const sameOrigin = await s.call('GET', JDXB_ACCESS_KEY_PATH, { headers: { ...OWNER, origin: 'http://127.0.0.1:' + s.port, 'sec-fetch-site': 'same-origin' } })
  assert.equal(sameOrigin.status, 200)
  assert.equal(sameOrigin.json.data.key, key)
  const desktop = await s.call('GET', JDXB_ACCESS_KEY_PATH, { headers: { ...OWNER, origin: 'dsh-app://app', 'sec-fetch-site': 'none' } })
  assert.equal(desktop.status, 200)
  assert.equal(desktop.json.data.key, key)
  // 其他连接形态：DSH 0.2 requestRejection、缺失 connection、admit 抛错、admit 返回 rejection/空。
  const variants = [
    { label: '0.2 无凭据 401', connection: { requestRejection: (r) => (String(r.headers.cookie || '').includes('dsh-auth-x=1') ? undefined : 401) }, status: 401, code: 'UNAUTHORIZED', headers: {} },
    { label: '0.2 无凭据 403', connection: { requestRejection: () => 403 }, status: 403, code: 'FORBIDDEN', headers: {} },
    { label: '0.2 有凭据', connection: { requestRejection: () => undefined }, status: 200, headers: {} },
    { label: 'connection 缺失', connection: null, status: 403, code: 'FORBIDDEN', headers: OWNER },
    { label: 'admit 抛错', connection: { admit: () => { throw new Error('SENSITIVE_ADMIT_DETAIL_' + key) } }, status: 403, code: 'FORBIDDEN', headers: OWNER },
    { label: 'admit 返回 rejection', connection: { admit: () => ({ rejection: 403 }) }, status: 403, code: 'FORBIDDEN', headers: OWNER },
    { label: 'admit 返回空', connection: { admit: () => null }, status: 403, code: 'FORBIDDEN', headers: OWNER },
  ]
  for (const v of variants) {
    const h = makeHandler({ connection: v.connection, accessKey: () => readyKeyView({ secret: key, source: 'managed' }) })
    const srv = await serve(h.handler)
    try {
      const r = await srv.call('GET', JDXB_ACCESS_KEY_PATH, { headers: v.headers })
      assert.equal(r.status, v.status, v.label)
      assert.ok(!r.text.includes('SENSITIVE_ADMIT_DETAIL'), v.label)
      if (v.status !== 200) {
        assert.equal(r.json.error.code, v.code, v.label)
        assert.ok(!r.text.includes(key), v.label + ' 拒绝响应不得含密钥')
      } else {
        assert.equal(r.json.data.key, key, v.label)
      }
    } finally { await srv.close() }
  }
  assert.ok(!log.text().includes(key))
})

test('localOwnerRejection：回环地址/Host/远程标记/跨源直接判定；未知子路径仍 404', async (t) => {
  const base = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080', cookie: 'dsh-auth-x=1' } }
  assert.equal(localOwnerRejection(base, authed03), 0)
  for (const addr of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) {
    assert.equal(localOwnerRejection({ ...base, socket: { remoteAddress: addr } }, authed03), 0, addr)
  }
  for (const addr of ['192.168.1.5', '10.0.0.1', '::ffff:10.0.0.1', undefined, '']) {
    assert.equal(localOwnerRejection({ ...base, socket: { remoteAddress: addr } }, authed03), 403, String(addr))
  }
  for (const host of ['localhost:3080', '[::1]:3080']) assert.equal(localOwnerRejection({ ...base, headers: { ...base.headers, host } }, authed03), 0, host)
  for (const host of ['evil.example', '127.0.0.1.evil.example', '', undefined]) assert.equal(localOwnerRejection({ ...base, headers: { ...base.headers, host } }, authed03), 403, String(host))
  assert.equal(localOwnerRejection({ ...base, headers: { ...base.headers, 'x-uumit-dsh-remote': '1' } }, authed03), 403)
  assert.equal(localOwnerRejection({ ...base, headers: { ...base.headers, origin: 'https://evil.example' } }, authed03), 403)
  assert.equal(localOwnerRejection({ ...base, headers: { ...base.headers, origin: 'http://127.0.0.1:3080' } }, authed03), 0)
  assert.equal(localOwnerRejection({ ...base, headers: { ...base.headers, origin: 'dsh-app://app' } }, authed03), 0)
  assert.equal(localOwnerRejection({ ...base, headers: { ...base.headers, 'sec-fetch-site': 'cross-site' } }, authed03), 403)
  const { handler } = makeHandler({ accessKey: () => UNAVAILABLE_KEY_VIEW })
  const s = await serve(handler)
  t.after(() => s.close())
  const nf = await s.call('GET', '/jdxb-remote/api/access-keys', { headers: OWNER })
  assert.equal(nf.status, 404)
  assert.deepEqual(nf.json, { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } })
  const status = await s.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
  assert.equal(status.status, 200)
  assert.ok(!status.text.includes('access key'))
})
