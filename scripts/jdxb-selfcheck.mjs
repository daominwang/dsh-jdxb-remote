#!/usr/bin/env node
// 节点小宝本地自检脚本（t6 独立验证配套；不修改生产代码、不读取任何真实节点小宝凭据、不调用任何节点小宝 API）。
// 运行：node scripts/jdxb-selfcheck.mjs
// 仅做本机回环 + 独立子进程纯 TCP 转发 + mock DSH 的本地模拟；
// 真实节点小宝公网映射、公网 DNS/TLS、真实 DSH 宿主、节点小宝头/流式/WS 行为均“待实测”，本脚本不声称通过。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import {
  PUBLIC_URL,
  PUBLIC_HOST,
  newSecret,
  withIsolatedEnv,
  startMockDsh,
  createMockHost,
  startStack,
  startSimulatedForwarder,
  externalRequest,
  externalRaw,
  httpRequest,
  loginVia,
  parseSetCookie,
  authedHeaders,
  cookieHeader,
  streamUpload,
  openRawUpgrade,
  tcpProbe,
  settle,
  sleep,
  rawHeaderValues,
  withNetworkInstrumentation,
  runStaticAudit,
  probeDefaultModuleLoad,
} from '../test/e2e/jdxb-independent.test.js'
import * as plugin from '../index.js'
import { JdxbCarrier, loadJdxbCarrierConfig } from '../src/carrier/jdxb/index.js'

const results = []
const sensitive = new Set()
const redact = (text) => {
  let out = String(text ?? '')
  for (const value of sensitive) {
    if (typeof value === 'string' && value.length >= 8) out = out.split(value).join('<redacted>')
  }
  return out
}
const remember = (value) => { if (typeof value === 'string' && value.length >= 8) sensitive.add(value); return value }
const recordSecret = (value) => { remember(value); return value }

async function check(id, title, fn) {
  try {
    await fn()
    results.push({ id, title, ok: true })
    process.stdout.write('[通过] ' + id + ' ' + title + '\n')
  } catch (error) {
    const detail = redact(error && error.message ? error.message : String(error))
    results.push({ id, title, ok: false, detail })
    process.stdout.write('[失败] ' + id + ' ' + title + '\n       ' + detail.split('\n').join('\n       ') + '\n')
  }
}

const mode = process.argv.includes('--quiet') ? 'quiet' : 'normal'
process.stdout.write('节点小宝本地独立自检（本地回环模拟；不代表真实节点小宝公网连通）\n')
process.stdout.write('环境：Node ' + process.version + ' / ' + process.platform + ' ' + process.arch + ' / cwd=' + process.cwd() + '\n\n')

// 1) 静态审计（默认准入无绕过、旧元数据/模块隔离、私有模式约束）
process.stdout.write('── 静态审计 ─────────────────────────────────────────────\n')
for (const r of runStaticAudit()) {
  if (r.ok) {
    results.push({ id: r.id, title: r.title, ok: true })
    process.stdout.write('[通过] ' + r.id + ' ' + r.title + '\n')
  } else {
    results.push({ id: r.id, title: r.title, ok: false, detail: r.detail })
    process.stdout.write('[失败] ' + r.id + ' ' + r.title + '\n       ' + redact(r.detail) + '\n')
  }
}

await check('M1', '子进程 registerHooks 实测：默认装配不加载旧 UUMit/frp/UI/client，仅注册 /jdxb-remote，不注册旧工具/选择器', async () => {
  const secret = recordSecret(newSecret())
  const probe = await probeDefaultModuleLoad(secret)
  assert.equal(probe.status.mode, 'jdxb')
  assert.equal(probe.status.state, 'listening')
  assert.equal(probe.status.listener.host, '127.0.0.1')
  assert.equal(probe.status.public_url, PUBLIC_URL)
  assert.equal(probe.status.public_mapping, 'unverified')
  assert.equal(probe.stopped.state, 'stopped')
  assert.equal(probe.tools, 0)
  assert.deepEqual(probe.provided, [])
  assert.deepEqual(probe.routes, [['prefix', '/jdxb-remote', 'anonymous']])
  const repoUrl = new URL('../', import.meta.url).href
  const localHits = probe.hits.filter((u) => u.startsWith(repoUrl))
  assert.ok(localHits.some((u) => u.endsWith('/src/carrier/jdxb/carrier.js')))
  assert.ok(localHits.some((u) => u.endsWith('/src/ingress/jdxb/index.js')))
  assert.ok(localHits.some((u) => u.endsWith('/src/proxy/loopback.js')))
  assert.ok(localHits.some((u) => u.endsWith('/src/proxy/inner-auth.js')))
  const forbidden = ['/src/agent.js', '/src/tool.js', '/src/tunnel.js', '/src/ui/routes.js', '/src/ui/static/', '/src/frp/', '/src/control/', '/client.js']
  assert.deepEqual(localHits.filter((u) => forbidden.some((p) => u.includes(p))), [])
  assert.ok(!JSON.stringify(probe.status).includes(secret))
  assert.ok(!probe.logs.join('\n').includes(secret))
})

process.stdout.write('\n── 本地模拟链路（mock DSH + 独立子进程纯 TCP 转发器）────────────\n')

await withIsolatedEnv(async () => {
  const secret = recordSecret(newSecret())
  const wrongSecret = recordSecret('wrong-' + crypto.randomBytes(24).toString('base64url'))
  const stack = await startStack({ secret, jdxb: { sessionTtlSec: 120 } })
  const { dsh, host, forwarder } = stack
  const ingressPort = stack.status.listener.port
  let token = null
  const extraForwarders = []
  const extraStops = []
  let blocker = null
  try {
    await check('C1', '默认节点小宝监听仅 127.0.0.1、状态 public_mapping=unverified、独立转发子进程、无旧工具/路由/注入事件', async () => {
      assert.equal(stack.status.mode, 'jdxb')
      assert.equal(stack.status.state, 'listening')
      assert.equal(stack.status.listener.host, '127.0.0.1')
      assert.equal(stack.status.listener.url, 'http://127.0.0.1:' + ingressPort + '/')
      assert.equal(stack.status.private_only, true)
      assert.equal(stack.status.public_mapping, 'unverified')
      assert.equal(stack.status.public_url, PUBLIC_URL)
      assert.equal(stack.status.ingress.scheme, 'https')
      assert.equal(stack.status.ingress.secureCookie, true)
      assert.equal(stack.status.ingress.sessionTtlSec, 120)
      assert.equal(stack.status.last_error, null)
      assert.ok(forwarder && forwarder.targetPort === ingressPort)
      assert.notEqual(forwarder.pid, process.pid)
      assert.equal(forwarder.host, '127.0.0.1')
      assert.deepEqual(host.tools, [])
      assert.deepEqual(host.provided, [])
      assert.deepEqual(host.routes.map((r) => [r.kind, r.path, r.auth]), [['prefix', '/jdxb-remote', 'anonymous']])
      assert.ok(host.injectCalls.every((d) => Array.isArray(d) && d.length === 1 && d[0] === 'connection.authentication'))
      assert.ok(!host.events.some((e) => String(e).includes('webserver/index-inject') || String(e).includes('client')))
      const logs = host.logs.join('\n')
      assert.ok(logs.includes('external mapping NOT verified'))
      assert.ok(logs.includes('public reachability is NOT verified'))
      assert.ok(!logs.includes(secret))
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)
    })

    await check('C2', '未认证/伪造身份头/命名空间：仅登录页与 POST session 可达，其余 303/401/404/405，不触达 DSH', async () => {
      const nav = await externalRequest(forwarder, { path: '/', headers: { accept: 'text/html' } })
      assert.equal(nav.status, 303)
      assert.equal(nav.headers.location, '/__jdxb/login')
      assert.equal(nav.headers['cache-control'], 'no-store')
      assert.deepEqual(nav.setCookies, [])
      const api = await externalRequest(forwarder, { path: '/api/private', headers: { accept: 'application/json' } })
      assert.equal(api.status, 401)
      assert.equal(JSON.parse(api.text).code, 'JDXB_AUTH_REQUIRED')
      const forged = await externalRequest(forwarder, {
        path: '/api/private',
        headers: { accept: 'application/json', cookie: 'attacker=1', origin: PUBLIC_URL, 'x-uumit-caller-type': 'owner', 'x-uumit-caller-id': 'aaaaaaaa-0000-4000-8000-00000000000a', 'x-uumit-public-host': PUBLIC_HOST, 'x-uumit-public-proto': 'https', 'x-forwarded-for': '127.0.0.1' },
      })
      assert.equal(forged.status, 401)
      const loginPage = await externalRequest(forwarder, { path: '/__jdxb/login', headers: { accept: 'text/html' } })
      assert.equal(loginPage.status, 200)
      assert.match(loginPage.headers['content-type'], /^text\/html; charset=utf-8$/i)
      assert.equal(loginPage.headers['cache-control'], 'no-store')
      assert.ok(loginPage.headers['content-security-policy'].includes("default-src 'none'"))
      assert.ok(loginPage.text.includes('method="post" action="/__jdxb/session"'))
      assert.ok(loginPage.text.includes('name="access_secret"'))
      assert.ok(!/<script/i.test(loginPage.text) && !/\b(?:src|href)\s*=/i.test(loginPage.text))
      assert.ok(!loginPage.text.includes(secret))
      const cases = [
        ['POST', '/__jdxb/login', 405],
        ['GET', '/__jdxb/session', 405],
        ['GET', '/__jdxb/unknown', 404],
        ['GET', '/__jdxb', 404],
      ]
      for (const [method, path, status] of cases) {
        const r = await externalRequest(forwarder, { method, path, headers: { accept: 'application/json' }, body: method === 'POST' ? 'x=1' : undefined })
        assert.equal(r.status, status, method + ' ' + path)
        assert.equal(r.headers['cache-control'], 'no-store')
        assert.deepEqual(r.setCookies, [])
      }
      const encoded = await externalRequest(forwarder, { path: '/__jdxb%2flogin', headers: { accept: 'text/html' } })
      assert.equal(encoded.status, 200)
      assert.ok(encoded.text.includes('action="/__jdxb/session"'))
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)
      assert.equal(dsh.state.upgrades.length, 0)
    })

    await check('C3', '错误秘密 401；正确登录 303 签发签名 jdxb_session：HttpOnly/SameSite=Strict/Path=/、https 带 Secure、Max-Age=120、无 Domain、值不含秘密', async () => {
      const bad = await loginVia(forwarder, wrongSecret)
      assert.equal(bad.status, 401)
      assert.equal(JSON.parse(bad.text).code, 'JDXB_AUTH_FAILED')
      assert.deepEqual(bad.setCookies, [])
      assert.equal(dsh.state.requests.length, 0)
      const login = await loginVia(forwarder, secret)
      assert.equal(login.status, 303)
      assert.equal(login.headers.location, '/')
      assert.equal(login.headers['cache-control'], 'no-store')
      assert.equal(login.setCookies.length, 1)
      assert.equal(dsh.state.requests.length, 0, '登录兑换不触达 DSH')
      assert.equal(dsh.state.exchanges.length, 0)
      const cookie = parseSetCookie(login.setCookies[0])
      token = recordSecret(cookie.value)
      assert.equal(cookie.name, 'jdxb_session')
      assert.ok(!cookie.value.includes(secret))
      assert.equal(cookie.attrs.get('max-age'), '120')
      assert.ok(cookie.attrs.has('httponly'))
      assert.equal(cookie.attrs.get('samesite'), 'Strict')
      assert.equal(cookie.attrs.get('path'), '/')
      assert.ok(cookie.attrs.has('secure'))
      assert.ok(!cookie.attrs.has('domain'))
      const claims = JSON.parse(Buffer.from(cookie.value.split('.')[0], 'base64url').toString('utf8'))
      assert.equal(claims.v, 1)
      assert.equal(claims.exp - claims.iat, 120000)
      assert.ok(!JSON.stringify(claims).includes(secret))
    })

    await check('C4', '合法会话经原 proxy/InnerAuth 转发：首页注入保留、DSH 只见内部 Cookie 与单个远程标记；重复/混合伪造头全部清除', async () => {
      const page = await externalRequest(forwarder, {
        path: '/',
        headers: { accept: 'text/html', cookie: 'other=1; ' + cookieHeader(token), origin: PUBLIC_URL, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'x-uumit-caller-type': 'user', 'x-forwarded-for': '203.0.113.77' },
      })
      assert.equal(page.status, 200)
      assert.ok(page.text.includes('mock-dsh-home-marker'))
      assert.ok(page.text.includes('window.__DSH_TRANSPORT__'))
      assert.equal(page.headers['x-uumit-tunnel'], '1')
      assert.equal(page.headers['set-cookie'], undefined)
      assert.equal(page.headers.etag, undefined)
      assert.equal(dsh.state.exchanges.length, 1)
      assert.equal(dsh.state.requests.length, 1)
      const first = dsh.state.requests[0]
      assert.equal(first.headers.cookie, 'dsh-auth-verify=s1')
      assert.equal(first.headers['x-uumit-dsh-remote'], '1')
      assert.equal(first.headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(first.headers['x-forwarded-proto'], 'https')
      assert.equal(first.headers['x-forwarded-for'], undefined)
      const fakeId = 'bbbbbbbb-0000-4000-8000-00000000000b'
      const raw = await externalRaw(forwarder, {
        path: '/api/echo?selfcheck=raw',
        headers: [
          ['Host', PUBLIC_HOST],
          ['Accept', 'application/json'],
          ['Origin', PUBLIC_URL],
          ['Sec-Fetch-Site', 'same-origin'],
          ['Cookie', 'attacker=1; ' + cookieHeader(token) + '; other=2'],
          ['Cookie', 'attacker2=3'],
          ['X-UUMit-Caller-Type', 'owner'],
          ['x-uumit-caller-type', 'user'],
          ['X-UUMit-Caller-ID', fakeId],
          ['X-UUMit-Grant-ID', 'cccccccc-0000-4000-8000-00000000000c'],
          ['X-UUMit-Public-Host', 'evil.example.test'],
          ['x-uumit-public-host', 'evil2.example.test'],
          ['X-UUMit-Public-Proto', 'http'],
          ['X-UUMit-Extra', 'forged-extra'],
          ['X-Forwarded-For', '203.0.113.1'],
          ['x-forwarded-for', '203.0.113.2'],
          ['X-Forwarded-Host', 'evil.example.test'],
          ['X-Forwarded-Proto', 'http'],
          ['Forwarded', 'for=203.0.113.1;proto=http'],
          ['forwarded', 'for=203.0.113.2'],
          ['X-Real-IP', '203.0.113.3'],
          ['Via', '1.1 evil-proxy'],
          ['Proxy-Authorization', 'Basic Zm9vOnNlY3JldA=='],
          ['Proxy-Connection', 'keep-alive'],
          ['True-Client-IP', '203.0.113.5'],
          ['Connection', 'close'],
        ],
      })
      assert.equal(raw.status, 200, raw.text.slice(0, 200))
      const echo = JSON.parse(raw.text)
      assert.equal(echo.url, '/api/echo?selfcheck=raw')
      assert.equal(echo.headers.cookie, 'dsh-auth-verify=s1')
      assert.deepEqual(rawHeaderValues(echo.rawHeaders, 'cookie'), ['dsh-auth-verify=s1'])
      assert.equal(echo.headers['x-uumit-dsh-remote'], '1')
      assert.deepEqual(rawHeaderValues(echo.rawHeaders, 'x-uumit-dsh-remote'), ['1'])
      assert.deepEqual(Object.keys(echo.headers).filter((k) => k.startsWith('x-uumit-')), ['x-uumit-dsh-remote'])
      assert.equal(echo.headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(echo.headers['x-forwarded-proto'], 'https')
      for (const forbidden of ['x-uumit-caller-type', 'x-uumit-caller-id', 'x-uumit-grant-id', 'x-uumit-public-host', 'x-uumit-public-proto', 'x-uumit-extra', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'via', 'proxy-authorization', 'proxy-connection', 'true-client-ip', 'origin']) {
        if (forbidden === 'x-forwarded-host' || forbidden === 'x-forwarded-proto') continue
        assert.equal(echo.headers[forbidden], undefined, 'DSH 不应见 ' + forbidden)
      }
      assert.equal(echo.headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(echo.headers['x-forwarded-proto'], 'https')
      const seen = JSON.stringify({ h: echo.headers, r: echo.rawHeaders })
      for (const leaked of [fakeId, 'cccccccc-0000-4000-8000-00000000000c', 'evil.example.test', 'evil2.example.test', 'forged-extra', 'Zm9vOnNlY3JldA', '203.0.113', 'attacker=', token, secret]) {
        assert.ok(!seen.includes(leaked), 'DSH 收到内容泄露: ' + leaked.slice(0, 12))
      }
      assert.equal(dsh.state.exchanges.length, 1, 'InnerAuth 内部凭据缓存复用')
      assert.equal(dsh.state.requests.length, 2)
    })

    await check('C5', 'Origin/publicUrl 失配 fail closed（HTTP 与 Upgrade 均 403，不触达 DSH）；合法 Origin 仍可用', async () => {
      const beforeReq = dsh.state.requests.length
      const beforeUp = dsh.state.upgrades.length
      for (const origin of ['https://evil.example.test', 'http://dsh.example.test', 'https://dsh.example.test:8443', 'https://user:pass@dsh.example.test', 'null']) {
        const r = await externalRequest(forwarder, { path: '/api/echo?bad-origin=1', headers: authedHeaders(token, { accept: 'application/json', origin }) })
        assert.equal(r.status, 403, 'Origin ' + origin + ' 应 403')
        assert.equal(r.headers['cache-control'], 'no-store')
        assert.ok(!r.text.includes(token) && !r.text.includes(secret))
      }
      const dup = await externalRaw(forwarder, { path: '/api/echo', headers: [['Host', PUBLIC_HOST], ['Accept', 'application/json'], ['Origin', PUBLIC_URL], ['origin', 'https://evil.example.test'], ['Sec-Fetch-Site', 'same-origin'], ['Cookie', cookieHeader(token)], ['Connection', 'close']] })
      assert.equal(dup.status, 403, '重复 Origin 应拒绝')
      assert.equal(dsh.state.requests.length, beforeReq)
      const key = crypto.randomBytes(16).toString('base64')
      const badWs = await openRawUpgrade(forwarder.port, { path: '/ws/echo', headers: [['Host', PUBLIC_HOST], ['Upgrade', 'websocket'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Key', key], ['Sec-WebSocket-Version', '13'], ['Origin', 'https://evil.example.test'], ['Cookie', cookieHeader(token)]] })
      assert.equal(badWs.status, 403)
      await badWs.waitClosed()
      badWs.close()
      assert.equal(dsh.state.upgrades.length, beforeUp)
      assert.equal(dsh.state.upgradeRejects.length, 0)
      assert.equal(dsh.state.requests.length, beforeReq)
      const ok = await externalRequest(forwarder, { path: '/api/echo?origin-ok=1', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(ok.status, 200)
      assert.equal(dsh.state.requests.length, beforeReq + 1)
    })

    await check('C6', '大请求体（3MiB+137 chunked 流式上传）与 1MiB 二进制响应 SHA-256 完整；流式 chunked 响应分片渐进到达（非整包缓冲）', async () => {
      const big = Buffer.allocUnsafe(3 * 1024 * 1024 + 137)
      for (let i = 0; i < big.length; i++) big[i] = (i * 73 + (i >> 8) * 19 + 11) & 0xff
      const bigHash = crypto.createHash('sha256').update(big).digest('hex')
      const up = await streamUpload(forwarder, { path: '/api/upload?selfcheck=1', headers: authedHeaders(token, { accept: 'application/json', 'content-type': 'application/octet-stream' }), body: big })
      assert.equal(up.status, 200, up.text.slice(0, 160))
      const upJson = JSON.parse(up.text)
      assert.equal(upJson.bytes, big.length)
      assert.equal(upJson.sha256, bigHash)
      assert.equal(upJson.headers['transfer-encoding'], 'chunked')
      assert.equal(upJson.headers.cookie, 'dsh-auth-verify=s1')
      const bin = await externalRequest(forwarder, { path: '/api/binary', headers: authedHeaders(token, { accept: '*/*' }) })
      assert.equal(bin.status, 200)
      assert.equal(bin.headers['set-cookie'], undefined)
      assert.equal(bin.bodyBuffer.length, dsh.state.binary.bytes)
      assert.equal(crypto.createHash('sha256').update(bin.bodyBuffer).digest('hex'), dsh.state.binary.sha256)
      const stream = await externalRequest(forwarder, { path: '/api/stream?id=selfcheck-stream&chunks=4&gap=180', headers: authedHeaders(token, { accept: 'text/event-stream' }) })
      assert.equal(stream.status, 200)
      assert.match(stream.headers['content-type'], /^text\/event-stream/)
      assert.equal(stream.headers['set-cookie'], undefined)
      let expected = ''
      for (let i = 0; i < 4; i++) expected += 'data:chunk-' + i + ':selfcheck-stream\n\n'
      assert.equal(stream.text, expected)
      assert.ok(stream.chunks.length >= 3, '应分多个分片到达，实际 ' + stream.chunks.length)
      const span = stream.chunks[stream.chunks.length - 1].at - stream.chunks[0].at
      assert.ok(stream.chunks[0].at < 350, '首片应快速到达，实际 ' + stream.chunks[0].at + 'ms')
      assert.ok(span >= 350, '首尾片时间跨度应证明未整包缓冲，实际 ' + span + 'ms')
      assert.ok(!stream.chunks[0].data.toString('utf8').includes('chunk-3'))
      const sr = dsh.state.streams.find((s) => s.id === 'selfcheck-stream')
      assert.ok(sr && sr.completed && !sr.aborted)
    })

    await check('C7', 'WebSocket：未认证/篡改 Cookie 入口 401 不触达 DSH；有效会话 + 伪造重复头升级 101，双向字节与 DSH 侧仅内部凭据/标记', async () => {
      const keyBad = crypto.randomBytes(16).toString('base64')
      const base = [['Host', PUBLIC_HOST], ['Upgrade', 'websocket'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Key', keyBad], ['Sec-WebSocket-Version', '13'], ['Origin', PUBLIC_URL]]
      const unauth = await openRawUpgrade(forwarder.port, { path: '/ws/echo', headers: base })
      assert.equal(unauth.status, 401)
      assert.equal(unauth.headers['cache-control'], 'no-store')
      await unauth.waitClosed()
      unauth.close()
      const tampered = recordSecret(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))
      const bad = await openRawUpgrade(forwarder.port, { path: '/ws/echo', headers: [...base, ['Cookie', cookieHeader(tampered)]] })
      assert.equal(bad.status, 401)
      await bad.waitClosed()
      bad.close()
      assert.equal(dsh.state.upgrades.length, 0)
      assert.equal(dsh.state.upgradeRejects.length, 0)
      const key = crypto.randomBytes(16).toString('base64')
      const expectedAccept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      const ws = await openRawUpgrade(forwarder.port, {
        path: '/ws/echo',
        headers: [
          ['Host', PUBLIC_HOST],
          ['Upgrade', 'websocket'],
          ['Connection', 'Upgrade'],
          ['Sec-WebSocket-Key', key],
          ['Sec-WebSocket-Version', '13'],
          ['Origin', PUBLIC_URL],
          ['Cookie', 'attacker=1; ' + cookieHeader(token)],
          ['X-UUMit-Caller-Type', 'user'],
          ['x-uumit-caller-type', 'owner'],
          ['X-UUMit-Grant-ID', 'dddddddd-0000-4000-8000-00000000000d'],
          ['X-Forwarded-For', '203.0.113.9'],
          ['Forwarded', 'for=203.0.113.10'],
        ],
      })
      try {
        assert.equal(ws.status, 101, ws.statusLine)
        assert.equal(ws.headers['sec-websocket-accept'], expectedAccept)
        await ws.waitFor((buf) => buf.includes(Buffer.from('DSH-HELLO\r\n')))
        const p1 = Buffer.concat([Buffer.from([0x00, 0x01, 0xff, 0x7f]), Buffer.from('selfcheck-ws-1')])
        ws.send(p1)
        await ws.waitFor((buf) => buf.includes(p1))
        const p2 = crypto.randomBytes(129)
        ws.send(p2)
        await ws.waitFor((buf) => buf.includes(p2))
        assert.equal(dsh.state.upgrades.length, 1)
        assert.equal(dsh.state.upgradeRejects.length, 0)
        const up = dsh.state.upgrades[0]
        assert.equal(up.pathname, '/ws/echo')
        assert.equal(up.headers.cookie, 'dsh-auth-verify=s1')
        assert.deepEqual(rawHeaderValues(up.rawHeaders, 'cookie'), ['dsh-auth-verify=s1'])
        assert.equal(up.headers['x-uumit-dsh-remote'], '1')
        assert.equal(up.headers['x-forwarded-host'], PUBLIC_HOST)
        assert.equal(up.headers['x-forwarded-proto'], 'https')
        assert.equal(up.headers['x-uumit-caller-type'], undefined)
        assert.equal(up.headers['x-uumit-grant-id'], undefined)
        assert.equal(up.headers['x-forwarded-for'], undefined)
        assert.equal(up.headers.forwarded, undefined)
        const upText = JSON.stringify({ h: up.headers, r: up.rawHeaders })
        assert.ok(!upText.includes('203.0.113') && !upText.includes('dddddddd-0000-4000-8000-00000000000d') && !upText.includes(token) && !upText.includes(secret) && !upText.includes('attacker='))
      } finally {
        ws.close()
      }
    })

    await check('C8', '本机状态路由保护：经 ingress 远程访问 403；本机直连 DSH 仅回环 Host+DSH 凭据+无远程标记才 200 且只输出安全摘要', async () => {
      const remote = await externalRequest(forwarder, { path: '/jdxb-remote/api/status', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(remote.status, 403)
      assert.equal(JSON.parse(remote.text).error.code, 'FORBIDDEN')
      assert.ok(!remote.text.includes(secret) && !remote.text.includes(token))
      const remotePage = await externalRequest(forwarder, { path: '/jdxb-remote/', headers: authedHeaders(token, { accept: 'text/html' }) })
      assert.equal(remotePage.status, 403)
      const hostHeader = '127.0.0.1:' + dsh.port
      const local = await httpRequest({ port: dsh.port, path: '/jdxb-remote/api/status', headers: { host: hostHeader, cookie: dsh.internalCookie(), accept: 'application/json' } })
      assert.equal(local.status, 200)
      const json = JSON.parse(local.text)
      assert.equal(json.ok, true)
      assert.equal(json.data.mode, 'jdxb')
      assert.equal(json.data.state, 'listening')
      assert.equal(json.data.private_only, true)
      assert.equal(json.data.public_mapping, 'unverified')
      assert.equal(json.data.listener.host, '127.0.0.1')
      assert.ok(!local.text.includes(secret) && !local.text.includes(token) && !local.text.includes('dsh-auth-verify=') && !local.text.includes('jdxb_session'))
      const noCookie = await externalRequest({ port: dsh.port }, { path: '/jdxb-remote/api/status', headers: { host: hostHeader, accept: 'application/json' } })
      assert.equal(noCookie.status, 401)
      const publicHost = await externalRequest({ port: dsh.port }, { path: '/jdxb-remote/api/status', headers: { host: PUBLIC_HOST, cookie: dsh.internalCookie(), accept: 'application/json' } })
      assert.equal(publicHost.status, 403)
      const remoteMarker = await externalRequest({ port: dsh.port }, { path: '/jdxb-remote/api/status', headers: { host: hostHeader, cookie: dsh.internalCookie(), 'x-uumit-dsh-remote': '1', accept: 'application/json' } })
      assert.equal(remoteMarker.status, 403)
    })

    await check('C9', '会话篡改、畸形、重复 Cookie、错 Cookie 名与查询参数令牌均 401 且不触达 DSH；额外无关 Cookie 不干扰有效会话', async () => {
      const beforeReq = dsh.state.requests.length
      const tamperedSig = recordSecret(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))
      const badTokens = [tamperedSig, 'aaaa.bbbb', token + '.extra', '.']
      for (const bad of badTokens) {
        const r = await externalRequest(forwarder, { path: '/api/echo', headers: { accept: 'application/json', cookie: cookieHeader(bad) } })
        assert.equal(r.status, 401)
        assert.equal(r.headers['cache-control'], 'no-store')
        assert.deepEqual(r.setCookies, [])
      }
      const dup = await externalRequest(forwarder, { path: '/api/echo', headers: { accept: 'application/json', cookie: 'jdxb_session=one; ' + cookieHeader(token) } })
      assert.equal(dup.status, 401)
      const wrongName = await externalRequest(forwarder, { path: '/api/echo', headers: { accept: 'application/json', cookie: 'session=' + token } })
      assert.equal(wrongName.status, 401)
      const query = await externalRequest(forwarder, { path: '/api/echo?jdxb_session=' + encodeURIComponent(token), headers: { accept: 'application/json' } })
      assert.equal(query.status, 401)
      assert.equal(dsh.state.requests.length, beforeReq)
      const extraCookies = await externalRequest(forwarder, { path: '/api/echo?extra-cookies=1', headers: { accept: 'application/json', cookie: 'a=1; ' + cookieHeader(token) + '; b=2' } })
      assert.equal(extraCookies.status, 200)
      assert.equal(dsh.state.requests.length, beforeReq + 1)
    })

    await check('C10', '端口占用 fail closed：固定端口被占时 state=error、code=EADDRINUSE、无 listener、不换端口/不降级、blocker 未受影响', async () => {
      blocker = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('blocker-still-here') })
      await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen(0, '127.0.0.1', resolve) })
      const busyPort = blocker.address().port
      const hostBusy = createMockHost({ dsh })
      const stopBusy = plugin.apply(hostBusy.ctx, { jdxb: { publicUrl: PUBLIC_URL, accessSecret: newSecret(), ingressPort: busyPort } })
      extraStops.push(stopBusy)
      assert.equal(typeof stopBusy, 'function')
      const st = await stopBusy.ready
      assert.equal(st.state, 'error')
      assert.equal(st.listener, null)
      assert.equal(st.last_error.code, 'EADDRINUSE')
      assert.deepEqual(hostBusy.tools, [])
      assert.deepEqual(hostBusy.routes.map((r) => r.path), ['/jdxb-remote'])
      const blocked = await httpRequest({ port: busyPort, path: '/', headers: { host: '127.0.0.1:' + busyPort } })
      assert.equal(blocked.status, 200)
      assert.equal(blocked.text, 'blocker-still-here')
      const stopped = await stopBusy()
      assert.equal(stopped.state, 'stopped')
      assert.equal(stopped.listener, null)
      assert.equal(hostBusy.unregistered(), 1)
      await new Promise((resolve) => { blocker.close(() => resolve()); if (typeof blocker.closeAllConnections === 'function') { try { blocker.closeAllConnections() } catch {} } })
      blocker = null
    })

    await check('C11', '模拟转发进程中断重连：插件 listener 不变，旧会话经新转发进程仍可用且 InnerAuth 复用；停服后端口关闭/请求失败；同秘密重启旧会话仍有效', async () => {
      const beforeReq = dsh.state.requests.length
      const beforeEx = dsh.state.exchanges.length
      await forwarder.stop()
      assert.equal(stack.stop.status().state, 'listening')
      const fwd2 = await startSimulatedForwarder(ingressPort)
      extraForwarders.push(fwd2)
      assert.notEqual(fwd2.pid, forwarder.pid)
      const afterReconnect = await externalRequest(fwd2, { path: '/api/echo?after-forwarder-restart=1', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(afterReconnect.status, 200)
      assert.equal(dsh.state.requests.length, beforeReq + 1)
      assert.equal(dsh.state.exchanges.length, beforeEx, '仅转发进程变化不应重新兑换内部凭据')
      assert.equal(JSON.parse(afterReconnect.text).headers.cookie, 'dsh-auth-verify=s1')
      const stopped = await stack.stop()
      assert.equal(stopped.state, 'stopped')
      assert.equal(stopped.listener, null)
      assert.equal(host.unregistered(), 1)
      const probe = await tcpProbe(ingressPort)
      assert.equal(probe.connected, false)
      assert.equal(probe.code, 'ECONNREFUSED')
      const viaDead = await settle(externalRequest(fwd2, { path: '/api/echo', headers: authedHeaders(token, { accept: 'application/json' }) }))
      assert.equal(viaDead.ok, false)
      assert.equal(dsh.state.requests.length, beforeReq + 1)
      // 同秘密、同固定端口重启：旧会话仍有效，新 InnerAuth 重新兑换内部凭据。
      const stop2 = plugin.apply(host.ctx, { jdxb: { publicUrl: PUBLIC_URL, accessSecret: secret, ingressPort, sessionTtlSec: 120 } })
      extraStops.push(stop2)
      assert.equal(typeof stop2, 'function')
      const ready2 = await stop2.ready
      assert.equal(ready2.state, 'listening', JSON.stringify(ready2.last_error))
      assert.equal(ready2.listener.port, ingressPort)
      const fwd3 = await startSimulatedForwarder(ingressPort)
      extraForwarders.push(fwd3)
      const afterRestart = await externalRequest(fwd3, { path: '/api/echo?after-plugin-restart=1', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(afterRestart.status, 200, '同秘密重启后旧签名会话应仍有效')
      assert.equal(dsh.state.exchanges.length, beforeEx + 1)
      assert.equal(dsh.state.requests.length, beforeReq + 2)
      assert.equal(JSON.parse(afterRestart.text).headers.cookie, 'dsh-auth-verify=s2')
      const stopped2 = await stop2()
      assert.equal(stopped2.state, 'stopped')
      // 轮换秘密重启：旧会话失效、旧秘密不可登录、新秘密可用。
      const rotated = recordSecret(newSecret())
      const stop3 = plugin.apply(host.ctx, { jdxb: { publicUrl: PUBLIC_URL, accessSecret: rotated, ingressPort, sessionTtlSec: 120 } })
      extraStops.push(stop3)
      assert.equal(typeof stop3, 'function')
      const ready3 = await stop3.ready
      assert.equal(ready3.state, 'listening', JSON.stringify(ready3.last_error))
      const fwd4 = await startSimulatedForwarder(ingressPort)
      extraForwarders.push(fwd4)
      const oldSession = await externalRequest(fwd4, { path: '/api/echo?after-rotation=old', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(oldSession.status, 401, '轮换秘密后旧会话必须失效')
      assert.equal(dsh.state.requests.length, beforeReq + 2)
      const oldLogin = await loginVia(fwd4, secret)
      assert.equal(oldLogin.status, 401)
      const newLogin = await loginVia(fwd4, rotated)
      assert.equal(newLogin.status, 303)
      const tokenRot = recordSecret(parseSetCookie(newLogin.setCookies[0]).value)
      const newOk = await externalRequest(fwd4, { path: '/api/echo?after-rotation=new', headers: authedHeaders(tokenRot, { accept: 'application/json' }) })
      assert.equal(newOk.status, 200)
      assert.equal(dsh.state.requests.length, beforeReq + 3)
      assert.equal(JSON.parse(newOk.text).headers.cookie, 'dsh-auth-verify=s3')
      const stopped3 = await stop3()
      assert.equal(stopped3.state, 'stopped')
      const logs = host.logs.join('\n')
      for (const s of [secret, rotated, token, tokenRot, 'jdxb_session=', 'dsh-auth-verify=']) assert.ok(!logs.includes(s), '日志不得含敏感值')
      assert.deepEqual(host.tools, [])
      assert.deepEqual(host.provided, [])
    })
  } finally {
    for (const fwd of extraForwarders) { try { await fwd.stop() } catch {} }
    for (const s of extraStops.reverse()) { try { await s() } catch {} }
    if (blocker) { try { await new Promise((resolve) => { try { blocker.close(() => resolve()) } catch { resolve() } }) } catch {} }
    try { await stack.close() } catch {}
  }
})

await check('C12', '短 TTL 会话过期：TTL=1s 签发后立即可用，约 1.3s 后旧 Cookie 401 且不触达 DSH', async () => {
  const secret = recordSecret(newSecret())
  const stack = await startStack({ secret, jdxb: { sessionTtlSec: 1 } })
  try {
    const login = await loginVia(stack.forwarder, secret)
    assert.equal(login.status, 303)
    const cookie = parseSetCookie(login.setCookies[0])
    assert.equal(cookie.attrs.get('max-age'), '1')
    const token = recordSecret(cookie.value)
    const fresh = await externalRequest(stack.forwarder, { path: '/api/echo?fresh=1', headers: authedHeaders(token, { accept: 'application/json' }) })
    assert.equal(fresh.status, 200)
    assert.equal(stack.dsh.state.requests.length, 1)
    await sleep(1300)
    const expired = await externalRequest(stack.forwarder, { path: '/api/echo?expired=1', headers: authedHeaders(token, { accept: 'application/json' }) })
    assert.equal(expired.status, 401)
    assert.equal(JSON.parse(expired.text).code, 'JDXB_AUTH_REQUIRED')
    assert.equal(stack.dsh.state.requests.length, 1, '过期会话不得触达 DSH')
  } finally {
    await stack.close()
  }
})

await check('C13', '登录退避：连续 3 次失败（含换伪造 XFF）后错误秘密 429+Retry-After 且不触达 DSH；退避期内正确秘密仍可登录并复位', async () => {
  const secret = recordSecret(newSecret())
  const stack = await startStack({ secret })
  try {
    for (let i = 0; i < 3; i++) {
      const wrong = recordSecret('wrong-' + i + '-' + crypto.randomBytes(12).toString('base64url'))
      const r = await loginVia(stack.forwarder, wrong, { 'x-forwarded-for': '203.0.113.' + (30 + i), 'x-real-ip': '203.0.113.' + (40 + i) })
      assert.equal(r.status, 401, '第 ' + (i + 1) + ' 次错误应 401')
      assert.deepEqual(r.setCookies, [])
    }
    const wrong = recordSecret('wrong-limited-' + crypto.randomBytes(12).toString('base64url'))
    const limited = await loginVia(stack.forwarder, wrong, { 'x-forwarded-for': '198.51.100.99' })
    assert.equal(limited.status, 429)
    assert.equal(JSON.parse(limited.text).code, 'JDXB_RATE_LIMITED')
    assert.equal(limited.headers['cache-control'], 'no-store')
    assert.ok(Number(limited.headers['retry-after']) >= 1)
    assert.deepEqual(limited.setCookies, [])
    assert.equal(stack.dsh.state.requests.length, 0)
    assert.equal(stack.dsh.state.exchanges.length, 0)
    const ok = await loginVia(stack.forwarder, secret, { 'x-forwarded-for': '198.51.100.98' })
    assert.equal(ok.status, 303, '退避期内正确秘密应可登录，不应被远端失败洪泛锁死')
    assert.equal(ok.setCookies.length, 1)
    assert.equal(stack.dsh.state.requests.length, 0)
    const logs = stack.host.logs.join('\n')
    assert.ok(!logs.includes(secret) && !logs.includes('jdxb_session='))
  } finally {
    await stack.close()
  }
})

await check('C14', 'carrier handler 异常隔离：同步抛错/Promise 拒绝返回固定 500 JSON，日志不含异常消息/请求头，listener 保持 listening 并继续服务', async () => {
  const entries = []
  const thrown = recordSecret('SENSITIVE_HANDLER_MESSAGE_' + crypto.randomBytes(8).toString('hex'))
  const headerSecret = recordSecret('HEADER_SENSITIVE_' + crypto.randomBytes(8).toString('hex'))
  let mode = 'throw'
  const handler = {
    request(req, res) {
      if (mode === 'throw') throw new Error(thrown)
      if (mode === 'reject') return Promise.reject(new Error(thrown))
      const body = JSON.stringify({ ok: true, probe: req.headers['x-probe'] || null })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
    },
    upgrade() { throw new Error(thrown) },
  }
  const carrier = new JdxbCarrier({ config: loadJdxbCarrierConfig({ ingressPort: 0, publicUrl: PUBLIC_URL }, {}), handler, log: { warn: (...a) => entries.push(a.join(' ')), info: () => {} } })
  carrier.on('error', () => {})
  const started = await carrier.start()
  assert.equal(started.state, 'listening')
  const addr = carrier.address()
  let forwarder = null
  try {
    forwarder = await startSimulatedForwarder(addr.port)
    for (const m of ['throw', 'reject']) {
      mode = m
      const r = await externalRequest(forwarder, { path: '/fail?m=' + m, headers: { accept: 'application/json', 'x-probe': headerSecret, cookie: 'jdxb_session=not-real-sensitive' } })
      assert.equal(r.status, 500)
      assert.equal(r.text, '{"error":"JDXB_CARRIER_HANDLER_ERROR"}')
      assert.equal(r.headers['cache-control'], 'no-store')
      assert.equal(carrier.snapshot().state, 'listening')
      mode = 'ok'
      const ok = await externalRequest(forwarder, { path: '/ok?after=' + m, headers: { 'x-probe': headerSecret } })
      assert.equal(ok.status, 200)
      assert.equal(JSON.parse(ok.text).probe, headerSecret)
    }
    const key = crypto.randomBytes(16).toString('base64')
    const wsOutcome = await settle(openRawUpgrade(forwarder.port, { path: '/ws', timeout: 2500, headers: [['Host', PUBLIC_HOST], ['Upgrade', 'websocket'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Key', key], ['Sec-WebSocket-Version', '13'], ['X-Probe', headerSecret]] }))
    if (wsOutcome.ok) { assert.notEqual(wsOutcome.value.status, 101); wsOutcome.value.close() }
    assert.equal(carrier.snapshot().state, 'listening')
    const logs = entries.join('\n')
    assert.match(logs, /节点小宝 carrier: request handler failed/)
    assert.match(logs, /节点小宝 carrier: upgrade handler failed/)
    for (const s of [thrown, headerSecret, 'not-real-sensitive']) assert.ok(!logs.includes(s), '日志不得含敏感数据')
  } finally {
    if (forwarder) { try { await forwarder.stop() } catch {} }
    try { await carrier.stop() } catch {}
  }
})

await check('C15', '零外联观测：默认启动/登录/认证转发期间底层连接只到 127.0.0.1 的本地模拟转发器与 mock DSH，无 UUMit/fetch/TLS 外部调用', async () => {
  const secret = recordSecret(newSecret())
  await withNetworkInstrumentation(async (log) => {
    const stack = await startStack({ secret, jdxb: { sessionTtlSec: 60 } })
    try {
      assert.equal(stack.status.state, 'listening')
      assert.deepEqual(log.tcp, [])
      assert.deepEqual(log.http, [])
      assert.deepEqual(log.https, [])
      assert.deepEqual(log.fetch, [])
      assert.deepEqual(log.tls, [])
      const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'])
      for (const h of log.dns) assert.ok(loopbackHosts.has(String(h)), '仅允许回环绑定解析: ' + h)
      const login = await loginVia(stack.forwarder, secret)
      assert.equal(login.status, 303)
      assert.equal(stack.dsh.state.requests.length, 0)
      const token = recordSecret(parseSetCookie(login.setCookies[0]).value)
      const echo = await externalRequest(stack.forwarder, { path: '/api/echo?spy=1', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(echo.status, 200)
      assert.equal(stack.dsh.state.requests.length, 1)
      const allowedPorts = new Set([stack.forwarder.port, stack.dsh.port])
      assert.ok(log.tcp.length >= 2)
      for (const c of log.tcp) {
        assert.equal(c.pipe, null)
        assert.ok(loopbackHosts.has(String(c.host)), 'TCP 目标必须回环: ' + JSON.stringify(c))
        assert.ok(allowedPorts.has(Number(c.port)), 'TCP 端口仅允许模拟转发器/mock DSH: ' + JSON.stringify(c))
      }
      const allHttp = [...log.http.map((x) => ({ proto: 'http', ...x })), ...log.https.map((x) => ({ proto: 'https', ...x }))]
      assert.ok(allHttp.length >= 2)
      for (const r of allHttp) {
        assert.ok(loopbackHosts.has(String(r.host)), 'HTTP 目标必须回环: ' + JSON.stringify(r))
        assert.ok(allowedPorts.has(Number(r.port)), 'HTTP 端口仅允许模拟转发器/mock DSH: ' + JSON.stringify(r))
      }
      assert.equal(log.https.length, 0)
      assert.deepEqual(log.fetch, [])
      assert.deepEqual(log.tls, [])
      for (const h of log.dns) assert.ok(loopbackHosts.has(String(h)), '不得解析非回环主机: ' + h)
      const hosts = [...log.tcp.map((c) => c.host), ...allHttp.map((r) => r.host), ...log.fetch.map((f) => f.url), ...log.dns, ...log.tls.map((t) => t.host)].join(' ').toLowerCase()
      assert.ok(!hosts.includes('uumit') && !hosts.includes('xiaobao') && !hosts.includes('nodejdxb'), '不应出现 UUMit/节点小宝服务目标: ' + hosts)
    } finally {
      await stack.close()
    }
  })
})

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)
process.stdout.write('\n── 结果汇总 ─────────────────────────────────────────────\n')
process.stdout.write('本地模拟检查：' + passed + ' 通过 / ' + failed.length + ' 失败（共 ' + results.length + ' 项）\n')
if (failed.length) {
  for (const f of failed) process.stdout.write('  失败 ' + f.id + '：' + redact(f.detail) + '\n')
}
process.stdout.write('\n── 真实环境项（未实测，待用户明确授权并提供真实环境/接入资料）──────────\n')
for (const item of [
  '真实节点小宝公网映射连通性、公网域名/DNS/证书/TLS 与固定端口映射：待实测',
  '真实节点小宝对请求头（Host/Origin/Cookie/X-Forwarded-*/Upgrade）、流式/大请求体/WebSocket 的实际透传与限制：待实测',
  '真实 DSH Web/桌面宿主经节点小宝虚拟组网与 ingress 的浏览器访问、登录 Cookie 属性落地：待实测',
  '真实节点小宝断线重连/映射保持/日志与隐私策略、真实多实例/多映射行为：待实测',
  '节点小宝官方接入资料/API/SDK/身份能力：未提供，禁止臆造；本脚本未读取或输出任何真实节点小宝凭据，也未修改其配置：待确认',
]) process.stdout.write('  [待实测] ' + item + '\n')
process.stdout.write('\n说明：以上“通过”仅代表本机回环与本地模拟转发环境下的独立验证结果；真实节点小宝公网与真实 DSH 宿主均未实测，退出码 0 不代表公网已连通。\n')
process.exitCode = failed.length ? 1 : 0