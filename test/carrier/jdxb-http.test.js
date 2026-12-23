import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { JdxbCarrier, loadJdxbCarrierConfig } from '../../src/carrier/jdxb/index.js'
import { JdxbCarrierConfigError } from '../../src/carrier/jdxb/config.js'
import { connectTcp, createSocketReader, getFreePort, makeCarrier, request, sleep } from './helpers.js'

const validHandler = { request(req, res) { res.end('ok') }, upgrade(req, socket) { socket.end() } }

function observeRequest(url) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
    const req = http.get(url, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => finish({ kind: 'complete', statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('aborted', () => finish({ kind: 'aborted', statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', (err) => finish({ kind: 'response-error', code: err.code, statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', (err) => finish({ kind: 'request-error', code: err.code }))
    req.setTimeout(2500, () => {
      const err = new Error('client timeout')
      err.code = 'ETIMEDOUT'
      req.destroy(err)
      finish({ kind: 'timeout' })
    })
  })
}

test('构造：校验 handler 与 config；初始 stopped、address 为 null、无事件；额外配置被丢弃', () => {
  const config = loadJdxbCarrierConfig({ publicUrl: 'https://Dsh.Example.Test:443/' }, {})
  for (const badHandler of [undefined, null, {}, { request() {} }, { upgrade() {} }, { request: 'x', upgrade() {} }, { request() {}, upgrade: 42 }, 42, 'handler']) {
    assert.throws(() => new JdxbCarrier({ config, handler: badHandler }), (err) => err instanceof TypeError && /handler/.test(err.message))
  }
  assert.throws(() => new JdxbCarrier(), (err) => err instanceof TypeError && err instanceof JdxbCarrierConfigError)
  for (const badConfig of [
    null, undefined, [], {},
    { ...config, ingressHost: '0.0.0.0' }, { ...config, ingressHost: 'localhost' }, { ...config, ingressHost: '[::1]' },
    { ...config, ingressPort: -1 }, { ...config, ingressPort: 65536 }, { ...config, ingressPort: 1.5 }, { ...config, ingressPort: '8080' },
    { ...config, publicUrl: 'http://example.com' }, { ...config, publicUrl: 'https://example.com/path' }, { ...config, publicUrl: 'https://user:pass@example.com' },
  ]) {
    assert.throws(() => new JdxbCarrier({ config: badConfig, handler: validHandler }), (err) => err instanceof TypeError && err instanceof JdxbCarrierConfigError)
  }
  const carrier = new JdxbCarrier({ config, handler: validHandler })
  const states = []
  carrier.on('state', (snap) => states.push(snap))
  carrier.on('error', () => {})
  assert.deepEqual(carrier.snapshot(), { state: 'stopped', address: null, publicUrl: 'https://dsh.example.test', lastError: null })
  assert.equal(carrier.address(), null)
  assert.deepEqual(states, [])
  for (const method of ['start', 'stop', 'address', 'snapshot']) assert.equal(typeof carrier[method], 'function')
  assert.ok(carrier instanceof JdxbCarrier)
  const withSecret = new JdxbCarrier({ config: { ingressHost: '127.0.0.1', ingressPort: 0, publicUrl: null, accessSecret: 'SENTINEL-CONSTRUCTOR-SECRET-8c1d', sessionTtlSec: 999 }, handler: validHandler })
  assert.deepEqual(Object.keys(withSecret.config).sort(), ['ingressHost', 'ingressPort', 'publicUrl'])
  const persisted = JSON.stringify({ snapshot: withSecret.snapshot(), address: withSecret.address(), config: withSecret.config })
  assert.ok(!persisted.includes('SENTINEL-CONSTRUCTOR-SECRET-8c1d'))
  assert.ok(Object.isFrozen(withSecret.config))
})

test('启动：临时端口返回实际回环地址、公开 URL 规范化值与 HTTP 超时设置', async (t) => {
  const carrier = makeCarrier({ input: { publicUrl: 'https://Dsh.Example.Test:443/' } })
  const states = []
  const errors = []
  carrier.on('state', (snap) => states.push(snap))
  carrier.on('error', (err) => errors.push(err))
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  assert.equal(snap.state, 'listening')
  assert.equal(snap.publicUrl, 'https://dsh.example.test')
  assert.equal(snap.lastError, null)
  const port = snap.address.port
  assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535)
  assert.deepEqual(snap.address, { host: '127.0.0.1', port, url: 'http://127.0.0.1:' + port + '/' })
  assert.deepEqual(carrier.snapshot(), snap)
  assert.deepEqual(carrier.address(), snap.address)
  assert.notEqual(carrier.address(), carrier.address())
  const mutated = carrier.address()
  mutated.port = 1
  mutated.host = '0.0.0.0'
  assert.equal(carrier.address().port, port)
  assert.equal(carrier.address().host, '127.0.0.1')
  const server = carrier._server
  assert.equal(server.address().address, '127.0.0.1')
  assert.equal(server.address().family, 'IPv4')
  assert.equal(server.address().port, port)
  assert.equal(server.requestTimeout, 0)
  assert.equal(server.headersTimeout, 60000)
  assert.equal(server.keepAliveTimeout, 60000)
  assert.deepEqual(states.map((s) => s.state), ['starting', 'listening'])
  assert.equal(states[0].address, null)
  assert.equal(states[0].publicUrl, 'https://dsh.example.test')
  assert.equal(states[0].lastError, null)
  assert.deepEqual(states[1], snap)
  assert.equal(errors.length, 0)
  const response = await request(snap.address.url)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'ok')
  const stopped = await carrier.stop()
  assert.deepEqual(stopped, { state: 'stopped', address: null, publicUrl: 'https://dsh.example.test', lastError: null })
  assert.deepEqual(states.map((s) => s.state), ['starting', 'listening', 'stopping', 'stopped'])
  assert.equal(carrier.address(), null)
  assert.equal(carrier._server, null)
})

test('启动：配置与环境变量组合出固定非零端口并按该端口监听', async (t) => {
  const freePort = await getFreePort()
  const carrier = makeCarrier({
    input: { ingressHost: '127.0.0.1', ingressPort: 0, publicUrl: 'https://ignored.example.test' },
    env: { JDXB_INGRESS_HOST: '127.0.0.1', JDXB_INGRESS_PORT: String(freePort), JDXB_PUBLIC_URL: 'https://Configured.Example.Test:443/' },
  })
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  assert.equal(snap.state, 'listening')
  assert.equal(snap.address.port, freePort)
  assert.equal(snap.address.url, 'http://127.0.0.1:' + freePort + '/')
  assert.equal(snap.publicUrl, 'https://configured.example.test')
  const response = await request(snap.address.url + 'fixed')
  assert.equal(response.statusCode, 200)
  await carrier.stop()
})

test('HTTP 透明：不重写方法/URL/头/Cookie/二进制请求体与响应，也不注入可信头', async (t) => {
  const seen = []
  const handler = {
    request(req, res) {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, rawHeaders: [...req.rawHeaders], body })
        res.statusCode = 201
        res.setHeader('X-Reflected-Path', req.url)
        res.setHeader('Set-Cookie', ['alpha=1; Path=/', 'beta=2; Path=/'])
        res.end(Buffer.concat([Buffer.from('echo:'), body]))
      })
    },
    upgrade(req, socket) { socket.end() },
  }
  const carrier = makeCarrier({ handler })
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const body = Buffer.alloc(128 * 1024 + 3)
  for (let i = 0; i < body.length; i += 1) body[i] = i % 256
  const path = '/a/b%2Fc?x=1&y=%2F&empty='
  const headers = {
    Host: 'outer.example.test:9443',
    'x-uumit-caller-type': 'forged-owner',
    'x-uumit-grant-id': 'forged-grant',
    Cookie: 'plain=a; jdxb_session=opaque-session-value; other=b',
    'X-Custom-MiXeD': 'Value-Case-Sensitive',
    'Content-Type': 'application/octet-stream',
    Authorization: 'Bearer opaque-token-for-passthrough',
  }
  const response = await request(snap.address.url.replace(/\/$/, '') + path, { method: 'POST', headers, body })
  assert.equal(response.statusCode, 201)
  assert.equal(response.headers['x-reflected-path'], path)
  assert.deepEqual(response.headers['set-cookie'], ['alpha=1; Path=/', 'beta=2; Path=/'])
  assert.equal(response.body.subarray(0, 5).toString('utf8'), 'echo:')
  assert.ok(response.body.subarray(5).equals(body))
  assert.equal(seen.length, 1)
  const captured = seen[0]
  assert.equal(captured.method, 'POST')
  assert.equal(captured.url, path)
  assert.ok(captured.body.equals(body))
  assert.equal(captured.headers.host, 'outer.example.test:9443')
  assert.equal(captured.headers['x-uumit-caller-type'], 'forged-owner')
  assert.equal(captured.headers['x-uumit-grant-id'], 'forged-grant')
  assert.equal(captured.headers.cookie, headers.Cookie)
  assert.equal(captured.headers['x-custom-mixed'], 'Value-Case-Sensitive')
  assert.equal(captured.headers.authorization, headers.Authorization)
  assert.equal(captured.headers['content-type'], 'application/octet-stream')
  assert.ok(captured.rawHeaders.includes('X-Custom-MiXeD'))
  assert.equal(captured.headers['x-uumit-public-host'], undefined)
  assert.equal(captured.headers['x-uumit-public-proto'], undefined)
  assert.equal(captured.headers['x-uumit-caller-id'], undefined)
  assert.equal(captured.headers['x-forwarded-for'], undefined)
  assert.equal(captured.headers['x-forwarded-host'], undefined)
  assert.equal(captured.headers['x-forwarded-proto'], undefined)
  assert.equal(captured.headers['x-real-ip'], undefined)
  assert.equal(captured.headers.via, undefined)
  assert.equal(carrier.snapshot().state, 'listening')
})

test('HTTP 流式：首个响应分块在处理器结束响应前即到达客户端', async (t) => {
  let releaseSecond
  const gate = new Promise((resolve) => { releaseSecond = resolve })
  let markFirstDelivered
  const firstDelivered = new Promise((resolve) => { markFirstDelivered = resolve })
  const handler = {
    request(req, res) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.write('first-chunk|')
      gate.then(() => res.end('second-chunk'))
    },
    upgrade() {},
  }
  const carrier = makeCarrier({ handler })
  t.after(async () => { releaseSecond(); await carrier.stop() })
  const snap = await carrier.start()
  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
  let buffer = ''
  const req = http.get(snap.address.url + 'stream', (res) => {
    res.setEncoding('utf8')
    res.on('data', (chunk) => {
      buffer += chunk
      if (buffer.includes('first-chunk|')) markFirstDelivered()
    })
    res.on('end', () => resolveDone(buffer))
    res.on('error', rejectDone)
  })
  req.on('error', rejectDone)
  const timeout = (message) => sleep(2500).then(() => { throw new Error(message) })
  await Promise.race([firstDelivered, timeout('first chunk was buffered or delayed')])
  assert.equal(buffer, 'first-chunk|')
  releaseSecond()
  const finalBody = await Promise.race([done, timeout('stream did not finish')])
  assert.equal(finalBody, 'first-chunk|second-chunk')
})

test('处理器异常：同步抛错与 Promise 拒绝在未发头时回 500，告警脱敏且 listener 继续 listening', async (t) => {
  const warnings = []
  const handler = {
    request(req, res) {
      if (req.url === '/sync-throw') {
        res.statusCode = 418
        res.setHeader('X-Handler-Partial', 'should-not-leak')
        res.setHeader('Set-Cookie', 'handler=leak')
        const err = new Error('boom SECRET-TOKEN-SYNC cookie=' + req.headers.cookie)
        err.code = 'E_HANDLER_SYNC'
        throw err
      }
      if (req.url === '/async-reject') {
        return Promise.reject(Object.assign(new Error('async boom SECRET-TOKEN-ASYNC'), { code: 'E_HANDLER_ASYNC' }))
      }
      if (req.url === '/ok') {
        res.statusCode = 200
        res.end('still-alive')
        return
      }
      res.statusCode = 404
      res.end('missing')
    },
    upgrade() {},
  }
  const carrier = makeCarrier({ handler, log: { warn(message) { warnings.push(String(message)) } } })
  const states = []
  const errors = []
  carrier.on('state', (s) => states.push(s.state))
  carrier.on('error', (e) => errors.push(e))
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const first = await request(snap.address.url + 'sync-throw', {
    method: 'POST',
    headers: { Cookie: 'jdxb_session=SECRET-COOKIE-VALUE', Authorization: 'Bearer SECRET-AUTH-VALUE' },
    body: 'SECRET-BODY-VALUE',
  })
  assert.equal(first.statusCode, 500)
  assert.equal(first.body.toString('utf8'), '{"error":"JDXB_CARRIER_HANDLER_ERROR"}')
  assert.equal(first.headers['cache-control'], 'no-store')
  assert.equal(first.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(first.headers['x-handler-partial'], undefined)
  assert.equal(first.headers['set-cookie'], undefined)
  assert.equal(carrier.snapshot().state, 'listening')
  assert.equal(carrier.snapshot().lastError, null)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0], 'JDXB carrier: request handler failed')
  const second = await request(snap.address.url + 'async-reject', { headers: { Cookie: 'jdxb_session=SECRET-COOKIE-VALUE' } })
  assert.equal(second.statusCode, 500)
  assert.equal(second.body.toString('utf8'), '{"error":"JDXB_CARRIER_HANDLER_ERROR"}')
  assert.equal(warnings.length, 2)
  assert.equal(warnings[1], 'JDXB carrier: request handler failed')
  for (const text of [first.body.toString(), second.body.toString(), ...warnings]) {
    for (const sentinel of ['SECRET-TOKEN-SYNC', 'SECRET-TOKEN-ASYNC', 'SECRET-COOKIE-VALUE', 'SECRET-AUTH-VALUE', 'SECRET-BODY-VALUE', 'sync-throw', 'async-reject', 'boom']) {
      assert.ok(!text.includes(sentinel), 'leaked ' + sentinel + ' in ' + text)
    }
  }
  assert.deepEqual(states, ['starting', 'listening'])
  assert.deepEqual(errors, [])
  const third = await request(snap.address.url + 'ok')
  assert.equal(third.statusCode, 200)
  assert.equal(third.body.toString('utf8'), 'still-alive')
  assert.equal(carrier.snapshot().state, 'listening')
})

test('处理器异常：响应头已发出后拒绝/抛错会销毁响应，后续请求仍可用', async (t) => {
  const warnings = []
  const handler = {
    request(req, res) {
      if (req.url === '/late-reject') {
        res.writeHead(202, { 'Content-Type': 'text/plain' })
        res.write('partial-reject-')
        return sleep(15).then(() => { throw Object.assign(new Error('late SECRET-LATE-TOKEN'), { code: 'E_LATE_REJECT' }) })
      }
      if (req.url === '/late-sync') {
        res.writeHead(203, { 'Content-Type': 'text/plain' })
        res.write('partial-sync-')
        throw Object.assign(new Error('late sync SECRET-LATE-TOKEN-2'), { code: 'E_LATE_SYNC' })
      }
      res.statusCode = 200
      res.end('alive')
    },
    upgrade() {},
  }
  const carrier = makeCarrier({ handler, log: { warn(message) { warnings.push(String(message)) } } })
  const states = []
  const errors = []
  carrier.on('state', (s) => states.push(s.state))
  carrier.on('error', (e) => errors.push(e))
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const lateReject = await observeRequest(snap.address.url + 'late-reject')
  assert.notEqual(lateReject.kind, 'complete')
  if (lateReject.statusCode !== undefined) assert.equal(lateReject.statusCode, 202)
  const lateSync = await observeRequest(snap.address.url + 'late-sync')
  assert.notEqual(lateSync.kind, 'complete')
  if (lateSync.statusCode !== undefined) assert.equal(lateSync.statusCode, 203)
  assert.equal(carrier.snapshot().state, 'listening')
  assert.equal(carrier.snapshot().lastError, null)
  assert.equal(warnings.length, 2)
  assert.equal(warnings[0], 'JDXB carrier: request handler failed')
  assert.equal(warnings[1], 'JDXB carrier: request handler failed')
  for (const text of warnings.concat(JSON.stringify(lateReject), JSON.stringify(lateSync))) {
    assert.ok(!text.includes('SECRET-LATE-TOKEN'))
    assert.ok(!text.includes('late-reject'))
    assert.ok(!text.includes('late-sync'))
  }
  assert.deepEqual(states, ['starting', 'listening'])
  assert.deepEqual(errors, [])
  const after = await request(snap.address.url + 'after')
  assert.equal(after.statusCode, 200)
  assert.equal(after.body.toString('utf8'), 'alive')
})

test('upgrade 成功：传递原始 req、socket 与 head，双向字节透明', async (t) => {
  let captured = null
  const handler = {
    request(req, res) { res.end('http-ok') },
    upgrade(req, socket, head) {
      captured = { url: req.url, headers: { ...req.headers }, head: Buffer.from(head) }
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\n\r\n')
      if (head.length > 0) socket.write(Buffer.concat([Buffer.from('head:'), head]))
      socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])))
    },
  }
  const carrier = makeCarrier({ handler })
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const socket = await connectTcp(snap.address.port)
  const reader = createSocketReader(socket)
  socket.write('GET /ws?x=1 HTTP/1.1\r\nHost: outer.example.test\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\nX-Cookie: a=b\r\n\r\nEARLY')
  const handshake = await reader.waitFor((buffer) => buffer.includes('head:EARLY'))
  assert.ok(handshake.toString('latin1').startsWith('HTTP/1.1 101 Switching Protocols\r\n'))
  assert.ok(!handshake.toString('latin1').includes('early'))
  assert.ok(captured !== null)
  assert.equal(captured.url, '/ws?x=1')
  assert.equal(captured.headers.upgrade, 'jdxb-test')
  assert.equal(captured.headers.connection, 'Upgrade')
  assert.equal(captured.headers.host, 'outer.example.test')
  assert.equal(captured.headers['x-cookie'], 'a=b')
  assert.equal(captured.head.toString('latin1'), 'EARLY')
  socket.write('ping-bytes')
  await reader.waitFor((buffer) => buffer.includes('echo:ping-bytes'))
  socket.write(Buffer.from([0, 1, 2, 253, 254, 255]))
  await reader.waitFor((buffer) => buffer.includes(Buffer.from([...Buffer.from('echo:'), 0, 1, 2, 253, 254, 255])))
  socket.destroy()
  await sleep(30)
  assert.equal(carrier.snapshot().state, 'listening')
  const response = await request(snap.address.url)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'http-ok')
})

test('upgrade 异常：同步抛错与 Promise 拒绝只销毁该 socket，不改变 listener 状态且告警脱敏', async (t) => {
  const warnings = []
  const handler = {
    request(req, res) { res.end('http-ok') },
    upgrade(req, socket) {
      if (req.url === '/sync-fail') throw Object.assign(new Error('upgrade SECRET-UPGRADE-TOKEN'), { code: 'E_UPGRADE_SYNC' })
      if (req.url === '/async-fail') return sleep(10).then(() => { throw Object.assign(new Error('async upgrade SECRET-UPGRADE-TOKEN-2'), { code: 'E_UPGRADE_ASYNC' }) })
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\n\r\n')
    },
  }
  const carrier = makeCarrier({ handler, log: { warn(message) { warnings.push(String(message)) } } })
  const states = []
  const errors = []
  carrier.on('state', (s) => states.push(s.state))
  carrier.on('error', (e) => errors.push(e))
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  for (const path of ['/sync-fail', '/async-fail']) {
    const socket = await connectTcp(snap.address.port)
    const reader = createSocketReader(socket)
    socket.write('GET ' + path + ' HTTP/1.1\r\nHost: outer.example.test\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\nCookie: jdxb_session=SECRET-UPGRADE-COOKIE\r\n\r\n')
    await reader.waitFor((buffer, state) => state.ended)
    assert.equal(reader.buffer.length, 0)
    socket.destroy()
  }
  assert.equal(warnings.length, 2)
  assert.equal(warnings[0], 'JDXB carrier: upgrade handler failed')
  assert.equal(warnings[1], 'JDXB carrier: upgrade handler failed')
  for (const text of warnings) {
    for (const sentinel of ['SECRET-UPGRADE-TOKEN', 'SECRET-UPGRADE-COOKIE', '/sync-fail', '/async-fail']) assert.ok(!text.includes(sentinel))
  }
  assert.equal(carrier.snapshot().state, 'listening')
  assert.equal(carrier.snapshot().lastError, null)
  assert.deepEqual(states, ['starting', 'listening'])
  assert.deepEqual(errors, [])
  const response = await request(snap.address.url)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'http-ok')
})

test('clientError：对可写 socket 返回 HTTP/1.1 400 Bad Request 并关闭，listener 继续可用', async (t) => {
  const carrier = makeCarrier({})
  const states = []
  const errors = []
  carrier.on('state', (s) => states.push(s.state))
  carrier.on('error', (e) => errors.push(e))
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const socket = await connectTcp(snap.address.port)
  const reader = createSocketReader(socket)
  socket.write('GET / HTTP/1.1\r\nBroken-Header-Without-Colon\r\n\r\n')
  const raw = await reader.waitFor((buffer) => buffer.includes('\r\n\r\n'))
  await reader.waitFor((buffer, state) => state.ended)
  const text = raw.toString('latin1')
  assert.ok(text.startsWith('HTTP/1.1 400 Bad Request\r\n'), JSON.stringify(text))
  assert.match(text, /\r\nConnection: close\r\n/i)
  assert.match(text, /\r\nContent-Length: 0\r\n/i)
  assert.ok(reader.state.ended)
  socket.destroy()
  await sleep(30)
  assert.equal(carrier.snapshot().state, 'listening')
  assert.equal(carrier.snapshot().lastError, null)
  assert.deepEqual(states, ['starting', 'listening'])
  assert.deepEqual(errors, [])
  const response = await request(snap.address.url)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'ok')
})
