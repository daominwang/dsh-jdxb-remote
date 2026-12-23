import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createKeyHost, startMockDsh, isolateJdxbEnv, serve, newSecret, sleep, waitFor } from './helpers.js'
import { httpRequest, login } from '../ingress/helpers.js'
import {
  ingressEnvOverrides, ingressSettingsUpdate, ingressSettingsView, materializeJdxbConfig,
  parsePublicOrigin, validateManualIngressTransition, validatePersistedIngressPair, withPublicUrlPort, JdxbIngressSettingsError,
} from '../../src/ingress/jdxb/ingress-settings.js'
import { createVolatile } from './helpers.js'
import * as plugin from '../../index.js'

const OWNER = { cookie: 'dsh-auth-x=1' }
const withTimeout = (promise, ms = 4000) => Promise.race([promise, sleep(ms).then(() => { throw new Error('timeout waiting for ready') })])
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

test('入口设置辅助：volatile/普通值统一物化，volatile 路径识别与默认端口规范化', () => {
  const port = createVolatile(18443)
  const url = createVolatile('http://100.64.1.2:18443')
  const plain = materializeJdxbConfig({ ingressPort: port.ref, publicUrl: url.ref, network: 'jdxb-mesh', sessionTtlSec: 300 })
  assert.deepEqual(plain, { ingressPort: 18443, publicUrl: 'http://100.64.1.2:18443', network: 'jdxb-mesh', sessionTtlSec: 300 })
  assert.deepEqual(ingressSettingsUpdate([['jdxb', 'ingressPort']]), { ingressPort: true, publicUrl: false })
  assert.deepEqual(ingressSettingsUpdate(['jdxb.publicUrl']), { ingressPort: false, publicUrl: true })
  assert.deepEqual(ingressSettingsUpdate([['jdxb', 'sessionTtlSec'], ['other', 'x']]), { ingressPort: false, publicUrl: false })
  assert.deepEqual(ingressSettingsUpdate(undefined), { ingressPort: true, publicUrl: true })
  assert.deepEqual(parsePublicOrigin('https://dsh.example.test'), { scheme: 'https', host: 'dsh.example.test', port: 443 })
  assert.deepEqual(parsePublicOrigin('http://100.64.1.2:18443'), { scheme: 'http', host: '100.64.1.2', port: 18443 })
  assert.equal(withPublicUrlPort('http://100.64.1.2:18443', 18444), 'http://100.64.1.2:18444')
  assert.equal(withPublicUrlPort('https://dsh.example.test', 18444), 'https://dsh.example.test:18444')
  assert.equal(withPublicUrlPort('https://dsh.example.test:18444', 443), 'https://dsh.example.test')
  assert.equal(withPublicUrlPort('http://100.64.1.2:18443', 80), 'http://100.64.1.2')
})

test('手动端口校验：1..65535 且 publicUrl 同协议同主机同端口；非法值固定错误不回显', () => {
  const previous = { network: 'jdxb-mesh', ingressPort: 18443, publicUrl: 'http://100.64.1.2:18443' }
  const ok = validateManualIngressTransition({ previous, next: { ...previous, ingressPort: 18444, publicUrl: 'http://100.64.1.2:18444' } })
  assert.deepEqual(ok, { ingressPort: 18444, publicUrl: 'http://100.64.1.2:18444' })
  assert.equal(Object.isFrozen(ok), true)
  for (const port of [0, -1, 65536, 1.5, '18444', null, undefined]) {
    assert.throws(() => validateManualIngressTransition({ previous, next: { ...previous, ingressPort: port, publicUrl: 'http://100.64.1.2:18444' } }), (err) => err instanceof JdxbIngressSettingsError && err.code === 'JDXB_INGRESS_SETTINGS_INVALID' && err.field === 'ingressPort' && !String(err.message).includes(String(port)))
  }
  for (const badUrl of ['http://100.64.1.2:18443', 'http://100.64.1.3:18444', 'https://100.64.1.2:18444', 'http://100.64.1.2:18444/path', 'not-a-url', undefined]) {
    assert.throws(() => validateManualIngressTransition({ previous, next: { ...previous, ingressPort: 18444, publicUrl: badUrl } }), (err) => err instanceof JdxbIngressSettingsError && err.field === 'publicUrl')
  }
  // 默认端口：仅当有效端口一致时才允许省略端口写法。
  const httpsPrev = { network: 'loopback', ingressPort: 443, publicUrl: 'https://dsh.example.test' }
  assert.deepEqual(validateManualIngressTransition({ previous: httpsPrev, next: { ...httpsPrev, ingressPort: 443, publicUrl: 'https://dsh.example.test:443' } }), { ingressPort: 443, publicUrl: 'https://dsh.example.test' })
  assert.throws(() => validateManualIngressTransition({ previous: { ...httpsPrev, ingressPort: 8443, publicUrl: 'https://dsh.example.test:8443' }, next: { ...httpsPrev, ingressPort: 8444, publicUrl: 'https://dsh.example.test' } }), /same port/)
})

test('可编辑视图：只暴露安全配置；非空 JDXB_INGRESS_PORT/JDXB_PUBLIC_URL 覆盖或已停止时只读并给出原因', () => {
  const jdxb = { ingressPort: createVolatile(18443).ref, publicUrl: createVolatile('http://100.64.1.2:18443').ref, accessSecret: newSecret() }
  const editable = ingressSettingsView({ jdxb, env: {} })
  assert.equal(editable.editable, true)
  assert.deepEqual(editable.reasons, [])
  assert.deepEqual(editable.envOverrides, { ingressPort: false, publicUrl: false })
  assert.deepEqual(editable.configured, { ingressPort: 18443, publicUrl: 'http://100.64.1.2:18443' })
  assert.equal(JSON.stringify(editable).includes(jdxb.accessSecret), false)
  const portOnly = ingressSettingsView({ jdxb, env: { JDXB_INGRESS_PORT: '19000', JDXB_PUBLIC_URL: '' } })
  assert.equal(portOnly.editable, false)
  assert.deepEqual(portOnly.reasons, ['ENV_JDXB_INGRESS_PORT'])
  assert.deepEqual(portOnly.envOverrides, { ingressPort: true, publicUrl: false })
  const both = ingressSettingsView({ jdxb, env: { JDXB_INGRESS_PORT: '19000', JDXB_PUBLIC_URL: 'http://100.64.1.2:19000' } })
  assert.deepEqual(both.reasons, ['ENV_JDXB_INGRESS_PORT', 'ENV_JDXB_PUBLIC_URL'])
  const stopped = ingressSettingsView({ jdxb, env: {}, stopped: true })
  assert.equal(stopped.editable, false)
  assert.deepEqual(stopped.reasons, ['PLUGIN_STOPPED'])
  assert.deepEqual(ingressEnvOverrides({ JDXB_INGRESS_PORT: '', JDXB_PUBLIC_URL: '' }), { ingressPort: false, publicUrl: false })
})

test('实时改端口（mesh）：原子更新 ingressPort/publicUrl 后重建 listener；旧端口关闭、新端口与 Origin 生效；密钥仍可原地轮换', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort('0.0.0.0')
  const newPort = await freePort('0.0.0.0')
  const A = newSecret()
  const B = newSecret()
  const oldOrigin = 'http://100.64.1.2:' + oldPort
  const newOrigin = 'http://100.64.1.2:' + newPort
  const raw = { mode: 'jdxb', unknownTop: 'keep', jdxb: { network: 'jdxb-mesh', ingressHost: '0.0.0.0', ingressPort: oldPort, publicUrl: oldOrigin, managedAccessSecret: A, sessionTtlSec: 300, unknownNested: 'keep' } }
  const host = createKeyHost({ raw, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  const status1 = await withTimeout(stop.ready)
  assert.equal(status1.state, 'listening')
  assert.equal(status1.listener.port, oldPort)
  assert.equal(status1.public_url, oldOrigin)
  const runtime1 = stop.runtime
  const srv = await serve(host.routes[0].handler)
  t.after(() => srv.close())
  let st = await apiStatus(srv)
  assert.equal(st.listener.port, oldPort)
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: oldPort, publicUrl: oldOrigin })
  assert.equal(st.ingress_settings.editable, true)
  const first = await login(oldPort, A)
  assert.equal(first.status, 303)
  const token = first.setCookies[0].split(';')[0].split('=')[1]
  assert.equal((await echo(oldPort, token, oldOrigin)).status, 200)
  // 真实 DSH settings.mutate 会把两个 volatile 引用一起更新，并只发一次 loader/volatile-update。
  host.setIngress({ port: newPort, publicUrl: newOrigin })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  const status2 = stop.status()
  assert.notEqual(stop.runtime, runtime1, '必须重建 runtime/listener')
  assert.equal(status2.public_url, newOrigin)
  assert.equal(status2.listener.host, '0.0.0.0')
  assert.equal(status2.listener.port, newPort)
  assert.equal(stop.address().port, newPort)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  assert.equal((await login(newPort, A)).status, 303)
  const fresh = await login(newPort, A)
  const tokenNew = fresh.setCookies[0].split(';')[0].split('=')[1]
  assert.equal((await echo(newPort, tokenNew, newOrigin)).status, 200)
  assert.equal((await echo(newPort, tokenNew, oldOrigin)).status, 403, '旧 Origin 对应旧端口必须被拒绝')
  st = await apiStatus(srv)
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: newPort, publicUrl: newOrigin })
  assert.equal(st.public_url, newOrigin)
  assert.equal(st.listener.port, newPort)
  // 端口重建后进行密钥轮换仍为原地更新，不再次重建 runtime。
  const runtime2 = stop.runtime
  host.setManaged(B)
  assert.equal(stop.status().state, 'listening')
  assert.equal(stop.runtime, runtime2)
  assert.equal((await login(newPort, A)).status, 401)
  assert.equal((await login(newPort, B)).status, 303)
  assert.equal(host.raw().jdxb.ingressPort, newPort)
  assert.equal(host.raw().jdxb.publicUrl, newOrigin)
  assert.equal(host.raw().jdxb.unknownNested, 'keep')
  assert.equal(host.editor.state.calls, 0, '端口切换只通过 configForms/settings.mutate，不触发自动生成 editor')
  for (const text of [JSON.stringify(stop.status()), JSON.stringify(stop.snapshot()), JSON.stringify(st), host.log.text()]) {
    for (const secret of [A, B]) assert.equal(text.includes(secret), false)
  }
})

test('新端口被占用：停用旧 listener 后 fail-closed（EADDRINUSE、无 listener、不换随机端口）；释放后可改回并恢复', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const raw = { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }
  const host = createKeyHost({ raw, origin: dsh.origin })
  let stop = null
  let blocker = null
  t.after(async () => { if (blocker) { try { await blocker.close() } catch {} } if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  blocker = await occupy(newPort)
  const srv = await serve(host.routes[0].handler)
  t.after(() => srv.close())
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'error', 5000, 20), true)
  const bad = stop.status()
  assert.equal(bad.listener, null)
  assert.equal(bad.public_url, newUrl)
  assert.equal(bad.last_error.code, 'EADDRINUSE')
  assert.equal(stop.address(), null)
  assert.equal(stop.snapshot().state, 'error')
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  const st = await apiStatus(srv)
  assert.equal(st.state, 'error')
  assert.equal(st.listener, null)
  assert.equal(st.public_url, newUrl)
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: newPort, publicUrl: newUrl })
  assert.equal(st.last_error.code, 'EADDRINUSE')
  // 密钥只读端点不因端口错误消失，但不会回显到状态/日志
  const key = await srv.call('GET', '/jdxb-remote/api/access-key', { headers: OWNER })
  assert.equal(key.status, 200)
  assert.equal(key.json.data.key, A)
  // 释放冲突端口后再次保存同值即可恢复监听，不需要重启插件。
  await blocker.close()
  blocker = null
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.equal((await login(newPort, A)).status, 303)
  const recovered = await apiStatus(srv)
  assert.equal(recovered.state, 'listening')
  assert.equal(recovered.listener.port, newPort)
  for (const text of [host.log.text(), JSON.stringify(bad), JSON.stringify(st)]) assert.equal(text.includes(A), false)
})

test('端口与 publicUrl 不同步或手动端口非法：拒绝切换并停用旧 listener，不静默随机；随后同步保存可恢复', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const raw = { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }
  const host = createKeyHost({ raw, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  const runtime1 = stop.runtime
  // 只改 ingressPort，publicUrl 仍是旧端口：Origin/入口不一致，必须拒绝并停用旧 listener。
  host.setIngress({ port: newPort, publicUrl: oldUrl })
  assert.equal(await waitFor(() => stop.status().state === 'unavailable', 3000, 20), true)
  const bad = stop.status()
  assert.equal(bad.listener, null)
  assert.equal(bad.last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.notEqual(stop.runtime, runtime1)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  assert.equal(host.editor.state.calls, 0)
  // 手动保存 0（随机临时端口）同样拒绝，绝不改监听随机端口。
  host.setIngress({ port: 0, publicUrl: 'http://127.0.0.1:0' })
  await sleep(80)
  assert.equal(stop.status().state, 'unavailable')
  assert.equal(stop.status().last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.equal(stop.runtime, null)
  // 同步正确保存后恢复，新端口生效。
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.equal(stop.status().public_url, newUrl)
  assert.equal((await login(newPort, A)).status, 303)
  for (const text of [host.log.text(), JSON.stringify(stop.status()), JSON.stringify(stop.snapshot())]) assert.equal(text.includes(A), false)
})

test('非空 JDXB_INGRESS_PORT 或 JDXB_PUBLIC_URL 覆盖：页面视图只读并显示原因；运行时忽略配置改动继续使用环境变量端口', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const envPort = await freePort()
  const rawPort = await freePort()
  const rawPort2 = await freePort()
  const A = newSecret()
  const envUrl = 'http://127.0.0.1:' + envPort
  const rawUrl = 'http://127.0.0.1:' + rawPort
  process.env.JDXB_INGRESS_PORT = String(envPort)
  process.env.JDXB_PUBLIC_URL = envUrl
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: rawPort, publicUrl: rawUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  const st1 = await withTimeout(stop.ready)
  assert.equal(st1.state, 'listening')
  assert.equal(st1.listener.port, envPort)
  assert.equal(st1.public_url, envUrl)
  const runtime1 = stop.runtime
  const srv = await serve(host.routes[0].handler)
  t.after(() => srv.close())
  const api = await apiStatus(srv)
  assert.equal(api.listener.port, envPort)
  assert.equal(api.public_url, envUrl)
  assert.equal(api.ingress_settings.editable, false)
  assert.deepEqual(api.ingress_settings.reasons, ['ENV_JDXB_INGRESS_PORT', 'ENV_JDXB_PUBLIC_URL'])
  assert.deepEqual(api.ingress_settings.envOverrides, { ingressPort: true, publicUrl: true })
  assert.deepEqual(api.ingress_settings.configured, { ingressPort: rawPort, publicUrl: rawUrl })
  // 即使有别的入口改写 volatile 配置，环境变量仍胜出，不重建、不切换到 rawPort2。
  host.setIngress({ port: rawPort2, publicUrl: 'http://127.0.0.1:' + rawPort2 })
  await sleep(120)
  assert.equal(stop.runtime, runtime1)
  assert.equal(stop.status().state, 'listening')
  assert.equal(stop.status().listener.port, envPort)
  assert.equal((await login(envPort, A)).status, 303)
  await assert.rejects(() => httpRequest(rawPort2, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
})

test('手动校验（F2/F4）：旧 publicUrl 先按生效 network 规范化再取 scheme/host 锚；尾斜杠/大小写/默认端口兼容；无锚可修复；JDXB_NETWORK 优先', () => {
  const canonical = validateManualIngressTransition({
    previous: { publicUrl: 'HTTPS://Public.Example.Test:443/', ingressPort: 443 },
    next: { publicUrl: 'HTTPS://Public.Example.Test:8443/', ingressPort: 8443, network: 'loopback' },
    env: {},
  })
  assert.deepEqual(canonical, { ingressPort: 8443, publicUrl: 'https://public.example.test:8443' })
  assert.equal(Object.isFrozen(canonical), true)
  const sameHostNonDefault = validateManualIngressTransition({
    previous: { publicUrl: 'HTTP://127.0.0.1:18443/', ingressPort: 18443 },
    next: { publicUrl: 'HTTP://127.0.0.1:443/', ingressPort: 443 },
    env: {},
  })
  assert.deepEqual(sameHostNonDefault, { ingressPort: 443, publicUrl: 'http://127.0.0.1:443' })
  const httpDefault = validateManualIngressTransition({
    previous: { publicUrl: 'HTTP://127.0.0.1:18443/', ingressPort: 18443 },
    next: { publicUrl: 'HTTP://127.0.0.1:80/', ingressPort: 80 },
    env: {},
  })
  assert.deepEqual(httpDefault, { ingressPort: 80, publicUrl: 'http://127.0.0.1' })
  // 无有效旧锚（缺失/损坏/端口 0）：允许本机用户用任意合法同步 origin + 端口首次修复。
  for (const previous of [undefined, {}, { publicUrl: 'http://127.0.0.1:0' }, { publicUrl: 'not-a-url' }]) {
    assert.deepEqual(validateManualIngressTransition({
      previous,
      next: { publicUrl: 'HTTPS://Recovered.Example.Test:18445/', ingressPort: 18445 },
      env: {},
    }), { ingressPort: 18445, publicUrl: 'https://recovered.example.test:18445' })
  }
  // 有有效锚后仍严格拒绝改 scheme/host（即使新端口同步、URL 合法）。
  assert.throws(() => validateManualIngressTransition({
    previous: { publicUrl: 'https://public.example.test:8443' },
    next: { publicUrl: 'https://other.example.test:8444', ingressPort: 8444 },
    env: {},
  }), (err) => err instanceof JdxbIngressSettingsError && err.code === 'JDXB_INGRESS_SETTINGS_INVALID' && err.field === 'publicUrl' && !err.message.includes('other.example.test'))
  assert.throws(() => validateManualIngressTransition({
    previous: { publicUrl: 'https://127.0.0.1:8443' },
    next: { publicUrl: 'http://127.0.0.1:8444', ingressPort: 8444 },
    env: {},
  }), (err) => err.code === 'JDXB_INGRESS_SETTINGS_INVALID' && err.field === 'publicUrl')
  // 生效 network：非空 JDXB_NETWORK 覆盖配置 network；仅设 env 时 http mesh IPv4 也被接受。
  const meshPair = { publicUrl: 'http://100.64.1.2:18444', ingressPort: 18444, network: 'loopback' }
  assert.deepEqual(validateManualIngressTransition({
    previous: { publicUrl: 'HTTP://100.64.1.2:18443/', ingressPort: 18443 },
    next: meshPair,
    env: { JDXB_NETWORK: 'jdxb-mesh' },
  }), { ingressPort: 18444, publicUrl: 'http://100.64.1.2:18444' })
  assert.throws(() => validateManualIngressTransition({ previous: { publicUrl: 'http://100.64.1.2:18443' }, next: meshPair, env: {} }), (err) => err.code === 'JDXB_INGRESS_SETTINGS_INVALID' && err.field === 'publicUrl')
  assert.throws(() => validateManualIngressTransition({
    previous: { publicUrl: 'https://public.example.test:8443' },
    next: { publicUrl: 'http://100.64.1.2:18444', ingressPort: 18444, network: 'jdxb-mesh' },
    env: { JDXB_NETWORK: 'loopback' },
  }), (err) => err.code === 'JDXB_INGRESS_SETTINGS_INVALID' && err.field === 'publicUrl')
  // 空串 env 不算覆盖，回落到配置 network。
  assert.deepEqual(validateManualIngressTransition({
    previous: { publicUrl: 'http://100.64.1.2:18443' },
    next: { publicUrl: 'http://100.64.1.2:18444', ingressPort: 18444, network: 'jdxb-mesh' },
    env: { JDXB_NETWORK: '' },
  }), { ingressPort: 18444, publicUrl: 'http://100.64.1.2:18444' })
})

test('持久化同步校验（F3）：显式非默认端口错配拒绝；旧 https 默认端口反向代理与 0/缺省兼容；env 覆盖跳过', () => {
  const synced = validatePersistedIngressPair({ jdxb: { ingressPort: 18443, publicUrl: 'HTTP://127.0.0.1:18443/' }, env: {} })
  assert.deepEqual(synced, { ingressPort: 18443, publicUrl: 'http://127.0.0.1:18443', network: 'loopback', legacyDefaultPort: false })
  assert.equal(Object.isFrozen(synced), true)
  for (const jdxb of [
    { publicUrl: 'https://dsh.example.test' },
    { ingressPort: 0, publicUrl: 'https://dsh.example.test' },
    { ingressPort: 18443, publicUrl: 'not-a-url' },
    { ingressPort: 70000, publicUrl: 'https://dsh.example.test' },
  ]) assert.equal(validatePersistedIngressPair({ jdxb, env: {} }), null)
  for (const jdxb of [{ ingressPort: 0, publicUrl: 'http://127.0.0.1:0' }, { ingressPort: 18443, publicUrl: 'http://127.0.0.1:0' }]) {
    assert.throws(() => validatePersistedIngressPair({ jdxb, env: {} }), (err) => err instanceof JdxbIngressSettingsError && err.code === 'JDXB_INGRESS_SETTINGS_INVALID' && err.field === 'publicUrl')
  }
  const legacy = validatePersistedIngressPair({ jdxb: { ingressPort: 18443, publicUrl: 'HTTPS://Public.Example.Test:443/' }, env: {} })
  assert.deepEqual(legacy, { ingressPort: 18443, publicUrl: 'https://public.example.test', network: 'loopback', legacyDefaultPort: true })
  assert.throws(() => validatePersistedIngressPair({ jdxb: { ingressPort: 18444, publicUrl: 'http://127.0.0.1:18443' }, env: {} }), (err) => err instanceof JdxbIngressSettingsError && err.code === 'JDXB_INGRESS_SETTINGS_INVALID' && err.field === 'publicUrl' && !err.message.includes('18443') && !err.message.includes('18444'))
  for (const env of [{ JDXB_INGRESS_PORT: '19999' }, { JDXB_PUBLIC_URL: 'http://127.0.0.1:19999' }, { JDXB_INGRESS_PORT: '19999', JDXB_PUBLIC_URL: 'http://127.0.0.1:19999' }]) {
    assert.equal(validatePersistedIngressPair({ jdxb: { ingressPort: 18444, publicUrl: 'http://127.0.0.1:18443' }, env }), null)
  }
  assert.throws(() => validatePersistedIngressPair({ jdxb: { ingressPort: 18444, publicUrl: 'http://127.0.0.1:18443' }, env: { JDXB_INGRESS_PORT: '', JDXB_PUBLIC_URL: '' } }), JdxbIngressSettingsError)
  assert.deepEqual(validatePersistedIngressPair({ jdxb: { ingressPort: 18443, publicUrl: 'http://100.64.1.2:18443', network: 'loopback' }, env: { JDXB_NETWORK: 'jdxb-mesh' } }), { ingressPort: 18443, publicUrl: 'http://100.64.1.2:18443', network: 'jdxb-mesh', legacyDefaultPort: false })
  assert.throws(() => validatePersistedIngressPair({ jdxb: { ingressPort: 18444, publicUrl: 'http://100.64.1.2:18443', network: 'loopback' }, env: { JDXB_NETWORK: 'jdxb-mesh' } }), JdxbIngressSettingsError)
})

test('F2 回归：旧 publicUrl 带大写 scheme/尾斜杠且同端口可启动；首次保存同步新端口重建 listener，旧端口拒绝、新 Origin 登录生效', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldRaw = 'HTTP://127.0.0.1:' + oldPort + '/'
  const oldCanonical = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldRaw, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  const st1 = await withTimeout(stop.ready)
  assert.equal(st1.state, 'listening')
  assert.equal(st1.public_url, oldCanonical)
  assert.equal(st1.listener.port, oldPort)
  const runtime1 = stop.runtime
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.notEqual(stop.runtime, runtime1, '首次正常保存必须重建 runtime/listener')
  assert.equal(stop.status().public_url, newUrl)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  assert.equal((await login(newPort, A)).status, 303)
  for (const text of [host.log.text(), JSON.stringify(stop.status()), JSON.stringify(stop.snapshot())]) assert.equal(text.includes(A), false)
})

test('F3 回归：不同步保存已持久化但首进程停旧 listener unavailable；重启同一持久化配置仍 fail-closed 不监听，保存同步值可原地修复', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const host1 = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop1 = null
  let stop2 = null
  t.after(async () => { for (const s of [stop2, stop1]) { if (s) { try { await s() } catch {} } } await dsh.close(); restoreEnv() })
  stop1 = plugin.apply(host1.ctx, host1.resolved)
  assert.equal((await withTimeout(stop1.ready)).state, 'listening')
  host1.setIngress({ port: newPort, publicUrl: oldUrl })
  assert.equal(await waitFor(() => stop1.status().state === 'unavailable', 3000, 20), true)
  assert.equal(stop1.status().last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.equal(stop1.runtime, null)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  const persisted = host1.raw()
  assert.equal(persisted.jdxb.ingressPort, newPort, '底层已持久化不同步目标')
  assert.equal(persisted.jdxb.publicUrl, oldUrl)
  await stop1()
  stop1 = null
  // 模拟重启/重载：同一持久化错配配置必须继续 fail-closed，绝不能 listening 新端口却公开旧 origin。
  const host2 = createKeyHost({ raw: persisted, origin: dsh.origin })
  stop2 = plugin.apply(host2.ctx, host2.resolved)
  const failed = await withTimeout(stop2.ready)
  assert.equal(failed.state, 'unavailable')
  assert.equal(failed.last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.equal(failed.listener, null)
  assert.equal(failed.public_url, null)
  assert.equal(stop2.runtime, null)
  await sleep(60)
  assert.equal(stop2.status().state, 'unavailable')
  assert.equal(stop2.status().listener, null)
  assert.equal(stop2.runtime, null)
  await assert.rejects(() => httpRequest(newPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  const srv = await serve(host2.routes[0].handler)
  t.after(() => srv.close())
  let st = await apiStatus(srv)
  assert.equal(st.state, 'unavailable')
  assert.equal(st.listener, null)
  assert.equal(st.public_url, null)
  assert.equal(st.last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: newPort, publicUrl: oldUrl })
  assert.equal(st.ingress_settings.editable, true)
  assert.equal(host2.routes.length, 1)
  host2.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop2.status().state === 'listening' && stop2.status().listener && stop2.status().listener.port === newPort, 5000, 20), true)
  st = await apiStatus(srv)
  assert.equal(st.state, 'listening')
  assert.equal(st.listener.port, newPort)
  assert.equal(st.public_url, newUrl)
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: newPort, publicUrl: newUrl })
  assert.equal((await login(newPort, A)).status, 303)
  for (const text of [host1.log.text(), host2.log.text(), JSON.stringify(failed), JSON.stringify(st)]) assert.equal(text.includes(A), false)
})

test('F4 回归：初始 publicUrl 端口 0（运行时 URL 解析会放行）仍 fail-closed 并挂载 status/事件；无有效锚可用任意合法同步 origin+端口原地修复并建立新锚', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: 'http://127.0.0.1:0', managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  const failed = await withTimeout(stop.ready)
  assert.equal(failed.state, 'unavailable')
  assert.equal(failed.last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.equal(failed.listener, null)
  assert.equal(failed.public_url, null)
  assert.equal(stop.runtime, null)
  assert.equal(host.routes.length, 1)
  const srv = await serve(host.routes[0].handler)
  t.after(() => srv.close())
  let st = await apiStatus(srv)
  assert.equal(st.state, 'unavailable')
  assert.equal(st.listener, null)
  assert.equal(st.last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: oldPort, publicUrl: 'http://127.0.0.1:0' })
  assert.equal(st.ingress_settings.editable, true)
  const repairedUrl = 'https://repaired.example.test:' + newPort
  host.setIngress({ port: newPort, publicUrl: repairedUrl })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.equal(stop.status().public_url, repairedUrl)
  assert.equal((await login(newPort, A)).status, 303)
  st = await apiStatus(srv)
  assert.equal(st.state, 'listening')
  assert.equal(st.listener.port, newPort)
  assert.equal(st.public_url, repairedUrl)
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: newPort, publicUrl: repairedUrl })
  // 修复成功后新 origin 成为有效锚：再改 host 即使端口同步也必须 fail-closed 停 listener。
  const otherUrl = 'https://other.example.test:' + newPort
  host.setIngress({ port: newPort, publicUrl: otherUrl })
  assert.equal(await waitFor(() => stop.status().state === 'unavailable', 3000, 20), true)
  assert.equal(stop.status().last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.equal(stop.status().listener, null)
  assert.equal(stop.status().public_url, null)
  assert.equal(stop.runtime, null)
  await assert.rejects(() => httpRequest(newPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  for (const text of [host.log.text(), JSON.stringify(failed), JSON.stringify(st), JSON.stringify(stop.status())]) assert.equal(text.includes(A), false)
})

test('F4 network 一致性：仅设置 JDXB_NETWORK=jdxb-mesh 时首启与实时改端口都按生效 network 规范化并重建（mesh 绑定 0.0.0.0）', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  process.env.JDXB_NETWORK = 'jdxb-mesh'
  const dsh = await startMockDsh()
  const oldPort = await freePort('0.0.0.0')
  const newPort = await freePort('0.0.0.0')
  const A = newSecret()
  const oldUrl = 'http://100.64.1.2:' + oldPort
  const newUrl = 'http://100.64.1.2:' + newPort
  // 配置自身 network 仍是 loopback；生效 network 来自非空 JDXB_NETWORK。
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { network: 'loopback', ingressHost: '0.0.0.0', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  const st1 = await withTimeout(stop.ready)
  assert.equal(st1.state, 'listening')
  assert.equal(st1.listener.host, '0.0.0.0')
  assert.equal(st1.listener.port, oldPort)
  assert.equal(st1.public_url, oldUrl)
  const srv = await serve(host.routes[0].handler)
  t.after(() => srv.close())
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.equal(stop.status().listener.host, '0.0.0.0')
  assert.equal(stop.status().public_url, newUrl)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  assert.equal((await login(newPort, A)).status, 303)
  const st = await apiStatus(srv)
  assert.equal(st.state, 'listening')
  assert.equal(st.listener.port, newPort)
  assert.equal(st.public_url, newUrl)
  assert.deepEqual(st.ingress_settings.configured, { ingressPort: newPort, publicUrl: newUrl })
  assert.equal(st.ingress_settings.editable, true)
  for (const text of [host.log.text(), JSON.stringify(st), JSON.stringify(stop.snapshot())]) assert.equal(text.includes(A), false)
})

test('volatile 事件边界：无关路径不重建/不停旧 listener；点串/非数组入口路径按契约触发；卸载后 pending 不复活 listener', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const thirdPort = await freePort()
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const thirdUrl = 'http://127.0.0.1:' + thirdPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A, sessionTtlSec: 300 } }, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  const runtime1 = stop.runtime
  // 即使 refs 已被改成错配值，只要事件路径与入口端口/publicUrl 无关就不得触发校验或重建。
  host.setIngress({ port: newPort, publicUrl: oldUrl, notify: false })
  host.emit([['jdxb', 'sessionTtlSec'], ['other', 'x'], 'jdxb.unknown'])
  await sleep(80)
  assert.equal(stop.runtime, runtime1, '无关 volatile 路径不得重建 runtime')
  assert.equal(stop.status().state, 'listening')
  assert.equal(stop.status().listener.port, oldPort)
  assert.equal(host.editor.state.calls, 0)
  // 点串形式的入口路径必须识别并触发校验；当前错配 → 停旧 listener、fail-closed。
  host.emit(['jdxb.ingressPort'])
  assert.equal(await waitFor(() => stop.status().state === 'unavailable', 3000, 20), true)
  assert.equal(stop.status().last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.equal(stop.status().listener, null)
  assert.equal(stop.runtime, null)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  // 同步保存恢复后，非数组路径保守视为两个入口字段都可能变化：同一合法 pair 也会重建并保持监听。
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  const runtime2 = stop.runtime
  host.emit(undefined)
  assert.equal(await waitFor(() => stop.runtime !== runtime2 && stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.equal(stop.status().public_url, newUrl)
  // 重配进行中立即卸载：清除 pending，迟到异步结果不得创建新 runtime/listener。
  host.setIngress({ port: thirdPort, publicUrl: thirdUrl })
  const stopped = await stop()
  assert.equal(stopped.listener, null)
  await sleep(140)
  const after = stop.status()
  assert.notEqual(after.state, 'listening')
  assert.equal(after.listener, null)
  assert.equal(stop.runtime, null)
  await assert.rejects(() => httpRequest(thirdPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  for (const text of [host.log.text(), JSON.stringify(stopped), JSON.stringify(after)]) assert.equal(text.includes(A), false)
})

test('串行单飞重配：连续多次入口更新只收敛到最后目标，旧中间端口不监听，最终 listener/登录正常', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const ports = [await freePort(), await freePort(), await freePort(), await freePort()]
  const A = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  for (const port of ports) host.setIngress({ port, publicUrl: 'http://127.0.0.1:' + port })
  const lastPort = ports[ports.length - 1]
  const lastUrl = 'http://127.0.0.1:' + lastPort
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === lastPort, 6000, 20), true)
  await sleep(100)
  assert.equal(stop.status().state, 'listening')
  assert.equal(stop.status().listener.port, lastPort)
  assert.equal(stop.status().public_url, lastUrl)
  for (const port of [oldPort, ...ports.slice(0, -1)]) {
    await assert.rejects(() => httpRequest(port, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  }
  assert.equal((await login(lastPort, A)).status, 303)
  const st = await apiStatus(await serve(host.routes[0].handler).then(async (srv) => { t.after(() => srv.close()); return srv }))
  assert.equal(st.state, 'listening')
  assert.equal(st.listener.port, lastPort)
  assert.equal(st.public_url, lastUrl)
  for (const text of [host.log.text(), JSON.stringify(st), JSON.stringify(stop.snapshot())]) assert.equal(text.includes(A), false)
})

test('只读视图边界：仅单边环境变量也整体只读，原因固定顺序；空串/null 不覆盖；非法 configured 值安全为 null 且不含秘密', () => {
  const secret = newSecret()
  const jdxb = { ingressPort: createVolatile(18443).ref, publicUrl: createVolatile('https://dsh.example.test:18443').ref, managedAccessSecret: secret }
  const onlyUrl = ingressSettingsView({ jdxb, env: { JDXB_PUBLIC_URL: 'https://env.example.test', JDXB_INGRESS_PORT: '' } })
  assert.equal(onlyUrl.editable, false)
  assert.deepEqual(onlyUrl.reasons, ['ENV_JDXB_PUBLIC_URL'])
  assert.deepEqual(onlyUrl.envOverrides, { ingressPort: false, publicUrl: true })
  const onlyPort = ingressSettingsView({ jdxb, env: { JDXB_INGRESS_PORT: '0', JDXB_PUBLIC_URL: null } })
  assert.equal(onlyPort.editable, false)
  assert.deepEqual(onlyPort.reasons, ['ENV_JDXB_INGRESS_PORT'])
  assert.deepEqual(onlyPort.envOverrides, { ingressPort: true, publicUrl: false })
  const stoppedAll = ingressSettingsView({ jdxb, env: { JDXB_PUBLIC_URL: 'https://env.example.test', JDXB_INGRESS_PORT: '1' }, stopped: true })
  assert.equal(stoppedAll.editable, false)
  assert.deepEqual(stoppedAll.reasons, ['ENV_JDXB_INGRESS_PORT', 'ENV_JDXB_PUBLIC_URL', 'PLUGIN_STOPPED'])
  const broken = ingressSettingsView({ jdxb: { ingressPort: createVolatile(65536).ref, publicUrl: createVolatile(123).ref, managedAccessSecret: secret }, env: {} })
  assert.deepEqual(broken.configured, { ingressPort: null, publicUrl: null })
  assert.equal(broken.editable, true)
  for (const view of [onlyUrl, onlyPort, stoppedAll, broken]) assert.equal(JSON.stringify(view).includes(secret), false)
})

test('启动自动生成与入口重配并发：等待 provisioning 完成再以最新合法 pair 单飞启动；生成被持久化、不双启动、不丢旧字段', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const raw = { mode: 'jdxb', unknownTop: 'keep', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: 'http://127.0.0.1:' + oldPort, unknownNested: 'keep' } }
  const host = createKeyHost({ raw, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal(stop.status().state, 'starting')
  assert.equal(stop.runtime, null)
  const newUrl = 'http://127.0.0.1:' + newPort
  host.setIngress({ port: newPort, publicUrl: newUrl })
  await sleep(50)
  assert.equal(stop.runtime, null, 'provisioning 未完成时入口更新必须等待，不得抢跑 listener')
  assert.equal(stop.status().state, 'starting')
  host.fireReady()
  const st = await withTimeout(stop.ready, 6000)
  assert.equal(st.state, 'listening')
  assert.equal(st.listener.port, newPort)
  assert.equal(st.public_url, newUrl)
  const generated = host.raw().jdxb.managedAccessSecret
  assert.match(generated, /^[0-9a-f]{64}$/)
  assert.equal(host.raw().jdxb.unknownNested, 'keep')
  assert.equal(host.raw().unknownTop, 'keep')
  assert.equal(host.editor.state.calls, 1)
  const runtimeAfter = stop.runtime
  await sleep(140)
  assert.equal(stop.runtime, runtimeAfter, '并发入口更新不得造成双 runtime/重复启动')
  assert.equal(stop.status().state, 'listening')
  assert.equal(stop.status().listener.port, newPort)
  assert.equal(host.editor.state.calls, 1)
  assert.equal((await login(newPort, generated)).status, 303)
  const srv = await serve(host.routes[0].handler)
  try {
    const key = await srv.call('GET', '/jdxb-remote/api/access-key', { headers: OWNER })
    assert.equal(key.status, 200)
    assert.equal(key.json.data.key, generated)
    assert.equal(key.json.data.source, 'managed')
    const statusRes = await apiStatus(srv)
    assert.equal(statusRes.state, 'listening')
    assert.equal(statusRes.listener.port, newPort)
    assert.equal(statusRes.public_url, newUrl)
    assert.deepEqual(statusRes.ingress_settings.configured, { ingressPort: newPort, publicUrl: newUrl })
  } finally { await srv.close() }
  for (const text of [host.log.text(), JSON.stringify(st), JSON.stringify(stop.snapshot()), host.raw().jdxb.unknownNested]) assert.equal(text.includes(generated), false)
})

test('同一 volatile 事件同时含密钥与非法入口：两者都处理，停旧 listener、新密钥可经只读端点读取，随后同步保存恢复并旧密钥失效', async (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dsh = await startMockDsh()
  const oldPort = await freePort()
  const newPort = await freePort()
  const A = newSecret()
  const B = newSecret()
  const oldUrl = 'http://127.0.0.1:' + oldPort
  const newUrl = 'http://127.0.0.1:' + newPort
  const host = createKeyHost({ raw: { mode: 'jdxb', jdxb: { ingressHost: '127.0.0.1', ingressPort: oldPort, publicUrl: oldUrl, managedAccessSecret: A } }, origin: dsh.origin })
  let stop = null
  t.after(async () => { if (stop) { try { await stop() } catch {} } await dsh.close(); restoreEnv() })
  stop = plugin.apply(host.ctx, host.resolved)
  assert.equal((await withTimeout(stop.ready)).state, 'listening')
  host.setManaged(B, { notify: false })
  host.setIngress({ port: newPort, publicUrl: oldUrl, notify: false })
  host.emit([['jdxb', 'managedAccessSecret'], ['jdxb', 'ingressPort'], ['jdxb', 'publicUrl']])
  assert.equal(await waitFor(() => stop.status().state === 'unavailable', 3000, 20), true)
  const bad = stop.status()
  assert.equal(bad.last_error.code, 'JDXB_INGRESS_SETTINGS_INVALID')
  assert.equal(bad.listener, null)
  assert.equal(stop.runtime, null)
  await assert.rejects(() => httpRequest(oldPort, { path: '/__jdxb/login' }), /ECONNREFUSED|connect/i)
  const srv = await serve(host.routes[0].handler)
  t.after(() => srv.close())
  const key = await srv.call('GET', '/jdxb-remote/api/access-key', { headers: OWNER })
  assert.equal(key.status, 200)
  assert.equal(key.json.data.key, B)
  host.setIngress({ port: newPort, publicUrl: newUrl })
  assert.equal(await waitFor(() => stop.status().state === 'listening' && stop.status().listener && stop.status().listener.port === newPort, 5000, 20), true)
  assert.equal(stop.status().public_url, newUrl)
  assert.equal((await login(newPort, A)).status, 401)
  assert.equal((await login(newPort, B)).status, 303)
  for (const text of [host.log.text(), JSON.stringify(bad), JSON.stringify(stop.status()), JSON.stringify(stop.snapshot())]) {
    assert.equal(text.includes(A), false)
    assert.equal(text.includes(B), false)
  }
})


