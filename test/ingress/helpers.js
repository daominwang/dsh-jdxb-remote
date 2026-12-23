import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { inspect as formatValue } from 'node:util'
import { JdxbIngress } from '../../src/ingress/jdxb/index.js'

export function newSecret() {
  return crypto.randomBytes(32).toString('base64url')
}

export function makeSpyLog() {
  const entries = []
  const record = (level) => (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : formatValue(a, { depth: 8, breakLength: Infinity, maxStringLength: null, maxArrayLength: null }))).join(' ')
    entries.push({ level, text })
  }
  return {
    entries,
    warn: record('warn'),
    info: record('info'),
    error: record('error'),
    debug: record('debug'),
    text: () => entries.map((e) => e.text).join('\n'),
  }
}

export function httpRequest(port, { method = 'GET', path = '/', headers = {}, body, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (err) => { if (!settled) { settled = true; reject(err) } }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        if (settled) return
        settled = true
        const buf = Buffer.concat(chunks)
        resolve({
          status: res.statusCode,
          statusMessage: res.statusMessage,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: buf.toString('utf8'),
          bodyBuffer: buf,
          setCookies: res.headers['set-cookie'] || [],
        })
      })
      res.on('aborted', () => fail(new Error('http response aborted')))
      res.on('error', fail)
    })
    req.on('error', fail)
    req.setTimeout(timeout, () => req.destroy(new Error('http request timeout')))
    if (body !== undefined) req.end(body)
    else req.end()
  })
}

function parseRawResponse(buffer) {
  const text = buffer.toString('latin1')
  const sep = text.indexOf('\r\n\r\n')
  if (sep < 0) throw new Error('incomplete raw HTTP response')
  const head = text.slice(0, sep)
  const body = buffer.subarray(sep + 4).toString('utf8')
  const lines = head.split('\r\n')
  const [, statusCode, ...statusRest] = lines[0].split(' ')
  const rawHeaders = []
  const headers = {}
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
    } else if (lower in headers) {
      headers[lower] = `${headers[lower]}, ${value}`
    } else {
      headers[lower] = value
    }
  }
  return { status: Number(statusCode), statusLine: lines[0], statusText: statusRest.join(' '), headers, rawHeaders, headerList, body, setCookies: headers['set-cookie'] || [] }
}

/** 用原始 TCP 发请求，允许精确控制同名重复头与顺序。 */
export function rawHttp(port, { method = 'GET', path = '/', headers = [], body = '', timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    const chunks = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error('raw request timeout'))
    }, timeout)
    socket.on('connect', () => {
      const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf8')
      const lines = [`${method} ${path} HTTP/1.1`]
      const names = new Set()
      for (const [name, value] of headers) {
        lines.push(`${name}: ${value}`)
        names.add(name.toLowerCase())
      }
      if (!names.has('host')) lines.push(`Host: 127.0.0.1:${port}`)
      if (!names.has('connection')) lines.push('Connection: close')
      if (!names.has('content-length') && !names.has('transfer-encoding') && (bodyBuf.length > 0 || (method !== 'GET' && method !== 'HEAD'))) {
        lines.push(`Content-Length: ${bodyBuf.length}`)
      }
      lines.push('', '')
      socket.write(lines.join('\r\n'))
      if (bodyBuf.length > 0) socket.write(bodyBuf)
    })
    socket.on('data', (c) => chunks.push(c))
    socket.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    socket.on('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        resolve(parseRawResponse(Buffer.concat(chunks)))
      } catch (err) {
        reject(err)
      }
    })
  })
}

export function snapshotReq(req) {
  const headers = {}
  for (const key of Object.keys(req.headers || {})) {
    const value = req.headers[key]
    headers[key] = Array.isArray(value) ? value.slice() : value
  }
  const headersDistinct = {}
  for (const key of Object.keys(req.headersDistinct || {})) {
    const value = req.headersDistinct[key]
    headersDistinct[key] = Array.isArray(value) ? value.slice() : value
  }
  return {
    method: req.method,
    url: req.url,
    rawHeaders: Array.isArray(req.rawHeaders) ? req.rawHeaders.slice() : [],
    headers,
    headersDistinct,
  }
}

export function makeFakeProxy({ onRequest, onUpgrade } = {}) {
  const requests = []
  const upgrades = []
  const proxy = {
    requests,
    upgrades,
    async handleRequest(req, res, rule) {
      const record = snapshotReq(req)
      record.rule = rule
      requests.push(record)
      if (onRequest) return onRequest(req, res, rule, record)
      const body = JSON.stringify({ ok: true, method: record.method, url: record.url })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
    },
    async handleUpgrade(req, socket, head, rule) {
      const record = snapshotReq(req)
      record.rule = rule
      record.head = head ? Buffer.from(head) : null
      upgrades.push(record)
      if (onUpgrade) return onUpgrade(req, socket, head, rule, record)
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      socket.on('data', (d) => socket.write(d))
    },
  }
  return proxy
}

export async function startIngress({ config, proxy, log, now }) {
  const ingress = new JdxbIngress({ config, proxy, log, now })
  const server = http.createServer((req, res) => {
    ingress.handler.request(req, res)
  })
  server.on('upgrade', (req, socket, head) => {
    ingress.handler.upgrade(req, socket, head)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    ingress,
    server,
    port: server.address().port,
    close: async () => {
      ingress.close()
      await new Promise((resolve) => {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      })
    },
  }
}

export function loginBody(secret) {
  return `access_secret=${encodeURIComponent(secret)}`
}

export const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' }

export function login(port, secret, extraHeaders = {}) {
  return httpRequest(port, {
    method: 'POST',
    path: '/__jdxb/session',
    headers: { ...FORM_HEADERS, ...extraHeaders },
    body: loginBody(secret),
  })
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
