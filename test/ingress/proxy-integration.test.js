import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import {
  httpRequest,
  makeSpyLog,
  newSecret,
  login,
  parseSetCookie,
} from './helpers.js'
import { InnerAuth } from '../../src/proxy/inner-auth.js'
import { LoopbackProxy } from '../../src/proxy/loopback.js'
import { JdxbIngress, loadJdxbIngressConfig } from '../../src/ingress/jdxb/index.js'

const PUBLIC = 'https://dsh.example.test'
const HOST = 'dsh.example.test'
const REMOTE_MEMBER_ID = 'bbbbbbbb-0000-4000-8000-00000000000b'
const REMOTE_GRANT_ID = 'cccccccc-0000-4000-8000-00000000000c'

function fakeDsh() {
  const seen = []
  let issued = 0
  const upgraded = new Set()
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/' && u.searchParams.get('token') === 'launch') {
      issued++
      res.writeHead(303, { location: './', 'set-cookie': `dsh-auth-test=c${issued}; Path=/; HttpOnly; SameSite=Strict` })
      return res.end()
    }
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, rawHeaders: req.rawHeaders.slice() })
    if (!String(req.headers.cookie || '').startsWith('dsh-auth-test=')) {
      res.writeHead(401, { 'content-type': 'text/plain' })
      return res.end('dsh web authentication required')
    }
    if (u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'leak=1', etag: 'W/1' })
      return res.end('<!doctype html><html><head><title>DSH</title></head><body>home</body></html>')
    }
    if (u.pathname === '/api/session/list') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'leak=2' })
      return res.end(JSON.stringify({ ok: true, path: u.pathname, method: req.method }))
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: u.pathname }))
  })
  server.on('upgrade', (req, socket) => {
    upgraded.add(socket)
    socket.on('close', () => upgraded.delete(socket))
    seen.push({ method: 'UPGRADE', url: req.url, headers: { ...req.headers }, rawHeaders: req.rawHeaders.slice() })
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (d) => socket.write(d))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`,
        seen,
        issued: () => issued,
        close: () => new Promise((r) => {
          for (const socket of upgraded) socket.destroy()
          server.close(() => r())
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        }),
      })
    })
  })
}

async function startStack(t, { ttl = 300, publicUrl = PUBLIC } = {}) {
  const dsh = await fakeDsh()
  const proxyLog = makeSpyLog()
  const innerAuth = new InnerAuth({ authenticatedUrl: (base) => `${base}?token=launch` }, () => dsh.origin)
  const proxy = new LoopbackProxy({ origin: () => dsh.origin, innerAuth, log: proxyLog })
  const secret = newSecret()
  const config = loadJdxbIngressConfig({ publicUrl, accessSecret: secret, sessionTtlSec: ttl }, {})
  const ingressLog = makeSpyLog()
  const ingress = new JdxbIngress({ config, proxy, log: ingressLog })
  const server = http.createServer((req, res) => { ingress.handler.request(req, res) })
  const upgraded = new Set()
  server.on('upgrade', (req, socket, head) => {
    upgraded.add(socket)
    socket.on('close', () => upgraded.delete(socket))
    ingress.handler.upgrade(req, socket, head)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const stack = {
    port, secret, config, ingress, proxy, dsh, innerAuth, ingressLog, proxyLog,
    logs: () => `${ingressLog.text()}\n${proxyLog.text()}`,
    close: async () => {
      ingress.close()
      proxy.close()
      for (const socket of upgraded) socket.destroy()
      await new Promise((resolve) => {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      })
      await dsh.close()
    },
  }
  t.after(() => stack.close())
  return stack
}

function upgradeResponse(port, path, headers) {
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
      const lines = [`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13']
      for (const [name, value] of headers) lines.push(`${name}: ${value}`)
      lines.push('', '')
      socket.write(lines.join('\r\n'))
    })
    socket.on('data', (d) => { buf += d.toString('latin1') })
    socket.on('close', finish)
    socket.on('end', finish)
    socket.on('error', finish)
  })
}

test('真实 LoopbackProxy 端到端：未认证不触达 DSH/InnerAuth；认证后清伪头转发、保留原门与内部 Cookie 替换', async (t) => {
  const s = await startStack(t)
  const forged = {
    'x-uumit-caller-type': 'user',
    'x-uumit-caller-id': REMOTE_MEMBER_ID,
    'x-uumit-grant-id': REMOTE_GRANT_ID,
    'x-uumit-public-host': 'evil.example.test',
    'x-uumit-public-proto': 'http',
    'x-forwarded-for': '203.0.113.9',
    'x-forwarded-host': 'evil.example.test',
    'x-forwarded-proto': 'http',
    'x-real-ip': '203.0.113.9',
    forwarded: 'for=203.0.113.9',
  }

  // 1) 未认证请求即使带伪造 owner/转发头，也不能触达 DSH 或兑换内部凭据。
  const nav = await httpRequest(s.port, { path: '/', headers: { accept: 'text/html', origin: PUBLIC, 'sec-fetch-site': 'same-origin', ...forged } })
  assert.equal(nav.status, 303)
  assert.equal(nav.headers.location, '/__jdxb/login')
  const apiUnauth = await httpRequest(s.port, { path: '/api/session/list', headers: { accept: 'application/json', origin: PUBLIC, ...forged } })
  assert.equal(apiUnauth.status, 401)
  const postUnauth = await httpRequest(s.port, { method: 'POST', path: '/api/session/list', headers: { 'content-type': 'application/json', origin: PUBLIC, ...forged }, body: '{"a":1}' })
  assert.equal(postUnauth.status, 401)
  assert.equal(s.dsh.seen.length, 0)
  assert.equal(s.dsh.issued(), 0, 'InnerAuth exchange must not run before ingress authentication')

  const wrongLogin = await login(s.port, `wrong-${newSecret()}`)
  assert.equal(wrongLogin.status, 401)
  assert.equal(wrongLogin.setCookies.length, 0)
  assert.equal(s.dsh.issued(), 0)
  assert.equal(s.dsh.seen.length, 0)

  // 2) 正确登录取得签名会话 Cookie。
  const loginRes = await login(s.port, s.secret)
  assert.equal(loginRes.status, 303)
  const cookie = parseSetCookie(loginRes.setCookies[0])
  assert.equal(cookie.name, 'jdxb_session')
  assert.ok(cookie.attrs.has('secure'))
  const token = cookie.value

  // 3) 认证后的页面导航：原 proxy 做准入、兑换内部凭据、剥除所有入站身份/Cookie 并注入内部 Cookie。
  const page = await httpRequest(s.port, {
    path: '/',
    headers: {
      accept: 'text/html',
      cookie: `uu_aa_s=platform; jdxb_session=${token}`,
      origin: PUBLIC,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      ...forged,
    },
  })
  assert.equal(page.status, 200)
  assert.match(page.body, /<script>window\.__DSH_TRANSPORT__/)
  assert.equal(page.headers['x-uumit-tunnel'], '1')
  assert.equal(page.headers['set-cookie'], undefined, 'DSH Set-Cookie not leaked to browser')
  assert.equal(page.headers.etag, undefined)
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal(s.dsh.issued(), 1)
  assert.equal(s.dsh.seen.length, 1)
  const first = s.dsh.seen[0]
  assert.equal(first.method, 'GET')
  assert.equal(first.url, '/')
  assert.equal(first.headers.host, new URL(s.dsh.origin).host)
  assert.equal(first.headers.cookie, 'dsh-auth-test=c1')
  assert.equal(first.headers.origin, undefined)
  assert.equal(first.headers['sec-fetch-site'], 'same-origin')
  assert.equal(first.headers['x-uumit-caller-type'], undefined)
  assert.equal(first.headers['x-uumit-caller-id'], undefined)
  assert.equal(first.headers['x-uumit-grant-id'], undefined)
  assert.equal(first.headers['x-uumit-public-host'], undefined)
  assert.equal(first.headers['x-uumit-public-proto'], undefined)
  assert.equal(first.headers['x-uumit-dsh-remote'], '1')
  assert.equal(first.headers['x-forwarded-host'], HOST)
  assert.equal(first.headers['x-forwarded-proto'], 'https')
  assert.equal(first.headers['x-forwarded-for'], undefined, 'remote spoofed XFF is not forwarded')
  assert.equal(first.headers['accept-encoding'], 'identity')
  for (const rawName of first.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase())) {
    assert.ok(!rawName.startsWith('x-uumit-caller-'), `DSH must not receive ${rawName}`)
  }
  assert.equal(first.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()).includes('x-uumit-grant-id'), false)
  assert.ok(!JSON.stringify(s.dsh.seen).includes(token), '节点小宝 session token never reaches DSH')
  assert.ok(!JSON.stringify(s.dsh.seen).includes(s.secret))

  // 4) 认证后的 API POST：沿用缓存的内部 Cookie；伪造头仍被清除；响应不带 DSH Set-Cookie。
  const api = await httpRequest(s.port, {
    method: 'POST',
    path: '/api/session/list',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      cookie: `jdxb_session=${token}`,
      origin: PUBLIC,
      'sec-fetch-site': 'same-origin',
      ...forged,
    },
    body: '{"a":1}',
  })
  assert.equal(api.status, 200)
  assert.equal(JSON.parse(api.body).ok, true)
  assert.equal(api.headers['set-cookie'], undefined)
  assert.equal(s.dsh.issued(), 1, 'InnerAuth cookie cached across requests')
  assert.equal(s.dsh.seen.length, 2)
  const second = s.dsh.seen[1]
  assert.equal(second.method, 'POST')
  assert.equal(second.url, '/api/session/list')
  assert.equal(second.headers.cookie, 'dsh-auth-test=c1')
  assert.equal(second.headers['x-uumit-caller-id'], undefined)
  assert.equal(second.headers['x-uumit-caller-type'], undefined)
  assert.equal(second.headers['x-uumit-grant-id'], undefined)
  assert.equal(second.headers['x-forwarded-host'], HOST)
  assert.equal(second.headers['x-forwarded-proto'], 'https')
  assert.equal(second.headers['x-forwarded-for'], undefined)

  // 5) 原代理的浏览器上下文门与本地专属路径仍然生效（ingress 不放宽、不删 Origin/Sec-Fetch）。
  const seenBeforeRejects = s.dsh.seen.length
  const crossOrigin = await httpRequest(s.port, { path: '/api/session/list', headers: { accept: 'application/json', cookie: `jdxb_session=${token}`, origin: 'https://evil.example' } })
  assert.equal(crossOrigin.status, 403)
  assert.equal(s.dsh.seen.length, seenBeforeRejects)
  const badSecFetch = await httpRequest(s.port, { path: '/api/session/list', headers: { accept: 'application/json', cookie: `jdxb_session=${token}`, origin: PUBLIC, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' } })
  assert.equal(badSecFetch.status, 403)
  assert.equal(s.dsh.seen.length, seenBeforeRejects)
  const localOnly = await httpRequest(s.port, { method: 'POST', path: '/uumit-remote/api/exposure', headers: { cookie: `jdxb_session=${token}`, origin: PUBLIC, 'content-type': 'application/json' }, body: '{}' })
  assert.equal(localOnly.status, 404)
  assert.equal(s.dsh.seen.length, seenBeforeRejects)

  // 原代理的主人桌面动作拦截仍生效：openWorkspacePath 由 proxy 直接应答，不转发到 DSH。
  const desk = await httpRequest(s.port, {
    method: 'POST',
    path: '/api/session/openWorkspacePath',
    headers: { cookie: `jdxb_session=${token}`, origin: PUBLIC, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: '{"type":"client-request","rpcId":"r1"}',
  })
  assert.equal(desk.status, 200)
  const deskBody = JSON.parse(desk.body)
  assert.equal(deskBody.type, 'server-response')
  assert.equal(deskBody.rpcId, 'r1')
  assert.equal(deskBody.result.ok, false)
  assert.equal(deskBody.result.error.code, 'host-desktop-unavailable')
  assert.equal(s.dsh.seen.length, seenBeforeRejects)

  // 所有日志均不含访问秘密、会话令牌或内部 DSH Cookie 名值。
  const logs = s.logs()
  assert.ok(!logs.includes(s.secret))
  assert.ok(!logs.includes(token))
  assert.ok(!logs.includes('dsh-auth-test'))
  assert.ok(!logs.includes('jdxb_session'))
})

test('真实 LoopbackProxy WebSocket：未认证 401；认证后经原代理升级、清伪头并附内部凭据', async (t) => {
  const s = await startStack(t)
  const forged = [
    ['X-Uumit-Caller-Type', 'user'],
    ['X-Uumit-Caller-Id', REMOTE_MEMBER_ID],
    ['X-Uumit-Grant-Id', REMOTE_GRANT_ID],
    ['X-Uumit-Public-Host', 'evil.example.test'],
    ['X-Uumit-Public-Proto', 'http'],
    ['X-Forwarded-For', '6.6.6.6'],
    ['X-Forwarded-Host', 'evil.example.test'],
    ['Forwarded', 'for=6.6.6.6'],
  ]
  const unauth = await upgradeResponse(s.port, '/ws', forged)
  assert.match(unauth, /^HTTP\/1\.1 401 Unauthorized\r\n/)
  assert.equal(s.dsh.seen.filter((x) => x.method === 'UPGRADE').length, 0)
  assert.equal(s.dsh.issued(), 0)

  const loginRes = await login(s.port, s.secret)
  assert.equal(loginRes.status, 303)
  const token = parseSetCookie(loginRes.setCookies[0]).value

  const echoed = await new Promise((resolve, reject) => {
    const socket = net.connect(s.port, '127.0.0.1', () => {
      const lines = [
        'GET /ws?x=1 HTTP/1.1',
        'Host: attacker.invalid',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        `Cookie: jdxb_session=${token}`,
        `Origin: ${PUBLIC}`,
        'Sec-Fetch-Site: same-origin',
        'X-Uumit-Dsh-Remote: 1',
        ...forged.map(([name, value]) => `${name}: ${value}`),
      ]
      socket.write(lines.join('\r\n') + '\r\n\r\n')
    })
    let buf = ''
    let sent = false
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`upgrade timeout: ${buf.slice(0, 120)}`)) }, 6000)
    socket.on('data', (d) => {
      buf += d.toString('latin1')
      if (!sent && buf.includes('\r\n\r\n')) {
        sent = true
        socket.write('frame')
      }
      if (sent && buf.endsWith('frame')) {
        clearTimeout(timer)
        socket.destroy()
        resolve(buf)
      }
    })
    socket.on('error', (err) => { clearTimeout(timer); reject(err) })
  })
  assert.match(echoed, /^HTTP\/1\.1 101/)
  assert.ok(echoed.endsWith('frame'), 'echo frame came back through the upgraded tunnel')
  const upgrades = s.dsh.seen.filter((x) => x.method === 'UPGRADE')
  assert.equal(upgrades.length, 1)
  const up = upgrades[0]
  assert.equal(up.url, '/ws?x=1')
  assert.equal(up.headers.cookie, 'dsh-auth-test=c1')
  assert.equal(up.headers.origin, undefined)
  assert.equal(up.headers['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==')
  assert.equal(up.headers['sec-websocket-version'], '13')
  assert.equal(up.headers.upgrade, 'websocket')
  assert.equal(up.headers['x-uumit-caller-type'], undefined)
  assert.equal(up.headers['x-uumit-caller-id'], undefined)
  assert.equal(up.headers['x-uumit-grant-id'], undefined)
  assert.equal(up.headers['x-uumit-public-host'], undefined)
  assert.equal(up.headers['x-uumit-public-proto'], undefined)
  assert.equal(up.headers['x-uumit-dsh-remote'], '1')
  assert.equal(up.headers['x-forwarded-host'], HOST)
  assert.equal(up.headers['x-forwarded-proto'], 'https')
  assert.equal(up.headers['x-forwarded-for'], undefined)
  assert.ok(!JSON.stringify(up).includes(token))
  assert.ok(!JSON.stringify(up).includes(s.secret))
  assert.ok(!s.logs().includes(s.secret))
  assert.ok(!s.logs().includes(token))
})
