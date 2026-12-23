import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagementHandler, ownerRejection, writeRejection } from '../src/ui/routes.js'
import { executeAction, renderResult, connectCode, PARAMETERS, ACTIONS } from '../src/tool.js'
import * as plugin from '../index.js'
import { httpRequest, newSecret, login, parseSetCookie } from './ingress/helpers.js'

class StubAgent {
  constructor() {
    this.calls = []
    this.svc = { name: 'dsh', tier: 'private', status: 'active', host_alias_enabled: true }
    this.api = {
      desktopSetExposure: async (name, o) => {
        this.calls.push(['exposure', name, o])
        return { name, tier: o.tier }
      },
      desktopManagement: async (name) => ({ service: { name }, grants: [], invites: [] }),
      desktopInvite: async (name, o) => {
        this.calls.push(['invite', name, o])
        return { invite_id: 'i', invite_url: 'https://uumit.com/address/invite?t=x' }
      },
      desktopRevokeGrant: async (name, id) => this.calls.push(['revokeGrant', name, id]),
      desktopLookupMember: async () => ({ found: false, is_self: false, person: null }),
    }
    this.st = { state: 'paired', service: { name: 'dsh', tier: 'private', entry_url: 'https://dsh--m.uumit.cn/' }, device: { address: 'https://m.uumit.cn' }, tunnel: { state: 'online' } }
  }
  status() {
    return this.st
  }
  service() {
    return this.svc
  }
  async refreshConfig() {
    this.calls.push(['refresh'])
  }
  async startPairing() {
    this.calls.push(['startPairing'])
    this.st = { state: 'pairing', pairing: { confirm_code: 'AB12', verification_url: 'https://uumit.com/address/connect?code=U' } }
  }
  cancelPairing() {}
  async unpair() {
    this.calls.push(['unpair'])
  }
  async pairWithCode() {
    const e = new Error('配对码是 8 位字母或数字')
    e.code = 'PAIR_CODE_FORMAT'
    throw e
  }
  async goOnline() {}
}

async function serve(handler) {
  const server = http.createServer((req, res) => handler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const call = (method, path, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let text = ''
        res.on('data', (d) => (text += d))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: (() => { try { return JSON.parse(text) } catch { return null } })() }))
      })
      req.on('error', reject)
      req.end(body)
    })
  return { call, close: () => server.close() }
}

const authed = { requestRejection: (r) => (String(r.headers.cookie || '').includes('dsh-auth-x=1') ? undefined : 401) }
const authed03 = {
  admit: (r) => (String(r.headers.cookie || '').includes('dsh-auth-x=1') ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 }),
}
const cookie = { cookie: 'dsh-auth-x=1' }
const write = { ...cookie, 'content-type': 'application/json', 'x-uumit-remote-ui': '1', 'sec-fetch-site': 'same-origin' }

test('管理页保护：远程标记、非回环 Host、无 DSH 凭据都拒绝；写操作要自定义请求头', () => {
  const base = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080', cookie: 'dsh-auth-x=1' } }
  assert.equal(ownerRejection(base, authed), 0)
  assert.equal(ownerRejection({ ...base, headers: { ...base.headers, 'x-uumit-dsh-remote': '1' } }, authed), 403)
  assert.equal(ownerRejection({ ...base, headers: { ...base.headers, host: 'dsh--m.uumit.cn' } }, authed), 403)
  assert.equal(ownerRejection({ ...base, socket: { remoteAddress: '192.168.1.5' } }, authed), 403)
  assert.equal(ownerRejection({ ...base, headers: { host: '127.0.0.1:3080' } }, authed), 401)
  assert.equal(ownerRejection(base, {}), 403)
  assert.equal(writeRejection({ headers: { 'x-uumit-remote-ui': '1', 'content-type': 'application/json' } }), 0)
  assert.equal(writeRejection({ headers: { 'content-type': 'application/json' } }), 403)
  assert.equal(writeRejection({ headers: { 'x-uumit-remote-ui': '1', 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } }), 403)
  assert.equal(writeRejection({ headers: { 'x-uumit-remote-ui': '1', 'content-type': 'text/plain' } }), 415)
})

test('管理页保护（DSH 0.3）：用 connection.admit 校验本机主人', () => {
  const base = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080', cookie: 'dsh-auth-x=1' } }
  assert.equal(ownerRejection(base, authed03), 0)
  assert.equal(ownerRejection({ ...base, headers: { host: '127.0.0.1:3080' } }, authed03), 401)
  const nonOwner = { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }
  assert.equal(ownerRejection(base, nonOwner), 403)
  const rejected = { admit: () => ({ rejection: 403 }) }
  assert.equal(ownerRejection(base, rejected), 403)
  const broken = { admit: () => { throw new Error('boom') } }
  assert.equal(ownerRejection(base, broken), 403)
  assert.equal(ownerRejection(base, { admit: () => null }), 403)
})

test('管理页（DSH 0.3）：connection.admit 下状态接口正常，无凭据返回 401', async () => {
  const agent = new StubAgent()
  const s = await serve(createManagementHandler({ agent, connection: authed03 }))
  try {
    const noAuth = await s.call('GET', '/uumit-remote/api/status')
    assert.equal(noAuth.status, 401)
    const st = await s.call('GET', '/uumit-remote/api/status', { headers: cookie })
    assert.equal(st.status, 200)
    assert.equal(st.json.data.state, 'paired')
    const granted = await s.call('POST', '/uumit-remote/api/exposure', { headers: write, body: '{"tier":"granted"}' })
    assert.equal(granted.status, 200)
  } finally {
    s.close()
  }
})

test('管理页：页面带 CSP，状态与设置谁能用，所有人必须确认', async () => {
  const agent = new StubAgent()
  const s = await serve(createManagementHandler({ agent, connection: authed }))
  try {
    const redirect = await s.call('GET', '/uumit-remote')
    assert.equal(redirect.status, 308)
    const pageNoAuth = await s.call('GET', '/uumit-remote/')
    assert.equal(pageNoAuth.status, 401)
    assert.match(pageNoAuth.text, /请先打开 DeepSeek Harness/)
    const page = await s.call('GET', '/uumit-remote/', { headers: cookie })
    assert.equal(page.status, 200)
    assert.match(page.headers['content-security-policy'], /script-src 'self'/)
    assert.match(page.text, /UUMit 远程访问/)
    const js = await s.call('GET', '/uumit-remote/client.js', { headers: cookie })
    assert.match(js.headers['content-type'], /javascript/)
    assert.match(js.text, /__ModuleLoader__\.load/)
    const shim = await s.call('GET', '/uumit-remote/standalone.js', { headers: cookie })
    assert.equal(shim.status, 200)
    const st = await s.call('GET', '/uumit-remote/api/status', { headers: cookie })
    assert.equal(st.json.data.state, 'paired')
    const noHeader = await s.call('POST', '/uumit-remote/api/exposure', { headers: { ...cookie, 'content-type': 'application/json' }, body: '{"tier":"granted"}' })
    assert.equal(noHeader.status, 403)
    const pub = await s.call('POST', '/uumit-remote/api/exposure', { headers: write, body: '{"tier":"public"}' })
    assert.equal(pub.status, 422)
    assert.equal(pub.json.error.error_code, 'CONFIRMATION_REQUIRED')
    const granted = await s.call('POST', '/uumit-remote/api/exposure', { headers: write, body: '{"tier":"granted"}' })
    assert.equal(granted.status, 200)
    const pub2 = await s.call('POST', '/uumit-remote/api/exposure', { headers: write, body: '{"tier":"public","confirm":true}' })
    assert.equal(pub2.status, 200)
    assert.deepEqual(agent.calls.filter((c) => c[0] === 'exposure').map((c) => [c[2].tier, c[2].confirm]), [['granted', null], ['public', true]])
    assert.ok(agent.calls.some((c) => c[0] === 'refresh'))
    const bad = await s.call('POST', '/uumit-remote/api/exposure', { headers: write, body: '{"tier":"everyone"}' })
    assert.equal(bad.status, 422)
    const remote = await s.call('GET', '/uumit-remote/api/status', { headers: { ...cookie, 'x-uumit-dsh-remote': '1' } })
    assert.equal(remote.status, 403)
  } finally {
    s.close()
  }
})

test('管理页：邀请、撤销授权、配对码格式错误与未知接口', async () => {
  const agent = new StubAgent()
  const s = await serve(createManagementHandler({ agent, connection: authed }))
  try {
    const inv = await s.call('POST', '/uumit-remote/api/invites', { headers: write, body: '{"expires_in_days":7,"max_uses":2}' })
    assert.equal(inv.json.data.invite_url, 'https://uumit.com/address/invite?t=x')
    const badInv = await s.call('POST', '/uumit-remote/api/invites', { headers: write, body: '{"expires_in_days":0,"max_uses":2}' })
    assert.equal(badInv.status, 422)
    const rv = await s.call('POST', '/uumit-remote/api/grants/revoke', { headers: write, body: '{"grant_id":"cccccccc-0000-4000-8000-00000000000c"}' })
    assert.equal(rv.status, 200)
    const code = await s.call('POST', '/uumit-remote/api/pair/code', { headers: write, body: '{"code":"x"}' })
    assert.equal(code.json.error.error_code, 'PAIR_CODE_FORMAT')
    const nf = await s.call('GET', '/uumit-remote/api/nope', { headers: cookie })
    assert.equal(nf.status, 404)
    agent.svc = null
    const noSvc = await s.call('GET', '/uumit-remote/api/management', { headers: cookie })
    assert.equal(noSvc.json.error.error_code, 'SERVICE_NOT_REGISTERED')
  } finally {
    s.close()
  }
})

test('Agent 工具：connect 返回确认码，status 说明谁能用，不提供改范围的动作', async () => {
  const agent = new StubAgent()
  const st = await executeAction(agent, 'http://127.0.0.1:3080', { action: 'status' })
  assert.equal(st.who_can_use, '仅自己')
  assert.equal(st.manage_url, 'http://127.0.0.1:3080/uumit-remote/')
  agent.st = { state: 'unpaired' }
  const c = await executeAction(agent, 'http://127.0.0.1:3080', { action: 'connect' })
  assert.equal(c.confirm_code, 'AB12')
  assert.equal(c.connect_code, 'AB12', 'no user_code: falls back to confirm code')
  assert.match(renderResult(c), /connect_code: AB12/)
  // 与客户端一致：8 位连接码按 4-4 加短横线
  assert.equal(connectCode({ user_code: 'k7qxm2pa', confirm_code: 'AB12' }), 'K7QX-M2PA')
  assert.equal(connectCode({ user_code: 'K7QX-M2PA' }), 'K7QX-M2PA')
  agent.st = { state: 'pairing', pairing: { user_code: '12345678', confirm_code: 'AB12', verification_url: 'https://uumit.com/address/connect?code=12345678' } }
  const p8 = await executeAction(agent, 'http://127.0.0.1:3080', { action: 'connect' })
  assert.equal(p8.connect_code, '1234-5678')
  assert.match(p8.say, /1234-5678/)
  const bad = await executeAction(agent, null, { action: 'set_tier' })
  assert.equal(bad.ok, false)
})

test('插件入口（显式 mode:uumit legacy）：注册旧管理路由、首页注入与工具，释放时清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uumit-plugin-'))
  const routes = []
  const handlers = {}
  let unregistered = 0
  let toolDisposed = 0
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    webServer: {
      getOrigin: () => 'http://127.0.0.1:3999',
      register: (r) => {
        routes.push(r)
        return () => unregistered++
      },
    },
    connection: { authenticatedUrl: (b) => `${b}?token=t`, requestRejection: () => undefined },
    tools: {
      register: (t) => {
        handlers.tool = t
        return () => toolDisposed++
      },
    },
    on: (ev, fn) => {
      handlers[ev] = fn
    },
  }
  // 模拟 cordis：connection.authentication（0.3）不可用则不回调；tools 可用时以子上下文调用回调
  ctx.inject = (deps, cb) => {
    if (deps[0] === 'connection.authentication') return
    assert.deepEqual(deps, ['tools'])
    const sub = { tools: ctx.tools, on: (ev, fn) => (handlers[`tool:${ev}`] = fn) }
    cb(sub)
  }
  try {
    assert.deepEqual(plugin.inject, ['webServer', 'connection'])
    assert.equal(plugin.name, 'uumit-remote')
    const stop = await plugin.apply(ctx, { mode: 'uumit', home: join(dir, 'state'), apiBase: 'http://127.0.0.1:9' })
    assert.deepEqual(routes.map((r) => [r.kind, r.path, r.auth]), [['prefix', '/uumit-remote', 'anonymous']])
    assert.equal(handlers['webserver/index-inject'], undefined, 'no floating entry injected into DSH index')
    assert.equal(handlers.tool.name, 'uumit_remote_access')
    const res = await handlers.tool.execute({ action: 'status' })
    assert.equal(res.state, 'unpaired')
    handlers.dispose()
    handlers['tool:dispose']()
    assert.equal(unregistered, 1)
    assert.equal(toolDisposed, 1)
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('插件入口（显式 mode:uumit legacy，DSH 0.3）：没有旧 connection 方法时注册为匿名路由并由 admit 校验主人', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uumit-plugin-03-'))
  const routes = []
  const events = {}
  const rawConnection = {
    admit: () => {
      throw new Error('cannot get property "connection.authentication" without inject')
    },
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    webServer: {
      getOrigin: () => 'http://127.0.0.1:3999',
      register: (r) => {
        routes.push(r)
        return () => {}
      },
    },
    // 直接调用未注入 connection.authentication 的 connection 会抛错；应使用子上下文里的 connection
    connection: rawConnection,
    emit: (subject, event, baseUrl, entries) => {
      if (event === 'webserver/entry-url') entries.push({ label: 'dsh web', url: `${baseUrl}?token=launch`, open: true })
    },
    inject: (deps, cb) => {
      if (deps[0] === 'connection.authentication') return cb({ connection: authed03, on: () => () => {} })
      assert.deepEqual(deps, ['tools'])
    },
    on: (ev, fn) => {
      ;(events[ev] ??= []).push(fn)
    },
  }
  try {
    const stop = await plugin.apply(ctx, { mode: 'uumit', home: join(dir, 'state'), apiBase: 'http://127.0.0.1:9' })
    assert.equal(routes.length, 1)
    assert.equal(routes[0].auth, 'anonymous')
    const call = (headers) =>
      new Promise((resolve) => {
        const req = {
          url: '/uumit-remote/api/status',
          method: 'GET',
          headers: { host: '127.0.0.1:3999', ...headers },
          socket: { remoteAddress: '127.0.0.1' },
        }
        const res = {
          headersSent: false,
          writeHead(status) {
            this.status = status
          },
          end(body) {
            resolve({ status: this.status, body })
          },
        }
        routes[0].handler(req, res)
      })
    const ok = await call({ cookie: 'dsh-auth-x=1' })
    assert.equal(ok.status, 200)
    assert.equal(JSON.parse(ok.body).data.state, 'unpaired')
    const denied = await call({})
    assert.equal(denied.status, 401)
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Agent 工具参数是对象根 JSON Schema（DSH tools.register 不接受按属性简写）', () => {
  assert.equal(PARAMETERS.type, 'object')
  assert.deepEqual(PARAMETERS.required, ['action'])
  assert.deepEqual(PARAMETERS.properties.action.enum, ACTIONS)
  assert.equal(PARAMETERS.additionalProperties, false)
})

test('目录选择器门（legacy 模式）：旧选择器注销后才提供，避免两个后端并发注册', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uumit-picker-'))
  const events = {}
  const provided = []
  const state = { picker: { native: true } }
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    webServer: { getOrigin: () => 'http://127.0.0.1:3999', register: () => () => {} },
    connection: { authenticatedUrl: (b) => b, requestRejection: () => undefined },
    get: (name) => (name === 'directoryPicker' ? state.picker : undefined),
    provide: (name, value) => {
      provided.push([name, value])
      return () => {}
    },
    on: (ev, fn) => {
      ;(events[ev] ??= []).push(fn)
      return () => {}
    },
  }
  try {
    const stop = await plugin.apply(ctx, { mode: 'uumit', home: join(dir, 'state'), apiBase: 'http://127.0.0.1:9' })
    assert.equal(provided.length, 0, '旧选择器还在时不开门')
    // 别的选择器重新注册不算解除
    for (const fn of events['internal/service'] ?? []) fn('directoryPicker', state.picker)
    assert.equal(provided.length, 0)
    state.picker = undefined
    for (const fn of events['internal/service'] ?? []) fn('directoryPicker', undefined)
    assert.deepEqual(provided.map(([name]) => name), ['uumitRemotePickerGate'])
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('目录选择器门（legacy 模式）：启动时没有旧选择器就直接提供', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uumit-picker-'))
  const provided = []
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    webServer: { getOrigin: () => 'http://127.0.0.1:3999', register: () => () => {} },
    connection: { authenticatedUrl: (b) => b, requestRejection: () => undefined },
    get: () => undefined,
    provide: (name, value) => {
      provided.push([name, value])
      return () => {}
    },
  }
  try {
    const stop = await plugin.apply(ctx, { mode: 'uumit', home: join(dir, 'state'), apiBase: 'http://127.0.0.1:9' })
    assert.deepEqual(provided.map(([name]) => name), ['uumitRemotePickerGate'])
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('清单补丁：默认显式进入 JDXB 模式，不接管宿主目录选择器也不注入旧浏览器端', () => {
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(yml, /!!js/)
  assert.match(yml, /- insert:\s+- id: uumit-remote\s+name: 'dsh-jdxb'\s+config:\s+mode: jdxb/)
  assert.doesNotMatch(yml, /directory-picker/)
  assert.doesNotMatch(yml, /uumitRemotePickerGate/)
  assert.doesNotMatch(yml, /autoConnect/)
})


test('插件入口降级（显式 mode:uumit legacy）：缺少入口 URL 能力时不崩溃，返回兼容原因与 503 操作拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uumit-plugin-degraded-'))
  const routes = []
  const handlers = {}
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    webServer: {
      getOrigin: () => 'http://127.0.0.1:3999',
      register: (r) => {
        routes.push(r)
        return () => {}
      },
    },
    connection: { requestRejection: () => undefined },
    tools: {
      register: (t) => {
        handlers.tool = t
        return () => {}
      },
    },
    inject: (deps, cb) => {
      assert.deepEqual(deps, ['tools'])
      cb({ tools: ctx.tools, on: () => () => {} })
    },
    on: (ev, fn) => {
      handlers[ev] = fn
      return () => {}
    },
  }
  try {
    const stop = await plugin.apply(ctx, { mode: 'uumit', home: join(dir, 'state'), apiBase: 'http://127.0.0.1:9' })
    assert.equal(routes.length, 1)
    const call = (method, path, body, extraHeaders = {}) =>
      new Promise((resolve) => {
        const req = {
          url: path,
          method,
          headers: { host: '127.0.0.1:3999', ...extraHeaders },
          socket: { remoteAddress: '127.0.0.1' },
        }
        const res = {
          headersSent: false,
          writeHead(status) {
            this.status = status
          },
          end(text) {
            resolve({ status: this.status, json: text ? JSON.parse(text) : null })
          },
        }
        routes[0].handler(req, res)
        if (body !== undefined) {
          // handler 通过异步迭代读取 body；测试里直接补一个可读流接口
        }
      })
    const st = await call('GET', '/uumit-remote/api/status')
    assert.equal(st.status, 200)
    assert.equal(st.json.data.state, 'unavailable')
    assert.equal(st.json.data.compat.level, 'degraded')
    assert.ok(st.json.data.compat.missing.includes('connection.entryUrl'))
    assert.ok(handlers.tool)
    const toolRes = await handlers.tool.execute({ action: 'status' })
    assert.equal(toolRes.compat.level, 'degraded')
    assert.match(toolRes.say, /不兼容/)
    stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('插件入口（显式 mode:uumit legacy）：用 Cordis effect 释放资源，禁用/升级后卸载路由而不是继续运行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uumit-plugin-effect-'))
  let effectDisposer
  let unregistered = 0
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    webServer: {
      getOrigin: () => 'http://127.0.0.1:3999',
      register: () => () => unregistered++,
    },
    connection: { authenticatedUrl: (b) => `${b}?token=t`, requestRejection: () => undefined },
    tools: { register: () => () => {} },
    inject: (deps, cb) => {
      if (deps[0] === 'connection.authentication') return
      if (deps[0] === 'tools') cb({ tools: ctx.tools, on: () => () => {} })
    },
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') effectDisposer = d
      return () => d?.()
    },
    on: () => () => {},
  }
  try {
    const stop = await plugin.apply(ctx, { mode: 'uumit', home: join(dir, 'state'), apiBase: 'http://127.0.0.1:9' })
    assert.equal(typeof effectDisposer, 'function', '插件应通过 ctx.effect 注册清理函数')
    effectDisposer()
    assert.equal(unregistered, 1)
    stop()
    assert.equal(unregistered, 1, '重复释放幂等')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── JDXB 默认模式装配与安全边界测试 ───────────────────────────────────────────

function isolateJdxbEnv() {
  const saved = {}
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('JDXB_')) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  }
  return () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('JDXB_')) delete process.env[k]
    Object.assign(process.env, saved)
  }
}

function makeJdxbTestContext({ origin = 'http://127.0.0.1:3999', connection } = {}) {
  const routes = []
  const tools = []
  const logs = []
  const provided = []
  let unregistered = 0
  const log = {
    info: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  }
  const ctx = {
    logger: () => log,
    webServer: {
      getOrigin: () => origin,
      register: (r) => {
        routes.push(r)
        return () => { unregistered++ }
      },
    },
    connection: connection || { authenticatedUrl: (b) => b + '?token=local-test', requestRejection: () => undefined },
    tools: { register: (t) => { tools.push(t); return () => {} } },
    get: () => undefined,
    provide: (name, value) => { provided.push([name, value]); return () => {} },
    inject: (deps, cb) => {
      if (deps[0] === 'connection.authentication') return
      if (deps[0] === 'tools') cb({ tools: ctx.tools, on: () => () => {} })
    },
    on: () => () => {},
  }
  return { ctx, routes, tools, logs, log, provided, unregistered: () => unregistered }
}

async function withNetworkSpy(fn) {
  const calls = []
  const restore = []
  const wrap = (obj, key, label) => {
    const orig = obj[key]
    if (typeof orig !== 'function') return
    restore.push(() => { obj[key] = orig })
    obj[key] = function (...args) {
      calls.push(label)
      return orig.apply(this, args)
    }
  }
  wrap(http, 'request', 'http.request')
  wrap(http, 'get', 'http.get')
  wrap(https, 'request', 'https.request')
  wrap(https, 'get', 'https.get')
  const origFetch = globalThis.fetch
  if (typeof origFetch === 'function') {
    globalThis.fetch = function (...args) {
      calls.push('fetch')
      return origFetch.apply(this, args)
    }
  }
  try {
    return await fn(calls)
  } finally {
    for (const r of restore.reverse()) r()
    if (typeof origFetch === 'function') globalThis.fetch = origFetch
  }
}

function startRecordingDsh() {
  const seen = []
  let issued = 0
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/' && u.searchParams.get('token') === 'jdsh-launch') {
      issued++
      res.writeHead(303, { location: './', 'set-cookie': 'dsh-auth-test=c' + issued + '; Path=/; HttpOnly; SameSite=Strict' })
      res.end()
      return
    }
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, rawHeaders: req.rawHeaders.slice() })
    if (!String(req.headers.cookie || '').startsWith('dsh-auth-test=')) {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('dsh web authentication required')
      return
    }
    if (u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'leak=1', etag: 'W/1' })
      res.end('<!doctype html><html><body>dsh-home-marker</body></html>')
      return
    }
    if (u.pathname === '/api/echo') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'leak=2' })
        res.end(JSON.stringify({
          method: req.method,
          path: u.pathname,
          body,
          xff: req.headers['x-forwarded-for'] === undefined ? null : req.headers['x-forwarded-for'],
          xfh: req.headers['x-forwarded-host'] === undefined ? null : req.headers['x-forwarded-host'],
          xfp: req.headers['x-forwarded-proto'] === undefined ? null : req.headers['x-forwarded-proto'],
          cookie: req.headers.cookie === undefined ? null : req.headers.cookie,
          caller: req.headers['x-uumit-caller-id'] === undefined ? null : req.headers['x-uumit-caller-id'],
        }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: u.pathname }))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        origin: 'http://127.0.0.1:' + server.address().port,
        seen,
        issued: () => issued,
        close: () => new Promise((r) => {
          server.close(() => r())
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        }),
      })
    })
  })
}

test('JDXB 默认模式：缺少配置 fail closed，不注册旧 UUMit 路由/工具/侧栏，不联网、不读旧凭据', async () => {
  const restoreEnv = isolateJdxbEnv()
  const dir = mkdtempSync(join(tmpdir(), 'jdxb-plugin-default-'))
  const stateDir = join(dir, 'state')
  try {
    await withNetworkSpy(async (calls) => {
      const h = makeJdxbTestContext()
      const stop = plugin.apply(h.ctx, { home: stateDir, apiBase: 'http://127.0.0.1:9' })
      assert.equal(typeof stop, 'function', '默认 apply 同步返回 stop')
      const st = await stop.ready
      assert.equal(st.mode, 'jdxb')
      assert.equal(st.state, 'unavailable')
      assert.equal(st.listener, null)
      assert.equal(st.public_url, null)
      assert.equal(st.ingress, null)
      assert.equal(st.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
      assert.deepEqual(calls, [], '启动失败路径不得发起任何出站请求')
      assert.equal(existsSync(stateDir), false, 'JDXB 模式不得创建/读取旧 UUMit 状态目录')
      assert.deepEqual(h.routes.map((r) => [r.kind, r.path, r.auth]), [['prefix', '/jdxb-remote', 'anonymous']])
      assert.ok(!h.routes.some((r) => String(r.path).includes('/uumit-remote')), '不得注册旧管理路由')
      assert.equal(h.tools.length, 0, '不得注册旧 UUMit Agent 工具')
      assert.equal(h.provided.length, 0, '不得接管宿主目录选择器')
      const logs = h.logs.join('\n')
      assert.match(logs, /fail closed/)
      assert.doesNotMatch(logs, /UUMit legacy remote access ready|listening on|connected/i)
      assert.equal((await stop()).state, 'unavailable')
      await stop()
      assert.equal(h.unregistered(), 1, '释放幂等')
    })
  } finally {
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('JDXB 默认模式：非法 mode/配置一律 fail closed，不回显秘密、不监听、不回退 UUMit', async () => {
  const restoreEnv = isolateJdxbEnv()
  const secret = newSecret()
  const shortCandidate = 'too-short-secret'
  const cases = [
    { label: '非法顶层 mode', config: { mode: 'public' }, code: 'JDXB_PLUGIN_CONFIG_INVALID' },
    { label: 'jdxb.mode granted 被拒', config: { jdxb: { mode: 'granted', publicUrl: 'https://dsh.example.test', accessSecret: secret } }, code: 'JDXB_INGRESS_CONFIG_INVALID' },
    { label: 'jdxb.mode jdxb 被拒（模式只在顶层）', config: { jdxb: { mode: 'jdxb', publicUrl: 'https://dsh.example.test', accessSecret: secret } }, code: 'JDXB_INGRESS_CONFIG_INVALID' },
    { label: '非回环 http publicUrl 被拒', config: { jdxb: { publicUrl: 'http://dsh.example.test', accessSecret: secret } }, code: 'JDXB_INGRESS_CONFIG_INVALID' },
    { label: '过短访问秘密被拒', config: { jdxb: { publicUrl: 'https://dsh.example.test', accessSecret: shortCandidate } }, code: 'JDXB_INGRESS_CONFIG_INVALID', bad: shortCandidate },
    { label: '缺少访问秘密被拒', config: { jdxb: { publicUrl: 'https://dsh.example.test' } }, code: 'JDXB_INGRESS_CONFIG_INVALID' },
    { label: 'carrier 拒绝非回环 ingressHost', config: { jdxb: { publicUrl: 'https://dsh.example.test', accessSecret: secret, ingressHost: '0.0.0.0' } }, code: 'ERR_JDXB_CARRIER_CONFIG' },
    { label: 'carrier 拒绝越界端口', config: { jdxb: { publicUrl: 'https://dsh.example.test', accessSecret: secret, ingressPort: 70000 } }, code: 'ERR_JDXB_CARRIER_CONFIG' },
  ]
  try {
    await withNetworkSpy(async (calls) => {
      for (const c of cases) {
        const h = makeJdxbTestContext()
        const stop = plugin.apply(h.ctx, c.config)
        const st = await stop.ready
        assert.equal(st.state, 'unavailable', c.label)
        assert.equal(st.listener, null, c.label)
        assert.equal(st.last_error.code, c.code, c.label + ': ' + st.last_error.message)
        assert.equal(h.tools.length, 0, c.label + ': 不得注册旧工具')
        assert.ok(!h.routes.some((r) => String(r.path).includes('/uumit-remote')), c.label + ': 不得注册旧路由')
        assert.equal(h.provided.length, 0, c.label + ': 不得接管选择器')
        const text = JSON.stringify(st) + '\n' + h.logs.join('\n') + '\n' + JSON.stringify(await stop())
        assert.ok(!text.includes(secret), c.label + ': 状态/日志不得包含访问秘密')
        assert.ok(!text.includes('jdxb_session'), c.label + ': 不得包含 Cookie 名/值')
        if (c.bad) assert.ok(!text.includes(c.bad), c.label + ': 不得回显候选秘密')
      }
      assert.deepEqual(calls, [], '所有非法配置都应在任何网络/绑定之前 fail closed')
    })
  } finally {
    restoreEnv()
  }
})

test('JDXB 默认装配：合法配置驱动真实回环 carrier → 鉴权 ingress → 原 proxy/InnerAuth → DSH，并暴露安全本机状态', async () => {
  const restoreEnv = isolateJdxbEnv()
  const PUBLIC = 'https://dsh.example.test'
  const secret = newSecret()
  const dir = mkdtempSync(join(tmpdir(), 'jdxb-plugin-assembled-'))
  const stateDir = join(dir, 'state')
  let dsh = null
  let stop = null
  let statusServer = null
  process.env.JDXB_PUBLIC_URL = PUBLIC
  process.env.JDXB_ACCESS_SECRET = secret
  process.env.JDXB_SESSION_TTL_SEC = '600'
  try {
    dsh = await startRecordingDsh()
    const h = makeJdxbTestContext({
      origin: dsh.origin,
      connection: { authenticatedUrl: (b) => b + '?token=jdsh-launch', requestRejection: () => undefined },
    })
    let st
    await withNetworkSpy(async (calls) => {
      stop = plugin.apply(h.ctx, { home: stateDir, apiBase: 'http://127.0.0.1:9', jdxb: { sessionTtlSec: 30 } })
      assert.equal(typeof stop, 'function')
      st = await stop.ready
      assert.deepEqual(calls, [], 'JDXB 装配/启动期间不得发起任何出站请求')
    })
    assert.equal(st.mode, 'jdxb')
    assert.equal(st.state, 'listening')
    assert.equal(st.start_requested, true)
    assert.equal(st.private_only, true)
    assert.equal(st.public_mapping, 'unverified')
    assert.equal(st.last_error, null)
    assert.equal(st.listener.host, '127.0.0.1')
    assert.ok(Number.isInteger(st.listener.port) && st.listener.port > 0)
    assert.equal(st.listener.url, 'http://127.0.0.1:' + st.listener.port + '/')
    assert.equal(st.public_url, PUBLIC)
    assert.deepEqual(st.ingress, { mode: 'private', publicUrl: PUBLIC, scheme: 'https', host: 'dsh.example.test', sessionTtlSec: 600, secureCookie: true })
    assert.equal(existsSync(stateDir), false, 'JDXB 模式不创建/读取旧 UUMit 状态目录')
    assert.deepEqual(h.routes.map((r) => [r.kind, r.path, r.auth]), [['prefix', '/jdxb-remote', 'anonymous']])
    assert.equal(h.tools.length, 0)
    assert.equal(h.provided.length, 0)
    assert.equal(dsh.seen.length, 0)
    assert.equal(dsh.issued(), 0)
    const port = st.listener.port
    const logs = h.logs.join('\n')
    assert.match(logs, /JDXB loopback ingress listening on http:\/\/127\.0\.0\.1:\d+\//)
    assert.match(logs, /external mapping NOT verified/)
    assert.match(logs, /public reachability is NOT verified/)
    assert.match(logs, /listening/)
    assert.ok(!logs.includes(secret))
    assert.ok(!logs.includes('jdxb_session='))
    assert.ok(!JSON.stringify(st).includes(secret))

    // 本机状态入口：仅本机主人；只读安全摘要；不提供旧 UUMit 写操作。
    statusServer = await serve(h.routes[0].handler)
    const redirect = await statusServer.call('GET', '/jdxb-remote')
    assert.equal(redirect.status, 308)
    assert.equal(redirect.headers.location, '/jdxb-remote/')
    const page = await statusServer.call('GET', '/jdxb-remote/')
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /text\/html/)
    assert.equal(page.headers['cache-control'], 'no-store')
    assert.match(page.headers['content-security-policy'], /default-src 'none'/)
    assert.match(page.text, /JDXB 远程访问 · 本机状态/)
    assert.ok(page.text.includes(st.listener.url))
    assert.ok(page.text.includes(PUBLIC))
    assert.match(page.text, /不代表节点小宝公网映射已连通/)
    assert.ok(!page.text.includes(secret))
    assert.ok(!page.text.includes('jdxb_session'))
    assert.doesNotMatch(page.text, /<form|<button|<input|<script/i, '状态页只读，不含表单/按钮/脚本')
    assert.ok(!page.text.includes('/uumit-remote'), '不含旧 UUMit 管理路由')
    const api = await statusServer.call('GET', '/jdxb-remote/api/status')
    assert.equal(api.status, 200)
    assert.equal(api.headers['cache-control'], 'no-store')
    assert.equal(api.json.ok, true)
    assert.equal(api.json.data.state, 'listening')
    assert.equal(api.json.data.listener.url, st.listener.url)
    assert.equal(api.json.data.public_mapping, 'unverified')
    assert.ok(!api.text.includes(secret))
    assert.ok(!api.text.includes('jdxb_session'))
    assert.equal((await statusServer.call('GET', '/jdxb-remote/api/status', { headers: { 'x-uumit-dsh-remote': '1' } })).status, 403)
    assert.equal((await statusServer.call('GET', '/jdxb-remote/api/status', { headers: { host: 'dsh.example.test' } })).status, 403)
    const post = await statusServer.call('POST', '/jdxb-remote/api/status', { headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.allow, 'GET')
    assert.equal((await statusServer.call('GET', '/jdxb-remote/api/unknown')).status, 404)
    assert.equal((await statusServer.call('GET', '/jdxb-remote/api/status')).json.data.state, 'listening', '状态读取无副作用')
    statusServer.close()
    statusServer = null

    // 未认证：页面导航 303 到登录页；API/本地状态探测 401；不触达 DSH/InnerAuth。
    const nav = await httpRequest(port, { path: '/', headers: { accept: 'text/html' } })
    assert.equal(nav.status, 303)
    assert.equal(nav.headers.location, '/__jdxb/login')
    assert.equal(nav.headers['cache-control'], 'no-store')
    assert.equal(nav.setCookies.length, 0)
    const unauthApi = await httpRequest(port, { path: '/api/private', headers: { accept: 'application/json' } })
    assert.equal(unauthApi.status, 401)
    assert.equal(JSON.parse(unauthApi.body).code, 'JDXB_AUTH_REQUIRED')
    assert.equal(unauthApi.headers['cache-control'], 'no-store')
    const remoteStatus = await httpRequest(port, { path: '/jdxb-remote/api/status', headers: { accept: 'application/json' } })
    assert.equal(remoteStatus.status, 401)
    assert.ok(!remoteStatus.body.includes(st.listener.url))
    const loginPage = await httpRequest(port, { path: '/__jdxb/login' })
    assert.equal(loginPage.status, 200)
    assert.match(loginPage.headers['content-type'], /text\/html/)
    assert.equal(dsh.seen.length, 0)
    assert.equal(dsh.issued(), 0)

    // 正确访问秘密兑换签名会话；CSRF 头日志只记录固定事件名，不落到客户端。
    const loggedIn = await login(port, secret)
    assert.equal(loggedIn.status, 303)
    assert.equal(loggedIn.headers.location, '/')
    assert.equal(loggedIn.headers['cache-control'], 'no-store')
    assert.equal(loggedIn.setCookies.length, 1)
    const cookie = parseSetCookie(loggedIn.setCookies[0])
    assert.equal(cookie.name, 'jdxb_session')
    assert.notEqual(cookie.value, secret)
    assert.ok(cookie.attrs.has('httponly'))
    assert.ok(cookie.attrs.has('secure'))
    assert.equal(cookie.attrs.get('samesite'), 'Strict')
    assert.equal(cookie.attrs.get('path'), '/')
    assert.equal(cookie.attrs.get('max-age'), '600')
    assert.ok(!cookie.attrs.has('domain'))
    const token = cookie.value
    assert.equal(dsh.seen.length, 0, '登录兑换只在 ingress 内完成，不触达 DSH')

    // 已认证页面：原 proxy 准入、InnerAuth 兑换内部凭据、剥离伪造头，转发到 DSH origin。
    const pageRes = await httpRequest(port, {
      path: '/',
      headers: {
        accept: 'text/html',
        cookie: 'other=1; jdxb_session=' + token,
        origin: PUBLIC,
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'x-forwarded-for': '203.0.113.77',
        'x-real-ip': '203.0.113.77',
        'x-uumit-caller-type': 'user',
        'x-uumit-caller-id': 'aaaaaaaa-0000-4000-8000-00000000000a',
        'x-uumit-grant-id': 'cccccccc-0000-4000-8000-00000000000c',
      },
    })
    assert.equal(pageRes.status, 200)
    assert.match(pageRes.body, /dsh-home-marker/)
    assert.equal(pageRes.headers['set-cookie'], undefined)
    assert.equal(pageRes.headers['x-uumit-tunnel'], '1')
    assert.equal(dsh.issued(), 1)
    assert.equal(dsh.seen.length, 1)
    const first = dsh.seen[0]
    assert.equal(first.method, 'GET')
    assert.equal(first.url, '/')
    assert.equal(first.headers.host, new URL(dsh.origin).host)
    assert.equal(first.headers.cookie, 'dsh-auth-test=c1')
    assert.equal(first.headers.origin, undefined)
    assert.equal(first.headers['x-forwarded-host'], 'dsh.example.test')
    assert.equal(first.headers['x-forwarded-proto'], 'https')
    assert.equal(first.headers['x-forwarded-for'], undefined)
    assert.equal(first.headers['x-real-ip'], undefined)
    assert.equal(first.headers['x-uumit-caller-type'], undefined)
    assert.equal(first.headers['x-uumit-caller-id'], undefined)
    assert.equal(first.headers['x-uumit-grant-id'], undefined)
    assert.equal(first.headers['x-uumit-dsh-remote'], '1')
    assert.ok(!JSON.stringify(dsh.seen).includes(token), 'JDXB 会话令牌不得到达 DSH')
    assert.ok(!JSON.stringify(dsh.seen).includes(secret), '访问秘密不得到达 DSH')

    // 已认证 POST：请求体原样转发，内部凭据缓存复用；响应不泄露 DSH Set-Cookie。
    const apiRes = await httpRequest(port, {
      method: 'POST',
      path: '/api/echo',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        cookie: 'jdxb_session=' + token,
        origin: PUBLIC,
        'sec-fetch-site': 'same-origin',
        'x-forwarded-for': '198.51.100.9',
      },
      body: '{"hello":"jdxb"}',
    })
    assert.equal(apiRes.status, 200)
    assert.equal(apiRes.headers['set-cookie'], undefined)
    const echo = JSON.parse(apiRes.body)
    assert.equal(echo.method, 'POST')
    assert.equal(echo.path, '/api/echo')
    assert.equal(echo.body, '{"hello":"jdxb"}')
    assert.equal(echo.xfh, 'dsh.example.test')
    assert.equal(echo.xfp, 'https')
    assert.equal(echo.xff, null)
    assert.equal(echo.caller, null)
    assert.equal(echo.cookie, 'dsh-auth-test=c1')
    assert.equal(dsh.issued(), 1, 'InnerAuth 内部凭据缓存跨请求复用')
    assert.equal(dsh.seen.length, 2)

    const stopped = await stop()
    assert.equal(stopped.state, 'stopped')
    assert.equal(stopped.listener, null)
    assert.equal(h.unregistered(), 1)
    await stop()
    assert.equal(h.unregistered(), 1, '释放幂等')
  } finally {
    if (statusServer) statusServer.close()
    if (stop) {
      try { await stop() } catch { /* already reported by assertions */ }
    }
    if (dsh) await dsh.close()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('JDXB 默认启动路径不加载旧 UUMit/frp/UI 模块（子进程 registerHooks 实测）', () => {
  const restoreEnv = isolateJdxbEnv()
  const secret = newSecret()
  const dir = mkdtempSync(join(tmpdir(), 'jdxb-plugin-lazy-'))
  try {
    process.env.JDXB_PUBLIC_URL = 'https://dsh.example.test'
    process.env.JDXB_ACCESS_SECRET = secret
    const indexUrl = new URL('../index.js', import.meta.url).href
    const probe = [
      "import { registerHooks } from 'node:module'",
      "const hits = []",
      "registerHooks({ resolve(specifier, context, nextResolve) { const result = nextResolve(specifier, context); if (result && typeof result.url === 'string') hits.push(result.url); return result } })",
      "const plugin = await import(process.env.JDXB_PROBE_INDEX_URL)",
      "const logs = []",
      "const log = { info: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) }",
      "const ctx = { logger: () => log, webServer: { getOrigin: () => 'http://127.0.0.1:3999', register: () => () => {} }, connection: { authenticatedUrl: (b) => b + '?token=probe', requestRejection: () => undefined } }",
      "const stop = plugin.apply(ctx, { home: process.env.JDXB_PROBE_HOME, apiBase: 'http://127.0.0.1:9' })",
      "const status = await stop.ready",
      "await stop()",
      "process.stdout.write(JSON.stringify({ state: status.state, hits, logs }))",
    ].join('\n')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, JDXB_PROBE_INDEX_URL: indexUrl, JDXB_PROBE_HOME: join(dir, 'state') },
    })
    assert.equal(child.status, 0, (child.stderr || '').slice(0, 2000))
    const out = JSON.parse(child.stdout)
    assert.equal(out.state, 'listening')
    const local = out.hits.filter((u) => u.includes('/src/') || u.endsWith('/index.js'))
    assert.ok(local.some((u) => u.endsWith('/src/carrier/jdxb/carrier.js')), '应加载 JDXB carrier')
    assert.ok(local.some((u) => u.endsWith('/src/ingress/jdxb/index.js')), '应加载 JDXB ingress')
    assert.ok(local.some((u) => u.endsWith('/src/proxy/loopback.js')), '应复用原 LoopbackProxy')
    assert.ok(local.some((u) => u.endsWith('/src/proxy/inner-auth.js')), '应复用原 InnerAuth')
    const forbidden = ['/src/agent.js', '/src/tool.js', '/src/tunnel.js', '/src/ui/routes.js', '/src/ui/static/', '/src/frp/', '/src/control/', '/client.js']
    const loadedForbidden = local.filter((u) => forbidden.some((p) => u.includes(p)))
    assert.deepEqual(loadedForbidden, [], '默认 JDXB 路径不得加载旧 UUMit/frp/控制面/UI 模块: ' + loadedForbidden.join(', '))
    const allLogs = out.logs.join('\n')
    assert.match(allLogs, /public reachability is NOT verified/)
    assert.ok(!allLogs.includes(secret))
    assert.equal(existsSync(join(dir, 'state')), false)
  } finally {
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('JDXB 默认装配：端口被占用时 carrier.start 失败 fail closed（EADDRINUSE，不换端口、不降级）', async () => {
  const restoreEnv = isolateJdxbEnv()
  const secret = newSecret()
  const dir = mkdtempSync(join(tmpdir(), 'jdxb-plugin-busy-'))
  const blocker = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('blocker-still-here') })
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const busyPort = blocker.address().port
  process.env.JDXB_PUBLIC_URL = 'https://dsh.example.test'
  process.env.JDXB_ACCESS_SECRET = secret
  process.env.JDXB_INGRESS_PORT = String(busyPort)
  let stop = null
  let h = null
  let st = null
  try {
    await withNetworkSpy(async (calls) => {
      h = makeJdxbTestContext({ origin: 'http://127.0.0.1:9' })
      stop = plugin.apply(h.ctx, {})
      assert.equal(typeof stop, 'function')
      st = await stop.ready
      assert.equal(st.state, 'error')
      assert.equal(st.listener, null)
      assert.equal(st.start_requested, true)
      assert.equal(st.last_error.code, 'EADDRINUSE')
      assert.equal(st.public_url, 'https://dsh.example.test')
      assert.ok(!JSON.stringify(st).includes(secret))
      assert.deepEqual(calls, [], '启动失败不得切换到其他端口或调用 UUMit/frp 网络')
      assert.equal(h.tools.length, 0)
      assert.deepEqual(h.routes.map((r) => [r.kind, r.path, r.auth]), [['prefix', '/jdxb-remote', 'anonymous']])
      assert.equal(h.provided.length, 0)
      const logs = h.logs.join('\n')
      assert.match(logs, /EADDRINUSE/)
      assert.match(logs, /failed closed/)
      assert.ok(!logs.includes(secret))
    })
    // 原端口仍由 blocker 占用，说明 carrier 没有静默换端口；状态 API 仍只报告 error，不声称 listening。
    const page = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: busyPort, path: '/' }, (res) => {
        let text = ''
        res.on('data', (d) => { text += d })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      }).on('error', reject)
    })
    assert.equal(page.status, 200)
    assert.equal(page.text, 'blocker-still-here')
    const statusServer = await serve(h.routes[0].handler)
    try {
      const api = await statusServer.call('GET', '/jdxb-remote/api/status')
      assert.equal(api.status, 200)
      assert.equal(api.json.data.state, 'error')
      assert.equal(api.json.data.listener, null)
      assert.equal(api.json.data.last_error.code, 'EADDRINUSE')
      assert.ok(!api.text.includes(secret))
      const pageHtml = await statusServer.call('GET', '/jdxb-remote/')
      assert.match(pageHtml.text, /error（本机 listener 启动或运行失败，已 fail closed）/)
      assert.match(pageHtml.text, /当前没有本机 listener 可供映射/)
    } finally {
      statusServer.close()
    }
    const stopped = await stop()
    assert.equal(stopped.state, 'stopped')
    assert.equal(h.unregistered(), 1)
  } finally {
    if (stop) { try { await stop() } catch { /* ignore */ } }
    await new Promise((resolve) => blocker.close(() => resolve()))
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})
