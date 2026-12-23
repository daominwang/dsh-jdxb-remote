import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKeyHost, startMockDsh, isolateJdxbEnv, serve, newSecret, PUBLIC, sleep, waitFor, tempDir, clone } from './helpers.js'
import { httpRequest, login, parseSetCookie } from '../ingress/helpers.js'
import * as plugin from '../../index.js'
import fs from 'node:fs'
import path from 'node:path'

const OWNER = { cookie: 'dsh-auth-x=1' }
const withTimeout = (promise, ms = 4000) => Promise.race([promise, sleep(ms).then(() => { throw new Error('timeout waiting for ready') })])
const ACCESS_KEY_PATH = '/jdxb-remote/api/access-key'

test('新装自动生成：apply 内不写；appReady 宏任务单飞调用 configEditor，落盘并等 ref 更新后才启动；重启不重复生成', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  let statusSrv = null
  let stop = null
  let stop2 = null
  t.after(async () => { if (statusSrv) await statusSrv.close(); if (stop) { try { await stop() } catch {} } if (stop2) { try { await stop2() } catch {} } await dsh.close(); restoreEnv() })
  const rawInitial = {
    mode: 'jdxb',
    home: 'C:/synthetic/not-used',
    unknownTop: 'keep-top',
    jdxb: { publicUrl: PUBLIC, sessionTtlSec: 120, ingressPort: 0, unknownNested: 'keep-nested' },
  }
  const host = createKeyHost({ raw: rawInitial, origin: dsh.origin })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal(typeof stop, 'function')
  assert.equal(host.editor.state.calls, 0, 'apply 返回前不得调用 configEditor.edit')
  assert.equal(host.managed.get(), undefined, 'apply 内不得发布临时候选')
  assert.equal(stop.status().state, 'starting', '等待激活/持久化期间为 provisioning 状态')
  assert.equal(stop.status().listener, null, '持久化完成前不得启动 listener')
  assert.equal(host.routes.length, 1)
  statusSrv = await serve(host.routes[0].handler)
  const before = await statusSrv.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
  assert.equal(before.status, 503)
  assert.deepEqual(before.json, { ok: false, error: { code: 'JDXB_KEY_NOT_READY', message: 'access key is not ready' } })
  assert.equal(before.headers['retry-after'], '1')
  assert.equal(before.headers['cache-control'], 'no-store')
  const statusBefore = await statusSrv.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
  assert.equal(statusBefore.json.data.state, 'starting')
  assert.equal(statusBefore.json.data.listener, null)
  const noOwner = await statusSrv.call('GET', ACCESS_KEY_PATH)
  assert.equal(noOwner.status, 401)
  assert.ok(!before.text.includes('"key"'))
  // 激活完成后写入并启动。
  host.fireReady()
  const status = await withTimeout(stop.ready)
  assert.equal(status.state, 'listening', JSON.stringify(status.last_error))
  assert.equal(status.mode, 'jdxb')
  assert.equal(status.private_only, true)
  assert.equal(status.public_mapping, 'unverified')
  assert.equal(status.last_error, null)
  assert.equal(status.listener.host, '127.0.0.1')
  assert.ok(Number.isInteger(status.listener.port) && status.listener.port > 0)
  assert.equal(host.editor.state.calls, 1, '只调用一次 configEditor.edit')
  assert.equal(host.editor.state.callbackCalls, 1)
  const raw = host.raw()
  const secret = raw.jdxb.managedAccessSecret
  assert.match(secret, /^[0-9a-f]{64}$/, '托管字段为 CSPRNG 32B → 64 位小写 hex')
  assert.equal(host.managed.get(), secret, 'volatile 引用已更新为持久化值')
  assert.equal(host.resolved.jdxb.managedAccessSecret, host.managed.ref, '仍是同一 volatile 引用')
  // 展开保留既有顶层/嵌套字段。
  assert.equal(raw.mode, 'jdxb')
  assert.equal(raw.home, 'C:/synthetic/not-used')
  assert.equal(raw.unknownTop, 'keep-top')
  assert.equal(raw.jdxb.publicUrl, PUBLIC)
  assert.equal(raw.jdxb.sessionTtlSec, 120)
  assert.equal(raw.jdxb.ingressPort, 0)
  assert.equal(raw.jdxb.unknownNested, 'keep-nested')
  assert.equal(raw.jdxb.accessSecret, undefined, '不得凭空写入 legacy 字段')
  assert.ok(!('managedAccessSecret' in rawInitial.jdxb), '不修改调用方输入对象')
  // 本机主人只读接口返回当前有效密钥。
  const got = await statusSrv.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
  assert.equal(got.status, 200)
  assert.deepEqual(got.json, { ok: true, data: { key: secret, source: 'managed' } })
  assert.equal(got.headers['cache-control'], 'no-store')
  assert.equal(got.headers['x-content-type-options'], 'nosniff')
  assert.equal(got.headers['x-frame-options'], 'DENY')
  assert.equal(got.headers['referrer-policy'], 'no-referrer')
  const gotHead = await statusSrv.call('HEAD', ACCESS_KEY_PATH, { headers: OWNER })
  assert.equal(gotHead.status, 200)
  assert.equal(gotHead.body.length, 0)
  const crossOrigin = await statusSrv.call('GET', ACCESS_KEY_PATH, { headers: { ...OWNER, origin: 'https://evil.example.test' } })
  assert.equal(crossOrigin.status, 403)
  assert.ok(!crossOrigin.text.includes(secret))
  // 生成值即为可用访问密钥；旧/错密钥无效。
  const port = status.listener.port
  const logged = await login(port, secret)
  assert.equal(logged.status, 303)
  assert.equal(logged.setCookies.length, 1)
  const token = parseSetCookie(logged.setCookies[0]).value
  const echo = await httpRequest(port, { path: '/api/echo', headers: { accept: 'application/json', cookie: 'jdxb_session=' + token, origin: PUBLIC, 'sec-fetch-site': 'same-origin' } })
  assert.equal(echo.status, 200, echo.body.slice(0, 200))
  assert.equal(JSON.parse(echo.body).path, '/api/echo')
  assert.ok(dsh.seen.length >= 1)
  const wrong = await login(port, newSecret())
  assert.equal(wrong.status, 401)
  // 状态/快照/HTML/日志均不含秘密。
  const apiStatus = await statusSrv.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
  const page = await statusSrv.call('GET', '/jdxb-remote/', { headers: OWNER })
  assert.equal(apiStatus.status, 200)
  assert.equal(page.status, 200)
  for (const text of [apiStatus.text, page.text, JSON.stringify(stop.status()), JSON.stringify(stop.snapshot()), JSON.stringify(stop.address()), host.log.text()]) {
    assert.ok(!text.includes(secret), '状态/页面/日志不得包含访问秘密')
    assert.ok(!text.includes(token), '状态/页面/日志不得包含会话令牌')
  }
  assert.ok(!logged.setCookies[0].includes(secret), '会话 Cookie 不得直接包含访问秘密')
  assert.ok(!host.log.text().includes('jdxb_session='))
  // 重复 ready 回调不会再次生成。
  host.fireReady(); host.fireReady()
  await sleep(40)
  assert.equal(host.editor.state.calls, 1)
  assert.equal(host.raw().jdxb.managedAccessSecret, secret)
  // 模拟重启：持久化配置读回同一个托管密钥，不再 edit/不生成新值。
  const persisted = host.raw()
  const stopped = await stop()
  assert.equal(stopped.state, 'stopped')
  stop = null
  const host2 = createKeyHost({ raw: persisted, origin: dsh.origin })
  assert.equal(host2.managed.get(), secret, '重启时 Cordis 解析出持久化的 volatile 值')
  stop2 = plugin.apply(host2.ctx, host2.resolved)
  const status2 = await withTimeout(stop2.ready)
  assert.equal(status2.state, 'listening')
  assert.equal(host2.editor.state.calls, 0, '已有持久化托管值时不调用 editor')
  host2.fireReady(); await sleep(30)
  assert.equal(host2.editor.state.calls, 0)
  assert.equal(host2.raw().jdxb.managedAccessSecret, secret)
  const srv2 = await serve(host2.routes[0].handler)
  try {
    const got2 = await srv2.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(got2.status, 200)
    assert.deepEqual(got2.json, { ok: true, data: { key: secret, source: 'managed' } })
    const relog = await login(status2.listener.port, secret)
    assert.equal(relog.status, 303, '重启后同一密钥可登录')
  } finally { await srv2.close() }
  await stop2(); stop2 = null
})

test('单飞与锁内复查：延迟 edit 期间多次 ready 触发只生成一次；current/inherited 已有来源时跳过且不覆盖', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const stops = []
  t.after(async () => { for (const s of stops) { try { await s() } catch {} } await dsh.close(); restoreEnv() })
  // A) 慢 edit + 重复/重入触发。
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC } }, origin: dsh.origin })
  host.editor.state.gate = gate
  const stop = plugin.apply(host.ctx, host.resolved)
  stops.push(stop)
  host.fireReady(); host.fireReady(); host.fireReady()
  await waitFor(() => host.editor.state.calls === 1, 1000, 5)
  assert.equal(host.editor.state.calls, 1)
  await sleep(30)
  assert.equal(host.editor.state.calls, 1, 'edit 挂起期间不得重入第二次')
  assert.equal(host.managed.get(), undefined, 'edit 未 resolve 前不得发布候选')
  host.fireReady()
  release()
  const status = await withTimeout(stop.ready)
  assert.equal(status.state, 'listening')
  assert.equal(host.editor.state.calls, 1)
  assert.equal(host.editor.state.callbackCalls, 1)
  const first = host.raw().jdxb.managedAccessSecret
  assert.match(first, /^[0-9a-f]{64}$/)
  await stop()
  // B) 锁内复查：另一写入者已在 current 中提供 managed；回调必须原样返回、不生成覆盖。
  const existing = newSecret()
  const rawExisting = { mode: 'jdxb', unknownTop: 'keep', jdxb: { publicUrl: PUBLIC, managedAccessSecret: existing, unknownNested: 'keep-nested' } }
  // ref 初始为 undefined 模拟本实例解析时尚未看到另一个实例/用户刚写入的值；raw current 已有。
  const host2 = createKeyHost({ raw: rawExisting, initialManaged: undefined, origin: dsh.origin })
  const stop2 = plugin.apply(host2.ctx, host2.resolved)
  stops.push(stop2)
  host2.fireReady()
  const status2 = await withTimeout(stop2.ready)
  assert.equal(status2.state, 'listening')
  assert.equal(host2.editor.state.calls, 1)
  assert.equal(host2.editor.state.callbackCalls, 1)
  const raw2 = host2.raw()
  assert.equal(raw2.jdxb.managedAccessSecret, existing, '已有来源绝不被随机值覆盖')
  assert.equal(raw2.jdxb.unknownNested, 'keep-nested')
  assert.equal(raw2.unknownTop, 'keep')
  assert.equal(host2.managed.get(), existing)
  const srv2 = await serve(host2.routes[0].handler)
  try {
    const got = await srv2.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(got.status, 200)
    assert.deepEqual(got.json, { ok: true, data: { key: existing, source: 'managed' } })
  } finally { await srv2.close() }
  await stop2()
})

test('持久化被拒/未反映到 ref：丢弃候选并 fail-closed（JDXB_SECRET_PERSIST_FAILED / 503 KEY_UNAVAILABLE），不启动 ingress、不泄露底层错误', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  t.after(async () => { await dsh.close(); restoreEnv() })
  for (const mode of ['reject', 'reject-after-callback', 'silent-no-ref']) {
    const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, unknownNested: 'keep' } }, origin: dsh.origin })
    host.editor.state.mode = mode
    const stop = plugin.apply(host.ctx, host.resolved)
    assert.equal(host.editor.state.calls, 0)
    host.fireReady()
    const status = await withTimeout(stop.ready)
    assert.equal(status.state, 'unavailable', mode)
    assert.equal(status.listener, null, mode)
    assert.equal(status.ingress, null, mode)
    assert.equal(status.last_error.code, 'JDXB_SECRET_PERSIST_FAILED', mode)
    assert.match(status.last_error.message, /could not be saved/)
    assert.equal(host.editor.state.calls, 1, mode)
    if (mode === 'reject') assert.equal(host.editor.state.callbackCalls, 0)
    else assert.equal(host.editor.state.callbackCalls, 1)
    assert.equal(host.managed.get(), undefined, mode + ': 不得发布未持久化候选')
    assert.equal(stop.runtime, null, mode + ': 不得创建 ingress runtime')
    const raw = host.raw()
    assert.equal(raw.jdxb.managedAccessSecret, undefined, mode + ': 文件/配置未被提交')
    assert.equal(raw.jdxb.unknownNested, 'keep')
    const srv = await serve(host.routes[0].handler)
    try {
      const keyRes = await srv.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
      assert.equal(keyRes.status, 503, mode)
      assert.deepEqual(keyRes.json, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE', message: 'access key is unavailable' } })
      assert.equal(keyRes.headers['retry-after'], undefined)
      const stRes = await srv.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
      assert.equal(stRes.json.data.state, 'unavailable')
      assert.equal(stRes.json.data.last_error.code, 'JDXB_SECRET_PERSIST_FAILED')
      const html = await srv.call('GET', '/jdxb-remote/', { headers: OWNER })
      for (const text of [keyRes.text, stRes.text, html.text, host.log.text(), JSON.stringify(stop.snapshot())]) {
        assert.ok(!text.includes(host.editor.state.errorTag), mode + ': 不得泄露底层错误细节')
        assert.ok(!text.includes('SENSITIVE_EDIT_DETAIL'), mode)
      }
      // 不自动无限重试。
      await sleep(50)
      assert.equal(host.editor.state.calls, 1, mode + ': 失败后不自动重试 edit')
    } finally { await srv.close() }
    const stopped = await stop()
    assert.equal(stopped.state, 'unavailable')
  }
})

test('失败后手动保存合法托管密钥可实时恢复（无需重启）；无 configEditor 的 provisioning 宿主同样 fail-closed 且可恢复', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const stops = []
  t.after(async () => { for (const s of stops) { try { await s() } catch {} } await dsh.close(); restoreEnv() })
  // A) edit reject → 之后 settings 写入合法托管值。
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, sessionTtlSec: 60 } }, origin: dsh.origin })
  host.editor.state.mode = 'reject'
  const stop = plugin.apply(host.ctx, host.resolved)
  stops.push(stop)
  host.fireReady()
  const failed = await withTimeout(stop.ready)
  assert.equal(failed.state, 'unavailable')
  assert.equal(failed.last_error.code, 'JDXB_SECRET_PERSIST_FAILED')
  const manual = newSecret()
  host.setManaged(manual)
  const readyAfter = await waitFor(() => stop.status().state === 'listening', 2000, 10)
  assert.equal(readyAfter, true, '手动保存后应实时恢复监听')
  const st = stop.status()
  assert.equal(st.last_error, null)
  assert.equal(host.routes.length, 1, '同一路由实例，无重复注册')
  const srv = await serve(host.routes[0].handler)
  try {
    const got = await srv.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(got.status, 200)
    assert.deepEqual(got.json, { ok: true, data: { key: manual, source: 'managed' } })
    assert.equal((await login(st.listener.port, manual)).status, 303)
  } finally { await srv.close() }
  assert.equal(host.editor.state.calls, 1, '恢复不依赖再次 edit')
  await stop()
  // B) 宿主有 appReady/fiber 但最终没有 configEditor：不可用，不发布临时密钥；之后手动保存仍可恢复。
  const host2 = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC } }, origin: dsh.origin, withEditor: false })
  const stop2 = plugin.apply(host2.ctx, host2.resolved)
  stops.push(stop2)
  assert.equal(stop2.status().state, 'starting')
  host2.fireReady()
  const noEditor = await withTimeout(stop2.ready)
  assert.equal(noEditor.state, 'unavailable')
  assert.equal(noEditor.last_error.code, 'JDXB_SECRET_PERSIST_FAILED')
  assert.equal(stop2.runtime, null)
  const srv2 = await serve(host2.routes[0].handler)
  try {
    const k = await srv2.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(k.status, 503)
    assert.equal(k.json.error.code, 'JDXB_KEY_UNAVAILABLE')
  } finally { await srv2.close() }
  const manual2 = newSecret()
  host2.setManaged(manual2)
  assert.equal(await waitFor(() => stop2.status().state === 'listening', 2000, 10), true)
  const st2 = stop2.status()
  assert.equal((await login(st2.listener.port, manual2)).status, 303)
  await stop2()
  // C) 既无 editor/appReady/fiber：沿用既有缺少密钥 fail-closed 错误码，无临时服务。
  const host3 = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC } }, origin: dsh.origin, withEditor: false, withAppReady: false, withFiber: false })
  const stop3 = plugin.apply(host3.ctx, host3.resolved)
  stops.push(stop3)
  const legacyUnavailable = await withTimeout(stop3.ready)
  assert.equal(legacyUnavailable.state, 'unavailable')
  assert.equal(legacyUnavailable.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
  const srv3 = await serve(host3.routes[0].handler)
  try {
    const k = await srv3.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(k.status, 503)
    assert.equal(k.json.error.code, 'JDXB_KEY_UNAVAILABLE')
    assert.equal((await srv3.call('GET', '/jdxb-remote/api/status', { headers: OWNER })).json.data.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
  } finally { await srv3.close() }
  await stop3()
})

test('无 appReady 时按宏任务有限轮询直到 fiber ACTIVE 再写入；插件在就绪前被禁用时不生成/不写入', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const stops = []
  t.after(async () => { for (const s of stops) { try { await s() } catch {} } await dsh.close(); restoreEnv() })
  // A) 无 appReady，fiber 初始 LOADING；稍后进入 ACTIVE(2) → 轮询触发一次生成。
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC } }, origin: dsh.origin, withAppReady: false, fiberState: 1 })
  const stop = plugin.apply(host.ctx, host.resolved)
  stops.push(stop)
  await sleep(80)
  assert.equal(host.editor.state.calls, 0, 'fiber 尚未 ACTIVE 时不得调用 editor.edit')
  assert.equal(stop.status().state, 'starting')
  host.fiber.state = 2
  const status = await withTimeout(stop.ready)
  assert.equal(status.state, 'listening')
  assert.equal(host.editor.state.calls, 1)
  assert.match(host.raw().jdxb.managedAccessSecret, /^[0-9a-f]{64}$/)
  await stop()
  // B) 就绪前插件被禁用（dispose）：取消触发器，不生成不写入。
  const host2 = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC } }, origin: dsh.origin })
  const stop2 = plugin.apply(host2.ctx, host2.resolved)
  stops.push(stop2)
  const stopped = await stop2()
  assert.equal(stopped.state, 'unavailable')
  host2.fireReady()
  await sleep(80)
  assert.equal(host2.editor.state.calls, 0, '已禁用插件不得写配置')
  assert.equal(host2.raw().jdxb.managedAccessSecret, undefined)
  assert.equal(stop2.runtime, null)
})

test('旧来源兼容：环境变量/环境文件/配置秘密文件/内联访问秘密继续生效，不自动生成、不写托管字段、不删除旧字段', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const dir = tempDir('jdxb-key-legacy-')
  t.after(async () => { restoreEnv(); fs.rmSync(dir, { recursive: true, force: true }); await dsh.close() })
  const envSecret = newSecret()
  const envFileSecret = newSecret()
  const cfgFileSecret = newSecret()
  const inlineSecret = newSecret()
  const envFile = path.join(dir, 'env-secret.txt')
  const cfgFile = path.join(dir, 'cfg-secret.txt')
  fs.writeFileSync(envFile, envFileSecret + '\n', { mode: 0o600 })
  fs.writeFileSync(cfgFile, cfgFileSecret + '\n', { mode: 0o600 })
  const cases = [
    { label: 'JDXB_ACCESS_SECRET', env: { JDXB_ACCESS_SECRET: envSecret }, jdxb: {}, secret: envSecret, source: 'legacy-env' },
    { label: 'JDXB_ACCESS_SECRET_FILE', env: { JDXB_ACCESS_SECRET_FILE: envFile }, jdxb: {}, secret: envFileSecret, source: 'legacy-env' },
    { label: 'jdxb.accessSecretFile', env: {}, jdxb: { accessSecretFile: cfgFile }, secret: cfgFileSecret, source: 'legacy-config' },
    { label: 'jdxb.accessSecret', env: {}, jdxb: { accessSecret: inlineSecret }, secret: inlineSecret, source: 'legacy-config' },
  ]
  for (const c of cases) {
    for (const k of ['JDXB_ACCESS_SECRET', 'JDXB_ACCESS_SECRET_FILE']) delete process.env[k]
    Object.assign(process.env, c.env)
    const rawInitial = { mode: 'jdxb', apiBase: 'http://127.0.0.1:9', legacyTop: 'keep', jdxb: { publicUrl: PUBLIC, sessionTtlSec: 90, legacyNested: 'keep-nested', ...c.jdxb } }
    const snapshot = clone(rawInitial)
    const host = createKeyHost({ raw: rawInitial, origin: dsh.origin })
    const stop = plugin.apply(host.ctx, host.resolved)
    const status = await withTimeout(stop.ready)
    assert.equal(status.state, 'listening', c.label + ': ' + JSON.stringify(status.last_error))
    assert.equal(status.public_url, PUBLIC, c.label)
    host.fireReady()
    await sleep(40)
    assert.equal(host.editor.state.calls, 0, c.label + ': legacy 存在时不得自动生成/写配置')
    assert.equal(host.managed.get(), undefined, c.label + ': 不写入托管字段')
    assert.deepEqual(host.raw(), snapshot, c.label + ': 旧配置与旧文件字段原样保留')
    const srv = await serve(host.routes[0].handler)
    try {
      const got = await srv.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
      assert.equal(got.status, 200, c.label)
      assert.deepEqual(got.json, { ok: true, data: { key: c.secret, source: c.source } }, c.label)
      const port = status.listener.port
      const ok = await login(port, c.secret)
      assert.equal(ok.status, 303, c.label + ': legacy 密钥可登录')
      const wrong = await login(port, newSecret())
      assert.equal(wrong.status, 401, c.label)
      const st = await srv.call('GET', '/jdxb-remote/api/status', { headers: OWNER })
      assert.ok(!st.text.includes(c.secret), c.label + ': status 不含秘密')
      assert.ok(!host.log.text().includes(c.secret), c.label + ': 日志不含秘密')
    } finally { await srv.close() }
    await stop()
  }
})

test('已有来源但非法：不自动生成覆盖、不回退更下层；合法托管值优先于 legacy', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  t.after(async () => { await dsh.close(); restoreEnv() })
  const weak = 'a'.repeat(64)
  const goodInline = newSecret()
  const invalidCases = [
    { label: '非法环境变量', env: { JDXB_ACCESS_SECRET: weak }, jdxb: { accessSecret: goodInline } },
    { label: '非法内联', env: {}, jdxb: { accessSecret: weak } },
    { label: '环境文件不存在', env: { JDXB_ACCESS_SECRET_FILE: 'C:/synthetic/missing-jdxb-secret.txt' }, jdxb: { accessSecret: goodInline } },
  ]
  for (const c of invalidCases) {
    for (const k of ['JDXB_ACCESS_SECRET', 'JDXB_ACCESS_SECRET_FILE']) delete process.env[k]
    Object.assign(process.env, c.env)
    const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, ...c.jdxb } }, origin: dsh.origin })
    const stop = plugin.apply(host.ctx, host.resolved)
    const status = await withTimeout(stop.ready)
    assert.equal(status.state, 'unavailable', c.label)
    assert.equal(status.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID', c.label)
    assert.equal(status.listener, null, c.label)
    host.fireReady()
    await sleep(40)
    assert.equal(host.editor.state.calls, 0, c.label + ': 存在但非法的来源不得触发自动生成')
    assert.equal(host.managed.get(), undefined, c.label)
    const srv = await serve(host.routes[0].handler)
    try {
      const k = await srv.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
      assert.equal(k.status, 503, c.label)
      assert.equal(k.json.error.code, 'JDXB_KEY_UNAVAILABLE', c.label)
      assert.equal(k.headers['retry-after'], undefined)
    } finally { await srv.close() }
    assert.ok(!JSON.stringify(status).includes(weak) && !host.log.text().includes(weak), c.label + ': 不回显非法值')
    assert.ok(!JSON.stringify(status).includes(goodInline) && !host.log.text().includes(goodInline), c.label + ': 不回显其它候选')
    await stop()
  }
  // 非法托管值优先于合法 legacy：fail-closed（不回退 legacy、不自动生成）。
  const hostM = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, accessSecret: goodInline } }, initialManaged: weak, origin: dsh.origin })
  const stopM = plugin.apply(hostM.ctx, hostM.resolved)
  const stM = await withTimeout(stopM.ready)
  assert.equal(stM.state, 'unavailable')
  assert.equal(stM.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
  assert.match(stM.last_error.message, /managedAccessSecret/)
  assert.ok(!JSON.stringify(stM).includes(weak) && !JSON.stringify(stM).includes(goodInline))
  hostM.fireReady(); await sleep(40)
  assert.equal(hostM.editor.state.calls, 0)
  assert.equal(hostM.managed.get(), weak, '非法托管值不被随机覆盖')
  const srvM = await serve(hostM.routes[0].handler)
  try {
    const k = await srvM.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
    assert.equal(k.status, 503)
    assert.equal(k.json.error.code, 'JDXB_KEY_UNAVAILABLE')
  } finally { await srvM.close() }
  await stopM()
  // 合法托管值优先于 legacy，且 legacy 字段原样保留。
  const managed = newSecret()
  const hostG = createKeyHost({ raw: { mode: 'jdxb', jdxb: { publicUrl: PUBLIC, accessSecret: goodInline, managedAccessSecret: managed } }, origin: dsh.origin })
  const stopG = plugin.apply(hostG.ctx, hostG.resolved)
  const stG = await withTimeout(stopG.ready)
  assert.equal(stG.state, 'listening')
  const srvG = await serve(hostG.routes[0].handler)
  try {
    const k = await srvG.call('GET', ACCESS_KEY_PATH, { headers: OWNER })
    assert.deepEqual(k.json, { ok: true, data: { key: managed, source: 'managed' } })
    assert.equal((await login(stG.listener.port, managed)).status, 303)
    assert.equal((await login(stG.listener.port, goodInline)).status, 401, '托管值生效时 legacy 不再被接受')
    assert.equal(hostG.raw().jdxb.accessSecret, goodInline, 'legacy 字段保留以便以后清除托管值回落')
    assert.equal(hostG.editor.state.calls, 0)
  } finally { await srvG.close() }
  await stopG()
})
