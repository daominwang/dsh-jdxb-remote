// JDXB 本机状态入口（/jdxb-remote/）：仅本机主人可读的安全摘要。
// 不依赖 UUMit 控制面或旧 UI 模块；不提供配对、邀请、授权、曝光或断开等写操作。
import { REMOTE_MARKER_HEADER } from '../../proxy/gate.js'

export const JDXB_MANAGEMENT_PREFIX = '/jdxb-remote'
/** 本机主人只读当前有效访问密钥子端点（仅 GET/HEAD；明文只在此成功响应中出现）。 */
export const JDXB_ACCESS_KEY_PATH = `${JDXB_MANAGEMENT_PREFIX}/api/access-key`
/** 本机主人受控恢复端点（仅 POST）：不接受端口/URL/配置，只对当前已持久化配置排入单飞重试。 */
export const JDXB_INGRESS_RETRY_PATH = `${JDXB_MANAGEMENT_PREFIX}/api/ingress/retry`
export const JDXB_INGRESS_RETRY_NOT_APPLICABLE = 'JDXB_INGRESS_RETRY_NOT_APPLICABLE'

function isLoopbackAddress(addr) {
  if (!addr) return false
  const a = addr.replace(/^::ffff:/, '')
  return a === '::1' || /^127\.\d+\.\d+\.\d+$/.test(a)
}

function isLoopbackHostHeader(host) {
  if (!host) return false
  let u
  try {
    u = new URL(`http://${host}`)
  } catch {
    return false
  }
  const h = u.hostname.replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h)
}

function isAllowedLocalOrigin(origin, host) {
  if (typeof origin !== 'string' || origin.length === 0 || origin === 'null') return false
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.username || url.password || url.search || url.hash) return false
  // DSH Desktop 自带外壳：只接受确切的 dsh-app://app。
  if (url.protocol === 'dsh-app:') return origin === 'dsh-app://app'
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.pathname !== '/' && url.pathname !== '') return false
  return url.host.toLowerCase() === String(host || '').toLowerCase()
}

/** 跨源拒绝：显式 Origin 必须与回环 Host 同源（或 DSH Desktop 外壳）；Sec-Fetch-Site 只允许 same-origin/none。 */
function crossOriginRejection(req) {
  const headers = (req && req.headers) || {}
  const site = headers['sec-fetch-site']
  if (site !== undefined && site !== null && site !== '') {
    if (Array.isArray(site) || (site !== 'same-origin' && site !== 'none')) return 403
  }
  const origin = headers.origin
  if (origin !== undefined && origin !== null) {
    if (Array.isArray(origin) || !isAllowedLocalOrigin(origin, headers.host)) return 403
  }
  return 0
}

/**
 * 本机主人判定（与上游本机管理页相同的回环 + DSH 凭据 + 无远程标记约束）。
 * 返回拒绝状态码或 0。DSH 0.3 用 connection.admit；0.2 用 requestRejection。
 */
export function localOwnerRejection(req, connection) {
  if (req.headers[REMOTE_MARKER_HEADER] !== undefined) return 403
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress) || !isLoopbackHostHeader(req.headers.host)) return 403
  if (crossOriginRejection(req) !== 0) return 403
  if (!connection) return 403
  let request
  try {
    request = {
      headers: req.headers,
      method: req.method,
      url: new URL(req.url || '/', 'http://local'),
      transport: 'http',
      ...(req.socket ? { socket: req.socket } : {}),
    }
  } catch {
    return 403
  }
  try {
    if (typeof connection.admit === 'function') {
      const admission = connection.admit(request)
      if (!admission || typeof admission !== 'object') return 403
      if (Object.prototype.hasOwnProperty.call(admission, 'rejection')) {
        return typeof admission.rejection === 'number' ? admission.rejection : 403
      }
      if (!admission.peer) return 401
      const kind = admission.peer.principal && admission.peer.principal.kind
      return kind === undefined || kind === 'owner' ? 0 : 403
    }
    if (typeof connection.requestRejection === 'function') {
      const rejection = connection.requestRejection(request)
      return rejection === undefined ? 0 : rejection
    }
  } catch {
    return 403
  }
  return 403
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
}

const STATE_TEXT = {
  starting: 'starting（正在启动本机回环 listener）',
  listening: 'listening（仅表示本机回环 listener 已启动；公网映射未验证）',
  stopping: 'stopping（正在停止）',
  stopped: 'stopped（本机 listener 已停止）',
  error: 'error（本机 listener 启动或运行失败，已 fail closed）',
  unavailable: 'unavailable（未启动 listener：配置非法或宿主能力不足，已 fail closed）',
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

/** 由已脱敏的状态对象渲染最小自包含状态页；不读取任何秘密/请求头。 */
export function renderJdxbStatusPage(status) {
  const state = textOr(status && status.state, 'unknown')
  const mesh = Boolean(status && (status.network === 'jdxb-mesh' || (status.ingress && status.ingress.network === 'jdxb-mesh')))
  const stateText = mesh && state === 'listening' ? 'listening（本机 listener 已启动；jdxb-mesh 虚拟网络可达性未验证）' : (STATE_TEXT[state] || state)
  const listenerUrl = status && status.listener && typeof status.listener.url === 'string' ? status.listener.url : null
  const listenerText = listenerUrl || '未监听（没有可用的本地 ingress 地址）'
  const publicUrl = status && typeof status.public_url === 'string' ? status.public_url : null
  const ingress = status && status.ingress && typeof status.ingress === 'object' ? status.ingress : null
  const ttl = ingress && Number.isFinite(ingress.sessionTtlSec) ? `${ingress.sessionTtlSec} 秒` : '未知'
  const secure = ingress ? (ingress.secureCookie ? '是（https）' : mesh ? '否（jdxb-mesh 内 HTTP）' : '否（仅回环 http 联调）') : '未知'
  const err = status && status.last_error && typeof status.last_error === 'object' ? status.last_error : null
  const errText = err ? `${textOr(err.code, 'ERROR')}: ${textOr(err.message, '')}` : '无'
  const publicText = publicUrl ? escapeHtml(publicUrl) : '未配置或配置无效'
  const mappingText = mesh
    ? (publicUrl
      ? `当前为 <code>jdxb-mesh</code> 虚拟网络模式：让手机/其他电脑登录节点小宝同一私有网络，然后用浏览器打开组网 IP 入口 <code>${escapeHtml(publicUrl)}/__jdxb/login</code>。不需要内网穿透映射。`
      : '当前为 <code>jdxb-mesh</code> 虚拟网络模式，但缺少有效的组网入口 publicUrl。')
    : (listenerUrl
      ? `请在节点小宝侧（插件之外）把公网入口映射到本机回环地址 <code>${escapeHtml(listenerUrl)}</code>。`
      : '当前没有本机 listener 可供映射；请先修正配置或宿主能力后重启插件。')
  const loginText = publicUrl
    ? (mesh
      ? `<p>配置的组网入口登录路径：<code>${escapeHtml(publicUrl)}/__jdxb/login</code>（虚拟网络是否可达由节点小宝客户端决定，本插件尚未验证）。</p>`
      : `<p>配置的公网入口登录路径：<code>${escapeHtml(publicUrl)}/__jdxb/login</code>（是否可达取决于外部映射，尚未验证）。</p>`)
    : ''
  const modeGuide = mesh
    ? `<p>${mappingText} jdxb-mesh 为了接收 NodeBabyLink 虚拟网络转发的入站连接，在配置的 IPv4 监听地址（通常为 0.0.0.0）上提供 HTTP/1.1；所有本地接口都可能可达，请用防火墙限制来源并妥善保管访问秘密。</p>`
    : `<p>${mappingText} 真实外置映射请使用固定的非零 <code>ingressPort</code> / <code>JDXB_INGRESS_PORT</code>，并让公网入口指向同一端口。插件仅在 <code>127.0.0.1</code> 监听明文 HTTP/1.1，不做 TLS 终止。</p>`
  const footer = mesh
    ? '<p><strong>提示：</strong>状态为 listening 只证明本机 listener 已启动，不代表节点小宝虚拟网络可达或浏览器实测通过。</p>'
    : '<p><strong>提示：</strong>状态为 listening 只证明本机回环 listener 已启动，不代表节点小宝公网映射已连通，也不代表 DNS、TLS 或浏览器实测通过。</p>'
  return [
    '<!doctype html>',
    '<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>JDXB 远程访问 · 本机状态</title></head><body>',
    '<main><h1>JDXB 远程访问 · 本机状态</h1>',
    '<p>本页只在本机显示 JDXB 入口的安全摘要，不提供 UUMit 配对、邀请、授权、曝光或断开操作，也不读取或显示任何访问秘密、Cookie 或令牌。</p>',
    '<dl>',
    `<dt>状态</dt><dd>${escapeHtml(stateText)}</dd>`,
    `<dt>本地 ingress 监听地址</dt><dd>${listenerUrl ? `<code>${escapeHtml(listenerUrl)}</code>` : escapeHtml(listenerText)}</dd>`,
    `<dt>配置的${mesh ? '组网入口' : '公网入口'} origin（publicUrl）</dt><dd>${publicUrl ? `<code>${publicText}</code>` : publicText}</dd>`,
    '<dt>访问模式</dt><dd>仅单主人 private（自有访问秘密换签名会话；不支持 granted/public）</dd>',
    `<dt>网络模式</dt><dd>${mesh ? 'jdxb-mesh 虚拟网络（HTTP；仅可信私有网络使用）' : 'loopback 回环'}</dd>`,
    `<dt>会话有效期</dt><dd>${escapeHtml(ttl)}</dd>`,
    `<dt>会话 Cookie Secure</dt><dd>${escapeHtml(secure)}</dd>`,
    `<dt>最近错误</dt><dd>${escapeHtml(errText)}</dd>`,
    '</dl>',
    `<h2>${mesh ? '虚拟网络接入（节点小宝私有网络）' : '映射方法（由用户在节点小宝侧配置，插件不调用节点小宝 API）'}</h2>`,
    modeGuide,
    loginText,
    footer,
    '</main></body></html>',
  ].join('')
}

function sendJson(req, res, statusCode, payload, extraHeaders = {}) {
  if (!res || res.writableEnded || res.destroyed) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  })
  if (req && req.method === 'HEAD') res.end()
  else res.end(body)
}

/**
 * @param {{ status: () => object, connection?: {admit?: Function, requestRejection?: Function}, accessKey?: () => ({status:'ready',key:string,source:string}|{status:'not-ready'}|{status:'unavailable'}), ingressSettings?: () => object, ingressRetry?: () => boolean, log?: object }} o
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createJdxbManagementHandler({ status, connection, accessKey, ingressSettings, ingressRetry, log = {} } = {}) {
  if (typeof status !== 'function') throw new TypeError('jdxb management requires a status function')
  const sendRetryNotApplicable = (req, res) => sendJson(req, res, 409, { ok: false, error: { code: JDXB_INGRESS_RETRY_NOT_APPLICABLE, message: 'ingress retry is not applicable' } })
  return async function handleJdxbStatus(req, res) {
    try {
      const rejection = localOwnerRejection(req, connection)
      if (rejection !== 0) {
        sendJson(req, res, rejection, { ok: false, error: { code: rejection === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', message: 'local owner only' } })
        return
      }
      let pathname
      try {
        pathname = new URL(req.url || '/', 'http://local').pathname
      } catch {
        pathname = null
      }
      if (pathname === JDXB_MANAGEMENT_PREFIX) {
        res.writeHead(308, { location: `${JDXB_MANAGEMENT_PREFIX}/`, 'cache-control': 'no-store', 'content-length': '0' })
        res.end()
        return
      }
      if (pathname === JDXB_INGRESS_RETRY_PATH) {
        if (req.method !== 'POST') {
          sendJson(req, res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'only POST is supported' } }, { allow: 'POST' })
          return
        }
        // 受控恢复：不读取/不回显请求体或配置值；只在本机主人、未停止、无环境覆盖且当前为 EADDRINUSE error 时可受理。
        let view = null
        if (typeof ingressSettings === 'function') {
          try { view = ingressSettings() } catch { view = null }
        }
        let restricted = false
        if (view && typeof view === 'object') {
          const overrides = view.envOverrides
          if (overrides && (overrides.ingressPort === true || overrides.publicUrl === true)) restricted = true
          if (Array.isArray(view.reasons) && view.reasons.some((reason) => reason === 'PLUGIN_STOPPED' || reason === 'ENV_JDXB_INGRESS_PORT' || reason === 'ENV_JDXB_PUBLIC_URL')) restricted = true
          if (view.editable === false) restricted = true
        }
        let snapshot = null
        try { snapshot = status() } catch { snapshot = null }
        const retryableState = Boolean(snapshot && typeof snapshot === 'object' && snapshot.state === 'error' && snapshot.listener === null && snapshot.last_error && snapshot.last_error.code === 'EADDRINUSE')
        if (restricted || !retryableState || typeof ingressRetry !== 'function') {
          sendRetryNotApplicable(req, res)
          return
        }
        let accepted = false
        try {
          const result = ingressRetry()
          accepted = result === true || (result !== null && typeof result === 'object' && result.accepted === true)
        } catch {
          accepted = false
        }
        if (!accepted) {
          sendRetryNotApplicable(req, res)
          return
        }
        sendJson(req, res, 202, { ok: true, data: { accepted: true } })
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(req, res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'only GET is supported' } }, { allow: 'GET' })
        return
      }
      if (pathname === `${JDXB_MANAGEMENT_PREFIX}/` || pathname === `${JDXB_MANAGEMENT_PREFIX}/index.html`) {
        const html = renderJdxbStatusPage(status())
        const body = Buffer.from(html, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.length),
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'referrer-policy': 'no-referrer',
        })
        if (req.method === 'HEAD') res.end()
        else res.end(body)
        return
      }
      if (pathname === `${JDXB_MANAGEMENT_PREFIX}/api/status`) {
        let data = status()
        if (typeof ingressSettings === 'function') {
          try {
            data = { ...data, ingress_settings: ingressSettings() }
          } catch {
            // 控制视图失败不影响只读安全状态。
          }
        }
        sendJson(req, res, 200, { ok: true, data })
        return
      }
      if (pathname === JDXB_ACCESS_KEY_PATH) {
        let view = null
        try {
          view = typeof accessKey === 'function' ? accessKey() : null
        } catch {
          view = null
        }
        if (view && view.status === 'ready' && typeof view.key === 'string' && view.key.length > 0) {
          sendJson(req, res, 200, { ok: true, data: { key: view.key, source: view.source } })
          return
        }
        if (view && view.status === 'not-ready') {
          sendJson(req, res, 503, { ok: false, error: { code: 'JDXB_KEY_NOT_READY', message: 'access key is not ready' } }, { 'retry-after': '1' })
          return
        }
        sendJson(req, res, 503, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE', message: 'access key is unavailable' } })
        return
      }
      sendJson(req, res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } })
    } catch {
      try { log.warn?.('jdxb local status failed') } catch { /* ignore */ }
      try {
        if (!res.headersSent && !res.writableEnded) sendJson(req, res, 500, { ok: false, error: { code: 'JDXB_MANAGEMENT_ERROR', message: 'status unavailable' } })
        else if (!res.destroyed) res.destroy()
      } catch { /* ignore */ }
    }
  }
}
