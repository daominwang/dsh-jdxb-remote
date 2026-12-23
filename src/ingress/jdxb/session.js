// JDXB 会话令牌：不透明签名令牌 + HttpOnly Cookie；签名密钥由访问秘密做用途分离派生。
import crypto from 'node:crypto'

export const SESSION_COOKIE_NAME = 'jdxb_session'
const TOKEN_VERSION = 1
const MAX_TOKEN_CHARS = 1024
const B64URL_RE = /^[A-Za-z0-9_-]+$/
const SIGNING_KEY_LABEL = 'jdxb-ingress:v1:session-signing-key'

/** 定长摘要，用于常量时间比较候选秘密与配置秘密。 */
export function digestAccessSecret(secret) {
  return crypto.createHash('sha256').update(Buffer.from(secret, 'utf8')).digest()
}

/** 先各自 SHA-256 成定长 32 字节再 timingSafeEqual；不提前按长度短路。 */
export function accessSecretMatches(expectedDigest, candidate) {
  if (!Buffer.isBuffer(expectedDigest) || expectedDigest.length !== 32) return false
  if (typeof candidate !== 'string') return false
  const presented = digestAccessSecret(candidate)
  return crypto.timingSafeEqual(expectedDigest, presented)
}

/** 签名密钥 != 访问秘密；HMAC(accessSecret, 固定用途标签) 做域分离。 */
export function deriveSessionSigningKey(accessSecret) {
  return crypto.createHmac('sha256', Buffer.from(accessSecret, 'utf8')).update(SIGNING_KEY_LABEL, 'utf8').digest()
}

export function issueSessionToken({ signingKey, now, ttlSec }) {
  if (!Buffer.isBuffer(signingKey) || signingKey.length !== 32) throw new Error('invalid session signing key')
  if (!Number.isFinite(now) || !Number.isInteger(ttlSec) || ttlSec <= 0) throw new Error('invalid session parameters')
  const iat = Math.floor(now)
  const exp = iat + ttlSec * 1000
  const claims = { v: TOKEN_VERSION, iat, exp, jti: crypto.randomBytes(16).toString('base64url') }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signature = crypto.createHmac('sha256', signingKey).update(payload, 'utf8').digest('base64url')
  return { token: `${payload}.${signature}`, iat, exp }
}

/** 验证签名、格式、版本、iat/exp 与 TTL 上限；任何异常一律返回 null（未认证）。 */
export function verifySessionToken(token, { signingKey, now, ttlSec }) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_CHARS) return null
  if (!Buffer.isBuffer(signingKey) || signingKey.length !== 32) return null
  if (!Number.isFinite(now) || !Number.isInteger(ttlSec) || ttlSec <= 0) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [payload, signature] = parts
  if (!payload || !signature) return null
  if (!B64URL_RE.test(payload) || !B64URL_RE.test(signature)) return null
  if (signature.length !== 43) return null
  let provided
  try {
    provided = Buffer.from(signature, 'base64url')
  } catch {
    return null
  }
  if (provided.length !== 32 || provided.toString('base64url') !== signature) return null
  const expected = crypto.createHmac('sha256', signingKey).update(payload, 'utf8').digest()
  if (!crypto.timingSafeEqual(expected, provided)) return null
  let claims
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null
  if (claims.v !== TOKEN_VERSION) return null
  const { iat, exp } = claims
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return null
  if (exp <= iat) return null
  if (exp - iat > ttlSec * 1000) return null
  if (iat > now) return null
  if (exp <= now) return null
  return { iat, exp }
}

/** 从 Cookie 头取全部 jdxb_session 候选值（其他名字忽略）。重复值由调用方判定为无效。 */
export function sessionTokensFromCookieHeader(header) {
  const out = []
  if (typeof header !== 'string' || header.length === 0) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    if (name !== SESSION_COOKIE_NAME) continue
    out.push(part.slice(eq + 1).trim())
  }
  return out
}

export function buildSessionCookie(token, ttlSec, secure) {
  const secureAttr = secure ? '; Secure' : ''
  return `${SESSION_COOKIE_NAME}=${token}; Max-Age=${ttlSec}; Path=/; HttpOnly; SameSite=Strict${secureAttr}`
}
