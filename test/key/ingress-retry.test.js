import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createKeyHost, startMockDsh, isolateJdxbEnv, serve, newSecret, makeLog, sleep, waitFor } from './helpers.js'
import { httpRequest, login } from '../ingress/helpers.js'
import { createJdxbManagementHandler, JDXB_INGRESS_RETRY_PATH } from '../../src/ingress/jdxb/jdxb-management.js'
import { JDXB_INGRESS_RETRY_PATH as SETTINGS_RETRY_PATH } from '../../src/ingress/jdxb/ingress-settings.js'
import * as plugin from '../../index.js'

const OWNER = { cookie: 'dsh-auth-x=1' }
const RETRY_PATH = '/jdxb-remote/api/ingress/retry'
const NOT_APPLICABLE = { ok: false, error: { code: 'JDXB_INGRESS_RETRY_NOT_APPLICABLE', message: 'ingress retry is not applicable' } }
const withTimeout = (promise, ms = 5000) => Promise.race([promise, sleep(ms).then(() => { throw new Error('timeout waiting for ready') })])

async function freePort(host = '127.0.0.1') {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve) })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}
async function occupy(port, host = '127.0.0.1') {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) })
  return { close: () => new Promise((resolve) => server.close(resolve)) }
}
function echo(port, token, origin) {
  return httpRequest(port, { path: '/api/echo', headers: { accept: 'application/json', cookie: 'jdxb_session=' + token, origin, 'sec-fetch-site': 'same-origin' } })
}
async function apiStatus(srv) {
  const r = await srv.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
  assert.equal(r.status, 200)
  return r.json.data
}
function postRetry(srv, options = {}) {
  const headers = { ...(options.headers || OWNER) }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  return srv.call('POST', options.path || JDXB_INGRESS_RETRY_PATH, { headers, ...(options.body !== undefined ? { body: options.body } : {}) })
}
async function waitError(srv, runtimeBefore, timeoutMs = 5000) {
  return waitFor(() => {
    const st = srv && srv.call ? srv.call('GET', '/jdxb-remote/api/status', { headers: OWNER }) : Promise.resolve(null)
    return st.then((r) => Boolean(r && r.status === 200 && r.json && r.json.data && r.json.data.state === 'error' && r.json.data.last_error && r.json.data.last_error.code === 'EADDRINUSE'))
  }, timeoutMs, 20)
}

test('受控 POST retry：同值 EADDRINUSE 无 volatile 事件时先失败仍 fail-closed；释放占用后一次 POST 用同一持久化 pair 恢复；不写配置/不调 editor/不自动重试', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const host = createKeyHost({ raw: { mode: 'jdxb', unknownTop: 'keep', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A, unknownNested: 'keep' } }, origin: dsh.origin })
  let stop = null
  let blocker = null
  let srv = null
  t.after(async () => { if (blocker) { try { await blocker.close() } catch {} } if (srv) { try { await srv.close() } catch {} } if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  assert.equal(JDXB_INGRESS_RETRY_PATH, RETRY_PATH)
  assert.equal(SETTINGS_RETRY_PATH, RETRY_PATH)
  assert.equal(plugin.JDXB_INGRESS_RETRY_PATH, RETRY_PATH)
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  srv = await serve(host.routes[0].handler)
  blocker = await occupy(newPort)
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'error', 5000, 20), true)
  const failed = stop.status()
  assert.equal(failed.last_error.code, 'EADDRINUSE')
  assert.equal(failed.listener, null)
  assert.equal(failed.public_url, newUrl)
  const runtimeErr1 = stop.runtime
  assert.notEqual(runtimeErr1, null)
  const persisted = host.raw()
  assert.equal(persisted.jdxb.ingressPort, newPort)
  assert.equal(persisted.jdxb.publicUrl, newUrl)
  assert.equal(host.editor.state.calls, 0)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  // 端口仍被占用时 POST retry：受理 202，重试仍失败并保持 error/EADDRINUSE + listener=null，不随机换端口。
  const first = await postRetry(srv)
  assert.equal(first.status, 202)
  assert.deepEqual(first.json, { ok: true, data: { accepted: true } })
  assert.equal(first.headers['cache-control'], 'no-store')
  assert.equal(first.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(await waitFor(() => stop.runtime !== runtimeErr1 && stop.status().state === 'error' && stop.status().last_error && stop.status().last_error.code === 'EADDRINUSE', 5000, 20), true)
  const runtimeErr2 = stop.runtime
  const failedAgain = stop.status()
  assert.equal(failedAgain.listener, null)
  assert.equal(failedAgain.public_url, newUrl)
  assert.equal(failedAgain.last_error.code, 'EADDRINUSE')
  assert.deepEqual(host.raw(), persisted, 'retry 不得修改配置')
  assert.equal(host.editor.state.calls, 0, 'retry 不得触发 configEditor')
  // 释放占用后不发送任何配置事件，先等待一段时间确认没有定时自动重试。
  await blocker.close()
  blocker = null
  await sleep(160)
  assert.equal(stop.status().state, 'error')
  assert.equal(stop.status().last_error.code, 'EADDRINUSE')
  assert.equal(stop.status().listener, null)
  assert.equal(stop.runtime, runtimeErr2, '不得定时自动重试')
  assert.equal(host.editor.state.calls, 0)
  // 释放后一次 POST retry（带任意请求体也必须被忽略）恢复同一已持久化新端口的 listener。
  const attackerSentinel = 'attacker-secret-SENTINEL'
  const second = await postRetry(srv, {
    path: RETRY_PATH + '?ingressPort=' + oldPort + '&publicUrl=https%3A%2F%2Fevil.example.test%3A443',
    body: JSON.stringify({ ingressPort: oldPort, publicUrl: 'https://evil.example.test:443', accessSecret: attackerSentinel }),
  })
  assert.equal(second.status, 202)
  assert.deepEqual(second.json, { ok: true, data: { accepted: true } })
  assert.equal(second.headers['cache-control'], 'no-store')
  // 202 发出前已同步排入单飞队列：下一次权威 status 不得仍是旧的 error/EADDRINUSE 静态快照。
  const immediate = await apiStatus(srv)
  assert.ok(immediate.state === 'starting' || immediate.state === 'listening', '受理后下一次 status 应为进行中或目标 listening，而非旧 error：' + immediate.state)
  if (immediate.state === 'listening') {
    assert.equal(immediate.listener.port, newPort)
    assert.equal(immediate.public_url, newUrl)
  }
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  const recovered = stop.status()
  assert.equal(recovered.public_url, newUrl)
  assert.equal(recovered.last_error, null)
  assert.notEqual(stop.runtime, runtimeErr2)
  assert.deepEqual(host.raw(), persisted, 'retry 请求体不得改写持久化配置')
  assert.equal(host.raw().unknownTop, 'keep')
  assert.equal(host.raw().jdxb.unknownNested, 'keep')
  assert.equal(host.editor.state.calls, 0)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  const relogin = await login(newPort, A)
  assert.equal(relogin.status, 303)
  const token = relogin.setCookies[0].split(';')[0].split('=')[1]
  assert.equal((await echo(newPort, token, newUrl)).status, 200)
  assert.equal((await echo(newPort, token, oldUrl)).status, 403, '旧 Origin 对新端口必须拒绝')
  const key = await srv.call('GET', '/jdxb-remote/api/access-key', { headers: OWNER })
  assert.equal(key.status, 200)
  assert.equal(key.json.data.key, A)
  const st = await apiStatus(srv)
  assert.equal(st.state, 'listening')
  assert.equal(st.listener.port, newPort)
  assert.equal(st.public_url, newUrl)
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: newPort, publicUrl: newUrl })
  // 恢复后重复 POST 幂等返回 409 不适用，且不得打扰健康 listener。
  const runtimeOk = stop.runtime
  const duplicate = await postRetry(srv)
  assert.equal(duplicate.status, 409)
  assert.deepEqual(duplicate.json, NOT_APPLICABLE)
  assert.equal(duplicate.headers['cache-control'], 'no-store')
  assert.equal(stop.runtime, runtimeOk)
  assert.equal(stop.status().state, 'listening')
  assert.equal(stop.status().listener.port, newPort)
  assert.equal(host.editor.state.calls, 0)
  for (const text of [host.log.text(), JSON.stringify(st), JSON.stringify(stop.snapshot()), first.text, second.text, duplicate.text]) {
    assert.equal(text.includes(A), false)
    assert.equal(text.includes(attackerSentinel), false)
  }
})

test('retry 路由方法与鉴权：先鉴权后路由/方法；GET/HEAD/PUT 等 405 Allow POST；无凭据401、远程/跨源/非本机Host/非owner 403；其他未知 POST 仍 405 Allow GET', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  let blocker = null
  let srv = null
  t.after(async () => { if (blocker) { try { await blocker.close() } catch {} } if (srv) { try { await srv.close() } catch {} } if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  srv = await serve(host.routes[0].handler)
  blocker = await occupy(newPort)
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'error', 5000, 20), true)
  const runtimeErr = stop.runtime
  const persisted = host.raw()
  // 已认证但方法不对：该路径 405 Allow: POST；绝不能触发重试。
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const r = await srv.call(method, JDXB_INGRESS_RETRY_PATH, { headers: OWNER })
    assert.equal(r.status, 405, method)
    assert.equal(r.headers.allow, 'POST', method)
    assert.equal(r.headers['cache-control'], 'no-store', method)
    assert.equal(r.headers['set-cookie'], undefined, method)
    if (method === 'HEAD') {
      assert.equal(r.body.length, 0)
    } else {
      assert.equal(r.json.error.code, 'METHOD_NOT_ALLOWED', method)
      assert.equal(r.json.error.message, 'only POST is supported', method)
    }
  }
  assert.equal(stop.runtime, runtimeErr, '错误方法不得触发重试')
  assert.equal(stop.status().state, 'error')
  assert.equal(stop.status().listener, null)
  // 鉴权先于方法/路由：无凭据/guest/远程标记/跨源/非本机 Host 均拒绝且不触发重试。
  const rejectCases = [
    { label: '无凭据 POST', status: 401, code: 'UNAUTHORIZED', headers: {} },
    { label: 'guest 无 owner 凭据 POST', status: 401, code: 'UNAUTHORIZED', headers: { cookie: 'dsh-guest=1' } },
    { label: '远程标记 POST', status: 403, code: 'FORBIDDEN', headers: { ...OWNER, 'x-uumit-dsh-remote': '1' } },
    { label: 'evil Origin POST', status: 403, code: 'FORBIDDEN', headers: { ...OWNER, origin: 'https://evil.example.test' } },
    { label: 'Origin null POST', status: 403, code: 'FORBIDDEN', headers: { ...OWNER, origin: 'null' } },
    { label: 'cross-site POST', status: 403, code: 'FORBIDDEN', headers: { ...OWNER, 'sec-fetch-site': 'cross-site' } },
    { label: '非回环 Host POST', status: 403, code: 'FORBIDDEN', headers: { ...OWNER, host: 'dsh.example.test' } },
  ]
  for (const c of rejectCases) {
    const r = await postRetry(srv, { headers: c.headers, body: '{}' })
    assert.equal(r.status, c.status, c.label)
    assert.deepEqual(r.json, { ok: false, error: { code: c.code, message: 'local owner only' } }, c.label)
    assert.equal(r.headers['cache-control'], 'no-store', c.label)
    assert.equal(r.headers['x-content-type-options'], 'nosniff', c.label)
    assert.ok(!r.text.includes(A), c.label)
  }
  // 未认证的 GET retry 也先 401 而不是 405。
  const anonGet = await srv.call('GET', JDXB_INGRESS_RETRY_PATH, { headers: {} })
  assert.equal(anonGet.status, 401)
  assert.equal(stop.runtime, runtimeErr)
  assert.equal(stop.status().state, 'error')
  assert.equal(host.editor.state.calls, 0)
  assert.deepEqual(host.raw(), persisted)
  // 其他未知 POST 仍按旧语义 405 Allow GET；GET 未知仍 404。
  for (const path of ['/jdxb-remote/api/unknown', '/jdxb-remote/api/status', '/jdxb-remote/api/access-key']) {
    const r = await srv.call('POST', path, { headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' })
    assert.equal(r.status, 405, path)
    assert.equal(r.headers.allow, 'GET', path)
    assert.equal(r.json.error.code, 'METHOD_NOT_ALLOWED', path)
    assert.equal(r.json.error.message, 'only GET is supported', path)
  }
  const unknownGet = await srv.call('GET', '/jdxb-remote/api/unknown', { headers: OWNER })
  assert.equal(unknownGet.status, 404)
  assert.equal(stop.runtime, runtimeErr)
  assert.equal(stop.status().state, 'error')
  assert.equal(stop.status().last_error.code, 'EADDRINUSE')
  assert.equal(host.editor.state.calls, 0)
  for (const text of [host.log.text(), JSON.stringify(stop.status())]) assert.equal(text.includes(A), false)
})

test('retry 409 不适用：listening、配置非法 unavailable、provisioning starting 均拒绝且无副作用', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  let srv = null
  let stopProv = null
  let provSrv = null
  t.after(async () => { if (srv) { try { await srv.close() } catch {} } if (provSrv) { try { await provSrv.close() } catch {} } if (stop) { try { await stop() } catch {} } if (stopProv) { try { await stopProv() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  srv = await serve(host.routes[0].handler)
  const runtimeOk = stop.runtime
  const persistedOk = host.raw()
  const whileListening = await postRetry(srv)
  assert.equal(whileListening.status, 409)
  assert.deepEqual(whileListening.json, NOT_APPLICABLE)
  assert.equal(whileListening.headers['cache-control'], 'no-store')
  assert.equal(whileListening.headers['x-content-type-options'], 'nosniff')
  assert.equal(stop.runtime, runtimeOk)
  assert.equal(stop.status().state, 'listening')
  assert.equal(stop.status().listener.port, oldPort)
  assert.deepEqual(host.raw(), persistedOk)
  assert.equal(host.editor.state.calls, 0)
  assert.equal((await login(oldPort, A)).status, 303, '不适用请求不得停掉健康 listener')
  // 不同步配置：宿主 fail-closed 为 unavailable/settings invalid，retry 也不适用（只能同步保存修复）。
  host.setIngress({ port: newPort, publicUrl: oldUrl })
  assert.equal(await waitFor(() => stop.status().state === 'unavailable', 3000, 20), true)
  const persistedBad = host.raw()
  const runtimeBad = stop.runtime
  assert.equal(runtimeBad, null)
  const whileUnavailable = await postRetry(srv)
  assert.equal(whileUnavailable.status, 409)
  assert.deepEqual(whileUnavailable.json, NOT_APPLICABLE)
  assert.equal(stop.runtime, null)
  assert.equal(stop.status().state, 'unavailable')
  assert.equal(stop.status().last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.deepEqual(host.raw(), persistedBad)
  assert.equal(host.editor.state.calls, 0)
  await assert.rejects(() => httpRequest(newPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  // 自动生成 provisioning 的 starting 状态：retry 同样 409，不得抢跑创建 listener/绕过生成。
  const provHost = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl } }, origin: dsh.origin })
  stopProv = plugin.apply(provHost.ctx, provHost.resolved)
  assert.equal(stopProv.status().state, 'starting')
  provSrv = await serve(provHost.routes[0].handler)
  const whileStarting = await postRetry(provSrv)
  assert.equal(whileStarting.status, 409)
  assert.deepEqual(whileStarting.json, NOT_APPLICABLE)
  assert.equal(stopProv.runtime, null)
  assert.equal(stopProv.status().state, 'starting')
  assert.equal(provHost.editor.state.calls, 0)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  for (const text of [host.log.text(), JSON.stringify(whileListening), JSON.stringify(whileUnavailable), JSON.stringify(whileStarting)]) assert.equal(text.includes(A), false)
})

test('retry 环境变量覆盖与停止态：任一边非空 JDXB_INGRESS_PORT/JDXB_PUBLIC_URL 时 409 且不重试；清空后才可受控恢复；停止后 409 不复活', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  let blocker = null
  let srv = null
  t.after(async () => { if (blocker) { try { await blocker.close() } catch {} } if (srv) { try { await srv.close() } catch {} } if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  srv = await serve(host.routes[0].handler)
  blocker = await occupy(newPort)
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'error', 5000, 20), true)
  const runtimeErr = stop.runtime
  const persisted = host.raw()
  // 单边非空环境变量让入口设置整体只读：两种覆盖都拒绝 retry，且不改变 runtime/配置/editor。
  for (const [name, value] of [['JDXB_INGRESS_PORT', '19999'], ['JDXB_PUBLIC_URL', 'https://env.example.test']]) {
    process.env[name] = value
    try {
      const stView = (await apiStatus(srv)).ingress_settings
      assert.equal(stView.editable, false, name)
      const r = await postRetry(srv)
      assert.equal(r.status, 409, name)
      assert.deepEqual(r.json, NOT_APPLICABLE, name)
      assert.equal(r.headers['cache-control'], 'no-store', name)
      assert.equal(stop.runtime, runtimeErr, name)
      assert.equal(stop.status().state, 'error', name)
      assert.equal(stop.status().listener, null, name)
      assert.equal(host.editor.state.calls, 0, name)
      assert.deepEqual(host.raw(), persisted, name)
    } finally {
      delete process.env[name]
    }
  }
  // 清空覆盖后再释放占用并 POST retry 可正常恢复（环境未覆盖时允许）。
  await blocker.close()
  blocker = null
  const ok = await postRetry(srv)
  assert.equal(ok.status, 202)
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.equal(stop.status().public_url, newUrl)
  assert.equal(host.editor.state.calls, 0)
  // 停止后：保留的 handler 引用即使仍可调用也必须 409，不能创建迟到 runtime/listener。
  const pluginStop = stop
  const runtimeBeforeStop = pluginStop.runtime
  const stopped = await pluginStop()
  assert.equal(stopped.listener, null)
  stop = null
  const afterStop = await postRetry(srv)
  assert.equal(afterStop.status, 409)
  assert.deepEqual(afterStop.json, NOT_APPLICABLE)
  await sleep(120)
  assert.equal(pluginStop.runtime, runtimeBeforeStop, '停止后 retry 不得创建迟到 runtime')
  assert.equal(pluginStop.runtime.address ? pluginStop.runtime.address() : null, null)
  const finalStatus = await apiStatus(srv)
  assert.notEqual(finalStatus.state, 'listening')
  assert.equal(finalStatus.listener, null)
  await assert.rejects(() => httpRequest(newPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  assert.equal(host.editor.state.calls, 0)
  for (const text of [host.log.text(), JSON.stringify(ok), JSON.stringify(afterStop), JSON.stringify(finalStatus)]) assert.equal(text.includes(A), false)
})

test('retry 处理器纯判定：其他 error code/非 error/listener 非 null/未接动作/回调拒绝或异常均 409 固定形状；仅 error+listener null+EADDRINUSE+回调受理才 202', async (t) => {
  const auth02 = { requestRejection: (req) => (String(req.headers.cookie || '').includes('dsh-auth-x=1') ? undefined : 401) }
  let snapshot = { state: 'error', listener: null, last_error: { code: 'ERR_JDXB_START', message: 'SENSITIVE_DETAIL' } }
  let view = { editable: true, reasons: [], envOverrides: { ingressPort: false, publicUrl: false } }
  let calls = 0
  let result = true
  const log = makeLog()
  const retry = () => {
    calls += 1
    if (result === 'throw') throw new Error('SENSITIVE_RETRY_DETAIL')
    return result
  }
  const make = (withRetry = true) => createJdxbManagementHandler({
    status: () => snapshot,
    connection: auth02,
    ingressSettings: () => view,
    ...(withRetry ? { ingressRetry: retry } : {}),
    log,
  })
  const s = await serve(make(true))
  t.after(() => s.close())
  const expect409 = async (label) => {
    const r = await postRetry(s)
    assert.equal(r.status, 409, label)
    assert.deepEqual(r.json, NOT_APPLICABLE, label)
    assert.equal(r.headers['cache-control'], 'no-store', label)
    assert.equal(r.headers['x-content-type-options'], 'nosniff', label)
    assert.ok(!r.text.includes('SENSITIVE'), label)
  }
  await expect409('other error code')
  assert.equal(calls, 0)
  snapshot = { state: 'error', listener: null, last_error: { code: 'EACCES', message: 'x' } }
  await expect409('EACCES')
  assert.equal(calls, 0)
  snapshot = { state: 'starting', listener: null, last_error: { code: 'EADDRINUSE', message: 'x' } }
  await expect409('starting')
  assert.equal(calls, 0)
  snapshot = { state: 'unavailable', listener: null, last_error: { code: 'EADDRINUSE', message: 'x' } }
  await expect409('unavailable')
  assert.equal(calls, 0)
  snapshot = { state: 'error', listener: { host: '127.0.0.1', port: 1, url: 'http://127.0.0.1:1/' }, last_error: { code: 'EADDRINUSE', message: 'x' } }
  await expect409('listener nonnull')
  assert.equal(calls, 0)
  snapshot = { state: 'error', listener: null, last_error: { code: 'EADDRINUSE', message: 'x' } }
  view = { editable: false, reasons: ['ENV_JDXB_INGRESS_PORT'], envOverrides: { ingressPort: true, publicUrl: false } }
  await expect409('env view')
  assert.equal(calls, 0)
  view = { editable: false, reasons: ['PLUGIN_STOPPED'], envOverrides: { ingressPort: false, publicUrl: false } }
  await expect409('stopped view')
  assert.equal(calls, 0)
  view = { editable: true, reasons: [], envOverrides: { ingressPort: false, publicUrl: false } }
  result = false
  await expect409('callback false')
  assert.equal(calls, 1)
  result = 'throw'
  await expect409('callback throw')
  assert.equal(calls, 2)
  assert.ok(!log.text().includes('SENSITIVE_RETRY_DETAIL'))
  result = true
  const ok = await postRetry(s, { body: '{"ingressPort":1234,"publicUrl":"https://evil.example.test"}' })
  assert.equal(ok.status, 202)
  assert.deepEqual(ok.json, { ok: true, data: { accepted: true } })
  assert.equal(calls, 3)
  assert.equal(snapshot.state, 'error', '处理器自身不得改动 status/runtime')
  result = { accepted: true }
  const okObject = await postRetry(s)
  assert.equal(okObject.status, 202)
  assert.equal(calls, 4)
  // 未接入受控回调（旧处理器/不可用挂载）同样 409，不错误报受理。
  const noCallback = await serve(make(false))
  t.after(() => noCallback.close())
  const rNo = await postRetry(noCallback)
  assert.equal(rNo.status, 409)
  assert.deepEqual(rNo.json, NOT_APPLICABLE)
  // 方法/鉴权先于回调：错误方法 405、无凭据 401 均不得调用 ingressRetry。
  const before = calls
  const get = await s.call('GET', JDXB_INGRESS_RETRY_PATH, { headers: OWNER })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')
  assert.equal(calls, before)
  const anon = await s.call('POST', JDXB_INGRESS_RETRY_PATH, { headers: {} })
  assert.equal(anon.status, 401)
  assert.equal(calls, before)
  const anonGet = await s.call('GET', JDXB_INGRESS_RETRY_PATH, { headers: {} })
  assert.equal(anonGet.status, 401)
  assert.equal(calls, before)
})

test('retry 进行中立即 stop：清除 pending，迟到异步不得创建/复活 listener，停止后 POST 仍 409', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  let blocker = null
  let srv = null
  t.after(async () => { if (blocker) { try { await blocker.close() } catch {} } if (srv) { try { await srv.close() } catch {} } if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  srv = await serve(host.routes[0].handler)
  blocker = await occupy(newPort)
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'error', 5000, 20), true)
  const persisted = host.raw()
  await blocker.close()
  blocker = null
  const accepted = await postRetry(srv)
  assert.equal(accepted.status, 202)
  assert.deepEqual(accepted.json, { ok: true, data: { accepted: true } })
  const pluginStop = stop
  const stopped = await pluginStop()
  assert.equal(stopped.listener, null)
  stop = null
  await sleep(180)
  const after = pluginStop.status()
  assert.notEqual(after.state, 'listening', 'stop 后 retry 的迟到 worker 不得创建 listener')
  assert.equal(after.listener, null)
  await assert.rejects(() => httpRequest(newPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  const late = await postRetry(srv)
  assert.equal(late.status, 409)
  assert.deepEqual(late.json, NOT_APPLICABLE)
  assert.equal(host.editor.state.calls, 0)
  assert.deepEqual(host.raw(), persisted)
  for (const text of [host.log.text(), JSON.stringify(accepted), JSON.stringify(after), JSON.stringify(late)]) assert.equal(text.includes(A), false)
})

