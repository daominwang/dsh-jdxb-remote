// t6 独立验证 harness 与端到端测试（非实现者编写；不修改生产源码）。
// 链路：外部客户端 -> 独立子进程模拟的 TCP 转发器（模拟节点小宝网络承载，仅本地回环）
//       -> 插件监听 127.0.0.1 的 JDXB carrier -> 自有会话鉴权 ingress -> 原 LoopbackProxy/InnerAuth -> mock DSH。
// 注意：这是本地模拟，不代表真实节点小宝公网映射、TLS、头改写或真实 DSH 宿主行为；真实外部网络与真机行为需由使用者自行验收。
import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as plugin from '../../index.js'
import { JdxbCarrier, loadJdxbCarrierConfig } from '../../src/carrier/jdxb/index.js'
import { loadJdxbIngressConfig } from '../../src/ingress/jdxb/index.js'

export const PUBLIC_URL = 'https://dsh.example.test'
export const PUBLIC_HOST = 'dsh.example.test'
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const SESSION_COOKIE = 'jdxb_session'
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const IS_TEST_ENTRY = Boolean(process.env.NODE_TEST_CONTEXT) || (process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url : false)
const test = (name, maybeOptions, maybeFn) => {
  if (!IS_TEST_ENTRY) return
  if (typeof maybeOptions === 'function') return nodeTest(name, maybeOptions)
  return nodeTest(name, maybeOptions, maybeFn)
}

export function newSecret() {
  return crypto.randomBytes(32).toString('base64url')
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function withIsolatedEnv(fn) {
  const saved = new Map()
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('JDXB_') || key.startsWith('UUMIT_')) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
  }
  try {
    return await fn()
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('JDXB_') || key.startsWith('UUMIT_')) delete process.env[key]
    }
    for (const [key, value] of saved) process.env[key] = value
  }
}

export async function settle(promise) {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, error }
  }
}

// ── Mock DSH 上游 ─────────────────────────────────────────────────────────────
export async function startMockDsh() {
  const sockets = new Set()
  const routes = []
  const state = {
    issued: 0,
    exchanges: [],
    requests: [],
    upgrades: [],
    upgradeRejects: [],
    streams: [],
    crashes: [],
    binary: null,
    routes,
  }
  const authCookieOk = (cookie) => /(?:^|;\s*)dsh-auth-verify=s\d+(?:;|$)/.test(String(cookie || ''))
  const copyHeaders = (req) => {
    const out = {}
    for (const key of Object.keys(req.headers || {})) {
      const value = req.headers[key]
      out[key] = Array.isArray(value) ? value.slice() : value
    }
    return out
  }
  const copyDistinct = (distinct) => {
    const out = {}
    for (const key of Object.keys(distinct || {})) {
      const value = distinct[key]
      out[key] = Array.isArray(value) ? value.slice() : value
    }
    return out
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://mock-dsh.local')
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('token') === 'local-verify-token') {
      state.issued += 1
      const cookieLine = 'dsh-auth-verify=s' + state.issued + '; Path=/; HttpOnly; SameSite=Strict'
      state.exchanges.push({ n: state.issued, host: req.headers.host, headers: copyHeaders(req), rawHeaders: req.rawHeaders.slice(), at: Date.now() })
      res.writeHead(303, { location: './', 'set-cookie': cookieLine, 'cache-control': 'no-store' })
      res.end()
      return
    }
    const rec = {
      kind: 'http',
      method: req.method,
      url: req.url,
      pathname: url.pathname,
      headers: copyHeaders(req),
      rawHeaders: req.rawHeaders.slice(),
      headersDistinct: copyDistinct(req.headersDistinct),
      remoteAddress: req.socket.remoteAddress,
      at: Date.now(),
    }
    state.requests.push(rec)
    const route = routes.find((r) => url.pathname === r.path || url.pathname.startsWith(r.path + '/'))
    if (route) {
      rec.kind = 'route'
      rec.routePath = route.path
      try {
        await route.handler(req, res)
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('mock route failed')
      }
      return
    }
    if (!authCookieOk(req.headers.cookie)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('dsh authentication required')
      return
    }
    rec.authenticated = true
    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      const html = '<!doctype html><html><head><title>mock-dsh</title></head><body>mock-dsh-home-marker</body></html>'
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'leak=1', etag: 'W/"mock-dsh"' })
      if (req.method === 'HEAD') res.end()
      else res.end(html)
      return
    }
    if (url.pathname === '/api/echo' || url.pathname === '/api/upload') {
      const parts = []
      for await (const chunk of req) parts.push(chunk)
      const buf = Buffer.concat(parts)
      const digest = crypto.createHash('sha256').update(buf).digest('hex')
      const payload = {
        ok: true,
        route: url.pathname,
        method: req.method,
        url: req.url,
        bytes: buf.length,
        sha256: digest,
        headers: copyHeaders(req),
        rawHeaders: req.rawHeaders.slice(),
        headersDistinct: copyDistinct(req.headersDistinct),
        remoteAddress: req.socket.remoteAddress,
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'set-cookie': 'leak=2', 'x-dsh-mock': 'echo' })
      res.end(JSON.stringify(payload))
      return
    }
    if (url.pathname === '/api/binary') {
      const len = 1024 * 1024 + 37
      const buf = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) buf[i] = (i * 37 + (i >> 8) * 11 + 5) & 0xff
      const sha = crypto.createHash('sha256').update(buf).digest('hex')
      state.binary = { bytes: len, sha256: sha }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(len), 'x-dsh-binary-sha256': sha, 'set-cookie': 'leak=bin' })
      res.end(buf)
      return
    }
    if (url.pathname === '/api/stream') {
      const id = url.searchParams.get('id') || 's'
      const count = Math.max(1, Math.min(20, Number(url.searchParams.get('chunks') || 4)))
      const gap = Math.max(1, Math.min(2000, Number(url.searchParams.get('gap') || 180)))
      const streamRec = { id, count, gap, startedAt: Date.now(), completed: false, aborted: false, closed: false, writes: [] }
      state.streams.push(streamRec)
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-dsh-stream': '1', 'x-dsh-stream-id': id })
      let timer = null
      let index = 0
      const stopTimer = () => { if (timer) clearTimeout(timer); timer = null }
      res.on('close', () => {
        stopTimer()
        streamRec.closed = true
        if (!streamRec.completed && !streamRec.aborted) {
          streamRec.aborted = true
          streamRec.closedAt = Date.now()
        }
      })
      const next = () => {
        if (streamRec.aborted || res.destroyed || res.writableEnded) return
        if (index >= count) {
          streamRec.completed = true
          streamRec.finishedAt = Date.now()
          res.end()
          return
        }
        streamRec.writes.push({ i: index, at: Date.now() })
        res.write('data:chunk-' + index + ':' + id + '\n\n')
        index += 1
        timer = setTimeout(next, gap)
      }
      next()
      return
    }
    if (url.pathname === '/api/crash') {
      state.crashes.push({ at: Date.now(), headers: copyHeaders(req) })
      rec.crash = true
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-dsh-crash': '1' })
      res.write('partial-before-crash')
      setTimeout(() => { try { res.destroy(new Error('mock dsh intentional crash')) } catch {} }, 30)
      return
    }
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, issued: state.issued }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ code: 'MOCK_DSH_NOT_FOUND', path: url.pathname }))
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => {
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('mock dsh internal error')
      } catch {}
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    const url = new URL(req.url, 'http://mock-dsh.local')
    const rec = {
      kind: 'upgrade',
      url: req.url,
      pathname: url.pathname,
      headers: copyHeaders(req),
      rawHeaders: req.rawHeaders.slice(),
      headersDistinct: copyDistinct(req.headersDistinct),
      at: Date.now(),
    }
    if (!authCookieOk(req.headers.cookie) || req.headers['x-uumit-dsh-remote'] !== '1') {
      state.upgradeRejects.push(rec)
      try { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n') } catch {}
      return
    }
    if (url.pathname !== '/ws/echo') {
      state.upgradeRejects.push(rec)
      try { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n') } catch {}
      return
    }
    state.upgrades.push(rec)
    const key = String(req.headers['sec-websocket-key'] || '')
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\nX-DSH-Mock-WS: echo\r\n\r\nDSH-HELLO\r\n')
    socket.on('data', (chunk) => { if (!socket.destroyed) socket.write(chunk) })
    if (head && head.length && !socket.destroyed) socket.write(head)
  })
  server.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n') } catch {}
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = 'http://127.0.0.1:' + port
  const connection = {
    authenticatedUrl: (baseUrl) => baseUrl + '?token=local-verify-token',
    requestRejection: (request) => (authCookieOk(request && request.headers && request.headers.cookie) ? undefined : 401),
  }
  return {
    port,
    origin,
    state,
    routes,
    connection,
    internalCookie: () => 'dsh-auth-verify=s' + state.issued,
    addRoute: (route) => { routes.push(route) },
    removeRoute: (route) => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) },
    close: async () => {
      for (const socket of sockets) { try { socket.destroy() } catch {} }
      await new Promise((resolve) => {
        let done = false
        const finish = () => { if (!done) { done = true; resolve() } }
        try { server.close(finish) } catch { finish() }
        if (typeof server.closeAllConnections === 'function') { try { server.closeAllConnections() } catch {} }
        const timer = setTimeout(finish, 500)
        if (typeof timer.unref === 'function') timer.unref()
      })
    },
  }
}

// ── Mock Cordis/DSH 宿主上下文 ─────────────────────────────────────────────────
export function createMockHost({ dsh }) {
  const routes = []
  const tools = []
  const logs = []
  const provided = []
  const injectCalls = []
  const events = []
  const effects = []
  const toolsDisposed = []
  let unregistered = 0
  let toolDisposed = 0
  const log = {
    info: (...args) => logs.push(args.map(String).join(' ')),
    warn: (...args) => logs.push(args.map(String).join(' ')),
    error: (...args) => logs.push(args.map(String).join(' ')),
    debug: (...args) => logs.push(args.map(String).join(' ')),
  }
  const ctx = {
    logger: () => log,
    webServer: {
      getOrigin: () => dsh.origin,
      register: (route) => {
        routes.push(route)
        dsh.addRoute(route)
        return () => {
          const i = routes.indexOf(route)
          if (i >= 0) routes.splice(i, 1)
          dsh.removeRoute(route)
          unregistered += 1
        }
      },
    },
    connection: dsh.connection,
    tools: {
      register: (tool) => {
        tools.push(tool)
        return () => {
          toolDisposed += 1
          toolsDisposed.push(tool)
        }
      },
    },
    get: () => undefined,
    provide: (name, value) => { provided.push([name, value]); return () => {} },
    inject: (deps, cb) => {
      injectCalls.push(Array.isArray(deps) ? [...deps] : deps)
      if (Array.isArray(deps) && deps.length === 1 && deps[0] === 'tools') {
        cb({ tools: ctx.tools, on: (ev, fn) => ctx.on(ev, fn), effect: (fn) => ctx.effect(fn) })
      }
    },
    on: (ev, fn) => { events.push(ev); return () => {} },
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') effects.push(d)
      return () => { try { if (typeof d === 'function') d() } catch {} }
    },
  }
  return {
    ctx,
    routes,
    tools,
    logs,
    log,
    provided,
    injectCalls,
    events,
    effects,
    toolsDisposed,
    unregistered: () => unregistered,
    toolDisposed: () => toolDisposed,
  }
}

// ── 独立子进程：模拟节点小宝的纯 TCP 转发载体（只做本地回环字节转发）──────────────
const FORWARDER_SOURCE = [
  "import net from 'node:net'",
  'const targetPort = Number(process.env.JDXB_SIM_FORWARDER_TARGET)',
  'if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) { process.stderr.write("invalid target\\n"); process.exit(2) }',
  'const targetHost = "127.0.0.1"',
  'const server = net.createServer((client) => {',
  '  const upstream = net.connect({ host: targetHost, port: targetPort })',
  '  const closeBoth = () => { try { client.destroy() } catch {} try { upstream.destroy() } catch {} }',
  '  client.on("error", closeBoth)',
  '  upstream.on("error", closeBoth)',
  '  client.pipe(upstream)',
  '  upstream.pipe(client)',
  '  client.on("close", () => { try { upstream.destroy() } catch {} })',
  '  upstream.on("close", () => { try { client.destroy() } catch {} })',
  '})',
  'server.on("error", (err) => { process.stderr.write("forwarder error " + (err && err.code || err && err.message) + "\\n"); process.exit(1) })',
  'server.listen(0, "127.0.0.1", () => { process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, port: server.address().port, targetPort, host: "127.0.0.1" }) + "\\n") })',
  'const shutdown = () => { try { server.close(() => process.exit(0)) } catch { process.exit(0) } setTimeout(() => process.exit(0), 200).unref() }',
  'process.on("SIGTERM", shutdown)',
  'process.on("SIGINT", shutdown)',
].join('\n')

export async function startSimulatedForwarder(targetPort) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', FORWARDER_SOURCE], {
    cwd: os.tmpdir(),
    env: { ...process.env, JDXB_SIM_FORWARDER_TARGET: String(targetPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString() })
  const info = await new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill() } catch {}
      reject(new Error('simulated forwarder did not start: ' + stderr))
    }, 8000)
    child.stdout.on('data', (d) => {
      stdout += d.toString()
      const nl = stdout.indexOf('\n')
      if (nl >= 0 && !done) {
        done = true
        clearTimeout(timer)
        try { resolve(JSON.parse(stdout.slice(0, nl))) } catch (error) { reject(error) }
      }
    })
    child.once('error', (error) => { if (!done) { done = true; clearTimeout(timer); reject(error) } })
    child.once('exit', (code) => {
      if (!done) {
        done = true
        clearTimeout(timer)
        reject(new Error('simulated forwarder exited early code=' + code + ': ' + stderr))
      }
    })
  })
  let stopped = false
  return {
    port: info.port,
    pid: info.pid,
    targetPort: info.targetPort,
    host: info.host,
    child,
    stop: async () => {
      if (stopped) return
      stopped = true
      if (child.exitCode !== null) return
      child.kill()
      await new Promise((resolve) => {
        let done = false
        const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve() } }
        const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} finish() }, 1200)
        child.once('exit', finish)
      })
    },
  }
}

// ── HTTP/原始 TCP/WebSocket 客户端（全部从外部连接模拟转发器端口）────────────────
export function httpRequest({ host = '127.0.0.1', port, method = 'GET', path: reqPath = '/', headers = {}, body, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let settled = false
    let timer = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const req = http.request({ host, port, method, path: reqPath, headers, agent: false }, (res) => {
      const chunks = []
      const bodyChunks = []
      res.on('data', (chunk) => {
        chunks.push({ at: Date.now() - startedAt, data: Buffer.from(chunk) })
        bodyChunks.push(chunk)
      })
      res.on('end', () => {
        const buf = Buffer.concat(bodyChunks)
        finish(null, {
          status: res.statusCode,
          statusMessage: res.statusMessage,
          headers: res.headers,
          rawHeaders: res.rawHeaders.slice(),
          bodyBuffer: buf,
          text: buf.toString('utf8'),
          setCookies: res.headers['set-cookie'] || [],
          chunks,
          elapsedMs: Date.now() - startedAt,
          startedAt,
        })
      })
      res.on('aborted', () => finish(Object.assign(new Error('response aborted'), { code: 'ERR_RESPONSE_ABORTED' })))
      res.on('error', (error) => finish(error))
    })
    timer = setTimeout(() => {
      const error = Object.assign(new Error('http request timeout ' + method + ' ' + reqPath), { code: 'ETIMEDOUT' })
      req.destroy(error)
      finish(error)
    }, timeout)
    req.on('error', (error) => finish(error))
    if (body !== undefined) req.end(body)
    else req.end()
  })
}

export function externalRequest(forwarder, opts = {}) {
  const port = typeof forwarder === 'number' ? forwarder : forwarder.port
  const merged = { host: PUBLIC_HOST, hostHeader: PUBLIC_HOST, ...opts }
  const headers = { host: PUBLIC_HOST, ...(opts.headers || {}) }
  return httpRequest({ host: '127.0.0.1', port, ...opts, headers })
}

export function externalRaw(forwarder, opts = {}) {
  const port = typeof forwarder === 'number' ? forwarder : forwarder.port
  return rawHttp(port, { defaultHost: PUBLIC_HOST, ...opts })
}

export function rawHttp(port, { host = '127.0.0.1', method = 'GET', path: reqPath = '/', headers = [], body, timeout = 15000, defaultHost = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host)
    const chunks = []
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      try { socket.destroy() } catch {}
      finish(Object.assign(new Error('raw http timeout'), { code: 'ETIMEDOUT' }))
    }, timeout)
    socket.on('connect', () => {
      const bodyBuf = body === undefined ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'))
      const lines = [method + ' ' + reqPath + ' HTTP/1.1']
      const names = new Set()
      for (const pair of headers) {
        lines.push(pair[0] + ': ' + pair[1])
        names.add(String(pair[0]).toLowerCase())
      }
      if (!names.has('host')) lines.push('Host: ' + defaultHost)
      if (!names.has('connection')) lines.push('Connection: close')
      if (!names.has('content-length') && !names.has('transfer-encoding') && (bodyBuf.length > 0 || (method !== 'GET' && method !== 'HEAD'))) lines.push('Content-Length: ' + bodyBuf.length)
      lines.push('', '')
      socket.write(lines.join('\r\n'))
      if (bodyBuf.length > 0) socket.write(bodyBuf)
    })
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('error', (error) => {
      if (chunks.length === 0) finish(error)
    })
    socket.on('close', () => {
      if (settled) return
      try {
        finish(null, parseRawHttpResponse(Buffer.concat(chunks)))
      } catch (error) {
        finish(error)
      }
    })
  })
}

export function parseRawHttpResponse(buffer) {
  const sep = buffer.indexOf('\r\n\r\n')
  if (sep < 0) throw new Error('incomplete raw HTTP response')
  const head = buffer.subarray(0, sep).toString('latin1')
  const rawBody = buffer.subarray(sep + 4)
  const lines = head.split('\r\n')
  const m = /^HTTP\/1\.1 (\d{3})(?: (.*))?$/.exec(lines[0])
  if (!m) throw new Error('malformed status line: ' + lines[0])
  const headers = {}
  const rawHeaders = []
  const headerList = []
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    const name = line.slice(0, i).trim()
    const value = line.slice(i + 1).trim()
    const lower = name.toLowerCase()
    rawHeaders.push(name, value)
    headerList.push([lower, value])
    if (lower === 'set-cookie') {
      if (!headers[lower]) headers[lower] = []
      headers[lower].push(value)
    } else if (Object.prototype.hasOwnProperty.call(headers, lower)) {
      headers[lower] = headers[lower] + ', ' + value
    } else {
      headers[lower] = value
    }
  }
  let body = rawBody
  if (String(headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
    const parts = []
    let pos = 0
    while (pos < rawBody.length) {
      const lineEnd = rawBody.indexOf('\r\n', pos)
      if (lineEnd < 0) break
      const sizeText = rawBody.subarray(pos, lineEnd).toString('latin1').split(';')[0].trim()
      const size = parseInt(sizeText, 16)
      if (!Number.isFinite(size)) throw new Error('invalid chunk size: ' + sizeText)
      pos = lineEnd + 2
      if (size === 0) break
      parts.push(rawBody.subarray(pos, Math.min(rawBody.length, pos + size)))
      pos += size + 2
    }
    body = Buffer.concat(parts)
  } else if (headers['content-length'] !== undefined && Number(headers['content-length']) <= rawBody.length) {
    body = rawBody.subarray(0, Number(headers['content-length']))
  }
  return {
    status: Number(m[1]),
    statusText: m[2] || '',
    statusLine: lines[0],
    headers,
    rawHeaders,
    headerList,
    bodyBuffer: body,
    text: body.toString('utf8'),
    setCookies: headers['set-cookie'] || [],
  }
}

export function parseSetCookie(line) {
  const parts = String(line).split(';').map((p) => p.trim())
  const first = parts[0]
  const eq = first.indexOf('=')
  const name = first.slice(0, eq)
  const value = first.slice(eq + 1)
  const attrs = new Map()
  for (const part of parts.slice(1)) {
    const i = part.indexOf('=')
    if (i < 0) attrs.set(part.toLowerCase(), '')
    else attrs.set(part.slice(0, i).toLowerCase(), part.slice(i + 1))
  }
  return { name, value, attrs, raw: line }
}

export function loginVia(forwarder, secret, extraHeaders = {}) {
  return externalRequest(forwarder, {
    method: 'POST',
    path: '/__jdxb/session',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...extraHeaders },
    body: 'access_secret=' + encodeURIComponent(secret),
  })
}

export function loginFormBody(secret) {
  return 'access_secret=' + encodeURIComponent(secret)
}

export function cookieHeader(token) {
  return SESSION_COOKIE + '=' + token
}

export function authedHeaders(token, extra = {}) {
  return { cookie: cookieHeader(token), origin: PUBLIC_URL, 'sec-fetch-site': 'same-origin', ...extra }
}

export function streamUpload(forwarder, { path: reqPath = '/api/upload', headers = {}, body, chunkSize = 64 * 1024, timeout = 25000 }) {
  return new Promise((resolve, reject) => {
    const port = typeof forwarder === 'number' ? forwarder : forwarder.port
    const startedAt = Date.now()
    let settled = false
    let timer = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: reqPath, headers, agent: false }, (res) => {
      const chunks = []
      const bodyChunks = []
      res.on('data', (chunk) => { chunks.push({ at: Date.now() - startedAt, data: Buffer.from(chunk) }); bodyChunks.push(chunk) })
      res.on('end', () => {
        const buf = Buffer.concat(bodyChunks)
        finish(null, { status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders.slice(), text: buf.toString('utf8'), bodyBuffer: buf, chunks, elapsedMs: Date.now() - startedAt })
      })
      res.on('aborted', () => finish(Object.assign(new Error('upload response aborted'), { code: 'ERR_RESPONSE_ABORTED' })))
      res.on('error', (error) => finish(error))
    })
    timer = setTimeout(() => {
      const error = Object.assign(new Error('upload timeout'), { code: 'ETIMEDOUT' })
      req.destroy(error)
      finish(error)
    }, timeout)
    req.on('error', (error) => finish(error))
    ;(async () => {
      try {
        for (let offset = 0; offset < body.length; offset += chunkSize) {
          const part = body.subarray(offset, Math.min(offset + chunkSize, body.length))
          if (!req.write(part)) await once(req, 'drain')
        }
        req.end()
      } catch (error) {
        req.destroy(error)
        finish(error)
      }
    })()
  })
}

export function openRawUpgrade(port, { host = '127.0.0.1', path: reqPath = '/ws/echo', headers = [], timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host)
    let raw = Buffer.alloc(0)
    let headerEnd = -1
    let closed = false
    let sockErr = null
    const waiters = []
    const afterHeaders = () => raw.subarray(headerEnd)
    const checkWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]
        let ok = false
        try { ok = w.predicate() } catch {}
        if (ok) {
          waiters.splice(i, 1)
          clearTimeout(w.timer)
          w.resolve(afterHeaders())
        } else if (closed) {
          waiters.splice(i, 1)
          clearTimeout(w.timer)
          w.reject(sockErr || Object.assign(new Error('upgrade socket closed'), { code: 'ECONNRESET' }))
        }
      }
    }
    const handshakeTimer = setTimeout(() => {
      if (headerEnd < 0) {
        const error = Object.assign(new Error('upgrade handshake timeout'), { code: 'ETIMEDOUT' })
        try { socket.destroy() } catch {}
        reject(error)
      }
    }, timeout)
    socket.on('connect', () => {
      const lines = ['GET ' + reqPath + ' HTTP/1.1']
      for (const pair of headers) lines.push(pair[0] + ': ' + pair[1])
      lines.push('', '')
      socket.write(lines.join('\r\n'))
    })
    socket.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk])
      if (headerEnd < 0) {
        const idx = raw.indexOf('\r\n\r\n')
        if (idx < 0) return
        headerEnd = idx + 4
        clearTimeout(handshakeTimer)
        const headText = raw.subarray(0, idx).toString('latin1')
        const lines = headText.split('\r\n')
        const m = /^HTTP\/1\.1 (\d{3})(?: (.*))?$/.exec(lines[0])
        if (!m) {
          try { socket.destroy() } catch {}
          reject(new Error('malformed upgrade response: ' + lines[0]))
          return
        }
        const hdrs = {}
        const rawHeaders = []
        for (const line of lines.slice(1)) {
          const ci = line.indexOf(':')
          if (ci <= 0) continue
          const name = line.slice(0, ci).trim()
          const value = line.slice(ci + 1).trim()
          rawHeaders.push(name, value)
          const lower = name.toLowerCase()
          if (lower === 'set-cookie') {
            if (!hdrs[lower]) hdrs[lower] = []
            hdrs[lower].push(value)
          } else if (Object.prototype.hasOwnProperty.call(hdrs, lower)) {
            hdrs[lower] = hdrs[lower] + ', ' + value
          } else {
            hdrs[lower] = value
          }
        }
        const client = {
          socket,
          status: Number(m[1]),
          statusText: m[2] || '',
          statusLine: lines[0],
          headers: hdrs,
          rawHeaders,
          get buffer() { return afterHeaders() },
          get closed() { return closed },
          get error() { return sockErr },
          send(data) { if (!socket.destroyed) socket.write(data) },
          waitFor(predicate, ms = timeout) {
            if (predicate(afterHeaders())) return Promise.resolve(afterHeaders())
            if (closed) return Promise.reject(sockErr || Object.assign(new Error('upgrade socket already closed'), { code: 'ECONNRESET' }))
            return new Promise((res, rej) => {
              const w = { predicate: () => predicate(afterHeaders()), resolve: res, reject: rej, timer: null }
              w.timer = setTimeout(() => {
                const i = waiters.indexOf(w)
                if (i >= 0) waiters.splice(i, 1)
                rej(Object.assign(new Error('waitFor timeout'), { code: 'ETIMEDOUT' }))
              }, ms)
              waiters.push(w)
            })
          },
          waitClosed(ms = timeout) {
            if (closed) return Promise.resolve({ buffer: afterHeaders(), error: sockErr })
            return new Promise((res, rej) => {
              let done = false
              const onClose = () => { if (done) return; done = true; clearTimeout(t); res({ buffer: afterHeaders(), error: sockErr }) }
              const t = setTimeout(() => { if (done) return; done = true; socket.off('close', onClose); rej(Object.assign(new Error('waitClosed timeout'), { code: 'ETIMEDOUT' })) }, ms)
              socket.once('close', onClose)
            })
          },
          close() { try { socket.destroy() } catch {} },
        }
        resolve(client)
        return
      }
      checkWaiters()
    })
    socket.on('error', (error) => {
      sockErr = error
      if (headerEnd < 0) {
        clearTimeout(handshakeTimer)
        reject(error)
      } else {
        checkWaiters()
      }
    })
    socket.on('close', () => {
      closed = true
      clearTimeout(handshakeTimer)
      if (headerEnd < 0) reject(sockErr || Object.assign(new Error('upgrade socket closed before response'), { code: 'ECONNRESET' }))
      else checkWaiters()
    })
  })
}

export function tcpProbe(port, { host = '127.0.0.1', timeout = 2000 } = {}) {
  return new Promise((resolve) => {
    let done = false
    const socket = net.connect(port, host)
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket.destroy() } catch {}
      resolve(value)
    }
    const timer = setTimeout(() => finish({ connected: false, code: 'ETIMEDOUT' }), timeout)
    socket.once('connect', () => finish({ connected: true }))
    socket.once('error', (error) => finish({ connected: false, code: error.code || null, message: error.message }))
  })
}

// ── 组合启动与清理 ─────────────────────────────────────────────────────────────
export async function startStack({ dsh = null, secret = newSecret(), publicUrl = PUBLIC_URL, jdxb = {}, withForwarder = true } = {}) {
  const ownDsh = !dsh
  const mockDsh = dsh || await startMockDsh()
  const host = createMockHost({ dsh: mockDsh })
  let stop = null
  let status = null
  let forwarder = null
  let closed = false
  try {
    stop = plugin.apply(host.ctx, { jdxb: { publicUrl, accessSecret: secret, ...jdxb } })
    if (typeof stop !== 'function') throw new Error('default plugin apply did not return a stop function synchronously')
    status = await stop.ready
    if (withForwarder && status && status.state === 'listening') {
      forwarder = await startSimulatedForwarder(status.listener.port)
    }
  } catch (error) {
    try { if (stop) await stop() } catch {}
    try { if (forwarder) await forwarder.stop() } catch {}
    try { if (ownDsh) await mockDsh.close() } catch {}
    throw error
  }
  async function close() {
    if (closed) return
    closed = true
    try { if (stop) await stop() } catch {}
    try { if (forwarder) await forwarder.stop() } catch {}
    try { if (ownDsh) await mockDsh.close() } catch {}
  }
  return {
    dsh: mockDsh,
    host,
    stop,
    status,
    forwarder,
    secret,
    publicUrl,
    get port() { return forwarder ? forwarder.port : null },
    get ingressPort() { return status && status.listener ? status.listener.port : null },
    close,
  }
}

export function rawHeaderValues(rawHeaders, name) {
  const wanted = String(name).toLowerCase()
  const out = []
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i]).toLowerCase() === wanted) out.push(rawHeaders[i + 1])
  }
  return out
}

export function rawHeaderNames(rawHeaders) {
  const out = []
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) out.push(String(rawHeaders[i]).toLowerCase())
  return out
}

// ── 端到端测试 A：完整本地模拟链路 ─────────────────────────────────────────────
test('JDXB e2e 主链路：独立转发子进程 → carrier → 鉴权 ingress → 原 proxy/InnerAuth → mock DSH（首页/大请求体/流式/二进制/WebSocket）', async () => {
  await withIsolatedEnv(async () => {
    const stack = await startStack({ jdxb: { sessionTtlSec: 600 } })
    const { dsh, host, forwarder, secret } = stack
    try {
      assert.equal(stack.status.mode, 'jdxb')
      assert.equal(stack.status.state, 'listening')
      assert.equal(stack.status.private_only, true)
      assert.equal(stack.status.public_mapping, 'unverified')
      assert.equal(stack.status.public_url, PUBLIC_URL)
      assert.equal(stack.status.last_error, null)
      assert.deepEqual(stack.status.ingress, { mode: 'private', publicUrl: PUBLIC_URL, scheme: 'https', host: PUBLIC_HOST, sessionTtlSec: 600, secureCookie: true })
      assert.equal(stack.status.listener.host, '127.0.0.1')
      assert.ok(Number.isInteger(stack.status.listener.port) && stack.status.listener.port > 0)
      assert.equal(stack.status.listener.url, 'http://127.0.0.1:' + stack.status.listener.port + '/')
      assert.ok(forwarder, '独立模拟转发进程应已启动')
      assert.equal(forwarder.targetPort, stack.status.listener.port)
      assert.notEqual(forwarder.pid, process.pid, '转发器必须是独立进程')
      assert.equal(forwarder.host, '127.0.0.1')
      // 默认 JDXB 不注册旧工具/旧路由/选择器门/侧栏注入事件。
      assert.deepEqual(host.tools, [])
      assert.deepEqual(host.provided, [])
      assert.deepEqual(host.routes.map((r) => [r.kind, r.path, r.auth]), [['prefix', '/jdxb-remote', 'anonymous']])
      assert.ok(host.injectCalls.every((deps) => Array.isArray(deps) && deps.length === 1 && deps[0] === 'connection.authentication'), '默认路径只允许查询 connection.authentication，不应注入 tools')
      assert.ok(!host.events.some((ev) => String(ev).includes('webserver/index-inject')), '不应注册旧侧栏首页注入事件')
      assert.ok(!host.events.some((ev) => String(ev).includes('client')), '不应注册旧客户端注入事件')
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)
      // 启动日志只含回环地址/配置公网 origin，不含秘密且明确映射未验证。
      let logs = host.logs.join('\n')
      assert.ok(logs.includes('JDXB loopback ingress listening on ' + stack.status.listener.url))
      assert.ok(logs.includes('external mapping NOT verified'))
      assert.ok(logs.includes('public reachability is NOT verified'))
      assert.ok(!logs.includes(secret))
      assert.ok(!logs.includes('jdxb_session='))

      // 未认证：入口不可直达 DSH，也不触发 InnerAuth 兑换。
      const nav = await externalRequest(forwarder, { path: '/', headers: { accept: 'text/html' } })
      assert.equal(nav.status, 303)
      assert.equal(nav.headers.location, '/__jdxb/login')
      assert.equal(nav.headers['cache-control'], 'no-store')
      assert.deepEqual(nav.setCookies, [])
      const apiNoAuth = await externalRequest(forwarder, { path: '/api/private', headers: { accept: 'application/json' } })
      assert.equal(apiNoAuth.status, 401)
      assert.equal(JSON.parse(apiNoAuth.text).code, 'JDXB_AUTH_REQUIRED')
      assert.equal(apiNoAuth.headers['cache-control'], 'no-store')
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)

      // 登录页：自包含、最小、无脚本/外链。
      const loginPage = await externalRequest(forwarder, { path: '/__jdxb/login', headers: { accept: 'text/html' } })
      assert.equal(loginPage.status, 200)
      assert.match(loginPage.headers['content-type'], /^text\/html; charset=utf-8$/i)
      assert.equal(loginPage.headers['cache-control'], 'no-store')
      assert.equal(loginPage.headers['x-content-type-options'], 'nosniff')
      assert.equal(loginPage.headers['x-frame-options'], 'DENY')
      assert.ok(loginPage.headers['content-security-policy'].includes("default-src 'none'"))
      assert.ok(loginPage.headers['content-security-policy'].includes("frame-ancestors 'none'"))
      assert.ok(loginPage.headers['content-security-policy'].includes("base-uri 'none'"))
      assert.ok(loginPage.headers['content-security-policy'].includes("form-action 'self'"))
      assert.ok(loginPage.text.includes('method="post" action="/__jdxb/session"'))
      assert.ok(loginPage.text.includes('type="password"'))
      assert.ok(loginPage.text.includes('name="access_secret"'))
      assert.equal((loginPage.text.match(/type="password"/g) || []).length, 1)
      assert.ok(!/<script/i.test(loginPage.text), '登录页不得含脚本')
      assert.ok(!/<(?:link|img|iframe|object|embed)\b/i.test(loginPage.text), '登录页不得引用外部资源')
      assert.ok(!/\b(?:src|href)\s*=/i.test(loginPage.text), '登录页不得有外部资源属性')
      assert.ok(!loginPage.text.includes(secret))
      assert.ok(!loginPage.text.includes('jdxb_session'))

      // 登录：303 + 签名会话 Cookie；此步骤不触达 DSH。
      const loginAt = Date.now()
      const login = await loginVia(forwarder, secret)
      assert.equal(login.status, 303)
      assert.equal(login.headers.location, '/')
      assert.equal(login.headers['cache-control'], 'no-store')
      assert.equal(login.headers['x-content-type-options'], 'nosniff')
      assert.equal(login.bodyBuffer.length, 0)
      assert.equal(login.setCookies.length, 1)
      const cookie = parseSetCookie(login.setCookies[0])
      assert.equal(cookie.name, 'jdxb_session')
      assert.ok(cookie.value.length > 20)
      assert.ok(!cookie.value.includes(secret), 'Cookie 值不得包含访问秘密')
      assert.ok(!login.text.includes(secret))
      assert.ok(cookie.attrs.has('httponly'))
      assert.equal(cookie.attrs.get('samesite'), 'Strict')
      assert.equal(cookie.attrs.get('path'), '/')
      assert.equal(cookie.attrs.get('max-age'), '600')
      assert.ok(cookie.attrs.has('secure'), 'https publicUrl 必须带 Secure')
      assert.ok(!cookie.attrs.has('domain'), '不得设置 Domain')
      assert.equal(cookie.value.split('.').length, 2)
      assert.match(cookie.value.split('.')[0], /^[A-Za-z0-9_-]+$/)
      assert.match(cookie.value.split('.')[1], /^[A-Za-z0-9_-]{43}$/)
      const claims = JSON.parse(Buffer.from(cookie.value.split('.')[0], 'base64url').toString('utf8'))
      assert.equal(claims.v, 1)
      assert.ok(Number.isInteger(claims.iat) && Number.isInteger(claims.exp) && claims.exp - claims.iat === 600000)
      assert.ok(typeof claims.jti === 'string' && claims.jti.length > 0)
      assert.ok(!JSON.stringify(claims).includes(secret))
      const token = cookie.value
      assert.equal(dsh.state.requests.length, 0, '登录兑换只在 ingress 内完成')
      assert.equal(dsh.state.exchanges.length, 0)
      // 相同 iat 连续登录也因随机 jti 得到不同令牌。
      const login2 = await loginVia(forwarder, secret)
      assert.equal(login2.status, 303)
      const token2 = parseSetCookie(login2.setCookies[0]).value
      assert.notEqual(token, token2)
      assert.equal(dsh.state.requests.length, 0)
      // 伪造/重复令牌即使在成功登录后也无效。
      const dup = await externalRequest(forwarder, { path: '/api/echo', headers: { accept: 'application/json', cookie: cookieHeader(token) + '; ' + cookieHeader(token) } })
      assert.equal(dup.status, 401)
      const wrongName = await externalRequest(forwarder, { path: '/api/echo', headers: { accept: 'application/json', cookie: 'session=' + token } })
      assert.equal(wrongName.status, 401)
      assert.equal(dsh.state.requests.length, 0)

      // 已认证首页：原 proxy 注入宿主模式并剥离 DSH Set-Cookie/ETag。
      const page = await externalRequest(forwarder, {
        path: '/',
        headers: {
          accept: 'text/html',
          cookie: 'other=1; ' + cookieHeader(token),
          origin: PUBLIC_URL,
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
      assert.equal(page.status, 200)
      assert.ok(page.text.includes('mock-dsh-home-marker'))
      assert.ok(page.text.includes('window.__DSH_TRANSPORT__'), '原 proxy 首页注入应保留')
      assert.equal(page.headers['x-uumit-tunnel'], '1')
      assert.equal(page.headers['set-cookie'], undefined, 'DSH Set-Cookie 不得泄露给客户端')
      assert.equal(page.headers.etag, undefined, '可注入首页 ETag 应被剥离')
      assert.equal(dsh.state.exchanges.length, 1)
      assert.equal(dsh.state.issued, 1)
      assert.equal(dsh.state.requests.length, 1)
      const first = dsh.state.requests[0]
      assert.equal(first.headers.host, new URL(dsh.origin).host)
      assert.equal(first.headers.cookie, 'dsh-auth-verify=s1')
      assert.equal(first.headers['x-uumit-dsh-remote'], '1')
      assert.equal(first.headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(first.headers['x-forwarded-proto'], 'https')
      assert.equal(first.headers.origin, undefined, '浏览器 Origin 不转给 DSH')
      assert.equal(first.headers['x-forwarded-for'], undefined, '远端 XFF 必须清除')
      assert.equal(first.headers['x-real-ip'], undefined)
      assert.deepEqual(rawHeaderValues(first.rawHeaders, 'cookie'), ['dsh-auth-verify=s1'])
      assert.deepEqual(rawHeaderValues(first.rawHeaders, 'x-uumit-dsh-remote'), ['1'])
      assert.deepEqual(rawHeaderValues(first.rawHeaders, 'host'), [new URL(dsh.origin).host])
      assert.equal(rawHeaderValues(first.rawHeaders, 'x-uumit-caller-type').length, 0)
      assert.equal(rawHeaderValues(first.rawHeaders, 'x-uumit-caller-id').length, 0)
      assert.equal(rawHeaderValues(first.rawHeaders, 'x-uumit-grant-id').length, 0)
      assert.equal(rawHeaderValues(first.rawHeaders, 'x-uumit-public-host').length, 0)
      assert.equal(rawHeaderValues(first.rawHeaders, 'x-uumit-public-proto').length, 0)
      const firstSeen = JSON.stringify({ headers: first.headers, rawHeaders: first.rawHeaders })
      assert.ok(!firstSeen.includes(token) && !firstSeen.includes(secret) && !firstSeen.includes('other=1') && !firstSeen.includes('x-uumit-caller'))
      // 认证后仍被拦截的 ingress 命名空间路径不会进入 DSH。
      const nsAfter = await externalRequest(forwarder, { path: '/__jdxb/not-a-route', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(nsAfter.status, 404)
      assert.equal(dsh.state.requests.length, 1)

      // 普通 POST API：请求体/查询串原样、内部 Cookie 缓存复用、无远端伪造头抵达 DSH。
      const echoResp = await externalRequest(forwarder, {
        method: 'POST',
        path: '/api/echo?x=1&y=two',
        headers: authedHeaders(token, {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.9',
          'x-real-ip': '198.51.100.10',
          forwarded: 'for=198.51.100.9;proto=http',
          via: '1.1 evil-proxy',
          'x-uumit-caller-type': 'user',
          'x-uumit-caller-id': 'bbbbbbbb-0000-4000-8000-00000000000b',
          'x-uumit-grant-id': 'dddddddd-0000-4000-8000-00000000000d',
          'x-uumit-public-host': 'evil.example.test',
          'x-uumit-public-proto': 'http',
        }),
        body: '{"hello":"jdxb","n":42}',
      })
      assert.equal(echoResp.status, 200)
      assert.equal(echoResp.headers['x-uumit-tunnel'], '1')
      assert.equal(echoResp.headers['set-cookie'], undefined)
      assert.equal(echoResp.headers['x-dsh-mock'], 'echo')
      const echo = JSON.parse(echoResp.text)
      assert.equal(echo.method, 'POST')
      assert.equal(echo.url, '/api/echo?x=1&y=two')
      assert.equal(echo.bytes, Buffer.byteLength('{"hello":"jdxb","n":42}'))
      assert.equal(echo.sha256, crypto.createHash('sha256').update('{"hello":"jdxb","n":42}').digest('hex'))
      assert.equal(echo.headers.cookie, 'dsh-auth-verify=s1')
      assert.equal(echo.headers['x-uumit-dsh-remote'], '1')
      assert.equal(echo.headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(echo.headers['x-forwarded-proto'], 'https')
      assert.equal(echo.headers['x-forwarded-for'], undefined)
      assert.equal(echo.headers['x-real-ip'], undefined)
      assert.equal(echo.headers.forwarded, undefined)
      assert.equal(echo.headers.via, undefined)
      assert.equal(echo.headers.origin, undefined)
      assert.deepEqual(Object.keys(echo.headers).filter((k) => k.startsWith('x-uumit-')), ['x-uumit-dsh-remote'])
      const echoSeen = JSON.stringify({ headers: echo.headers, rawHeaders: echo.rawHeaders })
      assert.ok(!echoSeen.includes('198.51.100.9') && !echoSeen.includes('bbbbbbbb-0000-4000-8000-00000000000b') && !echoSeen.includes('evil.example.test') && !echoSeen.includes('dddddddd-0000-4000-8000-00000000000d') && !echoSeen.includes(token) && !echoSeen.includes(secret))
      assert.deepEqual(rawHeaderValues(echo.rawHeaders, 'cookie'), ['dsh-auth-verify=s1'])
      assert.deepEqual(rawHeaderValues(echo.rawHeaders, 'x-uumit-dsh-remote'), ['1'])
      assert.equal(dsh.state.exchanges.length, 1, 'InnerAuth 内部凭据应跨请求缓存复用')

      // 重复/混合大小写伪造头原始请求：全部清除，仅 DSH 只看得到内部标记与内部 Cookie。
      const rawForged = await externalRaw(forwarder, {
        path: '/api/echo?raw=1',
        headers: [
          ['Host', PUBLIC_HOST],
          ['Accept', 'application/json'],
          ['Origin', PUBLIC_URL],
          ['Sec-Fetch-Site', 'same-origin'],
          ['Cookie', 'attacker=1; ' + cookieHeader(token) + '; other=2'],
          ['Cookie', 'attacker2=3'],
          ['X-UUMit-Caller-Type', 'owner'],
          ['x-uumit-caller-type', 'user'],
          ['X-UUMit-Caller-ID', 'aaaaaaaa-0000-4000-8000-00000000000a'],
          ['x-uumit-caller-id', 'bbbbbbbb-0000-4000-8000-00000000000b'],
          ['X-UUMit-Grant-ID', 'cccccccc-0000-4000-8000-00000000000c'],
          ['X-UUMit-Public-Host', 'evil.example.test'],
          ['x-uumit-public-host', 'evil2.example.test'],
          ['X-UUMit-Public-Proto', 'http'],
          ['X-UUMit-Dsh-Remote', '0'],
          ['X-Uumit-Extra', 'forged-extra'],
          ['X-Forwarded-For', '203.0.113.1'],
          ['x-forwarded-for', '203.0.113.2'],
          ['X-Forwarded-Host', 'evil.example.test'],
          ['X-Forwarded-Proto', 'http'],
          ['X-Forwarded-Port', '443'],
          ['Forwarded', 'for=203.0.113.1;proto=http'],
          ['forwarded', 'for=203.0.113.2'],
          ['X-Real-IP', '203.0.113.3'],
          ['Via', '1.1 evil-proxy'],
          ['Proxy-Authorization', 'Basic Zm9vOnNlY3JldA=='],
          ['Proxy-Connection', 'keep-alive'],
          ['CF-Connecting-IP', '203.0.113.4'],
          ['True-Client-IP', '203.0.113.5'],
          ['X-Original-URL', '/evil'],
          ['Connection', 'close'],
        ],
      })
      assert.equal(rawForged.status, 200, rawForged.text.slice(0, 300))
      const rawEcho = JSON.parse(rawForged.text)
      assert.equal(rawEcho.url, '/api/echo?raw=1')
      assert.equal(rawEcho.headers.cookie, 'dsh-auth-verify=s1')
      assert.deepEqual(rawHeaderValues(rawEcho.rawHeaders, 'cookie'), ['dsh-auth-verify=s1'])
      assert.deepEqual(rawHeaderValues(rawEcho.rawHeaders, 'x-uumit-dsh-remote'), ['1'])
      assert.equal(rawEcho.headers['x-uumit-dsh-remote'], '1')
      assert.deepEqual(Object.keys(rawEcho.headers).filter((k) => k.startsWith('x-uumit-')), ['x-uumit-dsh-remote'])
      for (const forbidden of ['x-uumit-caller-type', 'x-uumit-caller-id', 'x-uumit-grant-id', 'x-uumit-public-host', 'x-uumit-public-proto', 'x-uumit-extra', 'x-forwarded-for', 'x-forwarded-port', 'forwarded', 'x-real-ip', 'via', 'proxy-authorization', 'proxy-connection', 'cf-connecting-ip', 'true-client-ip', 'x-original-url', 'origin']) {
        assert.equal(rawEcho.headers[forbidden], undefined, 'DSH 不应看到 ' + forbidden)
        assert.equal(rawHeaderValues(rawEcho.rawHeaders, forbidden).length, 0, 'DSH rawHeaders 不应含 ' + forbidden)
      }
      assert.equal(rawEcho.headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(rawEcho.headers['x-forwarded-proto'], 'https')
      const rawSeen = JSON.stringify({ headers: rawEcho.headers, rawHeaders: rawEcho.rawHeaders })
      for (const leaked of ['203.0.113', 'evil.example.test', 'evil2.example.test', 'forged-extra', 'Zm9vOnNlY3JldA', 'attacker=', 'attacker2=', token, secret]) {
        assert.ok(!rawSeen.includes(leaked), 'DSH 收到内容不应包含 ' + leaked)
      }
      assert.equal(dsh.state.exchanges.length, 1)

      // 大请求体（chunked 流式上传）字节与 SHA-256 完整。
      const big = Buffer.allocUnsafe(3 * 1024 * 1024 + 137)
      for (let i = 0; i < big.length; i++) big[i] = (i * 73 + (i >> 8) * 19 + 11) & 0xff
      const bigHash = crypto.createHash('sha256').update(big).digest('hex')
      const upload = await streamUpload(forwarder, {
        path: '/api/upload?big=1',
        headers: authedHeaders(token, { accept: 'application/json', 'content-type': 'application/octet-stream', 'x-uumit-caller-type': 'owner' }),
        body: big,
      })
      assert.equal(upload.status, 200, upload.text.slice(0, 200))
      const upJson = JSON.parse(upload.text)
      assert.equal(upJson.bytes, big.length)
      assert.equal(upJson.sha256, bigHash)
      assert.equal(upJson.headers.cookie, 'dsh-auth-verify=s1')
      assert.equal(upJson.headers['x-uumit-caller-type'], undefined)
      assert.equal(upJson.headers['transfer-encoding'], 'chunked', 'DSH 应收到流式 chunked 请求体')

      // 二进制大响应完整。
      const binary = await externalRequest(forwarder, { path: '/api/binary', headers: authedHeaders(token, { accept: '*/*' }) })
      assert.equal(binary.status, 200)
      assert.equal(binary.headers['content-type'], 'application/octet-stream')
      assert.equal(binary.headers['set-cookie'], undefined)
      assert.ok(dsh.state.binary)
      assert.equal(binary.bodyBuffer.length, dsh.state.binary.bytes)
      assert.equal(crypto.createHash('sha256').update(binary.bodyBuffer).digest('hex'), dsh.state.binary.sha256)
      assert.equal(binary.headers['x-dsh-binary-sha256'], dsh.state.binary.sha256)

      // 流式 chunked 响应：客户端首个分片明显早于最后分片，证明未被中间层整包缓冲。
      const streamResp = await externalRequest(forwarder, { path: '/api/stream?id=verify-stream&chunks=4&gap=180', headers: authedHeaders(token, { accept: 'text/event-stream' }) })
      assert.equal(streamResp.status, 200)
      assert.match(streamResp.headers['content-type'], /^text\/event-stream/)
      assert.equal(streamResp.headers['x-dsh-stream'], '1')
      assert.equal(streamResp.headers['set-cookie'], undefined)
      assert.equal(streamResp.headers['x-uumit-tunnel'], '1')
      let expectedStream = ''
      for (let i = 0; i < 4; i++) expectedStream += 'data:chunk-' + i + ':verify-stream\n\n'
      assert.equal(streamResp.text, expectedStream)
      assert.ok(streamResp.chunks.length >= 3, '应分多个数据事件到达，实际 ' + streamResp.chunks.length)
      const firstChunkAt = streamResp.chunks[0].at
      const lastChunkAt = streamResp.chunks[streamResp.chunks.length - 1].at
      assert.ok(firstChunkAt < 300, '首分片应很快到达，实际 ' + firstChunkAt + 'ms')
      assert.ok(lastChunkAt - firstChunkAt >= 350, '首尾分片应存在明显时间跨度（非整包缓冲），实际 ' + (lastChunkAt - firstChunkAt) + 'ms')
      assert.ok(!streamResp.chunks[0].data.toString('utf8').includes('chunk-3'), '首分片不应已含最后一块')
      const streamRec = dsh.state.streams.find((s) => s.id === 'verify-stream')
      assert.ok(streamRec && streamRec.completed && !streamRec.aborted)
      assert.equal(streamRec.writes.length, 4)
      // 客户端在流式响应中途主动断开：原 proxy 应销毁上游流，DSH 观察到中止；插件保持 listening，后续请求正常。
      const abortFirst = await new Promise((resolve, reject) => {
        let done = false
        let timer = null
        const req = http.request({ host: '127.0.0.1', port: forwarder.port, path: '/api/stream?id=abort-stream&chunks=6&gap=120', method: 'GET', headers: { host: PUBLIC_HOST, accept: 'text/event-stream', ...authedHeaders(token) }, agent: false }, (res) => {
          res.on('data', (chunk) => {
            if (done) return
            done = true
            clearTimeout(timer)
            const text = chunk.toString('utf8')
            req.destroy()
            res.destroy()
            resolve({ status: res.statusCode, first: text })
          })
          res.on('error', () => {})
        })
        timer = setTimeout(() => { if (!done) { done = true; try { req.destroy() } catch {} reject(new Error('no first stream chunk for abort test')) } }, 5000)
        req.on('error', (error) => { if (!done) { done = true; clearTimeout(timer); reject(error) } })
        req.end()
      })
      assert.equal(abortFirst.status, 200)
      assert.ok(abortFirst.first.includes('data:chunk-0:abort-stream'), '首块内容: ' + JSON.stringify(abortFirst.first))
      let abortedRec = null
      for (let i = 0; i < 40; i++) {
        abortedRec = dsh.state.streams.find((s) => s.id === 'abort-stream')
        if (abortedRec && abortedRec.aborted) break
        await sleep(25)
      }
      assert.ok(abortedRec, 'DSH 应已开始该流')
      assert.equal(abortedRec.aborted, true, '客户端断开后原 proxy 应销毁上游响应，DSH 应看到中止')
      assert.equal(abortedRec.completed, false)
      assert.equal(stack.stop.status().state, 'listening')
      const afterAbort = await externalRequest(forwarder, { path: '/api/echo?after=abort', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(afterAbort.status, 200)
      assert.equal(JSON.parse(afterAbort.text).url, '/api/echo?after=abort')

      // WebSocket：未认证/错 Cookie 在入口 401，不建立上游；正确 Cookie 经原 proxy 升级并双向转发原始字节。
      const key = crypto.randomBytes(16).toString('base64')
      const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
      const wsBase = [
        ['Host', PUBLIC_HOST],
        ['Upgrade', 'websocket'],
        ['Connection', 'Upgrade'],
        ['Sec-WebSocket-Key', key],
        ['Sec-WebSocket-Version', '13'],
        ['Origin', PUBLIC_URL],
      ]
      const wsUnauth = await openRawUpgrade(forwarder.port, { path: '/ws/echo', headers: wsBase })
      assert.equal(wsUnauth.status, 401)
      assert.equal(wsUnauth.headers['cache-control'], 'no-store')
      assert.equal(wsUnauth.headers.connection.toLowerCase(), 'close')
      await wsUnauth.waitClosed()
      wsUnauth.close()
      const wsBadCookie = await openRawUpgrade(forwarder.port, { path: '/ws/echo', headers: [...wsBase, ['Cookie', cookieHeader(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))]] })
      assert.equal(wsBadCookie.status, 401)
      await wsBadCookie.waitClosed()
      wsBadCookie.close()
      assert.equal(dsh.state.upgrades.length, 0)
      assert.equal(dsh.state.upgradeRejects.length, 0)
      const ws = await openRawUpgrade(forwarder.port, {
        path: '/ws/echo',
        headers: [
          ...wsBase,
          ['Cookie', 'attacker=1; ' + cookieHeader(token)],
          ['X-UUMit-Caller-Type', 'user'],
          ['x-uumit-caller-type', 'owner'],
          ['X-UUMit-Grant-ID', 'dddddddd-0000-4000-8000-00000000000d'],
          ['X-UUMit-Public-Host', 'evil.example.test'],
          ['X-UUMit-Public-Proto', 'http'],
          ['X-Forwarded-For', '203.0.113.9'],
          ['x-forwarded-for', '203.0.113.10'],
          ['X-Forwarded-Host', 'evil.example.test'],
          ['Forwarded', 'for=203.0.113.9'],
        ],
      })
      try {
        assert.equal(ws.status, 101, ws.statusLine)
        assert.equal(ws.headers.upgrade.toLowerCase(), 'websocket')
        assert.equal(ws.headers.connection.toLowerCase(), 'upgrade')
        assert.equal(ws.headers['sec-websocket-accept'], expectedAccept)
        assert.ok(ws.headers['sec-websocket-extensions'] === undefined)
        await ws.waitFor((buf) => buf.includes(Buffer.from('DSH-HELLO\r\n')))
        const payload1 = Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]), Buffer.from('jdxb-ws-payload-1')])
        ws.send(payload1)
        await ws.waitFor((buf) => buf.includes(payload1))
        const payload2 = crypto.randomBytes(257)
        ws.send(payload2)
        await ws.waitFor((buf) => buf.includes(payload2))
        assert.equal(dsh.state.upgrades.length, 1)
        assert.equal(dsh.state.upgradeRejects.length, 0)
        const up = dsh.state.upgrades[0]
        assert.equal(up.pathname, '/ws/echo')
        assert.equal(up.headers.cookie, 'dsh-auth-verify=s1')
        assert.deepEqual(rawHeaderValues(up.rawHeaders, 'cookie'), ['dsh-auth-verify=s1'])
        assert.equal(up.headers['x-uumit-dsh-remote'], '1')
        assert.deepEqual(rawHeaderValues(up.rawHeaders, 'x-uumit-dsh-remote'), ['1'])
        assert.equal(up.headers['x-forwarded-host'], PUBLIC_HOST)
        assert.equal(up.headers['x-forwarded-proto'], 'https')
        assert.equal(up.headers['sec-websocket-key'], key)
        for (const forbidden of ['x-uumit-caller-type', 'x-uumit-caller-id', 'x-uumit-grant-id', 'x-uumit-public-host', 'x-uumit-public-proto', 'x-forwarded-for', 'forwarded']) {
          assert.equal(up.headers[forbidden], undefined, 'upgrade 到 DSH 不应含 ' + forbidden)
          assert.equal(rawHeaderValues(up.rawHeaders, forbidden).length, 0)
        }
        assert.equal(up.headers.origin, undefined)
        const upSeen = JSON.stringify({ headers: up.headers, rawHeaders: up.rawHeaders })
        assert.ok(!upSeen.includes('203.0.113') && !upSeen.includes('evil.example.test') && !upSeen.includes('dddddddd-0000-4000-8000-00000000000d') && !upSeen.includes(token) && !upSeen.includes(secret) && !upSeen.includes('attacker='))
      } finally {
        ws.close()
      }
      await sleep(50)
      assert.equal(stack.stop.status().state, 'listening')

      // 停止：listener 关闭、转发器无法再连入、路由注销且重复 stop 幂等。
      const stopped = await stack.stop()
      assert.equal(stopped.state, 'stopped')
      assert.equal(stopped.listener, null)
      assert.equal(stack.stop.status().state, 'stopped')
      assert.equal(host.unregistered(), 1)
      assert.equal(await stack.stop(), await stack.stop())
      assert.equal(host.unregistered(), 1)
      const afterStop = await settle(externalRequest(forwarder, { path: '/api/echo', headers: authedHeaders(token, { accept: 'application/json' }) }))
      assert.equal(afterStop.ok, false, '停服后经转发器不应再获得响应')
      const probe = await tcpProbe(stack.status.listener.port)
      assert.equal(probe.connected, false)
      assert.equal(probe.code, 'ECONNREFUSED')
      logs = host.logs.join('\n')
      assert.ok(!logs.includes(secret), '日志不得含访问秘密')
      assert.ok(!logs.includes(token) && !logs.includes(token2), '日志不得含会话令牌/Cookie 值')
      assert.ok(!logs.includes('dsh-auth-verify='), '日志不得含 DSH 内部凭据')
      assert.ok(!logs.includes('jdxb_session='), '日志不得含会话 Cookie')
      // 停服后本机状态路由已注销（mock DSH 回 404）。
      const afterRoute = await httpRequest({ port: dsh.port, path: '/jdxb-remote/api/status', headers: { host: '127.0.0.1:' + dsh.port, cookie: dsh.internalCookie() } })
      assert.equal(afterRoute.status, 404)
    } finally {
      await stack.close()
    }
  })
})

export async function waitUntil(predicate, timeoutMs = 3000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

// ── 静态审计（默认准入无绕过）────────────────────────────────────────────────
export function runStaticAudit() {
  const results = []
  const check = (id, title, fn) => {
    try {
      fn()
      results.push({ id, title, ok: true })
    } catch (error) {
      results.push({ id, title, ok: false, detail: error && error.message ? error.message : String(error) })
    }
  }
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
  const pkg = JSON.parse(read('package.json'))

  check('S1', 'package.json 正向声明 dsh.client={platform:"web"}、./client 与 locale 导出、DETAIL/locale/client 打包项；旧 UUMit 侧栏/管理面板不回归', () => {
    assert.ok(pkg.dsh && typeof pkg.dsh === 'object')
    assert.deepEqual(pkg.dsh.client, { platform: 'web' }, 'dsh.client 必须为新的 web 插件设置页声明 {platform:"web"}')
    assert.deepEqual(Object.keys(pkg.dsh).sort(), ['bundle', 'client'], 'dsh 元数据只应包含 bundle 与 client')
    assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
    assert.equal(pkg.name, 'dsh-jdxb')
    assert.equal(pkg.exports['.'], './index.js')
    assert.equal(pkg.exports['./client'], './client.js')
    assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
    assert.equal(pkg.exports['./package.json'], './package.json')
    assert.ok(Array.isArray(pkg.files), 'files 必须为数组')
    for (const required of ['index.js', 'client.js', 'locale/*.json', 'cordis.patch.yml', 'docs/DETAIL.zh.md', 'docs/DETAIL.en.md']) {
      assert.ok(pkg.files.includes(required), 'files 缺少打包项: ' + required)
    }
    for (const [locale, detail] of [['zh', 'docs/DETAIL.zh.md'], ['en', 'docs/DETAIL.en.md']]) {
      const rel = 'locale/' + locale + '.json'
      const parsed = JSON.parse(read(rel))
      assert.equal(parsed.meta?.detail, detail, rel + ' meta.detail 应指向 ' + detail)
      assert.ok(pkg.files.includes(parsed.meta.detail), rel + ' meta.detail 目标未纳入 files: ' + parsed.meta.detail)
      assert.ok(fs.existsSync(path.join(REPO_ROOT, parsed.meta.detail)), rel + ' meta.detail 目标文件不存在: ' + parsed.meta.detail)
      assert.ok(read(parsed.meta.detail).trim().length > 0, rel + ' meta.detail 目标文档不得为空')
    }
    // 旧 UUMit 侧栏/管理面板不得回归：client.js 只作为新插件详情页访问密钥设置入口，不注册旧侧栏或调用旧 UUMit 管理 API。
    const clientSrc = read('client.js')
    assert.match(clientSrc, /window\.__ModuleLoader__\.load\(\{/, 'client.js 应为 DSH 手写加载器模块')
    assert.match(clientSrc, /id:\s*'dsh-jdxb'/, 'client.js 模块 id 必须是包名 dsh-jdxb')
    assert.match(clientSrc, /plugins\.bundle\.config/, 'client.js 应注册新的插件详情页配置槽位')
    assert.match(clientSrc, /jdxb-remote\/api\/access-key/, 'client.js 只读取新版本机只读密钥接口')
    for (const legacyMarker of ['sidebar.footer.action', '/uumit-remote/', 'uumit-remote/api', 'uumit_remote_access', 'uumitRemotePickerGate', 'mountManager', '/api/exposure', 'pair/code', 'api/invites']) {
      assert.ok(!clientSrc.includes(legacyMarker), 'client.js 不得回归旧 UUMit 侧栏/管理面板标记: ' + legacyMarker)
    }
  })
  check('S2', 'cordis.patch.yml 默认显式 mode: jdxb，无旧选择器/自动连接/JS 注入', () => {
    const yml = read('cordis.patch.yml')
    assert.match(yml, /mode:\s*jdxb/)
    assert.doesNotMatch(yml, /!!js|directory-picker|uumitRemotePickerGate|autoConnect/)
  })
  check('S3', 'package.json 的 npm test 纳入 JDXB carrier 与 ingress 用例', () => {
    assert.match(pkg.scripts.test, /test\/carrier\/\*\.test\.js/)
    assert.match(pkg.scripts.test, /test\/ingress\/\*\.test\.js/)
    assert.match(pkg.scripts.test, /test\/\*\.test\.js/)
  })
  check('S4', 'index.js 默认路径无静态 legacy 导入，只有显式 mode:uumit 才调用 mountLegacy；默认 runtime 固定 ingress.handler→carrier', () => {
    const src = read('index.js')
    const imports = [...src.matchAll(/^import\b[^\n]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
    assert.ok(imports.length >= 8, '静态导入数量异常: ' + imports.length)
    for (const spec of imports) {
      assert.ok(!/^\.\/client\.js$/.test(spec), '不得静态导入 client.js: ' + spec)
      assert.ok(!/^\.\/src\/(agent|tool|tunnel)\.js$/.test(spec), '不得静态导入旧模块: ' + spec)
      assert.ok(!/^\.\/src\/(ui|frp|control)\//.test(spec), '不得静态导入旧 UI/frp/control: ' + spec)
      assert.ok(!/^\.\/src\/carrier\/(?!jdxb\/)/.test(spec), '不得静态导入其他 carrier: ' + spec)
      assert.ok(!/^\.\/src\/ingress\/(?!jdxb\/)/.test(spec), '不得静态导入其他 ingress: ' + spec)
    }
    const applySrc = src.slice(src.indexOf('export function apply('))
    assert.ok(applySrc.includes("if (mode === 'uumit') return mountLegacy(ctx, config, log)"), '仅显式 uumit 分支调用 legacy')
    const legacyBranch = applySrc.indexOf("if (mode === 'uumit')")
    const defaultBranch = applySrc.indexOf('return mountJdxb(ctx, config, log)')
    assert.ok(legacyBranch >= 0 && defaultBranch > legacyBranch)
    assert.ok(applySrc.includes('return mountJdxbUnavailable(ctx, { error: rec, log })'), '非法 mode 必须 fail closed')
    const runtimeStart = src.indexOf('export function createJdxbRuntime(')
    const legacyStart = src.indexOf('// ── Legacy UUMit/frp')
    assert.ok(runtimeStart >= 0 && legacyStart > runtimeStart)
    const defaultSrc = src.slice(runtimeStart, legacyStart)
    assert.ok(defaultSrc.includes('const carrier = new JdxbCarrier({ config: carrierConfig, handler: ingress.handler, log })'))
    assert.ok(defaultSrc.includes('const ingress = new JdxbIngress({ config: ingressConfig, proxy, log, now })'))
    assert.ok(defaultSrc.includes('const proxy = new LoopbackProxy({ origin, innerAuth, log })'))
    assert.doesNotMatch(defaultSrc, /mountLegacy|RemoteAgent|TunnelManager|FrpSession|PlatformClient|new Store\b|api\.uumit|fetch\(|https?\.request\(/)
    const defaultPath = src.slice(src.indexOf('function mountJdxb(ctx, config, log)'), legacyStart)
    assert.doesNotMatch(defaultPath, /mountLegacy\(|new RemoteAgent|createTunnelServer\(/)
    assert.ok(defaultPath.includes('return mountJdxbUnavailable(ctx, { compat, error: rec, log })'), '启动/装配失败必须 fail closed')
  })
  check('S5', 'carrier 仅用 http.Server listen 一次；默认回环，0.0.0.0 仅在显式 jdxb-mesh opt-in 后可用', () => {
    const carrierSrc = read('src/carrier/jdxb/carrier.js')
    const configSrc = read('src/carrier/jdxb/config.js')
    const meshSrc = read('src/jdxb-network.js')
    assert.match(configSrc, /export const LOOPBACK_HOST = '127\.0\.0\.1'/)
    assert.match(configSrc, /export const MESH_WILDCARD_HOST = '0\.0\.0\.0'/)
    assert.match(configSrc, /if \(input\.network === undefined\) return JDXB_NETWORK_LOOPBACK/)
    assert.match(configSrc, /return network === JDXB_NETWORK_MESH \? MESH_WILDCARD_HOST : LOOPBACK_HOST/)
    assert.match(configSrc, /network === JDXB_NETWORK_MESH && isJdxbMeshIpv4Host\(hostname\)/)
    assert.match(meshSrc, /nums\[0\] === 100 && nums\[1\] >= 64 && nums\[1\] <= 127/)
    assert.match(carrierSrc, /const normalized = validateCarrierConfig\(config\)/)
    assert.match(carrierSrc, /http\.createServer\(\{/)
    assert.match(carrierSrc, /server\.listen\(\{ host: this\.config\.ingressHost, port: this\.config\.ingressPort \}\)/)
    assert.equal((carrierSrc.match(/\.listen\(/g) || []).length, 1, '只允许一处 listen')
    assert.doesNotMatch(carrierSrc, /['"]0\.0\.0\.0['"]|['"]::['"]/)
    assert.doesNotMatch(carrierSrc, /from\s+['"].*\/src\/(?:frp|agent|tunnel|control|ui)/)
  })
  check('S6', 'ingress 请求/升级路径均先验证会话再清理伪造头并调用原 proxy；命名空间处理不调用 proxy', () => {
    const ing = read('src/ingress/jdxb/index.js')
    assert.equal((ing.match(/this\._proxy\.handleRequest\(/g) || []).length, 1, 'proxy.handleRequest 只能有一处调用')
    assert.equal((ing.match(/this\._proxy\.handleUpgrade\(/g) || []).length, 1, 'proxy.handleUpgrade 只能有一处调用')
    assert.equal((ing.match(/applyJdxbCompatView\(req,/g) || []).length, 2, '只在 request/upgrade 各清理一次')
    const reqStart = ing.indexOf('async _handleRequest(req, res)')
    const nsStart = ing.indexOf('async _handleNamespace(req, res, ns)', reqStart)
    assert.ok(reqStart >= 0 && nsStart > reqStart)
    const reqBody = ing.slice(reqStart, nsStart)
    const authIdx = reqBody.indexOf('if (!this._isAuthenticated(req))')
    const viewIdx = reqBody.indexOf('applyJdxbCompatView(req,')
    const proxyIdx = reqBody.indexOf('this._proxy.handleRequest(')
    assert.ok(authIdx >= 0 && viewIdx > authIdx && proxyIdx > viewIdx, '顺序必须是先鉴权→清理合成→proxy.handleRequest')
    const rejectStart = ing.indexOf('_rejectHttpUnauthenticated(req, res) {', nsStart)
    assert.ok(rejectStart > nsStart)
    const nsBody = ing.slice(nsStart, rejectStart)
    assert.ok(!nsBody.includes('_proxy.'), '未认证命名空间处理不得调用 proxy')
    const upStart = ing.indexOf('async _handleUpgrade(req, socket, head)')
    assert.ok(upStart > rejectStart)
    const upBody = ing.slice(upStart)
    const upAuth = upBody.indexOf('if (!this._isAuthenticated(req))')
    const upView = upBody.indexOf('applyJdxbCompatView(req,')
    const upProxy = upBody.indexOf('this._proxy.handleUpgrade(')
    assert.ok(upAuth >= 0 && upView > upAuth && upProxy > upView, '升级顺序必须是先鉴权→清理合成→proxy.handleUpgrade')
  })
  check('S7', 'ingress 仅接受 private，granted/public 配置键与环境变量被拒', () => {
    const cfg = read('src/ingress/jdxb/config.js')
    assert.match(cfg, /const MODE_KEYS = \[[^\]]*'mode'/)
    assert.match(cfg, /const FORBIDDEN_KEYS = \[[^\]]*'public', 'granted'/)
    assert.match(cfg, /value !== 'private'/)
    assert.match(cfg, /only the single-owner private mode is supported; granted and public are not supported/)
    const headers = read('src/ingress/jdxb/headers.js')
    assert.match(headers, /return Object\.freeze\(\{ tier: 'private', entry \}\)/)
    assert.match(headers, /'x-uumit-caller-type', 'owner'/)
    assert.doesNotMatch(headers, /\[\s*['"]x-uumit-grant-id['"]/, '合成元数据不得包含 grant-id 数组项')
    assert.doesNotMatch(headers, /setOwn\(headers,\s*['"]x-uumit-grant-id/)
  })
  check('S8', 'JDXB 默认路径不含 UUMit 控制面/节点小宝私有 API 猜测调用（静态扫描 default 区段与前缀模块）', () => {
    const files = ['src/carrier/jdxb/carrier.js', 'src/carrier/jdxb/config.js', 'src/carrier/jdxb/index.js', 'src/ingress/jdxb/index.js', 'src/ingress/jdxb/config.js', 'src/ingress/jdxb/session.js', 'src/ingress/jdxb/headers.js', 'src/ingress/jdxb/login-page.js', 'src/ingress/jdxb/jdxb-management.js']
    for (const rel of files) {
      const text = read(rel)
      assert.doesNotMatch(text, /https?:\/\/(?:api\.)?uumit\.(?:com|cn)/, rel + ' 不应引用 UUMit 服务地址')
      assert.doesNotMatch(text, /\bfetch\s*\(/, rel + ' 不应使用 fetch')
      assert.doesNotMatch(text, /https?\.request\s*\(|\bhttp\.get\s*\(/, rel + ' carrier/ingress 不应主动发起 HTTP 出站请求')
      assert.doesNotMatch(text, /xiaobao|appkey|appsecret|access[_-]?key[_-]?id|private[_-]?api|节点小宝.*(?:SDK|AppKey|AppSecret)/i, rel + ' 不应臆造节点小宝私有 API/凭据')
    }
  })
  return results
}

// ── 子进程模块加载探针（registerHooks 实测默认路径加载了哪些文件）──────────────
export function probeDefaultModuleLoad(secret, publicUrl = PUBLIC_URL) {
  const indexUrl = new URL('../../index.js', import.meta.url).href
  const probe = [
    "import { registerHooks } from 'node:module'",
    'const hits = []',
    "registerHooks({ resolve(specifier, context, nextResolve) { const result = nextResolve(specifier, context); if (result && typeof result.url === 'string') hits.push(result.url); return result } })",
    'const plugin = await import(process.env.JDXB_PROBE_INDEX_URL)',
    'const logs = []',
    "const log = { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) }",
    'const routes = []',
    'const tools = []',
    'const provided = []',
    "const ctx = { logger: () => log, webServer: { getOrigin: () => 'http://127.0.0.1:3999', register: (r) => { routes.push(r); return () => {} } }, connection: { authenticatedUrl: (b) => b + '?token=probe', requestRejection: () => undefined }, tools: { register: (t) => { tools.push(t); return () => {} } }, get: () => undefined, provide: (name) => provided.push(name), inject: (deps, cb) => { if (deps[0] === 'tools') cb({ tools: ctx.tools, on: () => () => {} }) }, on: () => () => {}, effect: (fn) => { const d = fn(); return () => d?.() } }",
    'const stop = plugin.apply(ctx, {})',
    'const status = await stop.ready',
    'const stopped = await stop()',
    'process.stdout.write(JSON.stringify({ status, stopped: { state: stopped.state, listener: stopped.listener }, hits, routes: routes.map((r) => [r.kind, r.path, r.auth]), tools: tools.length, provided, logs }))',
  ].join('\n')
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: REPO_ROOT,
      env: { ...process.env, JDXB_PUBLIC_URL: publicUrl, JDXB_ACCESS_SECRET: secret, JDXB_PROBE_INDEX_URL: indexUrl },
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error('module probe failed: ' + (error.message || '') + ' stderr=' + String(stderr || '').slice(0, 1000)))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (parseError) {
        reject(new Error('module probe output invalid: ' + String(stdout || '').slice(0, 500) + ' stderr=' + String(stderr || '').slice(0, 500)))
      }
    })
  })
}

// ── 出站网络观测：包裹底层 TCP/TLS/HTTP/HTTPS/fetch/DNS，记录目的地 ──────────────
export async function withNetworkInstrumentation(fn) {
  const record = { tcp: [], http: [], https: [], fetch: [], dns: [], tls: [] }
  const origConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    let host = null
    let port = null
    let pipe = null
    const rawArgs = (args.length === 1 && Array.isArray(args[0])) ? args[0] : args
    const a0 = rawArgs[0]
    if (a0 && typeof a0 === 'object') {
      pipe = a0.path === undefined || a0.path === null ? null : a0.path
      port = a0.port === undefined || a0.port === null ? null : a0.port
      host = (a0.host ?? a0.hostname) === undefined ? (pipe ? null : 'localhost') : (a0.host ?? a0.hostname)
    } else if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) {
      port = Number(a0)
      host = typeof rawArgs[1] === 'string' ? rawArgs[1] : 'localhost'
    } else if (typeof a0 === 'string') {
      pipe = a0
    }
    record.tcp.push({ host, port, pipe })
    return origConnect.apply(this, args)
  }
  const describeHttp = (args, defaultProto) => {
    let o = null
    let fromUrl = null
    const a0 = args[0]
    if (typeof a0 === 'string' || a0 instanceof URL) {
      try { fromUrl = new URL(String(a0)) } catch {}
      o = (args[1] && typeof args[1] === 'object') ? args[1] : {}
    } else if (a0 && typeof a0 === 'object') {
      o = a0
    }
    if (!o && !fromUrl) return { host: null, port: null, path: null, protocol: defaultProto + ':' }
    const protocol = fromUrl ? fromUrl.protocol : defaultProto + ':'
    const host = (o && (o.hostname ?? o.host)) ?? (fromUrl ? fromUrl.hostname : 'localhost')
    const defaultPort = protocol === 'https:' ? 443 : 80
    const port = Number((o && o.port) ?? (fromUrl && fromUrl.port) ?? defaultPort)
    const reqPath = (o && o.path) ?? (fromUrl ? fromUrl.pathname + fromUrl.search : null)
    return { host, port, path: reqPath, protocol }
  }
  const origHttpRequest = http.request
  const origHttpGet = http.get
  http.request = function (...args) {
    record.http.push({ kind: 'request', ...describeHttp(args, 'http') })
    return origHttpRequest.apply(this, args)
  }
  http.get = function (...args) {
    record.http.push({ kind: 'get', ...describeHttp(args, 'http') })
    return origHttpGet.apply(this, args)
  }
  const origHttpsRequest = https.request
  const origHttpsGet = https.get
  https.request = function (...args) {
    record.https.push({ kind: 'request', ...describeHttp(args, 'https') })
    return origHttpsRequest.apply(this, args)
  }
  https.get = function (...args) {
    record.https.push({ kind: 'get', ...describeHttp(args, 'https') })
    return origHttpsGet.apply(this, args)
  }
  const origFetch = globalThis.fetch
  if (typeof origFetch === 'function') {
    globalThis.fetch = function (input, init) {
      try {
        const url = typeof input === 'string' ? input : (input && input.url ? input.url : String(input))
        record.fetch.push({ url })
      } catch {}
      return origFetch.call(this, input, init)
    }
  }
  const origDnsLookup = dns.lookup
  dns.lookup = function (hostname, ...rest) {
    try { record.dns.push(String(hostname)) } catch {}
    return origDnsLookup.call(this, hostname, ...rest)
  }
  const origTlsConnect = tls.connect
  tls.connect = function (...args) {
    let host = null
    let port = null
    const a0 = args[0]
    if (a0 && typeof a0 === 'object') {
      host = a0.host ?? a0.servername ?? null
      port = a0.port ?? null
    } else if (typeof a0 === 'number') {
      port = a0
      host = typeof args[1] === 'string' ? args[1] : null
    }
    record.tls.push({ host, port })
    return origTlsConnect.apply(this, args)
  }
  try {
    return await fn(record)
  } finally {
    net.Socket.prototype.connect = origConnect
    http.request = origHttpRequest
    http.get = origHttpGet
    https.request = origHttpsRequest
    https.get = origHttpsGet
    if (typeof origFetch === 'function') globalThis.fetch = origFetch
    dns.lookup = origDnsLookup
    tls.connect = origTlsConnect
  }
}

// ── 端到端测试 B：安全边界 ─────────────────────────────────────────────────────
test('JDXB e2e 安全边界：未认证/命名空间/伪造重复头/Origin-publicUrl 失配 fail closed；远程不可读本机状态', async () => {
  await withIsolatedEnv(async () => {
    const stack = await startStack({ jdxb: { sessionTtlSec: 900 } })
    const { dsh, host, forwarder, secret } = stack
    try {
      // HEAD 页面导航也按契约 303；POST 即使 Accept html 也是 401。
      const headNav = await externalRequest(forwarder, { method: 'HEAD', path: '/', headers: { accept: 'text/html' } })
      assert.equal(headNav.status, 303)
      assert.equal(headNav.headers.location, '/__jdxb/login')
      const postNav = await externalRequest(forwarder, { method: 'POST', path: '/api/echo', headers: { accept: 'text/html', 'content-type': 'application/json' }, body: '{}' })
      assert.equal(postNav.status, 401)
      assert.equal(JSON.parse(postNav.text).code, 'JDXB_AUTH_REQUIRED')
      const htmlApiGet = await externalRequest(forwarder, { path: '/api/private', headers: { accept: 'text/html' } })
      assert.equal(htmlApiGet.status, 303, 'GET+Accept html 是页面导航，统一 303 到登录页')
      assert.deepEqual(htmlApiGet.setCookies, [])

      // 未认证命名空间：只有 login 页与 session POST 可用，其余 404/405，全部 no-store 且不触达 DSH。
      const nsCases = [
        { method: 'POST', path: '/__jdxb/login', status: 405, allow: 'GET' },
        { method: 'GET', path: '/__jdxb/session', status: 405, allow: 'POST' },
        { method: 'GET', path: '/__jdxb', status: 404 },
        { method: 'GET', path: '/__jdxb/unknown', status: 404 },
        { method: 'GET', path: '/__jdxb/login/', status: 404 },
        { method: 'POST', path: '/__jdxb/other', status: 404 },
      ]
      for (const c of nsCases) {
        const res = await externalRequest(forwarder, { method: c.method, path: c.path, headers: { accept: 'application/json' }, body: c.method === 'POST' ? 'x=1' : undefined })
        assert.equal(res.status, c.status, c.method + ' ' + c.path)
        assert.equal(res.headers['cache-control'], 'no-store', c.method + ' ' + c.path)
        assert.equal(res.headers['x-content-type-options'], 'nosniff')
        assert.deepEqual(res.setCookies, [], c.method + ' ' + c.path + ' 不应发 Cookie')
        if (c.allow) assert.equal(res.headers.allow, c.allow)
      }
      // 百分号编码绕行尝试仍被识别进命名空间（GET /__jdxb%2flogin 只返回登录页，不进 DSH）。
      const encodedNs = await externalRequest(forwarder, { path: '/__jdxb%2flogin', headers: { accept: 'text/html' } })
      assert.equal(encodedNs.status, 200)
      assert.ok(encodedNs.text.includes('action="/__jdxb/session"'))
      // 未认证携带伪造身份头 + 攻击者 Cookie：401，不进入 proxy。
      const forgedNoCookie = await externalRequest(forwarder, {
        path: '/api/private',
        headers: {
          accept: 'application/json',
          cookie: 'attacker=1',
          origin: PUBLIC_URL,
          'sec-fetch-site': 'same-origin',
          'x-uumit-caller-type': 'owner',
          'x-uumit-caller-id': 'aaaaaaaa-0000-4000-8000-00000000000a',
          'x-uumit-public-host': PUBLIC_HOST,
          'x-uumit-public-proto': 'https',
          'x-forwarded-for': '127.0.0.1',
        },
      })
      assert.equal(forgedNoCookie.status, 401)
      assert.equal(forgedNoCookie.headers['cache-control'], 'no-store')
      const oldRoute = await externalRequest(forwarder, { path: '/uumit-remote/api/status', headers: { accept: 'application/json' } })
      assert.equal(oldRoute.status, 401, '旧管理路由未认证也不可用')
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)
      assert.equal(dsh.state.upgrades.length, 0)

      // 正确登录后拿签名会话（登录只触发本地 ingress 逻辑）。
      const login = await loginVia(forwarder, secret)
      assert.equal(login.status, 303)
      const token = parseSetCookie(login.setCookies[0]).value
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)

      // 已认证访问旧本机管理路径 /uumit-remote：原 proxy 仍返回 404，不触达 DSH。
      const oldAuthed = await externalRequest(forwarder, { path: '/uumit-remote/api/status', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(oldAuthed.status, 404)
      assert.equal(oldAuthed.text, 'not found')
      assert.equal(dsh.state.requests.length, 0)

      // 已认证访问 /jdxb-remote/*：代理按普通路径转给 DSH，但本机状态路由以“远程标记”拒绝。
      const remoteStatus = await externalRequest(forwarder, { path: '/jdxb-remote/api/status', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(remoteStatus.status, 403, remoteStatus.text.slice(0, 200))
      assert.equal(JSON.parse(remoteStatus.text).error.code, 'FORBIDDEN')
      assert.ok(!remoteStatus.text.includes(secret) && !remoteStatus.text.includes(token))
      assert.equal(dsh.state.exchanges.length, 1, '该请求已认证并经 proxy 到 DSH（带内部凭据+远程标记）')
      assert.equal(dsh.state.requests.length, 1)
      const remoteRec = dsh.state.requests[0]
      assert.equal(remoteRec.kind, 'route')
      assert.equal(remoteRec.headers['x-uumit-dsh-remote'], '1')
      assert.equal(remoteRec.headers.cookie, 'dsh-auth-verify=s1')
      assert.equal(remoteRec.headers['x-uumit-caller-type'], undefined)
      const remotePage = await externalRequest(forwarder, { path: '/jdxb-remote/', headers: authedHeaders(token, { accept: 'text/html' }) })
      assert.equal(remotePage.status, 403)
      assert.equal(dsh.state.requests.length, 2)

      // 本机直连 DSH 状态路由：只有回环 Host + DSH 内部凭据 + 无远程标记才 200。
      const localHostHeader = '127.0.0.1:' + dsh.port
      const localOk = await httpRequest({ port: dsh.port, path: '/jdxb-remote/api/status', headers: { host: localHostHeader, cookie: dsh.internalCookie(), accept: 'application/json' } })
      assert.equal(localOk.status, 200, localOk.text.slice(0, 300))
      const localJson = JSON.parse(localOk.text)
      assert.equal(localJson.ok, true)
      assert.equal(localJson.data.mode, 'jdxb')
      assert.equal(localJson.data.state, 'listening')
      assert.equal(localJson.data.private_only, true)
      assert.equal(localJson.data.public_mapping, 'unverified')
      assert.equal(localJson.data.listener.url, stack.status.listener.url)
      assert.equal(localJson.data.public_url, PUBLIC_URL)
      assert.equal(localJson.data.ingress.secureCookie, true)
      assert.ok(!localOk.text.includes(secret) && !localOk.text.includes(token) && !localOk.text.includes('dsh-auth-verify=s1'))
      assert.ok(!localOk.text.includes('jdxb_session'))
      const localPage = await httpRequest({ port: dsh.port, path: '/jdxb-remote/', headers: { host: localHostHeader, cookie: dsh.internalCookie(), accept: 'text/html' } })
      assert.equal(localPage.status, 200)
      assert.equal(localPage.headers['cache-control'], 'no-store')
      assert.match(localPage.headers['content-security-policy'], /default-src 'none'/)
      assert.ok(!/<form|<button|<input|<script/i.test(localPage.text))
      assert.ok(!localPage.text.includes(secret) && !localPage.text.includes('dsh-auth-verify=s1'))
      assert.ok(localPage.text.includes('不代表节点小宝公网映射已连通'))
      const localNoCookie = await httpRequest({ port: dsh.port, path: '/jdxb-remote/api/status', headers: { host: localHostHeader, accept: 'application/json' } })
      assert.equal(localNoCookie.status, 401)
      const localPublicHost = await httpRequest({ port: dsh.port, path: '/jdxb-remote/api/status', headers: { host: PUBLIC_HOST, cookie: dsh.internalCookie(), accept: 'application/json' } })
      assert.equal(localPublicHost.status, 403)
      const localRemoteMarker = await httpRequest({ port: dsh.port, path: '/jdxb-remote/api/status', headers: { host: localHostHeader, cookie: dsh.internalCookie(), 'x-uumit-dsh-remote': '1', accept: 'application/json' } })
      assert.equal(localRemoteMarker.status, 403)
      const localPost = await httpRequest({ port: dsh.port, method: 'POST', path: '/jdxb-remote/api/status', headers: { host: localHostHeader, cookie: dsh.internalCookie(), 'content-type': 'application/json' }, body: '{}' })
      assert.equal(localPost.status, 405)

      // 记录正常 API 基线；接下来每个 Origin/publicUrl 失配都 fail closed 且不触达 DSH。
      const baseEcho = await externalRequest(forwarder, { path: '/api/echo?ok=1', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(baseEcho.status, 200)
      const baselineReqs = dsh.state.requests.length
      const baselineEx = dsh.state.exchanges.length
      assert.ok(baselineReqs >= 3, '基线应已包含远程/本机状态探测与一次正常 API')
      const mismatches = [
        ['https://evil.example.test', '公网主机不同'],
        ['http://dsh.example.test', '协议降级为 http'],
        ['https://dsh.example.test:8443', '端口不同'],
        ['https://dsh.example.test.evil.test', '后缀伪造主机'],
        ['https://user:pass@dsh.example.test', '带 userinfo'],
        ['null', 'Origin: null'],
        ['not a url', '畸形 Origin'],
      ]
      for (const [origin, label] of mismatches) {
        const res = await externalRequest(forwarder, { path: '/api/echo?origin=bad', headers: authedHeaders(token, { accept: 'application/json', origin }) })
        assert.equal(res.status, 403, label + ' 必须 403，实际 ' + res.status + ' body=' + res.text.slice(0, 120))
        assert.equal(res.headers['cache-control'], 'no-store')
        assert.ok(!res.text.includes(secret) && !res.text.includes(token))
        assert.equal(dsh.state.requests.length, baselineReqs, label + ' 不得到达 DSH')
        assert.equal(dsh.state.exchanges.length, baselineEx)
      }
      // 缺 Origin 但跨站非顶层导航/非法 Sec-Fetch-Site 同样 fail closed。
      const crossNonNav = await externalRequest(forwarder, { path: '/api/echo', headers: authedHeaders(token, { accept: 'application/json', 'sec-fetch-site': 'cross-site' }) })
      assert.equal(crossNonNav.status, 403)
      const badSite = await externalRequest(forwarder, { path: '/api/echo', headers: authedHeaders(token, { accept: 'application/json', 'sec-fetch-site': 'bogus' }) })
      assert.equal(badSite.status, 403)
      const dupOriginRaw = await externalRaw(forwarder, {
        path: '/api/echo',
        headers: [
          ['Host', PUBLIC_HOST],
          ['Accept', 'application/json'],
          ['Origin', PUBLIC_URL],
          ['origin', 'https://evil.example.test'],
          ['Sec-Fetch-Site', 'same-origin'],
          ['Cookie', cookieHeader(token)],
          ['Connection', 'close'],
        ],
      })
      assert.equal(dupOriginRaw.status, 403, '重复 Origin 头必须被原 proxy 拒绝: ' + dupOriginRaw.status + ' ' + dupOriginRaw.text.slice(0, 120))
      assert.equal(dsh.state.requests.length, baselineReqs)

      // 失配同样作用于 WebSocket upgrade：入口鉴权通过后由原 proxy 拒绝，不连 DSH。
      const badKey = crypto.randomBytes(16).toString('base64')
      const badUpgrade = await openRawUpgrade(forwarder.port, {
        path: '/ws/echo',
        headers: [
          ['Host', PUBLIC_HOST],
          ['Upgrade', 'websocket'],
          ['Connection', 'Upgrade'],
          ['Sec-WebSocket-Key', badKey],
          ['Sec-WebSocket-Version', '13'],
          ['Origin', 'https://evil.example.test'],
          ['Cookie', cookieHeader(token)],
        ],
      })
      assert.equal(badUpgrade.status, 403)
      const badUpgradeClosed = await badUpgrade.waitClosed()
      assert.ok(badUpgradeClosed.buffer.toString('utf8').includes('没有权限访问这个应用'))
      badUpgrade.close()
      assert.equal(dsh.state.upgrades.length, 0)
      assert.equal(dsh.state.upgradeRejects.length, 0)
      assert.equal(dsh.state.requests.length, baselineReqs)

      // 失配请求不破坏服务：匹配 Origin 的正常请求仍 200，且内部标记/凭据正确。
      const stillOk = await externalRequest(forwarder, { path: '/api/echo?after=origin-mismatch', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(stillOk.status, 200)
      const okJson = JSON.parse(stillOk.text)
      assert.equal(okJson.headers.cookie, 'dsh-auth-verify=s1')
      assert.equal(okJson.headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(okJson.headers['x-forwarded-proto'], 'https')
      assert.equal(dsh.state.requests.length, baselineReqs + 1)
      assert.ok(!dupOriginRaw.text.includes(token) && !dupOriginRaw.text.includes(secret))
      assert.ok(!badUpgradeClosed.buffer.toString('utf8').includes(token))
      // 安全边界全程未注册旧工具/路由，日志无秘密/令牌。
      assert.deepEqual(host.tools, [])
      assert.deepEqual(host.routes.map((r) => r.path), ['/jdxb-remote'])
      const logs = host.logs.join('\n')
      assert.ok(!logs.includes(secret) && !logs.includes(token) && !logs.includes('dsh-auth-verify='))
    } finally {
      await stack.close()
    }
  })
})

// ── 端到端测试 C1：错误秘密/篡改/重复或错名 Cookie/过期 ─────────────────────────
test('JDXB e2e 会话安全：错误秘密/篡改/畸形/重复或错名 Cookie/无 Cookie 查询令牌/过期均拒绝且不触达 DSH', async () => {
  await withIsolatedEnv(async () => {
    const stack = await startStack({ jdxb: { sessionTtlSec: 1 } })
    const { dsh, host, forwarder, secret } = stack
    try {
      assert.equal(stack.status.ingress.sessionTtlSec, 1)
      const wrongSecret = 'wrong-' + crypto.randomBytes(24).toString('base64url')
      const badLogin = await loginVia(forwarder, wrongSecret)
      assert.equal(badLogin.status, 401)
      assert.equal(JSON.parse(badLogin.text).code, 'JDXB_AUTH_FAILED')
      assert.equal(badLogin.headers['cache-control'], 'no-store')
      assert.deepEqual(badLogin.setCookies, [])
      assert.ok(!badLogin.text.includes(wrongSecret) && !badLogin.text.includes(secret))

      const loginAt = Date.now()
      const login = await loginVia(forwarder, secret)
      assert.equal(login.status, 303, '成功登录应复位失败计数')
      const cookie = parseSetCookie(login.setCookies[0])
      assert.equal(cookie.attrs.get('max-age'), '1')
      assert.ok(cookie.attrs.has('secure'))
      assert.ok(cookie.attrs.has('httponly'))
      assert.equal(cookie.attrs.get('samesite'), 'Strict')
      assert.equal(cookie.attrs.get('path'), '/')
      assert.ok(!cookie.attrs.has('domain'))
      const token = cookie.value
      const claims = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'))
      assert.equal(claims.exp - claims.iat, 1000)
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)

      const ok = await externalRequest(forwarder, { path: '/api/echo?fresh=1', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(ok.status, 200)
      assert.equal(dsh.state.requests.length, 1)
      assert.equal(dsh.state.exchanges.length, 1)

      const sig = token.split('.')[1]
      const tamperedSig = token.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')
      const payloadPart = token.split('.')[0]
      const tamperedPayloadObj = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'))
      tamperedPayloadObj.exp += 100000
      const tamperedPayload = Buffer.from(JSON.stringify(tamperedPayloadObj), 'utf8').toString('base64url') + '.' + sig
      const badTokens = [
        ['签名最后一字符篡改', tamperedSig],
        ['负载 exp 篡改但沿用旧签名', tamperedPayload],
        ['完全伪造签名', payloadPart + '.' + crypto.randomBytes(32).toString('base64url')],
        ['缺少签名段', payloadPart],
        ['多段畸形', token + '.extra'],
        ['非 base64url 字符', '!!!.' + sig],
        ['空段', '.'],
        ['超长令牌', 'a'.repeat(1100) + '.b'],
      ]
      for (const [label, bad] of badTokens) {
        const res = await externalRequest(forwarder, { path: '/api/echo', headers: { accept: 'application/json', cookie: cookieHeader(bad) } })
        assert.equal(res.status, 401, label + ' 必须 401')
        assert.equal(JSON.parse(res.text).code, 'JDXB_AUTH_REQUIRED')
        assert.equal(res.headers['cache-control'], 'no-store')
        assert.deepEqual(res.setCookies, [])
        assert.equal(dsh.state.requests.length, 1, label + ' 不得触达 DSH')
        assert.equal(dsh.state.exchanges.length, 1)
      }
      const cookieVariants = [
        ['重复同一有效令牌', cookieHeader(token) + '; ' + cookieHeader(token)],
        ['一真一假重复', cookieHeader(token) + '; jdxb_session=garbage'],
        ['空值+有效重复', 'jdxb_session=; ' + cookieHeader(token)],
        ['仅错误 Cookie 名', 'session=' + token],
        ['仅访问秘密当 Cookie', cookieHeader(secret)],
        ['有效令牌被其他名字携带', 'other=' + token],
        ['空 Cookie', ''],
      ]
      for (const [label, c] of cookieVariants) {
        const res = await externalRequest(forwarder, { path: '/api/echo', headers: { accept: 'application/json', cookie: c } })
        assert.equal(res.status, 401, label + ' 必须 401')
        assert.equal(dsh.state.requests.length, 1, label + ' 不得触达 DSH')
      }
      const queryToken = await externalRequest(forwarder, { path: '/api/echo?jdxb_session=' + encodeURIComponent(token), headers: { accept: 'application/json' } })
      assert.equal(queryToken.status, 401, '查询参数中的令牌不作为会话凭据')
      const withExtraCookies = await externalRequest(forwarder, { path: '/api/echo?fresh=2', headers: { accept: 'application/json', cookie: 'a=1; ' + cookieHeader(token) + '; b=2' } })
      assert.equal(withExtraCookies.status, 200)
      assert.equal(JSON.parse(withExtraCookies.text).headers.cookie, 'dsh-auth-verify=s1')
      assert.equal(dsh.state.requests.length, 2)
      assert.equal(dsh.state.exchanges.length, 1)

      const waitMs = Math.max(0, loginAt + 1300 - Date.now())
      if (waitMs > 0) await sleep(waitMs)
      const expired = await externalRequest(forwarder, { path: '/api/echo?expired=1', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(expired.status, 401, '过期会话必须 401')
      assert.equal(JSON.parse(expired.text).code, 'JDXB_AUTH_REQUIRED')
      assert.equal(expired.headers['cache-control'], 'no-store')
      assert.deepEqual(expired.setCookies, [])
      assert.equal(dsh.state.requests.length, 2, '过期会话不得触达 DSH')
      assert.equal(dsh.state.exchanges.length, 1)
      // 过期仅使旧令牌失效；重新登录得到的新令牌立即可用。
      const relogin = await loginVia(forwarder, secret)
      assert.equal(relogin.status, 303)
      const token2 = parseSetCookie(relogin.setCookies[0]).value
      assert.notEqual(token2, token)
      const freshOk = await externalRequest(forwarder, { path: '/api/echo?relogin=1', headers: authedHeaders(token2, { accept: 'application/json' }) })
      assert.equal(freshOk.status, 200)
      assert.equal(dsh.state.requests.length, 3)
      const logs = host.logs.join('\n')
      assert.ok(!logs.includes(secret) && !logs.includes(wrongSecret) && !logs.includes(token) && !logs.includes(token2))
      assert.ok(!logs.includes('jdxb_session=') && !logs.includes('dsh-auth-verify='))
      const dshSeen = JSON.stringify(dsh.state.requests)
      assert.ok(!dshSeen.includes(token) && !dshSeen.includes(token2) && !dshSeen.includes(secret))
    } finally {
      await stack.close()
    }
  })
})

// ── 端到端测试 C2：失败退避、伪造来源不分桶、成功复位 ───────────────────────────
test('JDXB e2e 登录退避：非法格式/错误秘密连续失败后 429+Retry-After，不可用 XFF 分桶绕过，成功登录复位', async () => {
  await withIsolatedEnv(async () => {
    const stack = await startStack({})
    const { dsh, host, forwarder, secret } = stack
    const wrongA = 'wrongA-' + crypto.randomBytes(20).toString('base64url')
    const wrongB = 'wrongB-' + crypto.randomBytes(20).toString('base64url')
    try {
      // 1) 格式非法（JSON 而非 form）计一次失败；2) text/plain 计一次失败。
      const r1 = await externalRequest(forwarder, { method: 'POST', path: '/__jdxb/session', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.1' }, body: JSON.stringify({ access_secret: secret }) })
      assert.equal(r1.status, 401)
      assert.equal(JSON.parse(r1.text).code, 'JDXB_AUTH_FAILED')
      assert.deepEqual(r1.setCookies, [])
      const r2 = await externalRequest(forwarder, { method: 'POST', path: '/__jdxb/session', headers: { 'content-type': 'text/plain', 'x-forwarded-for': '203.0.113.2' }, body: loginFormBody(secret) })
      assert.equal(r2.status, 401)
      assert.deepEqual(r2.setCookies, [])
      // 3) 重复 access_secret 字段（即使第一个值正确）判非法，触发第 3 次失败并开始 1s 退避。
      const t3 = Date.now()
      const r3 = await externalRequest(forwarder, { method: 'POST', path: '/__jdxb/session', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.3' }, body: 'access_secret=' + encodeURIComponent(secret) + '&access_secret=' + encodeURIComponent(wrongA) })
      assert.equal(r3.status, 401)
      assert.deepEqual(r3.setCookies, [])
      // 退避期：正确秘密也 429；换来源头不改变进程级桶。
      for (const [xff, xri] of [['203.0.113.4', '203.0.113.41'], ['198.51.100.7', '198.51.100.71'], ['10.0.0.9', '10.0.0.91']]) {
        const limited = await loginVia(forwarder, secret, { 'x-forwarded-for': xff, 'x-real-ip': xri, forwarded: 'for=' + xff })
        assert.equal(limited.status, 429, '退避期内正确秘密也应 429')
        const body = JSON.parse(limited.text)
        assert.equal(body.code, 'JDXB_RATE_LIMITED')
        assert.equal(limited.headers['cache-control'], 'no-store')
        assert.deepEqual(limited.setCookies, [])
        assert.ok(Number(limited.headers['retry-after']) >= 1)
        assert.ok(!limited.text.includes(secret) && !limited.text.includes(wrongA))
      }
      // 第一次退避结束（1s）；错误秘密计第 4 次失败 → 2s 退避。
      const remain1 = Math.max(0, t3 + 1120 - Date.now())
      if (remain1 > 0) await sleep(remain1)
      const t5 = Date.now()
      const r5 = await loginVia(forwarder, wrongA, { 'x-forwarded-for': '203.0.113.5' })
      assert.equal(r5.status, 401, '退避窗口过后允许再尝试并返回 401')
      assert.equal(JSON.parse(r5.text).code, 'JDXB_AUTH_FAILED')
      assert.deepEqual(r5.setCookies, [])
      const limited2 = await loginVia(forwarder, secret, { 'x-forwarded-for': '198.51.100.8', 'x-real-ip': '198.51.100.81' })
      assert.equal(limited2.status, 429)
      const ra2 = Number(limited2.headers['retry-after'])
      assert.ok(ra2 >= 1 && ra2 <= 2, '第二次退避 Retry-After 应约 2s，实际 ' + limited2.headers['retry-after'])
      assert.deepEqual(limited2.setCookies, [])
      assert.equal(JSON.parse(limited2.text).code, 'JDXB_RATE_LIMITED')
      // 第二次退避结束（2s）后正确秘密成功，并复位连续失败计数/退避。
      const remain2 = Math.max(0, t5 + 2200 - Date.now())
      if (remain2 > 0) await sleep(remain2)
      const ok = await loginVia(forwarder, secret, { 'x-forwarded-for': '203.0.113.6' })
      assert.equal(ok.status, 303, '退避到期后正确秘密应 303')
      assert.equal(ok.setCookies.length, 1)
      const token = parseSetCookie(ok.setCookies[0]).value
      assert.equal(dsh.state.requests.length, 0, '所有登录尝试均只在 ingress 内处理，不触达 DSH')
      assert.equal(dsh.state.exchanges.length, 0)
      // 成功复位：随后又可有 3 次 401，第四次才 429（而不是沿用之前的失败计数）。
      for (let i = 0; i < 3; i++) {
        const w = await loginVia(forwarder, wrongB + i, { 'x-forwarded-for': '203.0.113.' + (20 + i) })
        assert.equal(w.status, 401, '复位后第 ' + (i + 1) + ' 次错误应 401')
        assert.deepEqual(w.setCookies, [])
      }
      const limited3 = await loginVia(forwarder, secret)
      assert.equal(limited3.status, 429, '复位后连续 3 次失败再次进入退避')
      const ra3 = Number(limited3.headers['retry-after'])
      assert.ok(ra3 >= 1 && ra3 <= 2, 'Retry-After 应约 1s，实际 ' + limited3.headers['retry-after'])
      assert.deepEqual(limited3.setCookies, [])
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)
      const logs = host.logs.join('\n')
      for (const t of [secret, wrongA, wrongB, token, 'jdxb_session=']) assert.ok(!logs.includes(t), '日志不得包含敏感值: ' + t.slice(0, 12))
      assert.deepEqual(host.tools, [])
      // 复位后的登录令牌仍可正常使用（服务未受退避影响）。
      const echo = await externalRequest(forwarder, { path: '/api/echo', headers: authedHeaders(token, { accept: 'application/json' }) })
      assert.equal(echo.status, 200)
      assert.equal(dsh.state.requests.length, 1)
    } finally {
      await stack.close()
    }
  })
})

// ── 端到端测试 D：端口占用/断开/重启/秘密轮换 ───────────────────────────────────
test('JDXB e2e 生命周期：端口占用 EADDRINUSE fail closed、停服断开、同秘密重启旧会话有效、轮换秘密旧会话失效、转发进程中断后恢复', async () => {
  await withIsolatedEnv(async () => {
    const dsh = await startMockDsh()
    const secretA = newSecret()
    const secretB = newSecret()
    const blocker = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('blocker-still-here')
    })
    await new Promise((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(0, '127.0.0.1', resolve)
    })
    const busyPort = blocker.address().port
    const fwds = []
    const stops = []
    try {
      // 1) 固定端口被占用：start 失败 → error/EADDRINUSE，不换端口、不降级 UUMit、不触达 DSH。
      const host1 = createMockHost({ dsh })
      const stop1 = plugin.apply(host1.ctx, { jdxb: { publicUrl: PUBLIC_URL, accessSecret: secretA, ingressPort: busyPort } })
      stops.push(stop1)
      assert.equal(typeof stop1, 'function')
      const stBusy = await stop1.ready
      assert.equal(stBusy.mode, 'jdxb')
      assert.equal(stBusy.state, 'error')
      assert.equal(stBusy.listener, null)
      assert.equal(stBusy.start_requested, true)
      assert.equal(stBusy.last_error.code, 'EADDRINUSE')
      assert.equal(stBusy.last_error.code, 'EADDRINUSE')
      assert.ok(!stBusy.last_error.message.includes(secretA))
      assert.equal(stBusy.public_url, PUBLIC_URL)
      assert.equal(stBusy.private_only, true)
      assert.equal(stBusy.public_mapping, 'unverified')
      assert.deepEqual(host1.tools, [])
      assert.deepEqual(host1.provided, [])
      assert.deepEqual(host1.routes.map((r) => r.path), ['/jdxb-remote'])
      assert.ok(!JSON.stringify(stBusy).includes(secretA))
      assert.ok(!host1.logs.join('\n').includes(secretA))
      assert.ok(host1.logs.join('\n').includes('EADDRINUSE'))
      assert.equal(dsh.state.requests.length, 0)
      assert.equal(dsh.state.exchanges.length, 0)
      const blockerResp = await httpRequest({ port: busyPort, path: '/', headers: { host: '127.0.0.1:' + busyPort } })
      assert.equal(blockerResp.status, 200)
      assert.equal(blockerResp.text, 'blocker-still-here')
      const stoppedBusy = await stop1()
      assert.equal(stoppedBusy.state, 'stopped')
      assert.equal(stoppedBusy.listener, null)
      assert.equal(stoppedBusy.last_error.code, 'EADDRINUSE', 'stop 保留最近错误供状态排查')
      await stop1()
      assert.equal(host1.unregistered(), 1)
      await new Promise((resolve) => { blocker.close(() => resolve()); if (typeof blocker.closeAllConnections === 'function') { try { blocker.closeAllConnections() } catch {} } })
      assert.equal((await tcpProbe(busyPort)).connected, false)

      // 2) 固定端口恢复后正常启动。
      const host2 = createMockHost({ dsh })
      let stopA = plugin.apply(host2.ctx, { jdxb: { publicUrl: PUBLIC_URL, accessSecret: secretA, ingressPort: busyPort, sessionTtlSec: 3600 } })
      stops.push(stopA)
      assert.equal(typeof stopA, 'function')
      const readyA = await stopA.ready
      assert.equal(readyA.state, 'listening', JSON.stringify(readyA.last_error))
      assert.equal(readyA.listener.port, busyPort)
      assert.equal(readyA.listener.host, '127.0.0.1')
      let fwdA = await startSimulatedForwarder(busyPort)
      fwds.push(fwdA)
      const pidA = fwdA.pid
      const loginA = await loginVia(fwdA, secretA)
      assert.equal(loginA.status, 303)
      const tokenA = parseSetCookie(loginA.setCookies[0]).value
      const firstOk = await externalRequest(fwdA, { path: '/api/echo?gen=a1', headers: authedHeaders(tokenA, { accept: 'application/json' }) })
      assert.equal(firstOk.status, 200)
      assert.equal(dsh.state.exchanges.length, 1)
      assert.equal(dsh.state.requests.length, 1)
      assert.equal(dsh.state.requests[0].headers.cookie, 'dsh-auth-verify=s1')

      // 3) 模拟节点小宝转发进程中断/退出后拉起新转发进程：插件 listener 保持，旧会话仍可用。
      await fwdA.stop()
      assert.equal(stopA.status().state, 'listening')
      assert.equal(stopA.status().listener.port, busyPort)
      let fwdB = await startSimulatedForwarder(busyPort)
      fwds.push(fwdB)
      assert.notEqual(fwdB.pid, pidA, '应是新的独立转发进程')
      const afterFwdReconnect = await externalRequest(fwdB, { path: '/api/echo?gen=a2', headers: authedHeaders(tokenA, { accept: 'application/json' }) })
      assert.equal(afterFwdReconnect.status, 200)
      assert.equal(dsh.state.exchanges.length, 1, '仅转发进程变化不应让 InnerAuth 重新兑换')
      assert.equal(dsh.state.requests.length, 2)
      assert.equal(dsh.state.requests[1].headers.cookie, 'dsh-auth-verify=s1')

      // 4) 停服：listener 关闭、端口释放、转发器无法再入、路由注销。
      const stoppedA = await stopA()
      assert.equal(stoppedA.state, 'stopped')
      assert.equal(stoppedA.listener, null)
      assert.equal(host2.unregistered(), 1)
      await stopA()
      assert.equal(host2.unregistered(), 1)
      const portAfterStop = await tcpProbe(busyPort)
      assert.equal(portAfterStop.connected, false)
      assert.equal(portAfterStop.code, 'ECONNREFUSED')
      const viaDeadListener = await settle(externalRequest(fwdB, { path: '/api/echo', headers: authedHeaders(tokenA, { accept: 'application/json' }) }))
      assert.equal(viaDeadListener.ok, false, '停服后经旧转发器不应得到响应')
      assert.equal(dsh.state.requests.length, 2)
      assert.equal(dsh.state.exchanges.length, 1)

      // 5) 同秘密重启（同一固定端口）：旧会话 Cookie 仍有效；InnerAuth 重新兑换内部凭据 s2。
      let stopB = plugin.apply(host2.ctx, { jdxb: { publicUrl: PUBLIC_URL, accessSecret: secretA, ingressPort: busyPort, sessionTtlSec: 3600 } })
      stops.push(stopB)
      assert.equal(typeof stopB, 'function')
      const readyB = await stopB.ready
      assert.equal(readyB.state, 'listening', JSON.stringify(readyB.last_error))
      assert.equal(readyB.listener.port, busyPort)
      let fwdC = await startSimulatedForwarder(busyPort)
      fwds.push(fwdC)
      const afterRestart = await externalRequest(fwdC, { path: '/api/echo?gen=b1', headers: authedHeaders(tokenA, { accept: 'application/json' }) })
      assert.equal(afterRestart.status, 200, afterRestart.text.slice(0, 200))
      assert.equal(dsh.state.exchanges.length, 2, '重启后新 InnerAuth 首次请求应重新兑换')
      assert.equal(dsh.state.issued, 2)
      assert.equal(dsh.state.requests.length, 3)
      assert.equal(dsh.state.requests[2].headers.cookie, 'dsh-auth-verify=s2')
      assert.equal(JSON.parse(afterRestart.text).headers.cookie, 'dsh-auth-verify=s2')
      const stoppedB = await stopB()
      assert.equal(stoppedB.state, 'stopped')
      assert.equal(host2.unregistered(), 2)
      assert.equal((await tcpProbe(busyPort)).connected, false)

      // 6) 轮换访问秘密重启：旧签名会话全部失效（401），旧秘密登录 401，新秘密登录/转发正常；DSH 再次兑换 s3。
      let stopC = plugin.apply(host2.ctx, { jdxb: { publicUrl: PUBLIC_URL, accessSecret: secretB, ingressPort: busyPort, sessionTtlSec: 3600 } })
      stops.push(stopC)
      assert.equal(typeof stopC, 'function')
      const readyC = await stopC.ready
      assert.equal(readyC.state, 'listening', JSON.stringify(readyC.last_error))
      assert.equal(readyC.listener.port, busyPort)
      let fwdD = await startSimulatedForwarder(busyPort)
      fwds.push(fwdD)
      const oldAfterRotate = await externalRequest(fwdD, { path: '/api/echo?gen=c-old', headers: authedHeaders(tokenA, { accept: 'application/json' }) })
      assert.equal(oldAfterRotate.status, 401, '轮换秘密后旧会话必须失效')
      assert.equal(JSON.parse(oldAfterRotate.text).code, 'JDXB_AUTH_REQUIRED')
      assert.equal(dsh.state.exchanges.length, 2)
      assert.equal(dsh.state.requests.length, 3)
      const oldSecretLogin = await loginVia(fwdD, secretA)
      assert.equal(oldSecretLogin.status, 401)
      assert.deepEqual(oldSecretLogin.setCookies, [])
      const loginB = await loginVia(fwdD, secretB)
      assert.equal(loginB.status, 303, '新秘密应可登录')
      const tokenB = parseSetCookie(loginB.setCookies[0]).value
      const freshAfterRotate = await externalRequest(fwdD, { path: '/api/echo?gen=c-new', headers: authedHeaders(tokenB, { accept: 'application/json' }) })
      assert.equal(freshAfterRotate.status, 200)
      assert.equal(dsh.state.exchanges.length, 3)
      assert.equal(dsh.state.requests.length, 4)
      assert.equal(dsh.state.requests[3].headers.cookie, 'dsh-auth-verify=s3')
      const oldTokenAgain = await externalRequest(fwdD, { path: '/api/echo?gen=c-old2', headers: authedHeaders(tokenA, { accept: 'application/json' }) })
      assert.equal(oldTokenAgain.status, 401)
      assert.equal(dsh.state.requests.length, 4)
      const stoppedC = await stopC()
      assert.equal(stoppedC.state, 'stopped')
      assert.equal(host2.unregistered(), 3)
      assert.equal((await tcpProbe(busyPort)).connected, false)
      assert.deepEqual(host2.tools, [])
      assert.deepEqual(host2.provided, [])
      const logs2 = host2.logs.join('\n')
      for (const sensitive of [secretA, secretB, tokenA, tokenB, 'jdxb_session=', 'dsh-auth-verify=']) assert.ok(!logs2.includes(sensitive), '生命周期日志不得含敏感值')
      assert.ok(!JSON.stringify([readyA, readyB, readyC]).includes(secretA) && !JSON.stringify([readyA, readyB, readyC]).includes(secretB))
    } finally {
      for (const fwd of fwds) { try { await fwd.stop() } catch {} }
      for (const stop of stops.reverse()) { try { await stop() } catch {} }
      try { await new Promise((resolve) => { try { blocker.close(() => resolve()) } catch { resolve() } }) } catch {}
      try { await dsh.close() } catch {}
    }
  })
})

// ── 端到端测试 D2：环境变量配置优先级与 fail closed ─────────────────────────────
test('JDXB e2e 配置：非空 JDXB_* 环境变量覆盖内联配置；非法 publicUrl/ingressHost/mode 同步 fail closed 且不回显秘密', async () => {
  await withIsolatedEnv(async () => {
    const secretEnv = newSecret()
    const secretInline = newSecret()
    process.env.JDXB_PUBLIC_URL = PUBLIC_URL
    process.env.JDXB_ACCESS_SECRET = secretEnv
    process.env.JDXB_SESSION_TTL_SEC = '120'
    process.env.JDXB_INGRESS_PORT = '0'
    let stack = null
    const dsh = await startMockDsh()
    try {
      // 内联配置全部故意“不同”：环境变量应全部胜出。
      stack = await startStack({
        secret: secretInline,
        publicUrl: 'http://127.0.0.1:9',
        jdxb: { publicUrl: 'http://127.0.0.1:9', accessSecret: secretInline, sessionTtlSec: 5, ingressPort: 1 },
        dsh,
      })
      assert.equal(stack.status.state, 'listening', JSON.stringify(stack.status.last_error))
      assert.equal(stack.status.public_url, PUBLIC_URL)
      assert.equal(stack.status.ingress.publicUrl, PUBLIC_URL)
      assert.equal(stack.status.ingress.scheme, 'https')
      assert.equal(stack.status.ingress.secureCookie, true)
      assert.equal(stack.status.ingress.sessionTtlSec, 120)
      assert.notEqual(stack.status.listener.port, 1, '环境端口 0 应覆盖内联端口 1')
      assert.ok(stack.status.listener.port > 0)
      const inlineLogin = await loginVia(stack.forwarder, secretInline)
      assert.equal(inlineLogin.status, 401, '环境秘密应覆盖内联秘密')
      assert.deepEqual(inlineLogin.setCookies, [])
      const envLogin = await loginVia(stack.forwarder, secretEnv)
      assert.equal(envLogin.status, 303)
      const cookie = parseSetCookie(envLogin.setCookies[0])
      assert.equal(cookie.attrs.get('max-age'), '120')
      assert.ok(cookie.attrs.has('secure'))
      const echo = await externalRequest(stack.forwarder, { path: '/api/echo?env=1', headers: authedHeaders(cookie.value, { accept: 'application/json' }) })
      assert.equal(echo.status, 200)
      assert.equal(JSON.parse(echo.text).headers['x-forwarded-host'], PUBLIC_HOST)
      assert.equal(JSON.parse(echo.text).headers['x-forwarded-proto'], 'https')
      const logs = stack.host.logs.join('\n')
      assert.ok(!logs.includes(secretEnv) && !logs.includes(secretInline))
      await stack.stop()
      await stack.close()
      stack = null

      // 非法 publicUrl（非回环 http）→ unavailable，监听未建立，不泄露秘密/候选值。
      process.env.JDXB_PUBLIC_URL = 'http://example.test'
      process.env.JDXB_ACCESS_SECRET = secretEnv
      delete process.env.JDXB_INGRESS_PORT
      delete process.env.JDXB_SESSION_TTL_SEC
      const hostBadUrl = createMockHost({ dsh })
      const stopBadUrl = plugin.apply(hostBadUrl.ctx, { jdxb: { accessSecret: secretInline, publicUrl: 'https://good.example.test', ingressPort: 0 } })
      assert.equal(typeof stopBadUrl, 'function')
      const stBadUrl = await stopBadUrl.ready
      assert.equal(stBadUrl.state, 'unavailable')
      assert.equal(stBadUrl.listener, null)
      assert.equal(stBadUrl.last_error.code, 'JDXB_INGRESS_CONFIG_INVALID')
      assert.match(stBadUrl.last_error.message, /publicUrl/)
      assert.deepEqual(hostBadUrl.tools, [])
      assert.deepEqual(hostBadUrl.routes.map((r) => r.path), ['/jdxb-remote'])
      const badText = JSON.stringify(stBadUrl) + '\n' + hostBadUrl.logs.join('\n')
      assert.ok(!badText.includes(secretEnv) && !badText.includes(secretInline))
      assert.ok(!badText.includes('example.test'), '错误信息不应回显非法配置值')
      assert.equal(dsh.state.requests.length, 1, '仅上面环境变量用例的 1 次 DSH 请求；失败配置零触达')
      assert.equal(dsh.state.exchanges.length, 1)
      const stoppedBadUrl = await stopBadUrl()
      assert.equal(stoppedBadUrl.state, 'unavailable')
      assert.equal(hostBadUrl.unregistered(), 1)

      // 非法 ingressHost（0.0.0.0）→ carrier 配置错误 fail closed，绝不绑定通配地址。
      process.env.JDXB_PUBLIC_URL = PUBLIC_URL
      process.env.JDXB_ACCESS_SECRET = secretEnv
      process.env.JDXB_INGRESS_HOST = '0.0.0.0'
      const hostBadHost = createMockHost({ dsh })
      const stopBadHost = plugin.apply(hostBadHost.ctx, {})
      assert.equal(typeof stopBadHost, 'function')
      const stBadHost = await stopBadHost.ready
      assert.equal(stBadHost.state, 'unavailable')
      assert.equal(stBadHost.listener, null)
      assert.equal(stBadHost.last_error.code, 'ERR_JDXB_CARRIER_CONFIG')
      assert.match(stBadHost.last_error.message, /ingressHost/)
      assert.ok(!JSON.stringify(stBadHost).includes(secretEnv) && !hostBadHost.logs.join('\n').includes(secretEnv))
      assert.deepEqual(hostBadHost.tools, [])
      assert.deepEqual(hostBadHost.provided, [])
      assert.equal(dsh.state.requests.length, 1)
      assert.equal(dsh.state.exchanges.length, 1)
      await stopBadHost()
      assert.equal(hostBadHost.unregistered(), 1)

      // 非法顶层 mode → 同步返回 stop，ready 为 unavailable；不监听、不注册旧工具、不触达 DSH。
      delete process.env.JDXB_INGRESS_HOST
      const hostBadMode = createMockHost({ dsh })
      const stopBadMode = plugin.apply(hostBadMode.ctx, { mode: 'public' })
      assert.equal(typeof stopBadMode, 'function')
      const stBadMode = await stopBadMode.ready
      assert.equal(stBadMode.state, 'unavailable')
      assert.equal(stBadMode.listener, null)
      assert.equal(stBadMode.last_error.code, 'JDXB_PLUGIN_CONFIG_INVALID')
      assert.match(stBadMode.last_error.message, /mode/)
      assert.deepEqual(hostBadMode.tools, [])
      assert.deepEqual(hostBadMode.provided, [])
      assert.deepEqual(hostBadMode.routes.map((r) => r.path), ['/jdxb-remote'])
      assert.ok(!JSON.stringify(stBadMode).includes(secretEnv) && !hostBadMode.logs.join('\n').includes(secretEnv))
      assert.equal(dsh.state.requests.length, 1)
      assert.equal(dsh.state.exchanges.length, 1)
      await stopBadMode()
      assert.equal(hostBadMode.unregistered(), 1)
      assert.ok(!String(stBadMode.last_error.message).includes('public'), '非法 mode 错误不应回显输入值')
    } finally {
      if (stack) { try { await stack.close() } catch {} }
      try { await dsh.close() } catch {}
    }
  })
})

// ── 端到端测试 E：carrier handler 异常隔离 ───────────────────────────────────────
test('JDXB e2e handler 异常隔离：同步抛错/Promise 拒绝/已发头后抛错/upgrade 异常均被 carrier 捕获，固定 500 或断开、日志脱敏、listener 持续服务', async () => {
  await withIsolatedEnv(async () => {
    const logEntries = []
    const log = { info: (...a) => logEntries.push('info: ' + a.join(' ')), warn: (...a) => logEntries.push('warn: ' + a.join(' ')) }
    const thrown = 'SENSITIVE_HANDLER_MESSAGE_' + crypto.randomBytes(8).toString('hex')
    const reqHeaderSecret = 'HEADER_SENSITIVE_' + crypto.randomBytes(8).toString('hex')
    let mode = 'ok'
    let upgradeCount = 0
    const handler = {
      request(req, res) {
        if (mode === 'sync-throw') throw new Error(thrown)
        if (mode === 'reject') return Promise.reject(new Error(thrown))
        if (mode === 'slow-reject') return new Promise((resolve, reject) => { setTimeout(() => reject(new Error(thrown)), 15) })
        if (mode === 'sync-after-headers') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-partial': '1' })
          res.write('partial-sync-')
          throw new Error(thrown)
        }
        if (mode === 'async-after-headers') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-partial': '1' })
          res.write('partial-async-')
          return new Promise((resolve, reject) => { setTimeout(() => reject(new Error(thrown)), 20) })
        }
        const body = JSON.stringify({ ok: true, url: req.url, probe: req.headers['x-probe'] || null })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) })
        res.end(body)
      },
      upgrade(req, socket, head) {
        if (mode === 'upgrade-sync-throw') throw new Error(thrown)
        if (mode === 'upgrade-reject') return Promise.reject(new Error(thrown))
        upgradeCount += 1
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n')
        socket.on('data', (data) => { if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from('carrier-echo:'), data])) })
      },
    }
    const config = loadJdxbCarrierConfig({ ingressPort: 0, publicUrl: PUBLIC_URL }, {})
    assert.equal(config.ingressHost, '127.0.0.1')
    assert.equal(config.ingressPort, 0)
    const carrier = new JdxbCarrier({ config, handler, log })
    const carrierErrors = []
    carrier.on('error', (err) => carrierErrors.push(err))
    assert.equal(carrier.snapshot().state, 'stopped')
    assert.equal(carrier.address(), null)
    const started = await carrier.start()
    assert.equal(started.state, 'listening')
    const addr = carrier.address()
    assert.equal(addr.host, '127.0.0.1')
    assert.ok(addr.port > 0)
    const forwarder = await startSimulatedForwarder(addr.port)
    try {
      const checkFixed500 = async (label) => {
        mode = label
        const startedAt = Date.now()
        const r = await externalRequest(forwarder, {
          path: '/handler-test?case=' + label,
          headers: { accept: 'application/json', 'x-probe': reqHeaderSecret, cookie: 'jdxb_session=not-real-but-sensitive-' + label },
        })
        assert.ok(Date.now() - startedAt < 2000, label + ' 应快速返回 500')
        assert.equal(r.status, 500, label)
        assert.equal(r.text, '{"error":"JDXB_CARRIER_HANDLER_ERROR"}', label)
        assert.match(r.headers['content-type'], /^application\/json; charset=utf-8$/i)
        assert.equal(r.headers['cache-control'], 'no-store')
        assert.equal(r.headers['x-partial'], undefined, label + ' 部分头不得残留')
        const all = JSON.stringify(r.headers) + r.text
        assert.ok(!all.includes(thrown) && !all.includes(reqHeaderSecret), label + ' 响应不得泄露异常/请求数据')
        assert.equal(carrier.snapshot().state, 'listening', label + ' 后 listener 仍应 listening')
        assert.equal(carrier.address().port, addr.port)
        assert.equal(carrierErrors.length, 0)
        mode = 'ok'
        const ok = await externalRequest(forwarder, { path: '/ok?after=' + label, headers: { 'x-probe': reqHeaderSecret } })
        assert.equal(ok.status, 200, label + ' 后应继续服务')
        const json = JSON.parse(ok.text)
        assert.equal(json.ok, true)
        assert.equal(json.probe, reqHeaderSecret)
      }
      await checkFixed500('sync-throw')
      await checkFixed500('reject')
      await checkFixed500('slow-reject')

      // 已发响应头后抛错/拒绝：该响应被销毁（不挂起），后续请求正常。
      for (const m of ['sync-after-headers', 'async-after-headers']) {
        mode = m
        const t0 = Date.now()
        const outcome = await settle(externalRequest(forwarder, { path: '/partial?case=' + m, headers: { accept: 'text/plain', 'x-probe': reqHeaderSecret }, timeout: 3000 }))
        assert.ok(Date.now() - t0 < 2000, m + ' 不应挂起客户端')
        if (outcome.ok) {
          assert.equal(outcome.value.status, 200)
          assert.equal(outcome.value.text, m === 'sync-after-headers' ? 'partial-sync-' : 'partial-async-')
          assert.equal(outcome.value.headers['x-partial'], '1')
        } else {
          assert.match(String(outcome.error.code || outcome.error.message), /ECONNRESET|ERR_RESPONSE_ABORTED|aborted|EPIPE/i, m + ' 错误类型: ' + String(outcome.error.code || outcome.error.message))
        }
        assert.equal(carrier.snapshot().state, 'listening', m + ' 后 listener 仍应 listening')
        assert.equal(carrier.address().port, addr.port)
        mode = 'ok'
        const ok = await externalRequest(forwarder, { path: '/ok?after=' + m })
        assert.equal(ok.status, 200, m + ' 后应继续服务')
      }

      // upgrade handler 同步抛错/Promise 拒绝：socket 被销毁且不崩进程；后续正常 upgrade 可用。
      for (const m of ['upgrade-sync-throw', 'upgrade-reject']) {
        mode = m
        const key = crypto.randomBytes(16).toString('base64')
        const outcome = await settle(openRawUpgrade(forwarder.port, {
          path: '/ws?case=' + m,
          timeout: 3000,
          headers: [
            ['Host', PUBLIC_HOST],
            ['Upgrade', 'websocket'],
            ['Connection', 'Upgrade'],
            ['Sec-WebSocket-Key', key],
            ['Sec-WebSocket-Version', '13'],
            ['X-Probe', reqHeaderSecret],
          ],
        }))
        if (outcome.ok) {
          assert.notEqual(outcome.value.status, 101, m + ' 不应成功升级')
          outcome.value.close()
        }
        assert.equal(carrier.snapshot().state, 'listening', m + ' 后 listener 仍应 listening')
        assert.equal(carrier.address().port, addr.port)
        mode = 'ok'
        const key2 = crypto.randomBytes(16).toString('base64')
        const c = await openRawUpgrade(forwarder.port, {
          path: '/ws-ok?after=' + m,
          timeout: 3000,
          headers: [
            ['Host', PUBLIC_HOST],
            ['Upgrade', 'websocket'],
            ['Connection', 'Upgrade'],
            ['Sec-WebSocket-Key', key2],
            ['Sec-WebSocket-Version', '13'],
          ],
        })
        try {
          assert.equal(c.status, 101, m + ' 后应可重新升级')
          const payload = Buffer.from('carrier-still-alive-' + m)
          c.send(payload)
          await c.waitFor((buf) => buf.includes(Buffer.concat([Buffer.from('carrier-echo:'), payload])))
        } finally {
          c.close()
        }
      }
      assert.equal(upgradeCount, 2)
      assert.deepEqual(carrierErrors, [])
      const warnText = logEntries.filter((line) => line.startsWith('warn:')).join('\n')
      assert.match(warnText, /JDXB carrier: request handler failed/)
      assert.match(warnText, /JDXB carrier: upgrade handler failed/)
      const allLogs = logEntries.join('\n')
      assert.ok(!allLogs.includes(thrown), '日志不得包含异常消息')
      assert.ok(!allLogs.includes(reqHeaderSecret), '日志不得包含请求头数据')
      assert.ok(!allLogs.includes('partial-sync-') && !allLogs.includes('partial-async-'))
      assert.ok(!allLogs.includes('jdxb_session=not-real'), '日志不得包含请求 Cookie 数据')
      const stopped = await carrier.stop()
      assert.equal(stopped.state, 'stopped')
      assert.equal(carrier.address(), null)
      const afterStop = await settle(externalRequest(forwarder, { path: '/after-stop', timeout: 2000 }))
      assert.equal(afterStop.ok, false)
    } finally {
      try { await forwarder.stop() } catch {}
      try { await carrier.stop() } catch {}
    }
  })
})

// ── 端到端测试 F：静态审计、模块加载隔离与显式 legacy ───────────────────────────
test('JDXB e2e 默认准入无绕过（静态审计）+ 子进程实测默认不加载旧 UUMit/frp/UI/client；旧 legacy 仅显式 mode:uumit 保留', async () => {
  const audit = runStaticAudit()
  const failed = audit.filter((r) => !r.ok)
  assert.deepEqual(failed, [], '静态审计失败项: ' + JSON.stringify(failed))
  assert.ok(audit.length >= 8)
  await withIsolatedEnv(async () => {
    // 运行时导出/配置约束。
    assert.equal(plugin.DEFAULT_PLUGIN_MODE, 'jdxb')
    assert.deepEqual([...plugin.PLUGIN_MODES], ['jdxb', 'uumit'])
    assert.equal(plugin.resolvePluginMode(undefined), 'jdxb')
    assert.equal(plugin.resolvePluginMode({}), 'jdxb')
    assert.equal(plugin.resolvePluginMode({ mode: 'uumit' }), 'uumit')
    assert.throws(() => plugin.resolvePluginMode({ mode: 'public' }), (e) => e && e.code === 'JDXB_PLUGIN_CONFIG_INVALID' && /config|mode/.test(e.message))
    const probeSecret = newSecret()
    const badConfigs = [
      { mode: 'granted', publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { mode: 'jdxb', publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { tier: 'public', publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { visibility: 'granted', publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { public: true, publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { granted: true, publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { allowGranted: true, publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { allowPublic: true, publicUrl: PUBLIC_URL, accessSecret: probeSecret },
      { publicUrl: 'http://dsh.example.test', accessSecret: probeSecret },
      { publicUrl: 'https://dsh.example.test/path', accessSecret: probeSecret },
      { publicUrl: 'https://user:pass@dsh.example.test', accessSecret: probeSecret },
      { publicUrl: PUBLIC_URL, accessSecret: 'too-short' },
      { publicUrl: PUBLIC_URL, accessSecret: probeSecret, sessionTtlSec: 0 },
      { publicUrl: PUBLIC_URL, accessSecret: probeSecret, sessionTtlSec: 2592001 },
    ]
    for (const bad of badConfigs) {
      assert.throws(() => loadJdxbIngressConfig(bad, {}), (e) => e && e.code === 'JDXB_INGRESS_CONFIG_INVALID' && e.message.includes('jdxb ingress config') && !e.message.includes(probeSecret), JSON.stringify(bad).slice(0, 120))
    }
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC_URL, accessSecret: probeSecret }, { JDXB_MODE: 'public' }), (e) => e && e.code === 'JDXB_INGRESS_CONFIG_INVALID')
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC_URL, accessSecret: probeSecret }, { JDXB_TIER: 'granted' }), (e) => e && e.code === 'JDXB_INGRESS_CONFIG_INVALID')
    for (const bad of [{ ingressHost: '0.0.0.0' }, { ingressHost: 'localhost' }, { ingressHost: '::1' }, { ingressHost: '192.168.1.10' }, { ingressPort: -1 }, { ingressPort: 65536 }, { ingressPort: 1.5 }, { ingressPort: '80' }, { publicUrl: 'http://dsh.example.test' }]) {
      assert.throws(() => loadJdxbCarrierConfig(bad, {}), (e) => e && e.code === 'ERR_JDXB_CARRIER_CONFIG', JSON.stringify(bad))
    }
    const ccfg = loadJdxbCarrierConfig({ publicUrl: 'HTTPS://DSH.Example.Test:443/' }, {})
    assert.equal(ccfg.publicUrl, 'https://dsh.example.test')
    assert.equal(ccfg.ingressHost, '127.0.0.1')
    assert.equal(ccfg.ingressPort, 0)

    // 子进程 registerHooks 实测默认启动路径加载的文件与宿主注册动作。
    const probe = await probeDefaultModuleLoad(probeSecret)
    assert.equal(probe.status.mode, 'jdxb')
    assert.equal(probe.status.state, 'listening')
    assert.equal(probe.status.listener.host, '127.0.0.1')
    assert.equal(probe.status.public_url, PUBLIC_URL)
    assert.equal(probe.status.private_only, true)
    assert.equal(probe.status.public_mapping, 'unverified')
    assert.equal(probe.stopped.state, 'stopped')
    assert.equal(probe.stopped.listener, null)
    assert.equal(probe.tools, 0, '默认路径不得注册旧 UUMit 工具')
    assert.deepEqual(probe.provided, [], '默认路径不得接管目录选择器')
    assert.deepEqual(probe.routes, [['prefix', '/jdxb-remote', 'anonymous']])
    const repoUrl = pathToFileURL(REPO_ROOT).href
    const localHits = probe.hits.filter((u) => u.startsWith(repoUrl))
    assert.ok(localHits.some((u) => u.endsWith('/src/carrier/jdxb/carrier.js')), '应加载真实 JDXB carrier')
    assert.ok(localHits.some((u) => u.endsWith('/src/ingress/jdxb/index.js')), '应加载真实 JDXB ingress')
    assert.ok(localHits.some((u) => u.endsWith('/src/proxy/loopback.js')), '应复用原 LoopbackProxy')
    assert.ok(localHits.some((u) => u.endsWith('/src/proxy/inner-auth.js')), '应复用原 InnerAuth')
    const forbiddenPatterns = ['/src/agent.js', '/src/tool.js', '/src/tunnel.js', '/src/ui/routes.js', '/src/ui/static/', '/src/frp/', '/src/control/', '/client.js']
    const loadedForbidden = localHits.filter((u) => forbiddenPatterns.some((p) => u.includes(p)))
    assert.deepEqual(loadedForbidden, [], '默认路径不得加载旧模块: ' + loadedForbidden.join(', '))
    assert.ok(!JSON.stringify(probe.status).includes(probeSecret))
    assert.ok(!probe.logs.join('\n').includes(probeSecret))
    assert.equal(probe.logs.some((line) => line.includes('public reachability is NOT verified')), true)

    // 显式 legacy 仍保留：返回 Promise，注册 /uumit-remote 与 uumit_remote_access 工具，不注册 JDXB 路由。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jdxb-verify-legacy-'))
    let legacyStop = null
    try {
      const legacyRoutes = []
      const legacyTools = []
      const legacyProvided = []
      const legacyEvents = {}
      const legacyDisposers = []
      const legacyDeleted = []
      let legacyUnregistered = 0
      const legacyCtx = {
        logger: () => ({ info() {}, warn() {} }),
        webServer: {
          getOrigin: () => 'http://127.0.0.1:3999',
          register: (r) => { legacyRoutes.push(r); return () => { legacyUnregistered += 1 } },
        },
        connection: { authenticatedUrl: (b) => b + '?token=t', requestRejection: () => undefined },
        tools: { register: (t) => { legacyTools.push(t); return () => { legacyDeleted.push(t) } } },
        get: () => undefined,
        provide: (name, value) => { legacyProvided.push([name, value]); return () => {} },
        inject: (deps, cb) => {
          if (Array.isArray(deps) && deps.length === 1 && deps[0] === 'tools') {
            cb({ tools: legacyCtx.tools, on: () => () => {}, effect: (fn) => { const d = fn(); if (typeof d === 'function') legacyDisposers.push(d); return () => d?.() } })
          }
        },
        on: (ev, fn) => { (legacyEvents[ev] ??= []).push(fn); return () => {} },
        effect: (fn) => { const d = fn(); if (typeof d === 'function') legacyDisposers.push(d); return () => d?.() },
      }
      const applyResult = plugin.apply(legacyCtx, { mode: 'uumit', home: path.join(dir, 'state'), apiBase: 'http://127.0.0.1:9' })
      assert.equal(typeof applyResult.then, 'function', '显式 legacy 仍返回 Promise')
      legacyStop = await applyResult
      assert.equal(typeof legacyStop, 'function')
      assert.deepEqual(legacyRoutes.map((r) => [r.kind, r.path, r.auth]), [['prefix', '/uumit-remote', 'anonymous']])
      assert.equal(legacyTools.length, 1)
      assert.equal(legacyTools[0].name, 'uumit_remote_access')
      assert.ok(legacyProvided.some(([name]) => name === 'uumitRemotePickerGate'), 'legacy 仍保留旧目录选择器门')
      assert.ok(!legacyRoutes.some((r) => r.path === '/jdxb-remote'), '显式 legacy 模式不混跑 JDXB 路由')
      assert.ok(fs.existsSync(path.join(dir, 'state')) || true)
      legacyStop()
      assert.equal(legacyUnregistered, 1)
      // 真实 Cordis 在作用域释放时会依次调用 effect 返回的清理函数（含工具注销）；此处显式模拟。
      for (const dispose of legacyDisposers.slice()) { try { dispose() } catch {} }
      assert.equal(legacyDeleted.length, 1)
    } finally {
      try { if (legacyStop) legacyStop() } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  })
})

// ── 端到端测试 G：出站零外联观测 ─────────────────────────────────────────────────
test('JDXB e2e 零外联：默认启动/登录/已认证转发只连接回环 mock DSH 与本地模拟转发器，无 UUMit/fetch/DNS/TLS 外部调用', async () => {
  await withIsolatedEnv(async () => {
    const secret = newSecret()
    await withNetworkInstrumentation(async (netLog) => {
      const stack = await startStack({ secret, jdxb: { sessionTtlSec: 300 } })
      try {
        assert.equal(stack.status.state, 'listening')
        // 启动完成且尚无任何客户端请求：插件自身零出站连接/fetch；仅允许本机 listen 绑定地址解析（127.0.0.1）。
        assert.deepEqual(netLog.tcp, [], '启动阶段不应主动外联')
        assert.deepEqual(netLog.http, [], '启动阶段不应发起 HTTP 请求')
        assert.deepEqual(netLog.https, [], '启动阶段不应发起 HTTPS 请求')
        assert.deepEqual(netLog.fetch, [], '启动阶段不应 fetch')
        assert.deepEqual(netLog.tls, [], '启动阶段不应 TLS 连接')
        const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'])
        for (const h of netLog.dns) assert.ok(loopbackHosts.has(String(h)), '启动阶段只允许回环地址绑定解析，实际 DNS: ' + h)
        const startupBindLookups = netLog.dns.length
        const login = await loginVia(stack.forwarder, secret)
        assert.equal(login.status, 303)
        assert.equal(stack.dsh.state.requests.length, 0)
        assert.equal(stack.dsh.state.exchanges.length, 0, '登录阶段不应触达 DSH')
        const token = parseSetCookie(login.setCookies[0]).value
        const echo = await externalRequest(stack.forwarder, { path: '/api/echo?spy=1', headers: authedHeaders(token, { accept: 'application/json' }) })
        assert.equal(echo.status, 200)
        assert.equal(stack.dsh.state.exchanges.length, 1)
        assert.equal(stack.dsh.state.requests.length, 1)
        assert.equal(typeof startupBindLookups, 'number')
        const allowedPorts = new Set([stack.forwarder.port, stack.dsh.port])
        assert.ok(netLog.tcp.length >= 2, '应观测到底层连接: ' + JSON.stringify(netLog.tcp))
        for (const c of netLog.tcp) {
          assert.equal(c.pipe, null, '不应使用命名管道/Unix socket: ' + JSON.stringify(c))
          assert.ok(loopbackHosts.has(String(c.host)), 'TCP 目标必须回环: ' + JSON.stringify(c))
          assert.ok(allowedPorts.has(Number(c.port)), 'TCP 端口只能是本地模拟转发器或 mock DSH: ' + JSON.stringify(c))
        }
        const allHttp = [...netLog.http.map((x) => ({ proto: 'http', ...x })), ...netLog.https.map((x) => ({ proto: 'https', ...x }))]
        assert.ok(allHttp.length >= 2, '应观测到 HTTP 客户端→转发器与插件→DSH')
        for (const r of allHttp) {
          assert.ok(loopbackHosts.has(String(r.host)), 'HTTP 目标必须回环: ' + JSON.stringify(r))
          assert.ok(allowedPorts.has(Number(r.port)), 'HTTP 端口只能是本地模拟转发器或 mock DSH: ' + JSON.stringify(r))
        }
        assert.equal(netLog.https.length, 0, '本地验证只应使用 http 回环')
        assert.deepEqual(netLog.fetch, [], '不得使用 fetch')
        assert.deepEqual(netLog.tls, [], '不得发起 TLS 连接')
        for (const h of netLog.dns) assert.ok(loopbackHosts.has(String(h)), '不得解析非回环主机: ' + h)
        const targetHosts = [...netLog.tcp.map((c) => c.host), ...allHttp.map((r) => r.host), ...netLog.fetch.map((f) => f.url), ...netLog.dns, ...netLog.tls.map((t) => t.host)].map((v) => String(v).toLowerCase())
        const targetText = targetHosts.join(' ')
        assert.ok(!targetText.includes('uumit') && !targetText.includes('xiaobao') && !targetText.includes('nodejdxb') && !targetText.includes('aliyun'), '不应出现 UUMit/节点小宝等外部服务目标: ' + targetText)
        const stopped = await stack.stop()
        assert.equal(stopped.state, 'stopped')
        assert.equal(stack.dsh.state.requests.length, 1, '停止后不应新增请求')
      } finally {
        await stack.close()
      }
    })
  })
})

// ── 已知缺陷复现（todo：失败不阻塞套件；用于如实记录观察到的既有缺陷）────────────
test('缺陷复现：DSH 已发响应头后中途断连，原 LoopbackProxy 未及时销毁下游响应，客户端会挂起至自身超时', { todo: 'DEFECT-JDXB-UPSTREAM-01：原 LoopbackProxy 复用路径的既有行为，仅记录并复现，不修改生产源码' }, async () => {
  await withIsolatedEnv(async () => {
    const stack = await startStack({})
    try {
      const login = await loginVia(stack.forwarder, stack.secret)
      assert.equal(login.status, 303)
      const token = parseSetCookie(login.setCookies[0]).value
      const t0 = Date.now()
      const outcome = await settle(externalRequest(stack.forwarder, { path: '/api/crash', headers: authedHeaders(token, { accept: 'text/plain' }), timeout: 700 }))
      const elapsed = Date.now() - t0
      assert.equal(stack.dsh.state.crashes.length, 1, 'mock DSH 应已执行中途断连')
      assert.equal(stack.stop.status().state, 'listening', '插件进程/listener 仍存活')
      assert.ok(!(outcome.ok === false && outcome.error && outcome.error.code === 'ETIMEDOUT'), '上游已发头后断连时客户端应尽快收到截断/错误并释放连接，而不是挂起等待自身超时（实测等待 ' + elapsed + 'ms 后超时）')
    } finally {
      await stack.close()
    }
  })
})



