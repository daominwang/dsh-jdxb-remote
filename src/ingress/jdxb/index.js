// 节点小宝入口（L2）：节点小宝只承载网络流量，本模块在插件入口建立自有信任边界。
// 仅支持单主人 private：未认证只可达 /__jdxb 最小登录/兑换端点；认证后清除远端身份/转发伪头，
// 再以原 LoopbackProxy 的 private/owner 兼容规则调用它（不修改、不绕过原代理的准入检查）。
import crypto from 'node:crypto'
import { loadJdxbIngressConfig, describeJdxbIngressConfig, validateAccessSecret } from './config.js'
import {
  accessSecretMatches,
  buildSessionCookie,
  deriveSessionSigningKey,
  digestAccessSecret,
  issueSessionToken,
  sessionTokensFromCookieHeader,
  verifySessionToken,
} from './session.js'
import { applyJdxbCompatView, buildJdxbCompatRule } from './headers.js'
import { sendLoginPage } from './login-page.js'

export { loadJdxbIngressConfig, describeJdxbIngressConfig } from './config.js'
export { SESSION_COOKIE_NAME } from './session.js'

const MAX_LOGIN_BODY_BYTES = 4096
// 进程级（每 ingress 实例）连续失败退避：前 3 次错误返回 401 并开始计数，其后错误返回 429 + Retry-After。
// 退避只限制错误尝试；正确访问秘密始终允许登录并复位计数，避免远端失败洪泛把主人永久锁在门外。
// 计数在读取请求体前同步登记，并发请求无法在窗口外无限越过限速；不按客户端可伪造的 IP/转发头分桶。
const LOGIN_FREE_FAILURES = 3
const LOGIN_BACKOFF_BASE_MS = 1000
const LOGIN_BACKOFF_MAX_MS = 60_000
const NS_ROOT = '/__jdxb'
const NS_LOGIN = '/__jdxb/login'
const NS_SESSION = '/__jdxb/session'

function mediaType(header) {
  if (typeof header !== 'string') return ''
  return header.split(';', 1)[0].trim().toLowerCase()
}

function parseLoginForm(text) {
  if (typeof text !== 'string' || text.length === 0) return { ok: false }
  let params
  try {
    params = new URLSearchParams(text)
  } catch {
    return { ok: false }
  }
  let secret = null
  for (const [key, value] of params) {
    if (key !== 'access_secret' || secret !== null) return { ok: false }
    secret = value
  }
  if (secret === null || secret.length === 0) return { ok: false }
  return { ok: true, secret }
}

function readBodyLimited(req, limit) {
  return new Promise((resolve) => {
    const declared = req.headers ? req.headers['content-length'] : undefined
    if (declared !== undefined) {
      const n = Number(declared)
      if (Number.isFinite(n) && n > limit) {
        if (typeof req.resume === 'function') req.resume()
        resolve({ ok: false, tooLarge: true })
        return
      }
    }
    const chunks = []
    let total = 0
    let settled = false
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      if (result.tooLarge && typeof req.resume === 'function') req.resume()
      resolve(result)
    }
    const onData = (chunk) => {
      total += chunk.length
      if (total > limit) {
        chunks.length = 0
        finish({ ok: false, tooLarge: true })
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') })
    const onError = () => finish({ ok: false, aborted: true })
    const onAborted = () => finish({ ok: false, aborted: true })
    if (req.readableEnded) {
      onEnd()
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  if (!res || res.writableEnded || res.destroyed) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  if (req && req.method === 'HEAD') res.end()
  else res.end(body)
}

function writeSocketText(socket, text) {
  if (!socket) return
  try {
    if (socket.destroyed) return
    if (typeof socket.end === 'function') socket.end(text)
    else if (typeof socket.write === 'function') socket.write(text)
    else if (typeof socket.destroy === 'function') socket.destroy()
  } catch {
    try { socket.destroy?.() } catch { /* ignore */ }
  }
}

function pathnameOf(rawUrl) {
  try {
    return new URL(String(rawUrl ?? '/'), 'http://jdxb.invalid').pathname
  } catch {
    return null
  }
}

function isNamespacePath(pathname) {
  return pathname === NS_ROOT || pathname.startsWith(`${NS_ROOT}/`)
}

/** 拦截原始或百分号解码后的 /__jdxb 命名空间；返回命名空间内路径，否则 null。 */
function namespaceTarget(rawUrl) {
  const pathname = pathnameOf(rawUrl)
  if (pathname === null) return null
  if (isNamespacePath(pathname)) return pathname
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded !== pathname && isNamespacePath(decoded)) return decoded
  return null
}

export class JdxbIngress {
  /**
   * @param {{ config: ReturnType<typeof loadJdxbIngressConfig>, proxy: { handleRequest: Function, handleUpgrade: Function }, log?: object, now?: () => number }} o
   */
  constructor({ config, proxy, log = {}, now = Date.now } = {}) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('invalid jdxb ingress config: config: must be an object')
    }
    if (!proxy || typeof proxy.handleRequest !== 'function' || typeof proxy.handleUpgrade !== 'function') {
      throw new Error('jdxb ingress requires proxy with handleRequest and handleUpgrade')
    }
    if (typeof now !== 'function') throw new Error('jdxb ingress now option must be a function')
    const normalized = loadJdxbIngressConfig(config, {})
    this._publicUrl = normalized.publicUrl
    this._network = normalized.network
    this._scheme = normalized.scheme
    this._host = normalized.host
    this._sessionTtlSec = normalized.sessionTtlSec
    // 不长期保留访问秘密明文：只保留定长比较摘要与域分离派生出的签名密钥。
    this._secretDigest = digestAccessSecret(normalized.accessSecret)
    this._signingKey = deriveSessionSigningKey(normalized.accessSecret)
    this._suspended = false
    this._callerId = crypto.randomUUID()
    this._rule = buildJdxbCompatRule({ scheme: this._scheme, host: this._host })
    this._proxy = proxy
    this._log = log || {}
    this._now = now
    this._failures = 0
    this._backoffUntil = 0
    this._handler = Object.freeze({
      request: (req, res) => this._handleRequest(req, res),
      upgrade: (req, socket, head) => this._handleUpgrade(req, socket, head),
    })
  }

  get handler() {
    return this._handler
  }

  /** 清限速/退避状态；不关闭 proxy，也不关闭 carrier。 */
  close() {
    this._failures = 0
    this._backoffUntil = 0
  }

  /**
   * 原地轮换访问秘密（托管字段实时生效）：仅替换摘要与签名密钥派生并复位退避；
   * 不重建 listener/proxy。旧访问秘密立即失效，旧签名会话因签名密钥变化立即失效。
   */
  rotateAccessSecret(accessSecret) {
    const secret = validateAccessSecret(accessSecret, 'accessSecret')
    this._secretDigest = digestAccessSecret(secret)
    this._signingKey = deriveSessionSigningKey(secret)
    this._suspended = false
    this._failures = 0
    this._backoffUntil = 0
  }

  /** fail-closed：不保留旧密钥材料，挂起期间拒绝所有远程请求（含登录/命名空间/升级）。 */
  suspend() {
    this._suspended = true
    this._secretDigest = crypto.randomBytes(32)
    this._signingKey = crypto.randomBytes(32)
    this._failures = 0
    this._backoffUntil = 0
  }

  /** 误被序列化到日志/状态时也不输出秘密、摘要或令牌。 */
  toJSON() {
    return describeJdxbIngressConfig({
      publicUrl: this._publicUrl,
      scheme: this._scheme,
      host: this._host,
      sessionTtlSec: this._sessionTtlSec,
      ...(this._network ? { network: this._network } : {}),
    })
  }

  _warn(event) {
    // 只记录固定事件名：绝不记录 err.message/code、请求头、Cookie、候选或真实秘密。
    try {
      if (this._log && typeof this._log.warn === 'function') {
        this._log.warn(`jdxb ingress: ${event}`)
      }
    } catch { /* 日志失败不得影响请求处理 */ }
  }

  _isAuthenticated(req) {
    const tokens = sessionTokensFromCookieHeader(req.headers && req.headers.cookie)
    if (tokens.length !== 1) return false
    return verifySessionToken(tokens[0], {
      signingKey: this._signingKey,
      now: this._now(),
      ttlSec: this._sessionTtlSec,
    }) !== null
  }

  async _handleRequest(req, res) {
    try {
      if (this._suspended) {
        sendJson(req, res, 503, { code: 'JDXB_INGRESS_UNAVAILABLE', message: 'ingress is temporarily unavailable' })
        return
      }
      const ns = namespaceTarget(req.url)
      if (ns !== null) {
        await this._handleNamespace(req, res, ns)
        return
      }
      if (!this._isAuthenticated(req)) {
        this._rejectHttpUnauthenticated(req, res)
        return
      }
      applyJdxbCompatView(req, { rule: this._rule, callerId: this._callerId })
      try {
        await this._proxy.handleRequest(req, res, this._rule)
      } catch (err) {
        this._warn('proxy request failed')
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          try {
            sendJson(req, res, 500, { code: 'JDXB_PROXY_ERROR', message: 'request handling failed' })
          } catch {
            try { res.destroy() } catch { /* ignore */ }
          }
        } else {
          try { res.destroy() } catch { /* ignore */ }
        }
      }
    } catch (err) {
      this._warn('request failed')
      try {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          sendJson(req, res, 500, { code: 'JDXB_INTERNAL_ERROR', message: 'request handling failed' })
        } else if (!res.destroyed) {
          res.destroy()
        }
      } catch {
        try { res.destroy() } catch { /* ignore */ }
      }
    }
  }

  async _handleNamespace(req, res, ns) {
    if (ns === NS_LOGIN) {
      if (req.method === 'GET') {
        sendLoginPage(res)
        return
      }
      sendJson(req, res, 405, { code: 'JDXB_METHOD_NOT_ALLOWED', message: 'method not allowed' }, { allow: 'GET' })
      return
    }
    if (ns === NS_SESSION) {
      if (req.method !== 'POST') {
        sendJson(req, res, 405, { code: 'JDXB_METHOD_NOT_ALLOWED', message: 'method not allowed' }, { allow: 'POST' })
        return
      }
      await this._handleLogin(req, res)
      return
    }
    sendJson(req, res, 404, { code: 'JDXB_NOT_FOUND', message: 'not found' })
  }

  _rejectHttpUnauthenticated(req, res) {
    const accept = String((req.headers && req.headers.accept) || '').toLowerCase()
    if ((req.method === 'GET' || req.method === 'HEAD') && accept.includes('text/html')) {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(303, {
        location: NS_LOGIN,
        'cache-control': 'no-store',
        'content-length': '0',
        'x-content-type-options': 'nosniff',
      })
      res.end()
      return
    }
    sendJson(req, res, 401, { code: 'JDXB_AUTH_REQUIRED', message: 'authentication required' })
  }

  /**
   * 同步登记一次登录尝试：退避窗口内不累加失败，只返回 429 所需信息（正确秘密仍会继续校验）；
   * 窗口外累加失败计数并推进指数退避。必须在任何 await 之前调用，避免并发请求同时越过限速窗口。
   */
  _beginLoginAttempt(now) {
    if (!Number.isFinite(now)) return { limited: false, retryAfter: 0 }
    if (now < this._backoffUntil) {
      return { limited: true, retryAfter: Math.max(1, Math.ceil((this._backoffUntil - now) / 1000)) }
    }
    this._failures += 1
    if (this._failures >= LOGIN_FREE_FAILURES) {
      const exponent = Math.min(this._failures - LOGIN_FREE_FAILURES, 16)
      const delay = Math.min(LOGIN_BACKOFF_MAX_MS, LOGIN_BACKOFF_BASE_MS * (2 ** exponent))
      this._backoffUntil = now + delay
    }
    return { limited: false, retryAfter: 0 }
  }

  _loginFailed(req, res, attempt) {
    if (attempt && attempt.limited) {
      sendJson(
        req,
        res,
        429,
        { code: 'JDXB_RATE_LIMITED', message: 'too many failed login attempts; retry later' },
        { 'retry-after': String(attempt.retryAfter) },
      )
      return
    }
    sendJson(req, res, 401, { code: 'JDXB_AUTH_FAILED', message: 'invalid credentials' })
  }

  async _handleLogin(req, res) {
    const startedAt = this._now()
    if (!Number.isFinite(startedAt)) {
      sendJson(req, res, 500, { code: 'JDXB_INTERNAL_ERROR', message: 'request handling failed' })
      return
    }
    const attempt = this._beginLoginAttempt(startedAt)
    if (mediaType(req.headers && req.headers['content-type']) !== 'application/x-www-form-urlencoded') {
      this._loginFailed(req, res, attempt)
      return
    }
    let body
    try {
      body = await readBodyLimited(req, MAX_LOGIN_BODY_BYTES)
    } catch {
      this._loginFailed(req, res, attempt)
      return
    }
    if (!body || body.aborted) return
    if (!body.ok) {
      this._loginFailed(req, res, attempt)
      return
    }
    const parsed = parseLoginForm(body.text)
    if (!parsed.ok) {
      this._loginFailed(req, res, attempt)
      return
    }
    if (!accessSecretMatches(this._secretDigest, parsed.secret)) {
      this._loginFailed(req, res, attempt)
      return
    }
    const now = this._now()
    if (!Number.isFinite(now)) {
      sendJson(req, res, 500, { code: 'JDXB_INTERNAL_ERROR', message: 'request handling failed' })
      return
    }
    this._failures = 0
    this._backoffUntil = 0
    let token
    try {
      token = issueSessionToken({ signingKey: this._signingKey, now, ttlSec: this._sessionTtlSec }).token
    } catch {
      sendJson(req, res, 500, { code: 'JDXB_INTERNAL_ERROR', message: 'request handling failed' })
      return
    }
    if (res.writableEnded || res.destroyed) return
    res.writeHead(303, {
      location: '/',
      'set-cookie': buildSessionCookie(token, this._sessionTtlSec, this._scheme === 'https'),
      'cache-control': 'no-store',
      'content-length': '0',
      'x-content-type-options': 'nosniff',
    })
    res.end()
  }

  async _handleUpgrade(req, socket, head) {
    try {
      if (socket && typeof socket.on === 'function') socket.on('error', () => {})
      if (this._suspended) {
        writeSocketText(socket, 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n')
        return
      }
      const ns = namespaceTarget(req.url)
      if (ns !== null) {
        if (ns === NS_LOGIN) {
          writeSocketText(socket, 'HTTP/1.1 405 Method Not Allowed\r\nAllow: GET\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n')
        } else if (ns === NS_SESSION) {
          writeSocketText(socket, 'HTTP/1.1 405 Method Not Allowed\r\nAllow: POST\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n')
        } else {
          writeSocketText(socket, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n')
        }
        return
      }
      if (!this._isAuthenticated(req)) {
        writeSocketText(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n')
        return
      }
      applyJdxbCompatView(req, { rule: this._rule, callerId: this._callerId })
      try {
        await this._proxy.handleUpgrade(req, socket, head, this._rule)
      } catch (err) {
        this._warn('proxy upgrade failed')
        try { socket.destroy() } catch { /* ignore */ }
      }
    } catch (err) {
      this._warn('upgrade failed')
      try { socket.destroy() } catch { /* ignore */ }
    }
  }
}