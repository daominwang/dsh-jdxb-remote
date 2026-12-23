import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { connectTcp, createSocketReader, makeCarrier, request } from './helpers.js'

const sourceFiles = ['index.js', 'config.js', 'carrier.js']
const sources = Object.fromEntries(sourceFiles.map((name) => [name, readFileSync(new URL('../../src/carrier/jdxb/' + name, import.meta.url), 'utf8')]))

test('边界：仅依赖 node:events/node:http 与本地模块，无私有 API、凭据、出站请求或硬编码地址', () => {
  const allowedImports = new Set(['node:events', 'node:http', './config.js', './carrier.js', '../../jdxb-network.js'])
  for (const [name, source] of Object.entries(sources)) {
    const imports = [...source.matchAll(/^\s*import\s+[^'\"]*?from\s+['\"]([^'\"]+)['\"]/gm)].map((m) => m[1])
    for (const specifier of imports) assert.ok(allowedImports.has(specifier), name + ' unexpected import ' + specifier)
    assert.ok(!/\bimport\s*\(/.test(source), name + ' must not use dynamic import')
    assert.ok(!/\brequire\s*\(/.test(source), name + ' must not use require')
    const forbidden = [
      /UUMIT_/, /JDXB_ACCESS_/, /uumit/i, /\bfrp\b/i, /src\/frp/, /src\/tunnel/, /src\/agent/, /src\/control/, /src\/proxy/,
      /accessSecret/i, /sessionTtl/i, /JDXB_SESSION/i, /cookie/i, /authorization/i,
      /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /http\.request/, /https\.request/, /\bnet\.connect/, /\btls\.connect/, /dgram/, /child_process/,
      /https:\/\//, /example\.(com|test|org)/i, /api\.uumit/i, /SENTINEL/i, /BEGIN [A-Z ]*PRIVATE KEY/,
    ]
    for (const pattern of forbidden) assert.ok(!pattern.test(source), name + ' matched forbidden ' + pattern)
  }
  assert.equal((sources['config.js'].match(/process\.env/g) || []).length, 1)
  assert.ok(sources['config.js'].includes('export function loadJdxbCarrierConfig'))
  assert.ok(sources['carrier.js'].includes('server.listen({ host: this.config.ingressHost, port: this.config.ingressPort })'))
  assert.ok(sources['carrier.js'].includes('const normalized = validateCarrierConfig(config)'))
  for (const line of sources['carrier.js'].split('\n')) {
    if (line.includes('server.listen(')) assert.ok(!/0\.0\.0\.0|::|localhost/.test(line), 'listen must use the validated config host, not a hardcoded wildcard')
  }
  assert.match(sources['index.js'], /loadJdxbCarrierConfig/)
  assert.match(sources['index.js'], /JdxbCarrier/)
})

test('边界：快照、地址、状态事件、错误与告警不含秘密或请求内容', async (t) => {
  const sentinels = ['SENTINEL-CARRIER-ACCESS-9f2a', 'SENTINEL-ENV-ACCESS-77bc', 'SENTINEL-UUMIT-TOKEN-c0de', 'SENTINEL-COOKIE-4411', 'SENTINEL-AUTH-5522', 'SENTINEL-BODY-6633', 'SENTINEL-REQUEST-CODE-9a8b', 'SENTINEL-UPGRADE-CODE-7c6d']
  const [accessSentinel, envAccessSentinel, uumitSentinel, cookieSentinel, authSentinel, bodySentinel] = sentinels
  const warnings = []
  const observed = []
  const log = { info() {}, debug() {}, error() {}, warn(message) { warnings.push(String(message)) } }
  const handler = {
    request(req, res) {
      const err = new Error('request failed ' + sentinels.join(' ') + ' cookie=' + req.headers.cookie)
      err.code = 'SENTINEL-REQUEST-CODE-9a8b'
      throw err
    },
    upgrade(req, socket, head) {
      return Promise.reject(Object.assign(new Error('upgrade failed ' + sentinels.join(' ')), { code: 'SENTINEL-UPGRADE-CODE-7c6d' }))
    },
  }
  const carrier = makeCarrier({
    input: { ingressHost: '127.0.0.1', ingressPort: 0, publicUrl: 'https://Public.Example.Test:443/', accessSecret: accessSentinel, accessSecretFile: envAccessSentinel, sessionTtlSec: 43200 },
    env: { JDXB_ACCESS_SECRET: envAccessSentinel, JDXB_ACCESS_SECRET_FILE: envAccessSentinel, UUMIT_TOKEN: uumitSentinel, UUMIT_DEVICE_CREDENTIAL: uumitSentinel, UUMIT_API_BASE: 'https://SENTINEL-UUMIT-TOKEN-c0de.example.test' },
    handler,
    log,
  })
  carrier.on('state', (snapshot) => observed.push(JSON.stringify(snapshot)))
  carrier.on('error', (err) => observed.push('error-event ' + err.message + ' ' + err.code))
  t.after(async () => { await carrier.stop() })
  const started = await carrier.start()
  observed.push(JSON.stringify(started), JSON.stringify(carrier.address()), JSON.stringify(carrier.snapshot()))
  assert.deepEqual(Object.keys(carrier.snapshot()).sort(), ['address', 'lastError', 'publicUrl', 'state'])
  assert.deepEqual(Object.keys(carrier.address()).sort(), ['host', 'port', 'url'])
  assert.equal(started.publicUrl, 'https://public.example.test')
  assert.equal('accessSecret' in carrier.config, false)

  const response = await request(started.address.url + 'private?token=' + encodeURIComponent(accessSentinel), {
    headers: { Cookie: 'jdxb_session=' + cookieSentinel, Authorization: 'Bearer ' + authSentinel, 'X-Request-Hint': bodySentinel },
    body: bodySentinel,
    method: 'POST',
  })
  assert.equal(response.statusCode, 500)
  assert.equal(response.body.toString('utf8'), '{"error":"JDXB_CARRIER_HANDLER_ERROR"}')

  const socket = await connectTcp(started.address.port)
  const reader = createSocketReader(socket)
  socket.write('GET /ws HTTP/1.1\r\nHost: outer.example.test\r\nUpgrade: boundary-test\r\nConnection: Upgrade\r\nCookie: jdxb_session=' + cookieSentinel + '\r\n\r\n')
  await reader.waitFor((buffer, state) => state.ended)
  assert.equal(reader.buffer.length, 0)
  socket.destroy()

  observed.push(JSON.stringify(carrier.snapshot()), JSON.stringify(carrier.address()))
  assert.equal(warnings.length, 2)
  assert.ok(warnings.every((message) => typeof message === 'string'))
  assert.equal(warnings[0], 'JDXB carrier: request handler failed')
  assert.equal(warnings[1], 'JDXB carrier: upgrade handler failed')
  const exposed = observed.concat(warnings).join('\n')
  for (const sentinel of sentinels) assert.ok(!exposed.includes(sentinel), 'sensitive value leaked: ' + sentinel)
  assert.ok(!exposed.includes('jdxb_session'))
  assert.ok(!exposed.includes('/private'))
  assert.equal(carrier.snapshot().state, 'listening')
  assert.equal(carrier.snapshot().lastError, null)
})
