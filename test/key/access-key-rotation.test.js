import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKeyHost, startMockDsh, isolateJdxbEnv, serve, newSecret, PUBLIC, sleep, clone } from './helpers.js'
import { httpRequest, login, parseSetCookie } from '../ingress/helpers.js'
import * as plugin from '../../index.js'

const OWNER = { cookie: 'dsh-auth-x=1' }
const ACCESS_KEY_PATH = '/jdxb-remote/api/access-key'
const withTimeout = (promise, ms = 4000) => Promise.race([promise, sleep(ms).then(() => { throw new Error('timeout waiting for ready') })])

async function loginToken(port, secret) {
  const res = await login(port, secret)
  if (res.status !== 303) return { res, token: null }
  return { res, token: parseSetCookie(res.setCookies[0]).value }
}
function echo(port, token) {
  return httpRequest(port, { path: '/api/echo', headers: { accept: 'application/json', cookie: 'jdxb_session=' + token, origin: PUBLIC, 'sec-fetch-site': 'same-origin' } })
}
async function keyResponse(srv) {
  const r = await srv.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
  return r
}

test('实时轮换 managed A→B：同一 listener/端口/runtime 不重建；旧密钥立即 401、旧签名会话立即失效；新密钥可登录访问；无关事件不轮换', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  const A = newSecret()
  const B = newSecret()
  const host = createKeyHost({ raw: { mode: 'jdxb', unknownTop: 'keep', jdxb: { publicUrl: PUBLIC, sessionTtlSec: 300, unknownNested: 'keep-nested', managedAccessSecret: A } }, origin: dsh.origin })
  stop = plugin.apply(host.ctx, host.resolved)
  const status1 = await withTimeout(stop.ready)
  assert.equal(status1.state, 'listening')
  const port = status1.listener.port
  const runtime1 = stop.runtime
  assert.equal(host.editor.state.calls, 0)
  const srv = await serve(host.routes[0].handler)
  try {
    const k1 = await keyResponse(srv)
    assert.equal(k1.status, 200)
    assert.deepEqual(k1.json, { ok: true, data: { key: A, source: 'managed' } })
    const first = await loginToken(port, A)
    assert.equal(first.res.status, 303)
    const tokenA = first.token
    assert.ok(tokenA && tokenA.length > 20)
    const e1 = await echo(port, tokenA)
    assert.equal(e1.status, 200)
    const seenAfterA = dsh.seen.length
    assert.ok(seenAfterA >= 1)
    // 模拟设置页保存新随机/手动托管密钥：只更新 volatile 引用并触发 loader/volatile-update。
    host.setManaged(B)
    const st2 = stop.status()
    assert.equal(st2.state, 'listening')
    assert.equal(st2.last_error, null)
    assert.equal(st2.listener.port, port, '监听端口不重建')
    assert.equal(stop.runtime, runtime1, '同一 runtime/ingress/carrier 实例')
    assert.equal(stop.snapshot().state, 'listening')
    assert.equal(stop.address().port, port)
    const raw2 = host.raw()
    assert.equal(raw2.jdxb.managedAccessSecret, B)
    assert.equal(raw2.jdxb.unknownNested, 'keep-nested')
    assert.equal(raw2.unknownTop, 'keep')
    assert.equal(raw2.jdxb.sessionTtlSec, 300)
    const k2 = await keyResponse(srv)
    assert.equal(k2.status, 200)
    assert.deepEqual(k2.json, { ok: true, data: { key: B, source: 'managed' } })
    // 旧会话立即失效且不触达 DSH。
    const oldSession = await echo(port, tokenA)
    assert.equal(oldSession.status, 401)
    assert.equal(JSON.parse(oldSession.body).code, 'JDXB_AUTH_REQUIRED')
    assert.equal(dsh.seen.length, seenAfterA, '旧会话不得触达 DSH')
    // 旧访问密钥立即 401。
    const oldLogin = await login(port, A)
    assert.equal(oldLogin.status, 401)
    assert.equal(JSON.parse(oldLogin.body).code, 'JDXB_AUTH_FAILED')
    assert.deepEqual(oldLogin.setCookies, [])
    assert.equal(dsh.seen.length, seenAfterA)
    // 新密钥可登录并访问。
    const second = await loginToken(port, B)
    assert.equal(second.res.status, 303)
    const tokenB = second.token
    assert.notEqual(tokenB, tokenA)
    const e2 = await echo(port, tokenB)
    assert.equal(e2.status, 200)
    assert.equal(JSON.parse(e2.body).path, '/api/echo')
    assert.equal(dsh.seen.length, seenAfterA + 1)
    const oldAgain = await echo(port, tokenA)
    assert.equal(oldAgain.status, 401)
    assert.equal(dsh.seen.length, seenAfterA + 1)
    // 其他 volatile 路径变化不影响当前密钥/会话。
    host.emit([['jdxb', 'sessionTtlSec']])
    host.emit([['other', 'field']])
    assert.equal(stop.status().state, 'listening')
    assert.equal(stop.status().listener.port, port)
    assert.equal(stop.runtime, runtime1)
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: B, source: 'managed' } })
    assert.equal((await echo(port, tokenB)).status, 200)
    assert.equal((await echo(port, tokenA)).status, 401)
    // 状态/快照/HTML/日志不含任何秘密或令牌。
    const stApi = await srv.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
    const stPage = await srv.call('GET', '/jdxb-remote/', { headers: OWNER })
    for (const text of [stApi.text, stPage.text, JSON.stringify(stop.status()), JSON.stringify(stop.snapshot()), JSON.stringify(stop.address()), host.log.text()]) {
      for (const sensitive of [A, B, tokenA, tokenB]) assert.ok(!text.includes(sensitive), '状态/页面/日志不得含秘密或令牌')
    }
    assert.equal(host.editor.state.calls, 0, '运行中轮换不触发自动生成/editor')
  } finally { await srv.close() }
})

test('实时轮换到非法托管值：fail-closed 停用并拒绝旧密钥/旧会话；保存合法新值后同一 listener 恢复、旧会话仍无效', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  const A = newSecret()
  const weak = 'abcd'.repeat(16)
  const C = newSecret()
  const D = newSecret()
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, sessionTtlSec: 300, managedAccessSecret: A } }, origin: dsh.origin })
  stop = plugin.apply(host.ctx, host.resolved)
  const status1 = await withTimeout(stop.ready)
  const port = status1.listener.port
  const runtime1 = stop.runtime
  const srv = await serve(host.routes[0].handler)
  try {
    const tA = (await loginToken(port, A)).token
    assert.equal((await echo(port, tA)).status, 200)
    const seen = dsh.seen.length
    host.setManaged(weak)
    const bad = stop.status()
    assert.equal(bad.state, 'unavailable', '非法托管值必须 fail-closed')
    assert.equal(bad.listener, null)
    assert.equal(bad.ingress, null)
    assert.equal(bad.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
    assert.match(bad.last_error.message, /managedAccessSecret/)
    assert.ok(!JSON.stringify(bad).includes(weak) && !JSON.stringify(bad).includes(A))
    assert.equal(stop.runtime, runtime1, '不重建 runtime；挂起同一 ingress')
    assert.equal(stop.snapshot().state, 'unavailable', '挂起时快照不再声称 listening')
    assert.equal(stop.address(), null, '挂起时不暴露可用监听地址')
    const kBad = await keyResponse(srv)
    assert.equal(kBad.status, 503)
    assert.deepEqual(kBad.json, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE', message: 'access key is unavailable' } })
    assert.equal(kBad.headers['retry-after'], undefined)
    const apiBad = await srv.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
    assert.equal(apiBad.json.data.state, 'unavailable')
    assert.equal(apiBad.json.data.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
    const pageBad = await srv.call('GET', '/jdxb-remote/', { headers: OWNER })
    for (const text of [kBad.text, apiBad.text, pageBad.text, JSON.stringify(stop.status()), JSON.stringify(stop.snapshot()), host.log.text()]) {
      assert.ok(!text.includes(A) && !text.includes(weak) && !text.includes(C) && !text.includes(D))
    }
    // 旧会话/旧密钥均不再被接受，远程请求不触达 DSH。
    const suspendedOld = await echo(port, tA)
    assert.notEqual(suspendedOld.status, 200)
    assert.equal(suspendedOld.status, 503)
    assert.equal(JSON.parse(suspendedOld.body).code, 'JDXB_INGRESS_UNAVAILABLE')
    const oldKey = await login(port, A)
    assert.notEqual(oldKey.status, 303)
    assert.equal(oldKey.status, 503)
    assert.deepEqual(oldKey.setCookies, [])
    assert.equal(await loginToken(port, weak).then((r) => r.res.status), 503)
    assert.equal((await echo(port, 'not-a-token')).status, 503)
    assert.equal(dsh.seen.length, seen, '挂起期间不得触达 DSH')
    // 手动保存合法新值：同一 runtime/listener 恢复，旧会话仍无效。
    host.setManaged(C)
    const good = stop.status()
    assert.equal(good.state, 'listening')
    assert.equal(good.last_error, null)
    assert.equal(good.listener.port, port, '恢复后仍是同一监听端口')
    assert.equal(stop.runtime, runtime1)
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: C, source: 'managed' } })
    assert.equal((await echo(port, tA)).status, 401, '轮换后旧会话仍无效')
    const oldA = await login(port, A)
    assert.equal(oldA.status, 401)
    const tC = await loginToken(port, C)
    assert.equal(tC.res.status, 303)
    assert.equal((await echo(port, tC.token)).status, 200)
    assert.equal(dsh.seen.length, seen + 1)
    // 清空托管值且无 legacy：fail-closed；运行中不自动补发。
    host.setManaged(undefined)
    const cleared = stop.status()
    assert.equal(cleared.state, 'unavailable')
    assert.equal(cleared.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
    assert.match(cleared.last_error.message, /accessSecret/)
    assert.equal((await keyResponse(srv)).status, 503)
    assert.equal((await keyResponse(srv)).json.error.code, 'JDXB_KEY_UNAVAILABLE')
    assert.equal((await echo(port, tC.token)).status, 503)
    assert.equal(dsh.seen.length, seen + 1)
    await sleep(50)
    assert.equal(host.editor.state.calls, 0, '运行中清空不触发自动补发')
    assert.equal(host.managed.get(), undefined, '不写回临时/随机密钥')
    // 再次手动保存合法值恢复。
    host.setManaged(D)
    const recovered = stop.status()
    assert.equal(recovered.state, 'listening')
    assert.equal(recovered.listener.port, port)
    assert.equal(stop.runtime, runtime1)
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: D, source: 'managed' } })
    assert.equal((await echo(port, tC.token)).status, 401)
    const tD = await loginToken(port, D)
    assert.equal(tD.res.status, 303)
    const eD = await echo(port, tD.token)
    assert.equal(eD.status, 200)
    assert.equal(JSON.parse(eD.body).path, '/api/echo')
    assert.equal(dsh.seen.length, seen + 2)
    assert.equal(host.editor.state.calls, 0)
    for (const text of [host.log.text(), JSON.stringify(stop.status()), JSON.stringify(stop.snapshot())]) {
      for (const sensitive of [A, C, D, weak, tA.token, tC.token]) assert.ok(!text.includes(sensitive), '日志/状态不得含秘密或令牌')
    }
  } finally { await srv.close() }
})

test('托管值清空回落 legacy（不删除旧字段）并再次被托管值覆盖：全程原地轮换、旧会话每次失效', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  const A = newSecret()
  const E = newSecret()
  const L = newSecret()
  const rawInitial = { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, sessionTtlSec: 300, accessSecret: L, unknownNested: 'keep-me', managedAccessSecret: A } }
  const host = createKeyHost({ raw: rawInitial, origin: dsh.origin })
  stop = plugin.apply(host.ctx, host.resolved)
  const status1 = await withTimeout(stop.ready)
  assert.equal(status1.state, 'listening')
  const port = status1.listener.port
  const runtime1 = stop.runtime
  const srv = await serve(host.routes[0].handler)
  try {
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: A, source: 'managed' } })
    const tA = (await loginToken(port, A)).token
    assert.equal((await echo(port, tA)).status, 200)
    const seen = dsh.seen.length
    // 清除托管字段 → 回落 legacy inline（legacy-config），旧字段保留。
    host.setManaged(undefined)
    const fallback = stop.status()
    assert.equal(fallback.state, 'listening', '回落后继续服务')
    assert.equal(fallback.listener.port, port)
    assert.equal(stop.runtime, runtime1)
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: L, source: 'legacy-config' } })
    const rawAfterClear = host.raw()
    assert.equal(rawAfterClear.jdxb.accessSecret, L, 'legacy 内联字段不删除')
    assert.equal(rawAfterClear.jdxb.unknownNested, 'keep-me')
    assert.equal(rawAfterClear.jdxb.managedAccessSecret, undefined)
    assert.equal((await echo(port, tA)).status, 401, '有效密钥从 A 变为 legacy L，旧会话失效')
    assert.equal((await login(port, A)).status, 401)
    const tL = await loginToken(port, L)
    assert.equal(tL.res.status, 303)
    assert.equal((await echo(port, tL.token)).status, 200)
    assert.equal(dsh.seen.length, seen + 1)
    // 再次保存托管值 E：立即优先生效，legacy 仍保留。
    host.setManaged(E)
    const managedAgain = stop.status()
    assert.equal(managedAgain.state, 'listening')
    assert.equal(managedAgain.listener.port, port)
    assert.equal(stop.runtime, runtime1)
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: E, source: 'managed' } })
    const rawAgain = host.raw()
    assert.equal(rawAgain.jdxb.managedAccessSecret, E)
    assert.equal(rawAgain.jdxb.accessSecret, L)
    assert.equal((await echo(port, tL.token)).status, 401, '从 L 轮换到 E 后旧会话失效')
    assert.equal((await login(port, L)).status, 401, '托管值优先时 legacy 不再被接受')
    const tE = await loginToken(port, E)
    assert.equal(tE.res.status, 303)
    assert.equal((await echo(port, tE.token)).status, 200)
    assert.equal(dsh.seen.length, seen + 2)
    // 再次清除托管值 → 仍回落到保留的 legacy L；旧 E 会话失效。
    host.setManaged(undefined)
    assert.equal(stop.status().state, 'listening')
    assert.equal(stop.status().listener.port, port)
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: L, source: 'legacy-config' } })
    assert.equal((await echo(port, tE.token)).status, 401)
    assert.equal((await login(port, E)).status, 401)
    const tL2 = await loginToken(port, L)
    assert.equal(tL2.res.status, 303)
    assert.equal((await echo(port, tL2.token)).status, 200)
    assert.equal(host.editor.state.calls, 0)
    for (const text of [host.log.text(), JSON.stringify(stop.status()), JSON.stringify(stop.snapshot())]) {
      for (const sensitive of [A, E, L, tA, tL.token, tE.token, tL2.token]) assert.ok(!text.includes(sensitive), '日志/状态不得含秘密或令牌')
    }
  } finally { await srv.close() }
})

test('托管值清空回落环境变量 legacy（legacy-env），且不修改环境/旧配置', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  const A = newSecret()
  const envSecret = newSecret()
  process.env.JDXB_ACCESS_SECRET = envSecret
  const rawInitial = { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, managedAccessSecret: A } }
  const host = createKeyHost({ raw: rawInitial, origin: dsh.origin })
  stop = plugin.apply(host.ctx, host.resolved)
  const status = await withTimeout(stop.ready)
  assert.equal(status.state, 'listening')
  const port = status.listener.port
  const srv = await serve(host.routes[0].handler)
  try {
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: A, source: 'managed' } })
    host.setManaged(undefined)
    assert.equal(stop.status().state, 'listening')
    assert.equal(stop.status().listener.port, port)
    assert.deepEqual((await keyResponse(srv)).json, { ok: true, data: { key: envSecret, source: 'legacy-env' } })
    assert.equal(process.env.JDXB_ACCESS_SECRET, envSecret)
    assert.equal(host.raw().jdxb.managedAccessSecret, undefined)
    assert.equal((await login(port, A)).status, 401)
    assert.equal((await login(port, envSecret)).status, 303)
    assert.equal(host.editor.state.calls, 0)
  } finally { await srv.close() }
})
