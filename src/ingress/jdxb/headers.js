// 认证通过后的兼容视图：删除远端传来的任何身份/来源/转发类伪头，再只注入单值 private/owner 元数据。
// 同时重建 req.headers / req.rawHeaders / req.headersDistinct，供原 LoopbackProxy 的 gate/rewriteHeaders 读取。

// 明确列出的转发/来源类头；x-forwarded-* 前缀另行整体删除。
const FORWARDING_HEADERS = new Set([
  'forwarded',
  'forwarded-for',
  'x-forwarded',
  'x-real-ip',
  'via',
  'proxy-authorization',
  'proxy-connection',
  'cf-connecting-ip',
  'true-client-ip',
  'x-client-ip',
  'x-original-forwarded-for',
  'x-original-url',
  'x-rewrite-url',
  'fastly-client-ip',
  'x-cluster-client-ip',
  'x-proxyuser-ip',
  'x-remote-ip',
])

export function isDroppedRequestHeader(name) {
  const lower = String(name).toLowerCase()
  if (lower === 'x-uumit' || lower.startsWith('x-uumit-')) return true
  if (lower.startsWith('x-forwarded-')) return true
  return FORWARDING_HEADERS.has(lower)
}

/** 交给原 LoopbackProxy 的等价规则：仅单主人 private；legacy 不复用公网主机。 */
export function buildJdxbCompatRule({ scheme, host }) {
  const entry = Object.freeze({
    scheme,
    aliasHost: host,
    legacyHost: '',
    oldAliasHost: '',
    entryURL: `${scheme}://${host}/`,
  })
  return Object.freeze({ tier: 'private', entry })
}

function setOwn(target, key, value) {
  // 用 defineProperty 避免 __proto__ 之类畸形头名触发原型 setter。
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/**
 * 清理远端伪头并合成兼容元数据（就地更新 req 的三个头视图）。
 * @param {import('node:http').IncomingMessage} req
 * @param {{ rule: { entry: { scheme: string, aliasHost: string } }, callerId: string }} opts
 */
export function applyJdxbCompatView(req, { rule, callerId }) {
  const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : []
  const keptRaw = []
  const distinct = {}
  const grouped = new Map()
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = String(raw[i])
    const value = String(raw[i + 1])
    if (isDroppedRequestHeader(name)) continue
    keptRaw.push(name, value)
    const lower = name.toLowerCase()
    let list = grouped.get(lower)
    if (!list) {
      list = []
      grouped.set(lower, list)
    }
    list.push(value)
  }
  const headers = {}
  for (const [lower, list] of grouped) {
    const joined = list.length === 1 ? list[0] : lower === 'cookie' ? list.join('; ') : list.join(', ')
    setOwn(distinct, lower, list.slice())
    setOwn(headers, lower, joined)
  }
  const scheme = rule.entry.scheme
  const aliasHost = rule.entry.aliasHost
  // 仅注入恰好一份合成元数据；不生成 x-uumit-grant-id。
  const synthetic = [
    ['x-uumit-caller-type', 'owner'],
    ['x-uumit-caller-id', callerId],
    ['x-uumit-public-host', aliasHost],
    ['x-uumit-public-proto', scheme],
  ]
  for (const [name, value] of synthetic) {
    keptRaw.push(name, value)
    setOwn(distinct, name, [value])
    setOwn(headers, name, value)
  }
  req.rawHeaders = keptRaw
  req.headers = headers
  try {
    Object.defineProperty(req, 'headersDistinct', { value: distinct, writable: true, enumerable: true, configurable: true })
  } catch {
    req.headersDistinct = distinct
  }
  return req
}
