// 节点小宝入口配置：从 jdxb 子对象 / JDXB_* 环境变量 / 权限受限秘密文件读取。
// 安全约束：错误信息只含字段名与原因，绝不回显访问秘密候选值或秘密文件内容。
import fs from 'node:fs'
import { JDXB_NETWORK_LOOPBACK, JDXB_NETWORK_MESH, isJdxbMeshIpv4Host } from '../../jdxb-network.js'

const DEFAULT_SESSION_TTL_SEC = 43200
const MIN_SESSION_TTL_SEC = 1
const MAX_SESSION_TTL_SEC = 2_592_000
const MIN_SECRET_CHARS = 32
const MAX_SECRET_FILE_BYTES = 16 * 1024
// 节点小宝不提供可验证的调用者身份与授权记录：只支持单主人 private。
// mode/tier 等权限键是本入口的可选校验键（非新增必填字段）：只能缺省或为 'private'。
const MODE_KEYS = ['mode', 'tier', 'accessMode', 'accessTier', 'callerTier', 'visibility', 'sharing', 'audience', 'access', 'permission']
const FORBIDDEN_KEYS = ['public', 'granted', 'allowPublic', 'allowGranted', 'enablePublic', 'enableGranted']
const MODE_ENV_KEYS = ['JDXB_MODE', 'JDXB_TIER', 'JDXB_ACCESS_MODE', 'JDXB_ACCESS_TIER']
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export function jdxbConfigError(field, reason) {
  const err = new Error(`invalid jdxb ingress config: ${field}: ${reason}`)
  err.name = 'JdxbIngressConfigError'
  err.code = 'JDXB_INGRESS_CONFIG_INVALID'
  err.field = field
  return err
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readEnv(env, name) {
  if (!env || typeof env !== 'object') return undefined
  const raw = env[name]
  if (raw === undefined || raw === null || raw === '') return undefined
  return typeof raw === 'string' ? raw : String(raw)
}

function fieldLabel(key, envName) {
  return envName ? `${key} (${envName})` : key
}

function safeErrCode(err) {
  return err && typeof err.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(err.code) ? err.code : 'read_error'
}

function resolveNetwork(input, env) {
  const envValue = readEnv(env, 'JDXB_NETWORK')
  if (envValue !== undefined) {
    if (envValue !== JDXB_NETWORK_LOOPBACK && envValue !== JDXB_NETWORK_MESH) {
      throw jdxbConfigError('network (JDXB_NETWORK)', 'must be "loopback" or "jdxb-mesh"')
    }
    return envValue
  }
  if (input.network === undefined) return JDXB_NETWORK_LOOPBACK
  if (input.network !== JDXB_NETWORK_LOOPBACK && input.network !== JDXB_NETWORK_MESH) {
    throw jdxbConfigError('network', 'must be "loopback" or "jdxb-mesh"')
  }
  return input.network
}

function rejectUnsupportedModes(input, env) {
  for (const key of MODE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue
    const value = input[key]
    if (value === undefined || value === null) continue
    if (value !== 'private') {
      throw jdxbConfigError(key, 'only the single-owner private mode is supported; granted and public are not supported')
    }
  }
  for (const key of FORBIDDEN_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue
    if (input[key] === undefined || input[key] === null) continue
    throw jdxbConfigError(key, 'granted/public sharing is not supported by 节点小宝 ingress; only single-owner private mode is available')
  }
  for (const envKey of MODE_ENV_KEYS) {
    const value = readEnv(env, envKey)
    if (value !== undefined && value !== 'private') {
      throw jdxbConfigError(envKey, 'only the single-owner private mode is supported; granted and public are not supported')
    }
  }
}

/** 规范化 publicUrl：浏览器实际访问的公网 origin（小写 scheme/host，去默认端口、路径、查询与片段）。 */
export function normalizeJdxbPublicUrl(raw, field = 'publicUrl', network = JDXB_NETWORK_LOOPBACK) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw jdxbConfigError(field, 'is required and must be a URL string')
  }
  if (raw.includes('?') || raw.includes('#') || raw.includes('@')) {
    throw jdxbConfigError(field, 'must be an origin without credentials, query, or hash')
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    throw jdxbConfigError(field, 'must be an absolute http(s) URL')
  }
  const scheme = url.protocol === 'https:' ? 'https' : url.protocol === 'http:' ? 'http' : null
  if (!scheme) throw jdxbConfigError(field, 'must use https (http is only allowed for loopback hosts)')
  if (url.username || url.password) throw jdxbConfigError(field, 'must not contain credentials')
  if (url.search || url.hash) throw jdxbConfigError(field, 'must not contain a query or hash')
  if (url.pathname !== '/' && url.pathname !== '') throw jdxbConfigError(field, 'must not contain a path')
  if (!url.hostname) throw jdxbConfigError(field, 'must contain a hostname')
  const hostname = url.hostname.toLowerCase()
  if (scheme === 'http' && !LOOPBACK_HOSTS.has(hostname)) {
    const meshAllowed = network === JDXB_NETWORK_MESH && isJdxbMeshIpv4Host(hostname)
    if (!meshAllowed) {
      throw jdxbConfigError(
        field,
        network === JDXB_NETWORK_MESH
          ? 'http is allowed only for loopback or 节点小宝 virtual-network IPv4 hosts in 100.64.0.0/10'
          : 'http is only allowed for loopback hosts; non-loopback hosts require https',
      )
    }
  }
  const host = url.host.toLowerCase()
  return { publicUrl: `${scheme}://${host}`, scheme, host }
}

function resolvePublicUrl(input, env, network) {
  const envValue = readEnv(env, 'JDXB_PUBLIC_URL')
  if (envValue !== undefined) return normalizeJdxbPublicUrl(envValue, fieldLabel('publicUrl', 'JDXB_PUBLIC_URL'), network)
  return normalizeJdxbPublicUrl(input.publicUrl, 'publicUrl', network)
}

function resolveSessionTtl(input, env) {
  const envValue = readEnv(env, 'JDXB_SESSION_TTL_SEC')
  if (envValue !== undefined) {
    if (!/^[0-9]+$/.test(envValue)) {
      throw jdxbConfigError(fieldLabel('sessionTtlSec', 'JDXB_SESSION_TTL_SEC'), 'must be a positive integer number of seconds')
    }
    const n = Number(envValue)
    if (!Number.isSafeInteger(n) || n < MIN_SESSION_TTL_SEC || n > MAX_SESSION_TTL_SEC) {
      throw jdxbConfigError(fieldLabel('sessionTtlSec', 'JDXB_SESSION_TTL_SEC'), `must be between ${MIN_SESSION_TTL_SEC} and ${MAX_SESSION_TTL_SEC} seconds`)
    }
    return n
  }
  const raw = input.sessionTtlSec
  if (raw === undefined || raw === null) return DEFAULT_SESSION_TTL_SEC
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_SESSION_TTL_SEC || raw > MAX_SESSION_TTL_SEC) {
    throw jdxbConfigError('sessionTtlSec', `must be an integer between ${MIN_SESSION_TTL_SEC} and ${MAX_SESSION_TTL_SEC} seconds`)
  }
  return raw
}

function readSecretFile(filePath, field) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw jdxbConfigError(field, 'must be a non-empty file path')
  }
  let linkStat
  try {
    linkStat = fs.lstatSync(filePath)
  } catch (err) {
    throw jdxbConfigError(field, `cannot be read (${safeErrCode(err)})`)
  }
  if (linkStat.isSymbolicLink()) throw jdxbConfigError(field, 'must be a regular file (symbolic links are not accepted)')
  if (!linkStat.isFile()) throw jdxbConfigError(field, 'must be a regular file')
  let fd
  try {
    // 用 O_NOFOLLOW 消除 lstat 与 open 之间的符号链接替换窗口（Windows 无该标志时退回普通只读打开，仍有 lstat+fstat 检查）。
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
    fd = fs.openSync(filePath, openFlags)
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw jdxbConfigError(field, 'must be a regular file')
    // POSIX：组/其他用户不得有任何权限位。Windows 的 Node POSIX mode 不可靠，依赖用户 ACL（未在代码中验证）。
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw jdxbConfigError(field, 'permissions are too open (group/other bits must be unset, e.g. chmod 600)')
    }
    if (st.size > MAX_SECRET_FILE_BYTES) throw jdxbConfigError(field, 'is too large')
    const text = fs.readFileSync(fd, 'utf8')
    if (Buffer.byteLength(text, 'utf8') > MAX_SECRET_FILE_BYTES) throw jdxbConfigError(field, 'is too large')
    return text.replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '')
  } catch (err) {
    if (err && err.code === 'JDXB_INGRESS_CONFIG_INVALID') throw err
    throw jdxbConfigError(field, `cannot be read (${safeErrCode(err)})`)
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

export function validateAccessSecret(secret, field) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw jdxbConfigError(field, 'must be a non-empty string')
  }
  if (/[\u0000-\u0020\u007f]/.test(secret)) {
    throw jdxbConfigError(field, 'must not contain whitespace or control characters')
  }
  const chars = Array.from(secret)
  if (chars.length < MIN_SECRET_CHARS) {
    throw jdxbConfigError(field, `must be at least ${MIN_SECRET_CHARS} characters`)
  }
  const counts = new Map()
  for (const ch of chars) counts.set(ch, (counts.get(ch) || 0) + 1)
  if (counts.size < 8) {
    throw jdxbConfigError(field, 'does not look high-entropy (generate it with a CSPRNG, e.g. 32 random bytes in base64url/hex)')
  }
  let bits = 0
  for (const n of counts.values()) {
    const p = n / chars.length
    bits -= n * Math.log2(p)
  }
  if (bits < 100) {
    throw jdxbConfigError(field, 'does not look high-entropy (generate it with a CSPRNG, e.g. 32 random bytes in base64url/hex)')
  }
  return secret
}

export function accessSecretMissingError() {
  return jdxbConfigError('accessSecret', 'is required (provide JDXB_ACCESS_SECRET, accessSecretFile/JDXB_ACCESS_SECRET_FILE, or accessSecret); no default secret is generated')
}

/**
 * 读取托管访问密钥字段 jdxb.managedAccessSecret：兼容 Cordis volatile 引用（.get()）与直接传入的普通字符串。
 * 空串/缺失按未配置处理；非空非字符串或引用读取异常视为“存在但不可用”，由校验器 fail-closed（不回显）。
 * @returns {{ present: boolean, value: unknown }}
 */
export function readManagedAccessSecretField(input) {
  if (!isPlainObject(input)) return { present: false, value: undefined }
  let raw
  try {
    raw = input.managedAccessSecret
    if (raw !== null && typeof raw === 'object') {
      if (typeof raw.get !== 'function') return { present: true, value: undefined }
      raw = raw.get()
    }
  } catch {
    return { present: true, value: undefined }
  }
  if (raw === undefined || raw === null || raw === '') return { present: false, value: undefined }
  return { present: true, value: raw }
}

/**
 * 解析当前生效的访问密钥与来源（唯一优先级实现）：
 * managed > JDXB_ACCESS_SECRET > JDXB_ACCESS_SECRET_FILE > jdxb.accessSecretFile > jdxb.accessSecret。
 * 完全没有来源返回 null；任一来源存在但非法/不可读抛 JDXB_INGRESS_CONFIG_INVALID（不回显，不回退，不自动生成）。
 * @returns {{ secret: string, source: 'managed' | 'legacy-env' | 'legacy-config' } | null}
 */
export function resolveAccessSecretEntry(input = {}, env = process.env) {
  if (!isPlainObject(input)) throw jdxbConfigError('jdxb', 'must be an object')
  const managed = readManagedAccessSecretField(input)
  if (managed.present) {
    return { secret: validateAccessSecret(managed.value, 'managedAccessSecret'), source: 'managed' }
  }
  const envSecret = readEnv(env, 'JDXB_ACCESS_SECRET')
  if (envSecret !== undefined) {
    return { secret: validateAccessSecret(envSecret, fieldLabel('accessSecret', 'JDXB_ACCESS_SECRET')), source: 'legacy-env' }
  }
  const envFile = readEnv(env, 'JDXB_ACCESS_SECRET_FILE')
  if (envFile !== undefined) {
    const field = fieldLabel('accessSecretFile', 'JDXB_ACCESS_SECRET_FILE')
    return { secret: validateAccessSecret(readSecretFile(envFile, field), 'accessSecret'), source: 'legacy-env' }
  }
  if (input.accessSecretFile !== undefined && input.accessSecretFile !== null && input.accessSecretFile !== '') {
    if (typeof input.accessSecretFile !== 'string') throw jdxbConfigError('accessSecretFile', 'must be a file path string')
    return { secret: validateAccessSecret(readSecretFile(input.accessSecretFile, 'accessSecretFile'), 'accessSecret'), source: 'legacy-config' }
  }
  if (input.accessSecret !== undefined && input.accessSecret !== null && input.accessSecret !== '') {
    return { secret: validateAccessSecret(input.accessSecret, 'accessSecret'), source: 'legacy-config' }
  }
  return null
}

function resolveAccessSecret(input, env) {
  const entry = resolveAccessSecretEntry(input, env)
  if (entry !== null) return entry.secret
  throw accessSecretMissingError()
}

/**
 * 校验并规范化 ingress 配置。非法同步抛错；错误不含秘密值。
 * @returns {Readonly<{ publicUrl: string, scheme: 'https'|'http', host: string, sessionTtlSec: number, accessSecret: string }>}
 */
export function loadJdxbIngressConfig(input = {}, env = process.env) {
  if (input === undefined || input === null) input = {}
  if (!isPlainObject(input)) throw jdxbConfigError('jdxb', 'must be an object')
  rejectUnsupportedModes(input, env)
  const network = resolveNetwork(input, env)
  const pub = resolvePublicUrl(input, env, network)
  const sessionTtlSec = resolveSessionTtl(input, env)
  const accessSecret = resolveAccessSecret(input, env)
  const config = { publicUrl: pub.publicUrl, scheme: pub.scheme, host: pub.host, sessionTtlSec, accessSecret }
  if (network === JDXB_NETWORK_MESH) config.network = network
  // 即使误被 JSON.stringify / 日志序列化，也绝不输出 accessSecret。
  Object.defineProperty(config, 'toJSON', {
    value: () => describeJdxbIngressConfig(config),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return Object.freeze(config)
}

/** 不含秘密的安全摘要，供状态页/启动日志使用。 */
export function describeJdxbIngressConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('invalid jdxb ingress config: config: must be an object')
  const summary = {
    mode: 'private',
    publicUrl: config.publicUrl,
    scheme: config.scheme,
    host: config.host,
    sessionTtlSec: config.sessionTtlSec,
    secureCookie: config.scheme === 'https',
  }
  if (config.network === JDXB_NETWORK_MESH) summary.network = config.network
  return Object.freeze(summary)
}