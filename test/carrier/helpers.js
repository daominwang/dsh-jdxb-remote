import http from 'node:http'
import net from 'node:net'
import { loadJdxbCarrierConfig, JdxbCarrier } from '../../src/carrier/jdxb/index.js'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const defaultHandler = Object.freeze({
  request(req, res) {
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end('ok')
  },
  upgrade(req, socket) {
    socket.end()
  },
})

export function makeCarrier({ input = {}, env = {}, handler, log } = {}) {
  const config = loadJdxbCarrierConfig(input, env)
  const options = { config, handler: handler ?? defaultHandler }
  if (log !== undefined) options.log = log
  return new JdxbCarrier(options)
}

export function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 5000, agent = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) }))
      res.on('error', reject)
      res.on('aborted', () => {
        const err = new Error('response aborted')
        err.code = 'ERR_ABORTED'
        reject(err)
      })
    })
    req.setTimeout(timeoutMs, () => {
      const err = new Error('request timed out')
      err.code = 'ETIMEDOUT'
      req.destroy(err)
    })
    req.on('error', reject)
    if (body !== null && body !== undefined) req.write(body)
    req.end()
  })
}

export async function getFreePort() {
  const probe = net.createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

export function connectTcp(port, options = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, ...options })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

/** Continuous raw-socket reader so no bytes are lost between assertions. */
export function createSocketReader(socket) {
  let buffer = Buffer.alloc(0)
  const state = { ended: false, error: null }
  const waiters = []
  const notify = () => {
    for (const waiter of [...waiters]) waiter()
  }
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    notify()
  })
  socket.on('end', () => { state.ended = true; notify() })
  socket.on('close', () => { state.ended = true; notify() })
  socket.on('error', (err) => { state.error = err; state.ended = true; notify() })
  return {
    get buffer() { return buffer },
    get state() { return { ...state } },
    waitFor(predicate, timeoutMs = 3000) {
      return new Promise((resolve, reject) => {
        let settled = false
        const finish = (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          const index = waiters.indexOf(check)
          if (index !== -1) waiters.splice(index, 1)
          if (err) reject(err)
          else resolve(buffer)
        }
        const check = () => {
          if (predicate(buffer, { ...state })) { finish(); return }
          if (state.error || state.ended) {
            finish(new Error('socket closed before condition; buffered=' + JSON.stringify(buffer.toString('latin1'))))
          }
        }
        const timer = setTimeout(() => {
          finish(new Error('timed out waiting for socket data; buffered=' + JSON.stringify(buffer.toString('latin1'))))
        }, timeoutMs)
        waiters.push(check)
        check()
      })
    },
  }
}
