// JDXB 入口端口/公开 origin 的可编辑设置辅助：解除 volatile 引用、校验端口与 publicUrl 同步、识别环境变量覆盖。
// 约束：错误只含字段与固定原因，绝不回显配置值或秘密；环境变量非空时页面只读。
import { normalizeJdxbPublicUrl } from './config.js'
import { JDXB_NETWORK_LOOPBACK, JDXB_NETWORK_MESH } from '../../jdxb-network.js'

export const MIN_MANUAL_INGRESS_PORT = 1
export const MAX_MANUAL_INGRESS_PORT = 65535
export const JDXB_INGRESS_SETTINGS_PATH = '/jdxb-remote/api/status'
/** 与 jdxb-management.js 的同名导出保持一致：仅本机主人受控 POST 重试端点。 */
export const JDXB_INGRESS_RETRY_PATH = '/jdxb-remote/api/ingress/retry'

export class JdxbIngressSettingsError extends TypeError {
  constructor(field, message) {
    super('invalid JDXB ingress settings: ' + field + ': ' + message)
    this.name = 'JdxbIngressSettingsError'
    this.code = 'JDXB_INGRESS_SETTINGS_INVALID'
    this.field = field
  }
}

function settingsError(field, message) { return new JdxbIngressSettingsError(field, message) }
function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

/** 读取 Cordis volatile 引用当前值或普通字符串/数字；普通值原样返回。 */
export function readConfigValue(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get() } catch { return undefined }
  }
  return value
}

/** 生成传给现有 carrier/ingress 加载器的普通对象快照，兼容真实 Cordis refs 与单元测试普通对象。 */
export function materializeJdxbConfig(input) {
  if (!isPlainObject(input)) return input
  const out = {}
  for (const key of Object.keys(input)) out[key] = readConfigValue(input[key])
  return out
}

export function nonEmptyEnv(env, name) {
  if (!env || typeof env !== 'object') return false
  const value = env[name]
  return value !== undefined && value !== null && value !== ''
}

export function ingressEnvOverrides(env = process.env) {
  return Object.freeze({
    ingressPort: nonEmptyEnv(env, 'JDXB_INGRESS_PORT'),
    publicUrl: nonEmptyEnv(env, 'JDXB_PUBLIC_URL'),
  })
}

/** loader/volatile-update paths 是否包含入口端口或 publicUrl。非数组按全量变化保守处理。 */
export function ingressSettingsUpdate(paths) {
  const changed = { ingressPort: false, publicUrl: false }
  if (!Array.isArray(paths)) return { ingressPort: true, publicUrl: true }
  for (const entry of paths) {
    let path = entry
    if (typeof entry === 'string') path = entry.split('.')
    if (!Array.isArray(path) || path[0] !== 'jdxb') continue
    if (path[1] === 'ingressPort') changed.ingressPort = true
    if (path[1] === 'publicUrl') changed.publicUrl = true
  }
  return changed
}

function validPort(port) {
  return typeof port === 'number' && Number.isInteger(port) && port >= MIN_MANUAL_INGRESS_PORT && port <= MAX_MANUAL_INGRESS_PORT
}

/** 与运行时一致的生效 network：非空 JDXB_NETWORK 优先，否则配置 network（缺省 loopback）。 */
function effectiveNetwork(next, env) {
  if (nonEmptyEnv(env, 'JDXB_NETWORK')) {
    const value = env.JDXB_NETWORK
    if (value === JDXB_NETWORK_LOOPBACK || value === JDXB_NETWORK_MESH) return value
    throw settingsError('publicUrl', 'must be a valid origin for the current network mode')
  }
  const configured = isPlainObject(next) ? next.network : undefined
  if (configured === undefined || configured === null) return JDXB_NETWORK_LOOPBACK
  if (configured === JDXB_NETWORK_LOOPBACK || configured === JDXB_NETWORK_MESH) return configured
  throw settingsError('publicUrl', 'must be a valid origin for the current network mode')
}

function normalizedPublicOrigin(rawUrl, network) {
  let normalized
  try {
    normalized = normalizeJdxbPublicUrl(rawUrl, 'publicUrl', network).publicUrl
  } catch {
    throw settingsError('publicUrl', 'must be a valid origin for the current network mode')
  }
  let origin
  try {
    origin = parsePublicOrigin(normalized)
  } catch {
    throw settingsError('publicUrl', 'must be a valid origin for the current network mode')
  }
  return { normalized, origin }
}

/** 解析已规范化的 http(s) origin，返回 scheme/host 与实际端口（默认端口 80/443）。 */
export function parsePublicOrigin(rawUrl) {
  if (typeof rawUrl !== 'string') throw settingsError('publicUrl', 'must be an origin string')
  const match = /^(https?):\/\/(\[[0-9a-fA-F:]+\]|[^\/:?#@\s]+)(?::([0-9]+))?$/.exec(rawUrl)
  if (!match) throw settingsError('publicUrl', 'must be a plain http(s) origin')
  const scheme = match[1].toLowerCase()
  const host = match[2].toLowerCase()
  const defaultPort = scheme === 'https' ? 443 : 80
  let port = defaultPort
  if (match[3] !== undefined) {
    if (!/^[1-9][0-9]*$/.test(match[3])) throw settingsError('publicUrl', 'has an invalid port')
    port = Number(match[3])
    if (!validPort(port)) throw settingsError('publicUrl', 'port must be between 1 and 65535')
  }
  return Object.freeze({ scheme, host, port })
}

/** 仅替换 origin 的端口，保留协议与主机；默认端口按 URL 规范省略。 */
export function withPublicUrlPort(rawUrl, port) {
  if (!validPort(port)) throw settingsError('ingressPort', 'must be an integer between 1 and 65535')
  const parsed = parsePublicOrigin(rawUrl)
  const defaultPort = parsed.scheme === 'https' ? 443 : 80
  return parsed.scheme + '://' + parsed.host + (port === defaultPort ? '' : ':' + port)
}

/**
 * 校验一次手动端口切换：端口必须 1..65535；next.publicUrl 先按生效 network（非空 JDXB_NETWORK 优先）
 * 用与运行时相同的规范化权威归一化，其有效端口必须等于目标 ingressPort；若存在可规范化的旧 origin 锚，
 * 还必须保持同一 scheme/host（旧的尾斜杠/大小写/显式默认端口均先规范化再比较）。没有有效旧锚时允许任意
 * 合法同步 pair 首次建立锚（F4）。返回规范化后的 { ingressPort, publicUrl }；失败抛固定错误、不回显输入。
 */
export function validateManualIngressTransition({ previous, next, env = process.env } = {}) {
  const prev = isPlainObject(previous) ? previous : null
  const nxt = isPlainObject(next) ? next : {}
  const port = nxt.ingressPort
  if (!validPort(port)) throw settingsError('ingressPort', 'must be an integer between 1 and 65535')
  const network = effectiveNetwork(nxt, env)
  const { normalized, origin } = normalizedPublicOrigin(nxt.publicUrl, network)
  if (origin.port !== port) throw settingsError('publicUrl', 'must use the same port as ingressPort')
  if (prev && typeof prev.publicUrl === 'string') {
    let previousOrigin = null
    try {
      const previousNormalized = normalizeJdxbPublicUrl(prev.publicUrl, 'publicUrl', network).publicUrl
      previousOrigin = parsePublicOrigin(previousNormalized)
    } catch {
      previousOrigin = null
    }
    if (previousOrigin !== null && (previousOrigin.scheme !== origin.scheme || previousOrigin.host !== origin.host)) {
      throw settingsError('publicUrl', 'must keep the same scheme and host as the previous publicUrl')
    }
  }
  return Object.freeze({ ingressPort: port, publicUrl: normalized })
}

/**
 * 启动/重载/密钥恢复路径的持久化同步校验（F3）：无环境覆盖且 ingressPort 为固定 1..65535 时，
 * 规范化后的 publicUrl 有效端口必须等于该固定端口。唯一例外是旧反向代理式配置：publicUrl 有效端口
 * 为该 scheme 的默认端口（https 443 / http 80），而本地 ingressPort 是另一个固定非零端口；此兼容只
 * 用于启动/重载，手动切换仍严格同端口。缺省/0 临时端口、非法字段或任一环境覆盖时返回 null，交由既有
 * runtime 校验给出原有错误码；显式非默认端口错配抛 JDXB_INGRESS_SETTINGS_INVALID。
 */
export function validatePersistedIngressPair({ jdxb, env = process.env } = {}) {
  if (!isPlainObject(jdxb)) return null
  const overrides = ingressEnvOverrides(env)
  if (overrides.ingressPort || overrides.publicUrl) return null
  const port = jdxb.ingressPort
  const fixedPort = typeof port === 'number' && Number.isInteger(port) && port >= MIN_MANUAL_INGRESS_PORT && port <= MAX_MANUAL_INGRESS_PORT
  let network
  try { network = effectiveNetwork(jdxb, env) } catch { return null }
  let normalized
  try {
    normalized = normalizeJdxbPublicUrl(jdxb.publicUrl, 'publicUrl', network).publicUrl
  } catch {
    return null
  }
  let origin
  try {
    origin = parsePublicOrigin(normalized)
  } catch {
    // new URL 会接受 :0 这类不可用的 origin 端口；启动/重载同样必须拒绝，交给本机用户用合法同步 pair 修复。
    throw settingsError('publicUrl', 'must use a valid port between 1 and 65535')
  }
  if (!fixedPort) return null
  if (origin.port === port) {
    return Object.freeze({ ingressPort: port, publicUrl: normalized, network, legacyDefaultPort: false })
  }
  const defaultPort = origin.scheme === 'https' ? 443 : 80
  if (origin.port === defaultPort) {
    return Object.freeze({ ingressPort: port, publicUrl: normalized, network, legacyDefaultPort: true })
  }
  throw settingsError('publicUrl', 'must use the same port as ingressPort')
}

/** 暴露给本机详情页的安全控制视图：只含可编辑性/原因与已配置端口/公开 origin，不含秘密。 */
export function ingressSettingsView({ jdxb, env = process.env, stopped = false } = {}) {
  const configured = materializeJdxbConfig(jdxb)
  const envOverrides = ingressEnvOverrides(env)
  const reasons = []
  if (envOverrides.ingressPort) reasons.push('ENV_JDXB_INGRESS_PORT')
  if (envOverrides.publicUrl) reasons.push('ENV_JDXB_PUBLIC_URL')
  if (stopped) reasons.push('PLUGIN_STOPPED')
  const port = isPlainObject(configured) && typeof configured.ingressPort === 'number' && Number.isInteger(configured.ingressPort) && configured.ingressPort >= 0 && configured.ingressPort <= 65535 ? configured.ingressPort : null
  const publicUrl = isPlainObject(configured) && typeof configured.publicUrl === 'string' ? configured.publicUrl : null
  return Object.freeze({
    editable: reasons.length === 0,
    reasons: Object.freeze(reasons),
    envOverrides,
    configured: Object.freeze({ ingressPort: port, publicUrl }),
  })
}
