import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { STOP_GRACE_MS } from '../../src/carrier/jdxb/carrier.js'
import { connectTcp, createSocketReader, getFreePort, makeCarrier, request, sleep } from './helpers.js'

async function listenBlocker(port = 0) {
  const blocker = net.createServer()
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(port, '127.0.0.1', resolve)
  })
  return blocker
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) { resolve(); return }
    server.close((err) => (err ? reject(err) : resolve()))
  })
}

test('生命周期：并发与重复 start 共享一次绑定；已 listening 再调 start 返回当前快照且不重复监听', async (t) => {
  const carrier = makeCarrier({})
  const states = []
  carrier.on('state', (s) => states.push(s.state))
  t.after(async () => { await carrier.stop() })
  const p1 = carrier.start()
  const p2 = carrier.start()
  const p3 = carrier.start()
  assert.equal(p1, p2)
  assert.equal(p2, p3)
  const snapshots = await Promise.all([p1, p2, p3])
  for (const snap of snapshots) {
    assert.equal(snap.state, 'listening')
    assert.deepEqual(snap.address, snapshots[0].address)
  }
  assert.deepEqual(states, ['starting', 'listening'])
  const server = carrier._server
  const again = await carrier.start()
  assert.deepEqual(again, snapshots[0])
  assert.equal(carrier._server, server)
  assert.deepEqual(states, ['starting', 'listening'])
  const response = await request(again.address.url)
  assert.equal(response.statusCode, 200)
  await carrier.stop()
  assert.deepEqual(states, ['starting', 'listening', 'stopping', 'stopped'])
})

test('生命周期：stop 幂等（含从未启动与停止后），之后拒绝新连接，重启后正常处理请求', async () => {
  const idle = makeCarrier({})
  const idleEvents = []
  idle.on('state', (s) => idleEvents.push(s.state))
  const idleStop = await idle.stop()
  assert.equal(idleStop.state, 'stopped')
  assert.equal(idleStop.address, null)
  assert.deepEqual(idleEvents, [])

  const carrier = makeCarrier({})
  const states = []
  carrier.on('state', (s) => states.push(s.state))
  const first = await carrier.start()
  const port1 = first.address.port
  const server1 = carrier._server
  const stopped1 = await carrier.stop()
  assert.equal(stopped1.state, 'stopped')
  assert.equal(stopped1.address, null)
  assert.equal(carrier.address(), null)
  assert.equal(carrier._server, null)
  assert.deepEqual(states, ['starting', 'listening', 'stopping', 'stopped'])
  const stopAgain = await carrier.stop()
  assert.deepEqual(stopAgain, stopped1)
  assert.deepEqual(states, ['starting', 'listening', 'stopping', 'stopped'])
  await assert.rejects(connectTcp(port1), (err) => err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')

  const second = await carrier.start()
  assert.equal(second.state, 'listening')
  assert.ok(second.address.port > 0)
  assert.equal(second.lastError, null)
  assert.notEqual(carrier._server, server1)
  assert.deepEqual(states, ['starting', 'listening', 'stopping', 'stopped', 'starting', 'listening'])
  const response = await request(second.address.url)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'ok')
  const port2 = second.address.port

  const stops = await Promise.all([carrier.stop(), carrier.stop(), carrier.stop()])
  for (const snap of stops) {
    assert.equal(snap.state, 'stopped')
    assert.equal(snap.address, null)
  }
  assert.deepEqual(states, ['starting', 'listening', 'stopping', 'stopped', 'starting', 'listening', 'stopping', 'stopped'])
  assert.equal(carrier.address(), null)
  await assert.rejects(connectTcp(port2), (err) => err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')
})

test('生命周期：starting 中 stop 取消启动并拒绝 ECANCELED，不留悬挂 listener，随后可在同端口重启', async (t) => {
  const port = await getFreePort()
  const carrier = makeCarrier({ input: { ingressPort: port } })
  const states = []
  const errors = []
  carrier.on('state', (s) => states.push(s.state))
  carrier.on('error', (e) => errors.push(e.code))
  t.after(async () => { await carrier.stop() })
  const startP = carrier.start()
  const sameStart = carrier.start()
  assert.equal(sameStart, startP)
  const stopP = carrier.stop()
  const stopAgain = carrier.stop()
  assert.equal(stopAgain, stopP)
  const results = await Promise.allSettled([startP, stopP, stopAgain])
  assert.equal(results[0].status, 'rejected')
  assert.equal(results[0].reason.code, 'ECANCELED')
  for (const index of [1, 2]) {
    assert.equal(results[index].status, 'fulfilled')
    assert.equal(results[index].value.state, 'stopped')
    assert.equal(results[index].value.address, null)
  }
  assert.deepEqual(states, ['starting', 'stopping', 'stopped'])
  assert.deepEqual(errors, [])
  assert.deepEqual(carrier.snapshot(), { state: 'stopped', address: null, publicUrl: null, lastError: null })
  assert.equal(carrier.address(), null)
  assert.equal(carrier._server, null)
  assert.equal(carrier._attempt, null)
  const probe = await listenBlocker(port)
  await closeServer(probe)
  const restarted = await carrier.start()
  assert.equal(restarted.state, 'listening')
  assert.equal(restarted.address.port, port)
  assert.equal(restarted.lastError, null)
  const response = await request(restarted.address.url)
  assert.equal(response.statusCode, 200)
  await carrier.stop()
})

test('生命周期：stopping 期间调用 start 会排队，待停止完成后重新监听', async () => {
  const carrier = makeCarrier({})
  const states = []
  carrier.on('state', (s) => states.push(s.state))
  const first = await carrier.start()
  const server1 = carrier._server
  const stopP = carrier.stop()
  const next1 = carrier.start()
  const next2 = carrier.start()
  assert.equal(next1, next2)
  const [stopped, second, third] = await Promise.all([stopP, next1, next2])
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
  assert.equal(second.state, 'listening')
  assert.equal(third.state, 'listening')
  assert.deepEqual(second.address, third.address)
  assert.notEqual(carrier._server, server1)
  assert.deepEqual(states, ['starting', 'listening', 'stopping', 'stopped', 'starting', 'listening'])
  const response = await request(second.address.url)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'ok')
  await carrier.stop()
  assert.deepEqual(states, ['starting', 'listening', 'stopping', 'stopped', 'starting', 'listening', 'stopping', 'stopped'])
})

test('生命周期：stop 优雅等待在途 HTTP 响应完成，宽限期内正常结束响应', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const handler = {
    request(req, res) {
      markStarted()
      gate.then(() => {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('graceful-complete')
      })
    },
    upgrade() {},
  }
  const carrier = makeCarrier({ handler })
  t.after(async () => { release(); await carrier.stop() })
  const snap = await carrier.start()
  const clientP = request(snap.address.url + 'slow', { timeoutMs: 5000 })
  await started
  const t0 = Date.now()
  const stopP = carrier.stop()
  assert.equal(carrier.snapshot().state, 'stopping')
  assert.equal(carrier.address(), null)
  let stopResolved = false
  stopP.then(() => { stopResolved = true }, () => { stopResolved = true })
  await sleep(60)
  assert.equal(stopResolved, false)
  release()
  const [response, stopped] = await Promise.all([clientP, stopP])
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'graceful-complete')
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < STOP_GRACE_MS, 'graceful stop should finish before forced grace expires; elapsed=' + elapsed)
})

test('生命周期：stop 有界宽限后强制销毁不结束的在途 HTTP 请求', async (t) => {
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const handler = {
    request(req, res) {
      markStarted()
      // Intentionally never respond: only the bounded force-close may end this.
    },
    upgrade() {},
  }
  const carrier = makeCarrier({ handler })
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const req = http.get(snap.address.url + 'hang', (res) => {
    res.resume()
    res.on('error', () => {})
  })
  req.on('error', () => {})
  t.after(() => req.destroy())
  await started
  const t0 = Date.now()
  const stopped = await carrier.stop()
  const elapsed = Date.now() - t0
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
  assert.equal(carrier.address(), null)
  assert.ok(elapsed >= STOP_GRACE_MS - 150, 'should allow grace before force destroy; elapsed=' + elapsed)
  assert.ok(elapsed < STOP_GRACE_MS + 2000, 'stop must be bounded; elapsed=' + elapsed)
})

test('生命周期：stop 跟踪并关闭已升级 socket（对端及时结束则快速完成）', async (t) => {
  const handler = {
    request(req, res) { res.end('ok') },
    upgrade(req, socket) {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\n\r\n')
    },
  }
  const carrier = makeCarrier({ handler })
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const socket = await connectTcp(snap.address.port)
  const reader = createSocketReader(socket)
  t.after(() => socket.destroy())
  socket.write('GET /ws HTTP/1.1\r\nHost: outer.example.test\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\n\r\n')
  await reader.waitFor((buffer) => buffer.includes('HTTP/1.1 101 Switching Protocols'))
  const t0 = Date.now()
  const stopped = await carrier.stop()
  const elapsed = Date.now() - t0
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
  await reader.waitFor((buffer, state) => state.ended, 1500)
  assert.ok(elapsed < STOP_GRACE_MS, 'cooperative upgraded peer should close before force grace; elapsed=' + elapsed)
})

test('生命周期：对端不结束半关闭时，已升级 socket 也在有界宽限后被强制销毁', async (t) => {
  const handler = {
    request(req, res) { res.end('ok') },
    upgrade(req, socket) {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\n\r\n')
    },
  }
  const carrier = makeCarrier({ handler })
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const socket = await connectTcp(snap.address.port, { allowHalfOpen: true })
  const reader = createSocketReader(socket)
  t.after(() => socket.destroy())
  socket.write('GET /ws HTTP/1.1\r\nHost: outer.example.test\r\nUpgrade: jdxb-test\r\nConnection: Upgrade\r\n\r\n')
  await reader.waitFor((buffer) => buffer.includes('HTTP/1.1 101 Switching Protocols'))
  const t0 = Date.now()
  const stopped = await carrier.stop()
  const elapsed = Date.now() - t0
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
  assert.ok(elapsed >= STOP_GRACE_MS - 150, 'half-closed upgraded socket should use the grace window; elapsed=' + elapsed)
  assert.ok(elapsed < STOP_GRACE_MS + 2000, 'upgraded socket force close must be bounded; elapsed=' + elapsed)
})

test('生命周期：stop 立即关闭空闲 keep-alive 连接，不必等待宽限期', async (t) => {
  const carrier = makeCarrier({})
  t.after(async () => { await carrier.stop() })
  const snap = await carrier.start()
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())
  const response = await request(snap.address.url, { agent })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers.connection, 'keep-alive')
  const t0 = Date.now()
  const stopped = await carrier.stop()
  const elapsed = Date.now() - t0
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
  assert.ok(elapsed < 500, 'idle keep-alive socket must not delay stop; elapsed=' + elapsed)
})

test('错误状态：端口占用保留 EADDRINUSE、不换端口回退、发出 error 事件；stop 与重启正常', async () => {
  const blocker = await listenBlocker(0)
  const port = blocker.address().port
  let carrier
  try {
    carrier = makeCarrier({ input: { ingressPort: port } })
    const states = []
    const errors = []
    carrier.on('state', (s) => states.push(s))
    carrier.on('error', (e) => errors.push(e))
    let rejection = null
    try { await carrier.start() } catch (err) { rejection = err }
    assert.ok(rejection instanceof Error, 'start() must reject on occupied port')
    assert.equal(rejection.code, 'EADDRINUSE')
    const failed = carrier.snapshot()
    assert.equal(failed.state, 'error')
    assert.equal(failed.address, null)
    assert.equal(carrier.address(), null)
    assert.equal(carrier._server, null)
    assert.equal(failed.publicUrl, null)
    assert.equal(failed.lastError.code, 'EADDRINUSE')
    assert.equal(typeof failed.lastError.message, 'string')
    assert.ok(failed.lastError.message.length > 0)
    assert.deepEqual(Object.keys(failed.lastError).sort(), ['code', 'message'])
    assert.equal(errors.length, 1)
    assert.ok(errors[0] instanceof Error)
    assert.equal(errors[0].code, 'EADDRINUSE')
    assert.deepEqual(states.map((s) => s.state), ['starting', 'error'])
    assert.equal(states[0].address, null)
    assert.equal(states[1].address, null)
    assert.equal(states[1].lastError.code, 'EADDRINUSE')
    // Occupied fixed port must not silently fall back to another port.
    assert.equal(blocker.listening, true)
    const stoppedFromError = await carrier.stop()
    assert.equal(stoppedFromError.state, 'stopped')
    assert.equal(stoppedFromError.address, null)
    assert.equal(stoppedFromError.lastError.code, 'EADDRINUSE')
    assert.deepEqual(states.map((s) => s.state), ['starting', 'error', 'stopped'])
    const stoppedAgain = await carrier.stop()
    assert.equal(stoppedAgain.state, 'stopped')
    assert.deepEqual(states.map((s) => s.state), ['starting', 'error', 'stopped'])
    await closeServer(blocker)
    const restarted = await carrier.start()
    assert.equal(restarted.state, 'listening')
    assert.equal(restarted.address.port, port)
    assert.equal(restarted.lastError, null)
    assert.deepEqual(states.map((s) => s.state), ['starting', 'error', 'stopped', 'starting', 'listening'])
    const response = await request(restarted.address.url)
    assert.equal(response.statusCode, 200)
    await carrier.stop()
  } finally {
    if (carrier) await carrier.stop().catch(() => {})
    await closeServer(blocker).catch(() => {})
  }
})

test('错误状态：并发 start 遇端口占用共享一次 EADDRINUSE；无 error 监听器也不崩溃', async () => {
  const blocker = await listenBlocker(0)
  const port = blocker.address().port
  let carrier
  try {
    carrier = makeCarrier({ input: { ingressPort: port } })
    const states = []
    carrier.on('state', (s) => states.push(s.state))
    // Deliberately no carrier.on('error', ...) listener.
    const p1 = carrier.start()
    const p2 = carrier.start()
    assert.equal(p1, p2)
    const results = await Promise.allSettled([p1, p2])
    for (const result of results) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.code, 'EADDRINUSE')
    }
    assert.deepEqual(states, ['starting', 'error'])
    assert.equal(carrier.snapshot().state, 'error')
    assert.equal(carrier.snapshot().lastError.code, 'EADDRINUSE')
    await carrier.stop()
    assert.deepEqual(states, ['starting', 'error', 'stopped'])
  } finally {
    if (carrier) await carrier.stop().catch(() => {})
    await closeServer(blocker).catch(() => {})
  }
})

test('错误状态：error 状态可直接再次 start 恢复监听并清空 lastError', async () => {
  const blocker = await listenBlocker(0)
  const port = blocker.address().port
  let carrier
  try {
    carrier = makeCarrier({ input: { ingressPort: port } })
    const states = []
    const errors = []
    carrier.on('state', (s) => states.push(s.state))
    carrier.on('error', (e) => errors.push(e.code))
    await assert.rejects(carrier.start(), (err) => err instanceof Error && err.code === 'EADDRINUSE')
    await closeServer(blocker)
    const snap = await carrier.start()
    assert.equal(snap.state, 'listening')
    assert.equal(snap.address.port, port)
    assert.equal(snap.lastError, null)
    assert.deepEqual(states, ['starting', 'error', 'starting', 'listening'])
    assert.deepEqual(errors, ['EADDRINUSE'])
    const response = await request(snap.address.url)
    assert.equal(response.statusCode, 200)
    await carrier.stop()
  } finally {
    if (carrier) await carrier.stop().catch(() => {})
    await closeServer(blocker).catch(() => {})
  }
})

test('错误状态：运行时 server error 进入 error、发出 error 事件、清理后可重启；从 error 停止幂等', async (t) => {
  const carrier = makeCarrier({})
  const states = []
  const errors = []
  carrier.on('state', (s) => states.push(s.state))
  carrier.on('error', (e) => errors.push(e))
  t.after(async () => { await carrier.stop() })
  const first = await carrier.start()
  const internal = carrier._server
  internal.emit('error', Object.assign(new Error('simulated accept failure'), { code: 'EMFILE' }))
  assert.equal(carrier.snapshot().state, 'error')
  assert.equal(carrier.address(), null)
  assert.equal(carrier._server, null)
  assert.deepEqual(carrier.snapshot().lastError, { code: 'EMFILE', message: 'simulated accept failure' })
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof Error)
  assert.equal(errors[0].code, 'EMFILE')
  assert.deepEqual(states, ['starting', 'listening', 'error'])

  // start() directly from error waits for retired-listener cleanup, then binds anew.
  const second = await carrier.start()
  assert.equal(second.state, 'listening')
  assert.equal(second.lastError, null)
  assert.ok(second.address.port > 0)
  assert.deepEqual(states, ['starting', 'listening', 'error', 'starting', 'listening'])
  const response = await request(second.address.url)
  assert.equal(response.statusCode, 200)
  assert.equal(first.address.host, '127.0.0.1')

  const internal2 = carrier._server
  internal2.emit('error', Object.assign(new Error('simulated second failure'), { code: 'EMFILE' }))
  assert.equal(carrier.snapshot().state, 'error')
  assert.equal(errors.length, 2)
  const stopped = await carrier.stop()
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
  assert.equal(stopped.lastError.code, 'EMFILE')
  const stoppedAgain = await carrier.stop()
  assert.equal(stoppedAgain.state, 'stopped')
  assert.deepEqual(states, ['starting', 'listening', 'error', 'starting', 'listening', 'error', 'stopped'])
  assert.deepEqual(errors.map((e) => e.code), ['EMFILE', 'EMFILE'])
})

test('错误状态：运行时 server error 无 error 监听器时不抛未捕获异常，仍可 stop', async (t) => {
  const carrier = makeCarrier({})
  const states = []
  carrier.on('state', (s) => states.push(s.state))
  t.after(async () => { await carrier.stop() })
  await carrier.start()
  carrier._server.emit('error', Object.assign(new Error('simulated runtime failure'), { code: 'EMFILE' }))
  assert.equal(carrier.snapshot().state, 'error')
  assert.equal(carrier.snapshot().lastError.code, 'EMFILE')
  const stopped = await carrier.stop()
  assert.equal(stopped.state, 'stopped')
  assert.deepEqual(states, ['starting', 'listening', 'error', 'stopped'])
})
