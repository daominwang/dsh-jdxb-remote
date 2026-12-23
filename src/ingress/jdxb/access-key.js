// 访问密钥生命周期辅助：CSPRNG 生成、统一校验复用、托管/legacy 有效密钥解析与安全状态视图。
// 安全约束：错误与状态对象绝不包含候选值或真实密钥；生成只使用 Node CSPRNG。
import crypto from 'node:crypto'
import {
  validateAccessSecret,
  resolveAccessSecretEntry,
  readManagedAccessSecretField,
} from './config.js'

export { validateAccessSecret }

export const JDXB_MANAGED_ACCESS_SECRET_KEY = 'managedAccessSecret'
export const JDXB_SECRET_PERSIST_FAILED = 'JDXB_SECRET_PERSIST_FAILED'
export const JDXB_SECRET_GENERATION_FAILED = 'JDXB_SECRET_GENERATION_FAILED'
export const ACCESS_KEY_SOURCES = Object.freeze(['managed', 'legacy-env', 'legacy-config'])
export const ACCESS_SECRET_HEX_BYTES = 32
const GENERATE_ATTEMPTS = 4
const HEX64_RE = /^[0-9a-f]{64}$/

/**
 * 生成访问密钥：crypto.randomBytes(32) → 恰好 64 位小写 hex，并立即走唯一校验器。
 * 极端情况下校验不过会安全重试；仍失败则抛固定错误，绝不回显候选值或降低门槛。
 */
export function generateAccessSecret(randomBytes = crypto.randomBytes) {
  if (typeof randomBytes !== 'function') throw new TypeError('randomBytes must be a function')
  for (let attempt = 0; attempt < GENERATE_ATTEMPTS; attempt += 1) {
    const raw = randomBytes(ACCESS_SECRET_HEX_BYTES)
    if (!raw || typeof raw.length !== 'number' || raw.length !== ACCESS_SECRET_HEX_BYTES) {
      throw Object.assign(new Error('access secret generation failed'), { code: JDXB_SECRET_GENERATION_FAILED })
    }
    const secret = Buffer.from(raw).toString('hex')
    if (!HEX64_RE.test(secret)) continue
    try {
      validateAccessSecret(secret, JDXB_MANAGED_ACCESS_SECRET_KEY)
      return secret
    } catch {
      // 极端碰撞：继续尝试，不泄露候选值
    }
  }
  throw Object.assign(new Error('access secret generation failed'), { code: JDXB_SECRET_GENERATION_FAILED })
}

/** 读取托管字段（Volatile 引用或普通字符串）：{ present, value }，空串/缺失 present=false。 */
export function readManagedAccessSecret(jdxb) {
  return readManagedAccessSecretField(jdxb)
}

/**
 * 有效密钥解析：返回 { secret, source } 或 null（完全无来源）；存在但非法/不可读时抛 JDXB_INGRESS_CONFIG_INVALID。
 * 与 loadJdxbIngressConfig 共用同一实现，避免两套优先级。
 */
export function resolveEffectiveAccessKey(jdxb, env = process.env) {
  return resolveAccessSecretEntry(jdxb, env)
}

function envSourcePresent(env, name) {
  if (!env || typeof env !== 'object') return false
  const raw = env[name]
  return raw !== undefined && raw !== null && raw !== ''
}

/**
 * 自动生成前置检查：是否存在任何密钥来源（按存在性判断，不看有效性）。
 * 候选 jdxb 对象可来自 configEditor 的 current/inherited 以及实时配置；env 中非空 JDXB_ACCESS_SECRET* 也算。
 */
export function hasAnyConfiguredSource(jdxbCandidates, env = process.env) {
  if (envSourcePresent(env, 'JDXB_ACCESS_SECRET') || envSourcePresent(env, 'JDXB_ACCESS_SECRET_FILE')) return true
  const list = Array.isArray(jdxbCandidates) ? jdxbCandidates : [jdxbCandidates]
  for (const jdxb of list) {
    if (!jdxb || typeof jdxb !== 'object' || Array.isArray(jdxb)) continue
    if (readManagedAccessSecretField(jdxb).present) return true
    if (jdxb.accessSecretFile !== undefined && jdxb.accessSecretFile !== null && jdxb.accessSecretFile !== '') return true
    if (jdxb.accessSecret !== undefined && jdxb.accessSecret !== null && jdxb.accessSecret !== '') return true
  }
  return false
}

/** loader/volatile-update 的 paths 是否包含托管密钥字段（路径 ['jdxb','managedAccessSecret']）。 */
export function isManagedAccessSecretUpdate(paths, key = JDXB_MANAGED_ACCESS_SECRET_KEY) {
  if (!Array.isArray(paths)) return true
  for (const entry of paths) {
    if (Array.isArray(entry) && entry[0] === 'jdxb' && entry[1] === key) return true
    if (typeof entry === 'string' && entry === `jdxb.${key}`) return true
  }
  return false
}

/** 固定的安全持久化失败错误：不含配置值、底层错误消息或堆栈。 */
export function persistFailedError() {
  return Object.freeze({
    code: JDXB_SECRET_PERSIST_FAILED,
    message: 'access secret could not be saved; set it in the plugin settings or restart the plugin',
  })
}

/** 本地只读端点使用的内部视图（不冻结密钥明文到可序列化状态对象中）。 */
export function readyKeyView(entry) {
  return Object.freeze({ status: 'ready', key: entry.secret, source: entry.source })
}
export const NOT_READY_KEY_VIEW = Object.freeze({ status: 'not-ready' })
export const UNAVAILABLE_KEY_VIEW = Object.freeze({ status: 'unavailable' })
