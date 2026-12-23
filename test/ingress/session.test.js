import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  SESSION_COOKIE_NAME,
  accessSecretMatches,
  buildSessionCookie,
  deriveSessionSigningKey,
  digestAccessSecret,
  issueSessionToken,
  sessionTokensFromCookieHeader,
  verifySessionToken,
} from '../../src/ingress/jdxb/session.js'
import { newSecret } from './helpers.js'

const NOW = 1_800_000_000_000

function signClaims(key, claims) {
  const payload = Buffer.from(typeof claims === 'string' ? claims : JSON.stringify(claims), 'utf8').toString('base64url')
  const sig = crypto.createHmac('sha256', key).update(payload, 'utf8').digest('base64url')
  return `${payload}.${sig}`
}

test('会话：访问秘密摘要/签名密钥域分离且常量时间比较正确', () => {
  const secret = newSecret()
  const other = newSecret()
  const digest = digestAccessSecret(secret)
  assert.equal(digest.length, 32)
  assert.deepEqual(digestAccessSecret(secret), digest)
  assert.ok(accessSecretMatches(digest, secret))
  assert.equal(accessSecretMatches(digest, other), false)
  assert.equal(accessSecretMatches(digest, secret + 'x'), false)
  assert.equal(accessSecretMatches(digest, secret.slice(0, -1)), false)
  assert.equal(accessSecretMatches(digest, ''), false)
  assert.equal(accessSecretMatches(digest, null), false)
  assert.equal(accessSecretMatches(digest, 123), false)
  assert.equal(accessSecretMatches(Buffer.alloc(16), secret), false)

  const key = deriveSessionSigningKey(secret)
  assert.equal(key.length, 32)
  assert.deepEqual(deriveSessionSigningKey(secret), key)
  assert.notDeepEqual(deriveSessionSigningKey(other), key)
  assert.notEqual(key.toString('utf8'), secret)
  assert.ok(!key.toString('base64url').includes(secret))
  assert.ok(!key.toString('hex').includes(secret))
  assert.notDeepEqual(key, digest)
  assert.notDeepEqual(key, Buffer.from(secret, 'utf8').subarray(0, 32))
})

test('会话：签发不透明签名令牌，负载含版本/iat/exp 且不含访问秘密', () => {
  const secret = newSecret()
  const key = deriveSessionSigningKey(secret)
  const { token, iat, exp } = issueSessionToken({ signingKey: key, now: NOW, ttlSec: 60 })
  assert.equal(iat, NOW)
  assert.equal(exp, NOW + 60_000)
  const parts = token.split('.')
  assert.equal(parts.length, 2)
  assert.match(parts[0], /^[A-Za-z0-9_-]+$/)
  assert.match(parts[1], /^[A-Za-z0-9_-]{43}$/)
  assert.ok(!token.includes(secret))
  assert.ok(!token.includes('access_secret'))
  const claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  assert.equal(claims.v, 1)
  assert.equal(claims.iat, NOW)
  assert.equal(claims.exp, NOW + 60_000)
  assert.equal(claims.exp - claims.iat, 60_000)
  assert.ok(!JSON.stringify(claims).includes(secret))
  assert.ok(!Object.values(claims).some((v) => typeof v === 'string' && v.includes(secret)))
  const again = issueSessionToken({ signingKey: key, now: NOW, ttlSec: 60 }).token
  assert.notEqual(again, token)
  const signedAgain = signClaims(key, claims)
  assert.equal(verifySessionToken(again, { signingKey: key, now: NOW + 1, ttlSec: 60 }).exp, exp)

  const parsed = verifySessionToken(token, { signingKey: key, now: NOW, ttlSec: 60 })
  assert.deepEqual(parsed, { iat: NOW, exp: NOW + 60_000 })
  assert.ok(verifySessionToken(token, { signingKey: key, now: NOW + 59_999, ttlSec: 60 }))
  // 到期时刻 exp <= now 即失效。
  assert.equal(verifySessionToken(token, { signingKey: key, now: NOW + 60_000, ttlSec: 60 }), null)
  assert.equal(verifySessionToken(token, { signingKey: key, now: NOW + 60_001, ttlSec: 60 }), null)
  // 签发时间在未来视为未认证。
  assert.equal(verifySessionToken(token, { signingKey: key, now: NOW - 1, ttlSec: 60 }), null)
  // 轮换访问秘密 -> 派生签名密钥变化 -> 旧会话全部失效。
  assert.equal(verifySessionToken(token, { signingKey: deriveSessionSigningKey(newSecret()), now: NOW, ttlSec: 60 }), null)
  // 缩短 TTL 后，超过新上限的长寿命令牌被拒绝。
  assert.equal(verifySessionToken(token, { signingKey: key, now: NOW, ttlSec: 59 }), null)
  // 增大 TTL 不使已签发令牌延长寿命。
  assert.ok(verifySessionToken(token, { signingKey: key, now: NOW + 59_000, ttlSec: 60 }))
  assert.equal(verifySessionToken(token, { signingKey: key, now: NOW + 60_000, ttlSec: 600 }), null)
  assert.ok(signedAgain.length > 0)
})

test('会话：拒绝篡改、错误签名、畸形格式与非法声明', () => {
  const key = deriveSessionSigningKey(newSecret())
  const otherKey = deriveSessionSigningKey(newSecret())
  const { token } = issueSessionToken({ signingKey: key, now: NOW, ttlSec: 120 })
  const [payload, sig] = token.split('.')
  const opts = { signingKey: key, now: NOW + 1000, ttlSec: 120 }
  assert.ok(verifySessionToken(token, opts))

  // 篡改负载或签名：MAC 不匹配。
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  const extended = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 999_999 }), 'utf8').toString('base64url')
  assert.equal(verifySessionToken(`${extended}.${sig}`, opts), null)
  const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1)
  assert.equal(verifySessionToken(`${payload}.${flipped}`, opts), null)
  assert.equal(verifySessionToken(`${payload}.${signClaims(otherKey, claims).split('.')[1]}`, opts), null)
  assert.equal(verifySessionToken('', opts), null)
  assert.equal(verifySessionToken(null, opts), null)
  assert.equal(verifySessionToken('abc', opts), null)
  assert.equal(verifySessionToken(`${payload}.${sig}.extra`, opts), null)
  assert.equal(verifySessionToken(`${payload}.`, opts), null)
  assert.equal(verifySessionToken(`.${sig}`, opts), null)
  assert.equal(verifySessionToken(`${payload}.${sig.slice(0, 42)}`, opts), null)
  assert.equal(verifySessionToken(`${payload}.${sig}A`, opts), null)
  assert.equal(verifySessionToken(`${payload}.${sig.slice(0, -1)}+`, opts), null)
  assert.equal(verifySessionToken(`${payload}=.${sig}`, opts), null)
  assert.equal(verifySessionToken(`${'a'.repeat(1100)}.${sig}`, opts), null)
  assert.equal(verifySessionToken(token, { ...opts, signingKey: otherKey }), null)
  assert.equal(verifySessionToken(token, { ...opts, signingKey: Buffer.alloc(16) }), null)
  assert.equal(verifySessionToken(token, { ...opts, now: NaN }), null)

  const badClaims = [
    { v: 2, iat: NOW, exp: NOW + 60_000 },
    { iat: NOW, exp: NOW + 60_000 },
    { v: 1, exp: NOW + 60_000 },
    { v: 1, iat: NOW },
    { v: 1, iat: NOW + 10, exp: NOW + 10 },
    { v: 1, iat: NOW + 10, exp: NOW + 5 },
    { v: 1, iat: NOW, exp: NOW + 121_000 },
    { v: 1, iat: NOW + 0.5, exp: NOW + 60_000 },
    { v: 1, iat: String(NOW), exp: NOW + 60_000 },
    [1, 2, 3],
    null,
    'not-json',
  ]
  for (const bad of badClaims) {
    const forged = signClaims(key, bad)
    assert.equal(verifySessionToken(forged, { signingKey: key, now: NOW + 1000, ttlSec: 120 }), null, JSON.stringify(bad))
  }
  assert.equal(verifySessionToken(signClaims(key, 'not-json'), opts), null)
})

test('会话：Cookie 属性 HttpOnly/SameSite=Strict/Path=/，https 才带 Secure，不设置 Domain', () => {
  const token = 'payloadPart.signaturePart'
  const https = buildSessionCookie(token, 43200, true)
  assert.ok(https.startsWith(`${SESSION_COOKIE_NAME}=${token}`))
  assert.equal(SESSION_COOKIE_NAME, 'jdxb_session')
  assert.match(https, /; HttpOnly(;|$)/)
  assert.match(https, /; SameSite=Strict(;|$)/)
  assert.match(https, /; Path=\/(;|$)/)
  assert.match(https, /; Max-Age=43200(;|$)/)
  assert.match(https, /; Secure(;|$)/)
  assert.ok(!/Domain=/i.test(https))
  const http = buildSessionCookie(token, 60, false)
  assert.match(http, /; Max-Age=60(;|$)/)
  assert.ok(!/;\s*Secure/i.test(http))
  assert.ok(!/Domain=/i.test(http))
  assert.match(http, /; HttpOnly(;|$)/)
  assert.match(http, /; SameSite=Strict(;|$)/)
  assert.match(http, /; Path=\/(;|$)/)
})

test('会话：从 Cookie 头只提取 jdxb_session，重复值原样返回供调用方拒绝', () => {
  assert.deepEqual(sessionTokensFromCookieHeader(''), [])
  assert.deepEqual(sessionTokensFromCookieHeader(undefined), [])
  assert.deepEqual(sessionTokensFromCookieHeader('other=1; foo=bar'), [])
  assert.deepEqual(sessionTokensFromCookieHeader('other=1; jdxb_session=abc.def; foo=bar'), ['abc.def'])
  assert.deepEqual(sessionTokensFromCookieHeader('jdxb_session=one; jdxb_session=two'), ['one', 'two'])
  assert.deepEqual(sessionTokensFromCookieHeader('jdxb_session = spaced '), ['spaced'])
  assert.deepEqual(sessionTokensFromCookieHeader('notjdxb_session=x; jdxb_session_extra=y'), [])
  assert.deepEqual(sessionTokensFromCookieHeader('=bad; ; jdxb_session=a=b'), ['a=b'])
})
