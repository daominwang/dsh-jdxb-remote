// 宿主访问密钥生命周期测试夹具：仅使用合成值；模拟 Cordis volatile 引用 / configEditor / appReady / mock DSH。
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const PUBLIC = 'https://dsh.example.test'
export function newSecret() { return crypto.randomBytes(32).toString('base64url') }
export function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

export function isolateJdxbEnv() {
  const saved = {}
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('JDXB_')) { saved[k] = process.env[k]; delete process.env[k] }
  }
  return () => {
    for (const k of Object.keys(process.env)) if (k.startsWith('JDXB_')) delete process.env[k]
    Object.assign(process.env, saved)
  }
}

export function createVolatile(initial) {
  let value = initial
  const ref = Object.freeze({ get: () => value })
  return { ref, get: () => value, set: (next) => { value = next } }
}

export function makeLog() {
  const entries = []
  const record = (level) => (...args) => entries.push({ level, text: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') })
  return { entries, info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug'), text: () => entries.map((e) => e.text).join('\n') }
}

export async function startMockDsh() {
  const seen = []
  let issued = 0
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/' && u.searchParams.get('token') === 'jdsh-launch') {
      issued += 1
      res.writeHead(303, { location: './', 'set-cookie': 'dsh-auth-test=c' + issued + '; Path=/; HttpOnly; SameSite=Strict' })
      res.end()
      return
    }
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers } })
    if (!String(req.headers.cookie || '').startsWith('dsh-auth-test=')) {
      res.writeHead(401, { 'content-type': 'text/plain' }); res.end('dsh web authentication required'); return
    }
    if (u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><html><body>dsh-home-marker</body></html>'); return
    }
    if (u.pathname === '/api/echo') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ method: req.method, path: u.pathname, body, cookie: req.headers.cookie === undefined ? null : req.headers.cookie }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ path: u.pathname }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    seen,
    issued: () => issued,
    close: () => new Promise((r) => { server.close(() => r()); if (typeof server.closeAllConnections === 'function') server.closeAllConnections() }),
  }
}

export async function serve(handler) {
  const server = http.createServer((req, res) => handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const call = (method, urlPath, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: { host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          const text = buf.toString('utf8')
          let json = null
          try { json = JSON.parse(text) } catch { /* non-JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: buf, text, json })
        })
      })
      req.on('error', reject)
      if (body !== undefined) req.end(body); else req.end()
    })
  return { port, call, close: () => new Promise((r) => { server.close(() => r()); if (typeof server.closeAllConnections === 'function') server.closeAllConnections() }) }
}

/** 建一个带 volatile 托管字段、configEditor、appReady、fiber 的假 DSH 宿主。 */
export function createKeyHost(options = {}) {
  const rawData = clone(options.raw !== undefined ? options.raw : { mode: 'jdxb', jdxb: { publicUrl: PUBLIC } })
  const hasInit = Object.prototype.hasOwnProperty.call(options, 'initialManaged')
  const seed = hasInit ? (options.initialManaged ?? undefined) : (typeof rawData.jdxb?.managedAccessSecret === 'string' ? rawData.jdxb.managedAccessSecret : undefined)
  const managed = createVolatile(seed)
  const portField = createVolatile(typeof rawData.jdxb?.ingressPort === 'number' ? rawData.jdxb.ingressPort : undefined)
  const publicUrlField = createVolatile(typeof rawData.jdxb?.publicUrl === 'string' ? rawData.jdxb.publicUrl : undefined)
  const resolved = clone(rawData)
  if (resolved.jdxb === undefined || resolved.jdxb === null || typeof resolved.jdxb !== 'object' || Array.isArray(resolved.jdxb)) resolved.jdxb = {}
  resolved.jdxb.managedAccessSecret = managed.ref
  resolved.jdxb.ingressPort = portField.ref
  resolved.jdxb.publicUrl = publicUrlField.ref
  const rawEntry = { options: { config: rawData } }
  const log = options.log || makeLog()
  const routes = []
  const listeners = new Map()
  const eventNames = []
  const effects = []
  let unregistered = 0
  const withEditor = options.withEditor !== false
  const withAppReady = options.withAppReady !== false
  const withFiber = options.withFiber !== false
  const dshOrigin = options.origin || 'http://127.0.0.1:9'

  const emit = (paths) => {
    for (const fn of [...(listeners.get('loader/volatile-update') || [])]) fn(paths)
  }

  let editTail = Promise.resolve()
  const editorState = {
    calls: 0, callbackCalls: 0, mode: 'commit', gate: null,
    errorTag: crypto.randomBytes(8).toString('hex'),
    reset() { this.calls = 0; this.callbackCalls = 0; this.mode = 'commit'; this.gate = null },
  }
  function enqueue(fn) {
    const run = editTail.then(fn, fn)
    editTail = run.then(() => undefined, () => undefined)
    return run
  }
  const editor = {
    state: editorState,
    async edit(entry, callback) {
      editorState.calls += 1
      return enqueue(async () => {
        const gate = editorState.gate
        if (gate) await gate
        const mode = editorState.mode
        if (mode === 'reject') {
          const err = new Error('SENSITIVE_EDIT_DETAIL_' + editorState.errorTag)
          err.code = 'E_SIMULATED_EDIT_REJECT'
          throw err
        }
        const current = clone(rawEntry.options.config)
        const inherited = clone(rawEntry.options.inherited || {})
        editorState.callbackCalls += 1
        const next = callback(current, inherited)
        if (mode === 'reject-after-callback') {
          const err = new Error('SENSITIVE_EDIT_DETAIL_' + editorState.errorTag)
          err.code = 'E_SIMULATED_EDIT_REJECT'
          throw err
        }
        if (mode === 'silent-no-ref') return next
        const saved = clone(next)
        rawEntry.options.config = saved
        const rawManaged = saved && typeof saved === 'object' && saved.jdxb && typeof saved.jdxb === 'object' ? saved.jdxb.managedAccessSecret : undefined
        const nextManaged = typeof rawManaged === 'string' ? rawManaged : undefined
        const prev = managed.get()
        managed.set(nextManaged)
        if (prev !== nextManaged) emit([['jdxb', 'managedAccessSecret']])
        return saved
      })
    },
  }

  let readyFired = false
  let readyCallbacks = []
  const appReady = {
    onReady(cb) {
      if (readyFired) { cb(); return () => {} }
      readyCallbacks.push(cb)
      return () => { readyCallbacks = readyCallbacks.filter((x) => x !== cb) }
    },
    state: () => ({ readyFired, pending: readyCallbacks.length }),
  }
  const fiber = withFiber ? { state: options.fiberState !== undefined ? options.fiberState : 1, uid: 42, entry: rawEntry, effectiveConfig: resolved } : undefined

  const connection = options.connection || {
    authenticatedUrl: (b) => b + '?token=jdsh-launch',
    requestRejection: (req) => (String(req.headers.cookie || '').includes('dsh-auth-x=1') ? undefined : 401),
  }

  const services = {}
  if (withEditor) services.configEditor = editor
  if (withAppReady) services.appReady = appReady

  const ctx = {
    logger: () => log,
    fiber,
    webServer: {
      getOrigin: () => dshOrigin,
      register: (route) => { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); unregistered += 1 } },
    },
    connection,
    get: (name) => services[name],
    provide: () => () => {},
    inject: (deps, cb) => {
      if (deps[0] === 'connection.authentication') return
      if (deps[0] === 'tools') cb({ tools: { register: () => () => {} }, on: () => () => {}, effect: (fn) => { const d = fn(); if (typeof d === 'function') effects.push(d); return () => {} } })
    },
    on: (ev, fn) => {
      eventNames.push(ev)
      if (!listeners.has(ev)) listeners.set(ev, [])
      listeners.get(ev).push(fn)
      return () => { const arr = listeners.get(ev) || []; const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) }
    },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') effects.push(d); return () => {} },
  }

  const host = {
    ctx, resolved, rawEntry, managed, portField, publicUrlField, log, routes, eventNames, editor, fiber, services,
    unregistered: () => unregistered,
    emit,
    fireReady() {
      readyFired = true
      if (fiber) fiber.state = 2
      for (const cb of [...readyCallbacks]) cb()
    },
    raw() { return clone(rawEntry.options.config) },
    /** 模拟 settings.mutate 写入托管字段并触发 volatile-update（不经过 configEditor）。 */
    setManaged(value, { notify = true, paths = [['jdxb', 'managedAccessSecret']] } = {}) {
      if (!rawEntry.options.config || typeof rawEntry.options.config !== 'object') rawEntry.options.config = {}
      if (!rawEntry.options.config.jdxb || typeof rawEntry.options.config.jdxb !== 'object') rawEntry.options.config.jdxb = {}
      if (value === undefined) delete rawEntry.options.config.jdxb.managedAccessSecret
      else rawEntry.options.config.jdxb.managedAccessSecret = value
      managed.set(value)
      if (notify) emit(paths)
    },
    /** 模拟 settings.mutate 原子更新入口字段（volatile refs + raw），随后触发 loader/volatile-update。 */
    setIngress({ port, publicUrl, notify = true, paths = [['jdxb', 'ingressPort'], ['jdxb', 'publicUrl']] } = {}) {
      if (!rawEntry.options.config || typeof rawEntry.options.config !== 'object') rawEntry.options.config = {}
      if (!rawEntry.options.config.jdxb || typeof rawEntry.options.config.jdxb !== 'object') rawEntry.options.config.jdxb = {}
      if (port !== undefined) { rawEntry.options.config.jdxb.ingressPort = port; portField.set(port) }
      if (publicUrl !== undefined) { rawEntry.options.config.jdxb.publicUrl = publicUrl; publicUrlField.set(publicUrl) }
      if (notify) emit(paths)
    },
    dispose() { for (const d of effects.splice(0).reverse()) { try { d() } catch { /* ignore */ } } },
  }
  return host
}

export async function waitFor(predicate, timeoutMs = 3000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

export function tempDir(prefix = 'jdxb-key-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
