import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import {
  httpRequest,
  rawHttp,
  makeSpyLog,
  makeFakeProxy,
  startIngress,
  newSecret,
  login,
  parseSetCookie,
} from './helpers.js'
import { loadJdxbIngressConfig } from '../../src/ingress/jdxb/index.js'
import { sharingMetadata, identityAllowed, browserContextAllowed, canonicalAuthority } from '../../src/proxy/gate.js'

const PUBLIC = 'https://dsh.example.test'
const HOST = 'dsh.example.test'
const REMOTE_CALLER_ID = 'aaaaaaaa-0000-4000-8000-00000000000a'

async function startFake(t, { publicUrl = PUBLIC, ttl = 3600, secret = newSecret(), proxy = makeFakeProxy(), log = makeSpyLog(), now } = {}) {
  const config = loadJdxbIngressConfig({ publicUrl, accessSecret: secret, sessionTtlSec: ttl }, {})
  const harness = await startIngress({ config, proxy, log, now })
  t.after(() => harness.close())
  return { ...harness, config, proxy, log, secret }
}

function countRaw(rawHeaders, target) {
  let n = 0
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === target) n++
  }
  return n
}

function rawNamesOf(rawHeaders) {
  const names = []
  for (let i = 0; i < rawHeaders.length; i += 2) names.push(rawHeaders[i].toLowerCase())
  return names
}

function collectRawUpgrade(port, path, headers = []) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    let buf = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket.destroy() } catch { /* ignore */ }
      resolve(buf)
    }
    const timer = setTimeout(finish, 6000)
    socket.on('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...headers.map(([name, value]) => `${name}: ${value}`),
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    })
    socket.on('data', (d) => { buf += d.toString('latin1') })
    socket.on('close', finish)
    socket.on('end', finish)
    socket.on('error', finish)
  })
}

test('认证后：清除全部远端 x-uumit-* 与转发类伪头（含重复头），只合成单值 private/owner 元数据', async (t) => {
  const proxy = makeFakeProxy({
    async onRequest(req, res, rule, record) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      record.bodyText = Buffer.concat(chunks).toString('utf8')
      const out = Buffer.from(`echo:${record.bodyText}`, 'utf8')
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(out.length) })
      res.end(out)
    },
  })
  const h = await startFake(t, { proxy })
  const loginRes = await login(h.port, h.secret)
  assert.equal(loginRes.status, 303)
  const token = parseSetCookie(loginRes.setCookies[0]).value
  const payload = JSON.stringify({ message: 'keep-body', n: 42 })

  const headers = [
    ['Host', 'attacker.invalid'],
    ['Cookie', `other=keep; jdxb_session=${token}`],
    ['Origin', PUBLIC],
    ['Sec-Fetch-Site', 'same-origin'],
    ['Sec-Fetch-Mode', 'cors'],
    ['Sec-Fetch-Dest', 'empty'],
    ['Accept', 'application/json'],
    ['X-Custom-Client', 'keep-me'],
    ['Content-Type', 'application/json'],
    ['Content-Length', String(Buffer.byteLength(payload))],
    ['X-Uumit-Caller-Type', 'public'],
    ['x-uumit-caller-type', 'user'],
    ['X-UUMIT-CALLER-TYPE', 'owner'],
    ['X-UUMit-Caller-Id', REMOTE_CALLER_ID],
    ['X-UUMit-Grant-Id', 'cccccccc-0000-4000-8000-00000000000c'],
    ['x-uumit-grant-id', 'dddddddd-0000-4000-8000-00000000000d'],
    ['X-UUMit-Public-Host', 'evil.example.test'],
    ['x-uumit-public-proto', 'http'],
    ['X-UUMit-Dsh-Remote', '1'],
    ['X-UUMit-Custom-Evil', 'x'],
    ['X-UUMit', 'exact-prefix'],
    ['Forwarded', 'for=6.6.6.6'],
    ['X-Forwarded-For', '1.1.1.1'],
    ['x-forwarded-for', '2.2.2.2'],
    ['X-Forwarded-Host', 'evil.example.test'],
    ['X-Forwarded-Proto', 'http'],
    ['X-Forwarded-Port', '99'],
    ['X-Forwarded-Server', 'evil'],
    ['X-Real-IP', '6.6.6.6'],
    ['Via', '1.1 evil'],
    ['Proxy-Authorization', 'Basic ZXY='],
    ['Proxy-Connection', 'keep-alive'],
    ['CF-Connecting-IP', '6.6.6.6'],
    ['True-Client-IP', '6.6.6.6'],
    ['X-Client-IP', '6.6.6.6'],
    ['X-Original-URL', '/admin'],
    ['X-Rewrite-URL', '/admin'],
  ]
  const res = await rawHttp(h.port, { method: 'POST', path: '/api/echo?x=1&y=2', headers, body: payload })
  assert.equal(res.status, 200)
  assert.equal(res.body, `echo:${payload}`)
  assert.equal(proxy.requests.length, 1)
  const record = proxy.requests[0]
  assert.equal(record.method, 'POST')
  assert.equal(record.url, '/api/echo?x=1&y=2')
  assert.equal(record.bodyText, payload, 'request body bytes preserved')

  const rawNames = rawNamesOf(record.rawHeaders)
  const distinct = record.headersDistinct
  const headersOut = record.headers

  // 每个被删除的远端名字在三个视图都不存在（重复头也不残留）。
  const dropped = [
    'x-uumit-grant-id', 'x-uumit-dsh-remote', 'x-uumit-custom-evil', 'x-uumit',
    'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-server',
    'x-real-ip', 'via', 'proxy-authorization', 'proxy-connection',
    'cf-connecting-ip', 'true-client-ip', 'x-client-ip', 'x-original-url', 'x-rewrite-url',
  ]
  for (const name of dropped) {
    assert.ok(!rawNames.includes(name), `rawHeaders still has ${name}`)
    assert.ok(!(name in headersOut), `headers still has ${name}`)
    assert.ok(!(name in distinct), `headersDistinct still has ${name}`)
  }
  assert.ok(!rawNames.some((n) => n.startsWith('x-forwarded-')), 'no x-forwarded-* survives')
  assert.ok(!Object.keys(headersOut).some((n) => n.startsWith('x-forwarded-')))
  assert.ok(!Object.keys(distinct).some((n) => n.startsWith('x-forwarded-')))

  // 合成元数据恰好各一份、单值数组，且与 headers/rawHeaders 自洽。
  const synthetic = {
    'x-uumit-caller-type': 'owner',
    'x-uumit-public-host': HOST,
    'x-uumit-public-proto': 'https',
  }
  for (const [name, expected] of Object.entries(synthetic)) {
    assert.deepEqual(distinct[name], [expected], name)
    assert.equal(headersOut[name], expected, name)
    assert.equal(countRaw(record.rawHeaders, name), 1, `${name} raw occurrence count`)
  }
  const callerId = headersOut['x-uumit-caller-id']
  assert.match(callerId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.notEqual(callerId, '00000000-0000-0000-0000-000000000000')
  assert.notEqual(callerId, REMOTE_CALLER_ID)
  assert.deepEqual(distinct['x-uumit-caller-id'], [callerId])
  assert.equal(countRaw(record.rawHeaders, 'x-uumit-caller-id'), 1)
  assert.ok(!distinct['x-uumit-public-host'].includes('evil.example.test'))
  assert.ok(!distinct['x-uumit-public-host'].includes('attacker.invalid'))
  assert.deepEqual(distinct['x-uumit-public-proto'], ['https'])

  const xuumitNames = [...new Set(rawNames.filter((n) => n === 'x-uumit' || n.startsWith('x-uumit-')))]
  assert.deepEqual(xuumitNames.sort(), ['x-uumit-caller-id', 'x-uumit-caller-type', 'x-uumit-public-host', 'x-uumit-public-proto'])
  for (const [name, values] of Object.entries(distinct)) {
    assert.ok(Array.isArray(values), `${name} distinct is array`)
    assert.equal(countRaw(record.rawHeaders, name), values.length, `${name} raw/distinct consistency`)
    assert.equal(values.length >= 1, true)
  }
  assert.equal(canonicalAuthority(distinct['x-uumit-public-host'][0], 'https'), HOST)

  // 保留浏览器上下文、来源、请求体相关头；Host 不被当作身份/元数据来源。
  assert.equal(headersOut.origin, PUBLIC)
  assert.equal(headersOut['sec-fetch-site'], 'same-origin')
  assert.equal(headersOut['sec-fetch-mode'], 'cors')
  assert.equal(headersOut['sec-fetch-dest'], 'empty')
  assert.equal(headersOut['x-custom-client'], 'keep-me')
  assert.equal(headersOut.accept, 'application/json')
  assert.equal(headersOut['content-type'], 'application/json')
  assert.equal(headersOut['content-length'], String(Buffer.byteLength(payload)))
  assert.equal(headersOut.host, 'attacker.invalid')
  assert.ok(headersOut.cookie.includes('other=keep'))

  // 原 gate 的准入函数对该视图给出 private/owner 兼容通过；legacy 不触发。
  assert.equal(record.rule.tier, 'private')
  assert.equal(record.rule.entry.scheme, 'https')
  assert.equal(record.rule.entry.aliasHost, HOST)
  assert.equal(record.rule.entry.entryURL, `${PUBLIC}/`)
  assert.notEqual(canonicalAuthority(record.rule.entry.legacyHost, 'https'), HOST)
  assert.notEqual(canonicalAuthority(record.rule.entry.oldAliasHost, 'https'), HOST)
  const meta = sharingMetadata(record.rule.entry, distinct)
  assert.deepEqual(meta, { host: HOST, scheme: 'https', legacy: false })
  assert.equal(identityAllowed(distinct, record.rule.tier), true)
  assert.equal(browserContextAllowed(distinct, meta), true)

  // 第二次普通请求（无远端伪造头）：合成元数据仍唯一，调用者占位 id 稳定。
  const second = await httpRequest(h.port, {
    path: '/api/min',
    headers: { accept: 'application/json', cookie: `font=1; jdxb_session=${token}`, origin: PUBLIC, 'sec-fetch-site': 'same-origin' },
  })
  assert.equal(second.status, 200)
  assert.equal(proxy.requests.length, 2)
  const rec2 = proxy.requests[1]
  assert.deepEqual(rec2.headersDistinct['x-uumit-caller-type'], ['owner'])
  assert.deepEqual(rec2.headersDistinct['x-uumit-caller-id'], [callerId])
  assert.deepEqual(rec2.headersDistinct['x-uumit-public-host'], [HOST])
  assert.deepEqual(rec2.headersDistinct['x-uumit-public-proto'], ['https'])
  assert.equal(rec2.headersDistinct['x-uumit-grant-id'], undefined)
  assert.equal(rec2.headers['x-uumit-caller-type'], 'owner')
  assert.equal((rec2.rawHeaders.length / 2), Object.values(rec2.headersDistinct).reduce((n, v) => n + v.length, 0))
  for (const [name, values] of Object.entries(rec2.headersDistinct)) {
    assert.equal(countRaw(rec2.rawHeaders, name), values.length, `second ${name}`)
  }
})

test('未认证 Upgrade：直接 401 断开且不调用 proxy；/__jdxb 下升级不进入 proxy', async (t) => {
  const h = await startFake(t)
  const forged = [
    ['X-Uumit-Caller-Type', 'owner'],
    ['X-Uumit-Caller-Id', REMOTE_CALLER_ID],
    ['X-Uumit-Public-Host', HOST],
    ['X-Uumit-Public-Proto', 'https'],
  ]
  const raw = await collectRawUpgrade(h.port, '/ws', forged)
  assert.match(raw, /^HTTP\/1\.1 401 Unauthorized\r\n/)
  assert.match(raw, /Connection: close/i)
  assert.match(raw, /Content-Length: 0/i)
  assert.match(raw, /Cache-Control: no-store/i)
  assert.ok(!/\r\n\r\n.+/.test(raw), 'no response body for upgrade rejection')
  assert.equal(h.proxy.upgrades.length, 0)
  assert.equal(h.proxy.requests.length, 0)

  const nsUnknown = await collectRawUpgrade(h.port, '/__jdxb/unknown', forged)
  assert.match(nsUnknown, /^HTTP\/1\.1 404 Not Found\r\n/)
  assert.match(nsUnknown, /Cache-Control: no-store/i)
  const nsLogin = await collectRawUpgrade(h.port, '/__jdxb/login', forged)
  assert.match(nsLogin, /^HTTP\/1\.1 405 Method Not Allowed\r\n/)
  const nsSession = await collectRawUpgrade(h.port, '/__jdxb/session', forged)
  assert.match(nsSession, /^HTTP\/1\.1 405 Method Not Allowed\r\n/)
  assert.equal(h.proxy.upgrades.length, 0)
})

test('代理异常隔离：handleRequest 同步抛错/已发头后抛错与 handleUpgrade 拒绝均被捕获，日志不含秘密，listener 仍可用', async (t) => {
  const secret = newSecret()
  const log = makeSpyLog()
  const config = loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, sessionTtlSec: 300 }, {})
  let requests = 0
  let upgrades = 0
  const proxy = {
    handleRequest(req, res) {
      requests++
      if (req.url === '/fail-before') {
        throw Object.assign(new Error(`boom ${secret}`), { code: 'EFAIL' })
      }
      if (req.url === '/fail-after') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        res.write('partial')
        throw new Error(`after-headers ${secret}`)
      }
      const body = 'proxy-ok'
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(body.length) })
      res.end(body)
    },
    async handleUpgrade() {
      upgrades++
      throw Object.assign(new Error(`upgrade boom ${secret}`), { code: 'EUPGRADE' })
    },
  }
  const h = await startIngress({ config, proxy, log })
  t.after(() => h.close())
  const loginRes = await login(h.port, secret)
  assert.equal(loginRes.status, 303)
  const token = parseSetCookie(loginRes.setCookies[0]).value
  const cookie = `jdxb_session=${token}`

  const before = await httpRequest(h.port, { path: '/fail-before', headers: { cookie } })
  assert.equal(before.status, 500)
  assert.equal(before.headers['cache-control'], 'no-store')
  assert.equal(JSON.parse(before.body).code, 'JDXB_PROXY_ERROR')
  assert.ok(!before.body.includes(secret) && !before.body.includes('boom'))
  assert.match(log.text(), /jdxb ingress: proxy request failed/)
  assert.ok(!log.text().includes('EFAIL'))
  assert.ok(!log.text().includes(secret) && !log.text().includes('boom'))

  // 已发响应头后再抛错：ingress 销毁响应；客户端要么收到被截断的 200，要么连接错误，不能出现秘密或崩溃。
  let afterOutcome = null
  try {
    const partial = await httpRequest(h.port, { path: '/fail-after', headers: { cookie } })
    afterOutcome = `status:${partial.status}:${partial.body}`
    assert.equal(partial.status, 200)
    assert.ok(!partial.body.includes(secret))
  } catch (err) {
    afterOutcome = `error:${err.code || err.message}`
  }
  assert.ok(afterOutcome !== null)
  assert.ok(!String(afterOutcome).includes(secret) && !String(afterOutcome).includes('after-headers'))
  assert.match(log.text(), /jdxb ingress: proxy request failed\b/)

  // 升级处理抛错：socket 被销毁，不返回 101。
  const upgradeRaw = await collectRawUpgrade(h.port, '/ws', [['Cookie', cookie]])
  assert.ok(!/^HTTP\/1\.1 101/.test(upgradeRaw), 'failed upgrade must not return 101')
  assert.equal(upgrades, 1)
  assert.match(log.text(), /jdxb ingress: proxy upgrade failed/)
  assert.ok(!log.text().includes('EUPGRADE'))
  assert.ok(!log.text().includes(secret) && !log.text().includes('upgrade boom'))

  // listener 仍可用。
  const ok = await httpRequest(h.port, { path: '/ok', headers: { cookie } })
  assert.equal(ok.status, 200)
  assert.equal(ok.body, 'proxy-ok')
  assert.equal(requests, 3)
  assert.ok(!log.text().includes(secret))
})
