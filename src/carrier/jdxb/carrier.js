// JDXB loopback carrier: an HTTP/1.1 ingress listener bound only to 127.0.0.1.
// It is transport plumbing: it validates listener configuration, delegates each
// request/upgrade to injected handlers, and owns lifecycle, address and errors.
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { validateCarrierConfig } from './config.js'

const HEADERS_TIMEOUT_MS = 60000
const KEEP_ALIVE_TIMEOUT_MS = 60000
/** Bounded grace period before draining sockets are forcibly destroyed. */
export const STOP_GRACE_MS = 1000

const SAFE_TAG = /^[A-Za-z0-9_.-]{1,64}$/

function normalizeError(err, fallbackCode) {
  let code = fallbackCode
  let message = 'JDXB carrier error'
  if (err && typeof err === 'object') {
    if (typeof err.code === 'string' && SAFE_TAG.test(err.code)) code = err.code
    if (typeof err.message === 'string' && err.message.length > 0) message = err.message
  } else if (typeof err === 'string' && err.length > 0) {
    message = err
  }
  message = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 500) || 'JDXB carrier error'
  return { code, message }
}

function carrierError(err, fallbackCode = 'ERR_JDXB_CARRIER') {
  const record = normalizeError(err, fallbackCode)
  const error = new Error(record.message)
  error.code = record.code
  return error
}

function cancellationError() {
  const error = new Error('JDXB carrier start was cancelled by stop()')
  error.code = 'ECANCELED'
  return error
}

function copyAddress(address) {
  if (!address) return null
  return { host: address.host, port: address.port, url: address.url }
}

function copyError(error) {
  if (!error) return null
  return { code: error.code, message: error.message }
}

export class JdxbCarrier extends EventEmitter {
  /**
   * @param {{ config: ReturnType<typeof validateCarrierConfig>, handler: {request: Function, upgrade: Function}, log?: object }} options
   */
  constructor(options = {}) {
    super()
    const { config, handler, log = {} } = options ?? {}
    const normalized = validateCarrierConfig(config)
    if (handler === null || (typeof handler !== 'object' && typeof handler !== 'function')) {
      throw new TypeError('JdxbCarrier handler must be an object with request() and upgrade() functions')
    }
    if (typeof handler.request !== 'function' || typeof handler.upgrade !== 'function') {
      throw new TypeError('JdxbCarrier handler.request and handler.upgrade must be functions')
    }
    this.config = normalized
    this._handler = handler
    this._logger = log !== null && (typeof log === 'object' || typeof log === 'function') ? log : {}
    this._state = 'stopped'
    this._address = null
    this._lastError = null
    this._attempt = null
    this._server = null
    this._pendingStartPromise = null
    this._stopPromise = null
    this._retiredCleanup = null
  }

  /** Actual loopback address while listening; null in every other state. */
  address() {
    return copyAddress(this._address)
  }

  snapshot() {
    return {
      state: this._state,
      address: copyAddress(this._address),
      publicUrl: this.config.publicUrl,
      lastError: copyError(this._lastError),
    }
  }

  _setState(state, address) {
    this._state = state
    this._address = address
    this.emit('state', this.snapshot())
  }

  _emitError(error) {
    // EventEmitter throws on an unhandled 'error'; start() already rejects.
    if (this.listenerCount('error') > 0) this.emit('error', error)
  }

  _warn(message) {
    try {
      if (this._logger && typeof this._logger.warn === 'function') this._logger.warn(message)
    } catch {
      // Logging must never change listener state or crash request handling.
    }
  }

  _resolveStart(attempt, value) {
    if (attempt.startSettled) return
    attempt.startSettled = true
    if (this._pendingStartPromise === attempt.promise) this._pendingStartPromise = null
    attempt.resolveStart(value)
  }

  _rejectStart(attempt, error) {
    if (attempt.startSettled) return
    attempt.startSettled = true
    if (this._pendingStartPromise === attempt.promise) this._pendingStartPromise = null
    attempt.rejectStart(error)
  }

  /**
   * Start the loopback listener. Idempotent while listening or starting;
   * concurrent calls share one attempt. start() during stop() queues after it.
   * @returns {Promise<ReturnType<JdxbCarrier['snapshot']>>}
   */
  start() {
    if (this._state === 'listening') return Promise.resolve(this.snapshot())
    if (this._pendingStartPromise) return this._pendingStartPromise
    if (this._stopPromise) {
      const queued = this._stopPromise.then(() => {
        if (this._pendingStartPromise === queued) this._pendingStartPromise = null
        return this.start()
      })
      this._pendingStartPromise = queued
      queued.catch(() => {})
      return queued
    }
    if (this._retiredCleanup) {
      const cleanup = this._retiredCleanup
      const queued = cleanup.catch(() => {}).then(() => {
        if (this._pendingStartPromise === queued) this._pendingStartPromise = null
        if (this._retiredCleanup === cleanup) this._retiredCleanup = null
        return this.start()
      })
      this._pendingStartPromise = queued
      queued.catch(() => {})
      return queued
    }
    return this._beginStart()
  }

  _beginStart() {
    let resolveStart
    let rejectStart
    const promise = new Promise((resolve, reject) => {
      resolveStart = resolve
      rejectStart = reject
    })
    let resolveListenSettled
    const listenSettledPromise = new Promise((resolve) => { resolveListenSettled = resolve })
    const server = http.createServer({
      requestTimeout: 0,
      headersTimeout: HEADERS_TIMEOUT_MS,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    })
    server.requestTimeout = 0
    server.headersTimeout = HEADERS_TIMEOUT_MS
    server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
    const attempt = {
      server,
      promise,
      resolveStart,
      rejectStart,
      startSettled: false,
      listenSettled: false,
      listenSettledPromise,
      resolveListenSettled,
      phase: 'starting',
      listening: false,
      cancelled: false,
      connections: new Set(),
      upgraded: new Set(),
      activeHttp: new Map(),
      closePromise: null,
      resolveClose: null,
      listenerClosed: false,
      closeTimer: null,
      forceTimer: null,
    }
    this._attempt = attempt
    this._server = server
    this._address = null
    this._lastError = null
    this._pendingStartPromise = promise
    promise.catch(() => {})
    this._wireServer(attempt)
    this._setState('starting', null)
    try {
      // Validated host: literal 127.0.0.1 by default, or explicit opt-in 0.0.0.0 mesh bind.
      server.listen({ host: this.config.ingressHost, port: this.config.ingressPort })
    } catch (err) {
      this._onServerError(attempt, err)
    }
    return promise
  }

  _wireServer(attempt) {
    const { server } = attempt
    server.on('connection', (socket) => {
      attempt.connections.add(socket)
      // Peer transport failures (RST, EPIPE) are per-connection, not carrier errors.
      socket.on('error', () => {})
      if (attempt.phase === 'closing') this._destroySocket(socket)
      socket.once('close', () => {
        attempt.connections.delete(socket)
        attempt.upgraded.delete(socket)
        attempt.activeHttp.delete(socket)
        this._maybeCompleteClose(attempt)
      })
    })
    server.on('request', (req, res) => { this._onRequest(attempt, req, res) })
    server.on('upgrade', (req, socket, head) => {
      attempt.upgraded.add(socket)
      this._onUpgrade(attempt, req, socket, head)
    })
    server.on('clientError', (err, socket) => { this._onClientError(err, socket) })
    server.on('listening', () => { this._onListening(attempt) })
    server.on('error', (err) => { this._onServerError(attempt, err) })
  }

  _onListening(attempt) {
    if (attempt !== this._attempt) return
    attempt.listening = true
    attempt.listenSettled = true
    attempt.resolveListenSettled()
    if (attempt.cancelled) {
      // stop() arrived while the bind was pending: close and stay stopped.
      this._beginClose(attempt, STOP_GRACE_MS)
      return
    }
    const bound = attempt.server.address()
    const configuredHost = this.config.ingressHost
    const valid = bound && typeof bound === 'object' && bound.address === configuredHost &&
      typeof bound.port === 'number' && Number.isInteger(bound.port) && bound.port >= 1 && bound.port <= 65535
    if (!valid) {
      const err = new Error('JDXB carrier listener did not bind to the configured IPv4 host')
      err.code = 'ERR_JDXB_CARRIER_BIND'
      this._failListening(attempt, err)
      return
    }
    attempt.phase = 'listening'
    this._state = 'listening'
    this._address = Object.freeze({ host: configuredHost, port: bound.port, url: 'http://' + configuredHost + ':' + bound.port + '/' })
    this._lastError = null
    const snapshot = this.snapshot()
    this._resolveStart(attempt, snapshot)
    this.emit('state', this.snapshot())
  }

  _onServerError(attempt, err) {
    if (attempt !== this._attempt) return
    if (attempt.phase === 'starting') {
      attempt.listenSettled = true
      attempt.listening = false
      attempt.resolveListenSettled()
      if (attempt.cancelled) {
        attempt.phase = 'closed'
        return
      }
      this._failStartup(attempt, err)
      return
    }
    if (attempt.phase === 'listening') this._failRuntime(attempt, err)
  }

  _failStartup(attempt, err) {
    attempt.phase = 'closed'
    attempt.listening = false
    const record = normalizeError(err, 'ERR_JDXB_CARRIER')
    const emitted = carrierError(err, 'ERR_JDXB_CARRIER')
    if (this._attempt === attempt) {
      this._attempt = null
      this._server = null
    }
    this._address = null
    this._lastError = record
    this._rejectStart(attempt, emitted)
    this._setState('error', null)
    this._emitError(emitted)
  }

  _failListening(attempt, err) {
    const record = normalizeError(err, 'ERR_JDXB_CARRIER')
    const emitted = carrierError(err, 'ERR_JDXB_CARRIER')
    this._lastError = record
    this._rejectStart(attempt, emitted)
    const cleanup = this._beginClose(attempt, 0)
    this._retiredCleanup = cleanup
    cleanup.then(() => { if (this._retiredCleanup === cleanup) this._retiredCleanup = null })
    if (this._attempt === attempt) {
      this._attempt = null
      this._server = null
    }
    this._address = null
    this._setState('error', null)
    this._emitError(emitted)
  }

  _failRuntime(attempt, err) {
    const record = normalizeError(err, 'ERR_JDXB_CARRIER')
    const emitted = carrierError(err, 'ERR_JDXB_CARRIER')
    this._lastError = record
    const cleanup = this._beginClose(attempt, 0)
    this._retiredCleanup = cleanup
    cleanup.then(() => { if (this._retiredCleanup === cleanup) this._retiredCleanup = null })
    if (this._attempt === attempt) {
      this._attempt = null
      this._server = null
    }
    this._address = null
    this._setState('error', null)
    this._emitError(emitted)
  }

  /**
   * Stop accepting connections, drain in-flight HTTP responses and upgraded
   * sockets within STOP_GRACE_MS, then force-destroy what remains.
   * Idempotent; concurrent calls share one stop operation.
   */
  stop() {
    if (this._stopPromise) return this._stopPromise
    if (this._state === 'stopped' && !this._retiredCleanup) return Promise.resolve(this.snapshot())
    const promise = Promise.resolve().then(() => this._doStop())
    this._stopPromise = promise
    const clear = () => { if (this._stopPromise === promise) this._stopPromise = null }
    promise.then(clear, clear)
    promise.catch(() => {})
    const attempt = this._attempt
    if (attempt && (this._state === 'starting' || this._state === 'listening')) {
      if (this._state === 'starting' && attempt.phase === 'starting') {
        attempt.cancelled = true
        this._rejectStart(attempt, cancellationError())
      }
      this._setState('stopping', null)
    }
    return promise
  }

  async _doStop() {
    const attempt = this._attempt
    if (this._state === 'error') {
      const cleanup = this._retiredCleanup
      if (cleanup) {
        try { await cleanup } catch {}
        if (this._retiredCleanup === cleanup) this._retiredCleanup = null
      }
      if (this._state === 'error') this._setState('stopped', null)
      return this.snapshot()
    }
    if (this._state === 'stopped') {
      const cleanup = this._retiredCleanup
      if (cleanup) {
        try { await cleanup } catch {}
        if (this._retiredCleanup === cleanup) this._retiredCleanup = null
      }
      return this.snapshot()
    }
    // State is 'stopping' (set synchronously by stop()).
    if (attempt) {
      if (attempt.phase === 'starting') {
        attempt.cancelled = true
        this._rejectStart(attempt, cancellationError())
        await attempt.listenSettledPromise
      }
      if (attempt.phase === 'listening') this._beginClose(attempt, STOP_GRACE_MS)
      if (attempt.closePromise) await attempt.closePromise
      if (this._attempt === attempt) this._attempt = null
    }
    this._server = null
    this._address = null
    if (this._state !== 'stopped') this._setState('stopped', null)
    return this.snapshot()
  }

  _beginClose(attempt, graceMs = STOP_GRACE_MS) {
    if (attempt.closePromise) return attempt.closePromise
    attempt.phase = 'closing'
    attempt.closePromise = new Promise((resolve) => { attempt.resolveClose = resolve })
    // Upgraded sockets are opaque: half-close them and let the peer finish.
    for (const socket of [...attempt.upgraded]) this._endSocket(socket)
    // Idle keep-alive sockets have no response in flight and close immediately.
    for (const socket of [...attempt.connections]) {
      if (attempt.upgraded.has(socket)) continue
      if (!attempt.activeHttp.has(socket)) this._destroySocket(socket)
    }
    try {
      attempt.server.close(() => {
        attempt.listenerClosed = true
        this._maybeCompleteClose(attempt)
      })
    } catch {
      attempt.listenerClosed = true
      this._maybeCompleteClose(attempt)
    }
    try { if (typeof attempt.server.closeIdleConnections === 'function') attempt.server.closeIdleConnections() } catch {}
    if (graceMs <= 0) {
      this._forceClose(attempt)
    } else {
      attempt.closeTimer = setTimeout(() => {
        attempt.closeTimer = null
        this._forceClose(attempt)
      }, graceMs)
    }
    return attempt.closePromise
  }

  _forceClose(attempt) {
    for (const socket of [...attempt.connections]) this._destroySocket(socket)
    try { if (typeof attempt.server.closeAllConnections === 'function') attempt.server.closeAllConnections() } catch {}
    if (!attempt.forceTimer) {
      attempt.forceTimer = setTimeout(() => {
        attempt.forceTimer = null
        attempt.listenerClosed = true
        this._maybeCompleteClose(attempt)
      }, 100)
    }
  }

  _maybeCompleteClose(attempt) {
    if (!attempt.closePromise || attempt.resolveClose === null) return
    if (!attempt.listenerClosed || attempt.connections.size > 0) return
    if (attempt.closeTimer) { clearTimeout(attempt.closeTimer); attempt.closeTimer = null }
    if (attempt.forceTimer) { clearTimeout(attempt.forceTimer); attempt.forceTimer = null }
    attempt.phase = 'closed'
    const resolve = attempt.resolveClose
    attempt.resolveClose = null
    resolve()
  }

  _endSocket(socket) {
    if (!socket || socket.destroyed) return
    try { socket.end() } catch { this._destroySocket(socket) }
  }

  _destroySocket(socket) {
    if (!socket || socket.destroyed) return
    try { socket.destroy() } catch {}
  }

  _onRequest(attempt, req, res) {
    const socket = req.socket
    attempt.activeHttp.set(socket, (attempt.activeHttp.get(socket) || 0) + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      const remaining = (attempt.activeHttp.get(socket) || 1) - 1
      if (remaining > 0) {
        attempt.activeHttp.set(socket, remaining)
        return
      }
      attempt.activeHttp.delete(socket)
      if (attempt.phase === 'closing' && !attempt.upgraded.has(socket)) this._endSocket(socket)
    }
    res.once('finish', release)
    res.once('close', release)
    let result
    try {
      result = this._handler.request(req, res)
    } catch {
      this._requestHandlerFailed(req, res)
      return
    }
    if (result !== undefined) {
      Promise.resolve(result).catch(() => { this._requestHandlerFailed(req, res) })
    }
  }

  _requestHandlerFailed(req, res) {
    // Fixed warning text only: thrown values may contain request or credential data.
    this._warn('JDXB carrier: request handler failed')
    if (!res || res.destroyed) return
    try {
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (res.writableEnded) return
      if (typeof res.getHeaderNames === 'function') {
        for (const name of res.getHeaderNames()) res.removeHeader(name)
      }
      res.statusCode = 500
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end('{"error":"JDXB_CARRIER_HANDLER_ERROR"}')
    } catch {
      try { if (!res.destroyed) res.destroy() } catch {}
      try { if (req && req.socket && !req.socket.destroyed) req.socket.destroy() } catch {}
    }
  }

  _onUpgrade(attempt, req, socket, head) {
    let result
    try {
      result = this._handler.upgrade(req, socket, head)
    } catch {
      this._upgradeHandlerFailed(socket)
      return
    }
    if (result !== undefined) {
      Promise.resolve(result).catch(() => { this._upgradeHandlerFailed(socket) })
    }
  }

  _upgradeHandlerFailed(socket) {
    // Fixed warning text only: never log handler messages, headers or request data.
    this._warn('JDXB carrier: upgrade handler failed')
    this._destroySocket(socket)
  }

  _onClientError(err, socket) {
    if (!socket) return
    try {
      if (socket.writable && !socket.destroyed && !socket.writableEnded) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      } else {
        this._destroySocket(socket)
      }
    } catch {
      this._destroySocket(socket)
    }
  }
}
