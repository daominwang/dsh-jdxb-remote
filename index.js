// DeepSeek Harness 远程访问插件入口。
// 默认模式是节点小宝：本机 127.0.0.1 回环 HTTP/1.1 carrier → 自有私密会话鉴权 ingress →
// 未修改的原 LoopbackProxy/InnerAuth → DSH 本机 origin。节点小宝公网映射在插件之外由用户配置。
// 旧的 UUMit/frp 挂载仅在顶层显式 `mode: 'uumit'` 时作为 legacy 动态加载；默认路径不导入它。
import { InnerAuth } from './src/proxy/inner-auth.js'
import { LoopbackProxy } from './src/proxy/loopback.js'
import { JdxbCarrier, loadJdxbCarrierConfig } from './src/carrier/jdxb/index.js'
import { JdxbIngress, loadJdxbIngressConfig, describeJdxbIngressConfig } from './src/ingress/jdxb/index.js'
import { JDXB_MANAGEMENT_PREFIX, JDXB_ACCESS_KEY_PATH, JDXB_INGRESS_RETRY_PATH, createJdxbManagementHandler } from './src/ingress/jdxb/jdxb-management.js'
import { resolveAccessSecretEntry, accessSecretMissingError } from './src/ingress/jdxb/config.js'
import { createAccessKeyProvisioner, canAutoProvision } from './src/ingress/jdxb/access-key-provisioner.js'
import { isManagedAccessSecretUpdate, persistFailedError, readyKeyView, NOT_READY_KEY_VIEW, UNAVAILABLE_KEY_VIEW } from './src/ingress/jdxb/access-key.js'
import { ingressEnvOverrides, ingressSettingsUpdate, ingressSettingsView, materializeJdxbConfig, parsePublicOrigin, validateManualIngressTransition, validatePersistedIngressPair } from './src/ingress/jdxb/ingress-settings.js'
import { detectHost, PACKAGE, VERSION } from './src/compat/host.js'
import { probeCapabilities } from './src/compat/capabilities.js'
import { evaluateCompatibility, publicCompat } from './src/compat/guard.js'

export { VERSION, JDXB_ACCESS_KEY_PATH, JDXB_INGRESS_RETRY_PATH }

// DSH 0.3 函数式插件配置 schema：声明实时可编辑的托管密钥（role secret + volatile）与入口端口/publicUrl（volatile 普通字段）。
// 非 strict object 解析保留既有 mode/jdxb/legacy 与未知旧字段；不设 default/required/占位密钥。
// 纯 Node 单元测试环境通常解析不到宿主共享的 @deepseek-ai/schemastery：此时 Config 保持 undefined，
// 真实 DSH 中必须解析得到真实 schema（不得把安装路径写进生产源码）。
let schemastery = null
try {
  const mod = await import('@deepseek-ai/schemastery')
  schemastery = mod && mod.default ? mod.default : mod
} catch {
  schemastery = null
}
export const Config = schemastery && typeof schemastery.object === 'function' && typeof schemastery.string === 'function' && typeof schemastery.number === 'function'
  ? schemastery.object({
      jdxb: schemastery.object({
        managedAccessSecret: schemastery.string().role('secret').volatile(),
        // 0 仍为代码默认/测试临时端口；详情页手动保存仅接受 1..65535，并在运行时再次校验。
        ingressPort: schemastery.number().step(1).min(0).max(65535).volatile(),
        publicUrl: schemastery.string().volatile(),
      }),
    })
  : undefined
export const name = 'uumit-remote'
// cordis 的 inject 只有必需服务；工具在旧 legacy 模式下按可用性经 ctx.inject 挂载。
export const inject = ['webServer', 'connection']

export const DEFAULT_PLUGIN_MODE = 'jdxb'
export const PLUGIN_MODES = Object.freeze(['jdxb', 'uumit'])
export const JDXB_LOCAL_STATUS_PATH = JDXB_MANAGEMENT_PREFIX

export class JdxbPluginConfigError extends TypeError {
  constructor(field, message) {
    super(`invalid plugin config: ${field}: ${message}`)
    this.name = 'JdxbPluginConfigError'
    this.code = 'JDXB_PLUGIN_CONFIG_INVALID'
    this.field = field
  }
}

/** 顶层模式：缺省 jdxb；uumit 仅显式 legacy。其它值一律非法（错误不回显输入值）。 */
export function resolvePluginMode(input) {
  if (input === undefined) return DEFAULT_PLUGIN_MODE
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new JdxbPluginConfigError('config', 'must be an object')
  }
  const mode = input.mode === undefined ? DEFAULT_PLUGIN_MODE : input.mode
  if (mode !== 'jdxb' && mode !== 'uumit') {
    throw new JdxbPluginConfigError('mode', 'must be "jdxb" (default) or "uumit" (explicit legacy UUMit/frp mode)')
  }
  return mode
}

function errorRecord(err, fallbackCode = 'ERR_JDXB_PLUGIN') {
  const code = err && typeof err.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(err.code) ? err.code : fallbackCode
  let message = err && typeof err.message === 'string' ? err.message : String(err ?? 'unknown error')
  message = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500) || 'unknown error'
  return { code, message }
}

function loggerOf(ctx) {
  if (ctx && typeof ctx.logger === 'function') {
    try {
      return ctx.logger('uumit-remote')
    } catch {
      // 回落到 console
    }
  }
  return console
}

function safeOrigin(ctx) {
  try {
    return typeof ctx?.webServer?.getOrigin === 'function' ? ctx.webServer.getOrigin() : null
  } catch {
    return null
  }
}

function disposeAll(disposers) {
  for (const d of disposers.splice(0)) {
    try {
      d()
    } catch {
      // 已随上下文释放
    }
  }
}

function onDispose(ctx, stop) {
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => stop)
      return
    } catch {
      // 旧版 Cordis 回落到 dispose 事件
    }
  }
  if (typeof ctx?.on === 'function') {
    try {
      ctx.on('dispose', stop)
    } catch {
      // 监听器注册失败时仍返回 stop 供调用方释放
    }
  }
}

// DSH 0.3 的 connection.admit() 读取 connection.authentication，cordis 要求调用方上下文声明该依赖。
function managementConnection(ctx) {
  let connection = ctx.connection
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['connection.authentication'], (sub) => {
        connection = sub.connection
        const reset = () => {
          connection = ctx.connection
        }
        if (typeof sub.effect === 'function') sub.effect(() => reset)
        else if (typeof sub.on === 'function') sub.on('dispose', reset)
      })
    } catch {
      // 旧版没有 connection.authentication，沿用原 connection
    }
  }
  // 每次调用时按当前生效的 connection 动态分发：保留旧宿主优先 requestRejection、新宿主用 admit 的顺序。
  const view = {}
  Object.defineProperties(view, {
    requestRejection: {
      enumerable: true,
      get() {
        return connection && typeof connection.requestRejection === 'function'
          ? (request) => connection.requestRejection(request)
          : undefined
      },
    },
    admit: {
      enumerable: true,
      get() {
        return connection && typeof connection.requestRejection !== 'function' && typeof connection.admit === 'function'
          ? (request) => connection.admit(request)
          : undefined
      },
    },
  })
  return view
}

// ── 节点小宝（默认）───────────────────────────────────────────────────────────────

let activeStatusSequence = 0

function safeLastError(value) {
  if (!value || typeof value !== 'object') return null
  return { code: typeof value.code === 'string' ? value.code : 'ERR_JDXB', message: typeof value.message === 'string' ? value.message : '' }
}

/**
 * 构造节点小宝组合运行时（不监听直到 start()）。配置非法同步抛错；不会创建 UUMit/Store/frp 对象。
 * 仅导出安全状态/地址与启停；原始 accessSecret 只留在 ingress 实例内部，不在本对象上。
 */
export function createJdxbRuntime({ ctx, jdxb = {}, env = process.env, log = loggerOf(ctx), now = Date.now } = {}) {
  if (!ctx || typeof ctx?.webServer?.getOrigin !== 'function' || !ctx.connection) {
    throw new TypeError('节点小宝 runtime requires ctx.webServer.getOrigin() and ctx.connection')
  }
  if (typeof now !== 'function') throw new TypeError('节点小宝 runtime now option must be a function')
  if (jdxb === null || typeof jdxb !== 'object' || Array.isArray(jdxb)) {
    throw new JdxbPluginConfigError('jdxb', 'must be an object')
  }
  const ingressConfig = loadJdxbIngressConfig(jdxb, env)
  const carrierConfig = loadJdxbCarrierConfig(jdxb, env)
  if (carrierConfig.publicUrl !== ingressConfig.publicUrl) {
    throw new JdxbPluginConfigError('publicUrl', 'carrier and ingress normalization disagree')
  }
  const safeIngress = describeJdxbIngressConfig(ingressConfig)
  const origin = () => ctx.webServer.getOrigin()
  const innerAuth = new InnerAuth(ctx.connection, origin, { ctx })
  const proxy = new LoopbackProxy({ origin, innerAuth, log })
  const ingress = new JdxbIngress({ config: ingressConfig, proxy, log, now })
  const carrier = new JdxbCarrier({ config: carrierConfig, handler: ingress.handler, log })
  const meshNetwork = carrierConfig.network === 'jdxb-mesh'
  const id = ++activeStatusSequence
  let startRequested = false
  let startPromise = null
  let stopRequested = false
  let stopPromise = null
  let lastStartError = null
  let lastLoggedState = null
  let keyAvailable = true
  let keyError = null

  function rotateAccessSecret(secret) {
    ingress.rotateAccessSecret(secret)
    keyAvailable = true
    keyError = null
  }

  function suspendAccessSecret(error) {
    ingress.suspend()
    keyAvailable = false
    keyError = safeLastError(error) || { code: 'JDXB_INGRESS_CONFIG_INVALID', message: 'access secret is unavailable' }
  }

  function status() {
    const snap = carrier.snapshot()
    const listener = snap.state === 'listening' ? snap.address : null
    if (!keyAvailable) {
      // 运行中托管密钥被清空且无 legacy 回落或写入非法值：fail-closed，不保留旧密钥服务。
      return Object.freeze({
        mode: 'jdxb',
        state: 'unavailable',
        private_only: true,
        public_mapping: 'unverified',
        start_requested: startRequested,
        listener: null,
        public_url: null,
        ingress: null,
        ...(meshNetwork ? { network: 'jdxb-mesh' } : {}),
        last_error: safeLastError(keyError),
      })
    }
    return Object.freeze({
      mode: 'jdxb',
      state: snap.state,
      private_only: true,
      public_mapping: 'unverified',
      start_requested: startRequested,
      listener,
      public_url: ingressConfig.publicUrl,
      ingress: safeIngress,
      ...(meshNetwork ? { network: 'jdxb-mesh' } : {}),
      last_error: safeLastError(snap.lastError || lastStartError),
    })
  }

  carrier.on('state', (snap) => {
    if (!snap || typeof snap !== 'object' || snap.state === lastLoggedState) return
    lastLoggedState = snap.state
    if (snap.state === 'starting') log.info?.(meshNetwork ? `节点小宝 carrier (${id}) starting in jdxb-mesh network mode...` : `节点小宝 carrier (${id}) starting on 127.0.0.1...`)
    else if (snap.state === 'stopping') log.info?.(`节点小宝 carrier (${id}) stopping...`)
  })
  carrier.on('error', (err) => {
    const rec = errorRecord(err, 'ERR_JDXB_CARRIER')
    log.warn?.(`节点小宝 carrier error (${rec.code}): ${rec.message}`)
  })

  function start() {
    if (startPromise) return startPromise
    startRequested = true
    let begin
    try {
      begin = Promise.resolve(carrier.start())
    } catch (err) {
      begin = Promise.reject(err)
    }
    startPromise = begin.then((snap) => {
      const addr = snap && snap.address ? snap.address : null
      if (addr && typeof addr.url === 'string') {
        if (meshNetwork) {
          log.info?.(`节点小宝 virtual-network ingress listening on ${addr.url} (jdxb-mesh HTTP; bind ${addr.host}; private-network reachability NOT verified).`)
          log.info?.(`节点小宝 configured mesh origin (reachability NOT verified): ${ingressConfig.publicUrl} ; login path ${ingressConfig.publicUrl}/__jdxb/login`)
          log.info?.('节点小宝 jdxb-mesh binds 0.0.0.0 for NodeBabyLink virtual-network delivery; restrict inbound traffic with a firewall and keep the access secret private.')
        } else {
          log.info?.(`节点小宝 loopback ingress listening on ${addr.url} (bind 127.0.0.1 only; single-owner private).`)
          log.info?.(`节点小宝 configured publicUrl (external mapping NOT verified): ${ingressConfig.publicUrl} ; login path ${ingressConfig.publicUrl}/__jdxb/login`)
          log.info?.('节点小宝 public reachability is NOT verified by this process; map the public entry to the loopback listener outside this plugin.')
        }
        // 实际监听端口与 publicUrl 端口不一致时明确告警：临时端口（ingressPort=0）或外置默认端口反向代理都需要用户确认映射。
        try {
          const publicPort = parsePublicOrigin(ingressConfig.publicUrl).port
          if (Number.isInteger(addr.port) && addr.port !== publicPort) {
            log.warn?.(`节点小宝 ingress listener port ${addr.port} differs from publicUrl port ${publicPort}; configure the external mapping/gateway accordingly or set ingressPort to a fixed port matching publicUrl`)
          }
        } catch { /* ingressConfig.publicUrl 已通过校验 */ }
      }
      return status()
    }, (err) => {
      const rec = errorRecord(err, 'ERR_JDXB_START')
      const cancelled = stopRequested && rec.code === 'ECANCELED'
      lastStartError = cancelled ? null : rec
      if (!cancelled) {
        log.warn?.(`节点小宝 ${meshNetwork ? 'virtual-network' : 'loopback'} ingress failed closed (${rec.code}): ${rec.message}; no listener is serving, and there is no UUMit/frp fallback`)
      }
      throw err
    })
    startPromise.catch(() => {})
    return startPromise
  }

  function stop() {
    if (stopPromise) return stopPromise
    stopRequested = true
    stopPromise = (async () => {
      try {
        await carrier.stop()
      } catch (err) {
        log.warn?.(`节点小宝 carrier stop error (${errorRecord(err, 'ERR_JDXB_STOP').code})`)
      }
      try {
        ingress.close()
      } catch { /* 幂等释放 */ }
      try {
        proxy.close()
      } catch { /* 幂等释放 */ }
      log.info?.(`节点小宝 ingress (${id}) stopped and released.`)
      return status()
    })()
    stopPromise.catch(() => {})
    return stopPromise
  }

  return Object.freeze({
    mode: 'jdxb',
    start,
    stop,
    status,
    rotateAccessSecret,
    suspendAccessSecret,
    address: () => (keyAvailable ? carrier.address() : null),
    snapshot: () => (keyAvailable ? carrier.snapshot() : status()),
  })
}

function unavailableStatus({ compat = null, error = null } = {}) {
  const rec = safeLastError(error) || { code: 'JDXB_UNAVAILABLE', message: '节点小宝 remote access unavailable' }
  return Object.freeze({
    mode: 'jdxb',
    state: 'unavailable',
    private_only: true,
    public_mapping: 'unverified',
    start_requested: false,
    listener: null,
    public_url: null,
    ingress: null,
    last_error: rec,
    compat: compat ? publicCompat(compat) : null,
  })
}

function registerJdxbStatusRoute(ctx, handler, disposers, log) {
  if (typeof ctx?.webServer?.register !== 'function') return false
  try {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: JDXB_MANAGEMENT_PREFIX,
      // 与上游本机管理页一致：路由层匿名，由插件自己的 localOwnerRejection 校验本机主人。
      auth: 'anonymous',
      handler: (req, res) =>
        Promise.resolve()
          .then(() => handler(req, res))
          .catch(() => {
            log.warn?.('jdxb local status handler failed')
            try {
              if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end()
            } catch { /* ignore */ }
          }),
    })
    if (typeof dispose === 'function') disposers.push(dispose)
    return true
  } catch (err) {
    log.warn?.(`jdxb local status route unavailable (${errorRecord(err, 'ERR_JDXB_STATUS_ROUTE').code})`)
    return false
  }
}

function provisioningStatus(compat = null) {
  return Object.freeze({
    mode: 'jdxb',
    state: 'starting',
    private_only: true,
    public_mapping: 'unverified',
    start_requested: false,
    listener: null,
    public_url: null,
    ingress: null,
    last_error: null,
    compat: compat ? publicCompat(compat) : null,
  })
}

function mountJdxbUnavailable(ctx, { compat = null, error = null, log, accessKey = undefined }) {
  const disposers = []
  const unavailable = unavailableStatus({ compat, error })
  const status = () => unavailable
  try {
    const handler = createJdxbManagementHandler({ status, connection: managementConnection(ctx), accessKey, log })
    registerJdxbStatusRoute(ctx, handler, disposers, log)
  } catch (err) {
    log.warn?.(`jdxb local status unavailable (${errorRecord(err, 'ERR_JDXB_STATUS_ROUTE').code})`)
  }
  let stoppedPromise = null
  const stop = () => {
    if (stoppedPromise) return stoppedPromise
    disposeAll(disposers)
    stoppedPromise = Promise.resolve(unavailable)
    return stoppedPromise
  }
  onDispose(ctx, stop)
  Object.defineProperties(stop, {
    ready: { value: Promise.resolve(unavailable) },
    status: { value: status },
    snapshot: { value: () => unavailable },
    address: { value: () => null },
  })
  return stop
}

/**
 * 节点小宝默认模式装配 + 访问密钥生命周期：
 * - 已有合法来源（managed > legacy）：立即启动；之后由 loader/volatile-update 原地轮换或 fail-closed 停用/恢复，不重建 listener。
 * - 完全无来源且宿主支持 DSH configEditor：apply 返回后经 appReady 宏任务单飞生成并持久化，ref 确认更新后才启动 ingress。
 * - 非法来源 / 无来源且无法持久化：fail-closed，绝不使用未持久化临时密钥，也绝不覆盖/迁移 legacy 来源。
 */
function mountJdxb(ctx, config, log) {
  const jdxb = config && typeof config === 'object' && config.jdxb !== undefined ? config.jdxb : {}
  const jdxbIsObject = jdxb !== null && typeof jdxb === 'object' && !Array.isArray(jdxb)
  let compat = null
  let runtime = null
  let activeSecret = null
  let keyView = UNAVAILABLE_KEY_VIEW
  let currentError = null
  let provisioning = false
  let stopped = false
  let stopPromise = null
  let provisioner = null
  let readySettled = false
  let resolveReady = null
  let initialEntry = null
  let initialKeyError = null
  // 最后成功监听过的规范化 origin 锚；与“当前尝试快照”分离，校验/绑定失败的尝试绝不覆盖它（F1/F4）。
  let validOrigin = null
  let reconfiguring = false
  let reconfigureRequested = false
  let reconfigureRunning = false
  let keyRefreshRequested = false
  let reconfigureWorkerPromise = null
  const ready = new Promise((resolve) => { resolveReady = resolve })
  const disposers = []

  const settleReady = (value) => {
    if (readySettled) return
    readySettled = true
    resolveReady(value)
  }
  const currentStatus = () => {
    if (runtime) return runtime.status()
    if ((provisioning || reconfiguring) && !stopped) return provisioningStatus(compat)
    return unavailableStatus({ compat, error: currentError || persistFailedError() })
  }

  try {
    const host = detectHost(ctx)
    const capabilities = probeCapabilities(ctx)
    compat = evaluateCompatibility({ pkg: PACKAGE, host, capabilities })
    if (compat.level !== 'ok') {
      const missing = compat.missing && compat.missing.length ? compat.missing.join(', ') : (compat.reason || 'host incompatible')
      const rec = { code: 'JDXB_HOST_INCOMPATIBLE', message: `host ${compat.host_kind}, DSH ${compat.dsh_version}: ${missing}` }
      log.warn?.(`节点小宝 remote access unavailable (fail closed): ${rec.code}: ${rec.message}`)
      return mountJdxbUnavailable(ctx, { compat, error: rec, log })
    }
    const connection = managementConnection(ctx)
    if (jdxbIsObject) {
      try {
        initialEntry = resolveAccessSecretEntry(jdxb, process.env)
      } catch (err) {
        initialKeyError = err
      }
    }

    const ingressOverridesActive = () => {
      const overrides = ingressEnvOverrides(process.env)
      return overrides.ingressPort || overrides.publicUrl
    }

    const rememberValidOrigin = (st) => {
      if (!st || st.state !== 'listening' || !st.listener || typeof st.public_url !== 'string') return false
      try {
        const origin = parsePublicOrigin(st.public_url)
        validOrigin = Object.freeze({ scheme: origin.scheme, host: origin.host, origin: st.public_url })
        return true
      } catch {
        return false
      }
    }

    const startRuntime = (entry, snapshot = materializeJdxbConfig(jdxb)) => {
      // 启动/重载/密钥恢复同样先校验持久化的固定端口与 publicUrl 是否同步（F3）；环境覆盖时交由 runtime 按 env 解析。
      validatePersistedIngressPair({ jdxb: snapshot, env: process.env })
      const created = createJdxbRuntime({ ctx, jdxb: snapshot, env: process.env, log })
      runtime = created
      activeSecret = entry.secret
      keyView = readyKeyView(entry)
      currentError = null
      let started
      try {
        started = Promise.resolve(created.start()).then(() => created.status(), () => created.status())
      } catch {
        started = Promise.resolve(created.status())
      }
      started.then((st) => {
        if (!stopped && runtime === created) rememberValidOrigin(st)
        settleReady(st)
      })
      return { runtime: created, started }
    }

    const applyKeyEntry = (entry) => {
      if (runtime) {
        try {
          if (activeSecret !== entry.secret) {
            runtime.rotateAccessSecret(entry.secret)
            activeSecret = entry.secret
          }
        } catch (err) {
          runtime.suspendAccessSecret(errorRecord(err, 'JDXB_INGRESS_CONFIG_INVALID'))
          activeSecret = null
          keyView = UNAVAILABLE_KEY_VIEW
          currentError = err
          return runtime.status()
        }
        keyView = readyKeyView(entry)
        currentError = null
        return runtime.status()
      }
      try {
        startRuntime(entry, materializeJdxbConfig(jdxb))
      } catch (err) {
        // 密钥本身有效但其他配置/装配失败：只读端点仍可返回有效密钥，状态 fail-closed。
        const rec = errorRecord(err, 'ERR_JDXB_SETUP')
        currentError = err
        activeSecret = null
        keyView = readyKeyView(entry)
        log.warn?.(`节点小宝 remote access unavailable (fail closed): ${rec.code}: ${rec.message}`)
      }
      return null
    }

    const applyKeyUnavailable = (error) => {
      const err = error && typeof error === 'object' ? error : accessSecretMissingError()
      currentError = err
      keyView = UNAVAILABLE_KEY_VIEW
      activeSecret = null
      if (runtime) return runtime.suspendAccessSecret(errorRecord(err, 'JDXB_INGRESS_CONFIG_INVALID'))
      return null
    }

    const refreshAccessKey = () => {
      if (stopped) return
      // 启动期自动持久化进行中：由 provisioner 的最终结果统一发布，避免在 edit resolve 前提前启动。
      if (provisioning) return
      let entry = null
      let failure = null
      try {
        entry = jdxbIsObject ? resolveAccessSecretEntry(jdxb, process.env) : null
      } catch (err) {
        failure = err
      }
      if (entry && typeof entry.secret === 'string') applyKeyEntry(entry)
      else applyKeyUnavailable(failure || accessSecretMissingError())
    }

    async function reconfigureRuntimeOnce() {
      if (stopped || !jdxbIsObject) return
      if (ingressOverridesActive()) return
      const nextSnapshot = materializeJdxbConfig(jdxb)
      let validated
      try {
        validated = validateManualIngressTransition({
          previous: validOrigin ? { publicUrl: validOrigin.origin } : undefined,
          next: nextSnapshot,
          env: process.env,
        })
      } catch (err) {
        // 校验失败：停旧 listener、丢弃 runtime，绝不推进/覆盖最后有效 origin 锚，也绝不随机换端口。
        currentError = err
        const old = runtime
        runtime = null
        activeSecret = null
        if (old) {
          try { await old.stop() } catch { /* ignore */ }
        }
        if (stopped) return
        log.warn?.(`节点小宝 ingress settings rejected (fail closed): ${errorRecord(err, 'JDXB_INGRESS_SETTINGS_INVALID').code}`)
        return
      }
      const old = runtime
      runtime = null
      activeSecret = null
      if (old) {
        try { await old.stop() } catch { /* ignore */ }
      }
      if (stopped) return
      let entry = null
      let keyFailure = null
      try {
        entry = resolveAccessSecretEntry(nextSnapshot, process.env)
      } catch (err) {
        keyFailure = err
      }
      if (!entry) {
        currentError = keyFailure || accessSecretMissingError()
        keyView = UNAVAILABLE_KEY_VIEW
        activeSecret = null
        log.warn?.(`节点小宝 ingress reconfigure stopped: access secret unavailable (${errorRecord(currentError, 'JDXB_INGRESS_CONFIG_INVALID').code})`)
        return
      }
      keyView = readyKeyView(entry)
      try {
        const { runtime: created, started } = startRuntime(entry, nextSnapshot)
        keyView = readyKeyView(entry)
        const st = await started
        if (stopped || runtime !== created) return
        if (st && st.state === 'listening' && st.listener && st.listener.port === validated.ingressPort && st.public_url === validated.publicUrl) {
          if (!rememberValidOrigin(st)) {
            log.warn?.('节点小宝 ingress reconfigured but the public origin could not be verified; no fallback port is used')
          }
          log.info?.(`节点小宝 ingress reconfigured on port ${st.listener.port} (external reachability NOT verified).`)
        } else {
          log.warn?.(`节点小宝 ingress reconfigure failed closed (${st && st.last_error && st.last_error.code ? st.last_error.code : 'ERR_JDXB_START'}); no fallback port is used`)
        }
      } catch (err) {
        if (stopped) return
        currentError = err
        activeSecret = null
        runtime = null
        log.warn?.(`节点小宝 ingress reconfigure failed closed (${errorRecord(err, 'ERR_JDXB_SETUP').code})`)
      }
    }

    function scheduleReconfigureWorker() {
      if (stopped || reconfigureRunning) return
      reconfigureRunning = true
      reconfiguring = true
      const worker = (async () => {
        try {
          while ((reconfigureRequested || keyRefreshRequested) && !stopped) {
            if (provisioning) {
              await new Promise((resolve) => setTimeout(resolve, 25))
              continue
            }
            if (reconfigureRequested) {
              reconfigureRequested = false
              await reconfigureRuntimeOnce()
            } else {
              keyRefreshRequested = false
              refreshAccessKey()
            }
          }
        } catch (err) {
          if (!stopped) currentError = err
        } finally {
          reconfigureRunning = false
          reconfiguring = false
          if (stopped) return
          if (reconfigureRequested || keyRefreshRequested) {
            scheduleReconfigureWorker()
          } else if (!readySettled && !runtime) {
            settleReady(currentStatus())
          }
        }
      })()
      reconfigureWorkerPromise = worker
      worker.catch(() => {})
    }

    function requestRuntimeReconfigure() {
      if (stopped) return
      reconfigureRequested = true
      scheduleReconfigureWorker()
    }

    function requestKeyRefresh() {
      if (stopped) return
      if (reconfigureRunning) {
        keyRefreshRequested = true
        return
      }
      refreshAccessKey()
    }

    // 受控恢复：无请求参数，不写配置、不调用 configEditor；只把当前已持久化入口排入现有单飞 reconfigure。
    function requestRuntimeRetry() {
      if (stopped || !jdxbIsObject || ingressOverridesActive()) return false
      const st = currentStatus()
      if (!st || st.state !== 'error' || st.listener !== null || !st.last_error || st.last_error.code !== 'EADDRINUSE') return false
      // 同步登记进现有单飞队列：若 worker 已在跑只置 pending 合并，不另起 worker/listener。
      requestRuntimeReconfigure()
      return true
    }

    const mountRouteAndEvents = () => {
      const handler = createJdxbManagementHandler({
        status: currentStatus,
        connection,
        accessKey: () => keyView,
        ingressSettings: () => ingressSettingsView({ jdxb, env: process.env, stopped }),
        ingressRetry: () => requestRuntimeRetry(),
        log,
      })
      registerJdxbStatusRoute(ctx, handler, disposers, log)
      if (typeof ctx?.on === 'function') {
        try {
          const off = ctx.on('loader/volatile-update', (paths) => {
            if (stopped) return
            if (isManagedAccessSecretUpdate(paths)) requestKeyRefresh()
            const changed = ingressSettingsUpdate(paths)
            // 非空环境覆盖时入口配置只读：直接忽略 ingress volatile 更新，不校验、不停旧 runtime、不重建。
            if ((changed.ingressPort || changed.publicUrl) && !ingressOverridesActive()) requestRuntimeReconfigure()
          })
          if (typeof off === 'function') disposers.push(off)
        } catch {
          // 旧宿主没有 volatile 事件：仍保留启动时解析出的有效密钥行为。
        }
      }
    }

    const stop = () => {
      if (stopPromise) return stopPromise
      stopped = true
      provisioning = false
      reconfigureRequested = false
      keyRefreshRequested = false
      if (provisioner) {
        try { provisioner.cancel() } catch { /* ignore */ }
      }
      disposeAll(disposers)
      if (runtime) {
        stopPromise = runtime.stop()
      } else if (reconfigureRunning && reconfigureWorkerPromise) {
        // 正在停旧 runtime 的单飞重配轮次：等其清理完成再报告停止，且绝不创建迟到的替代 runtime。
        stopPromise = reconfigureWorkerPromise.catch(() => {}).then(() => {
          if (runtime) return runtime.stop()
          const st = currentStatus()
          settleReady(st)
          return st
        })
      } else {
        const st = currentStatus()
        settleReady(st)
        stopPromise = Promise.resolve(st)
      }
      return stopPromise
    }
    onDispose(ctx, stop)
    Object.defineProperties(stop, {
      ready: { value: ready },
      status: { value: () => currentStatus() },
      snapshot: { value: () => (runtime ? runtime.snapshot() : currentStatus()) },
      address: { value: () => (runtime ? runtime.address() : null) },
      runtime: { get: () => runtime },
    })

    if (initialEntry) {
      // 已有合法密钥（托管或 legacy）：不自动生成、不改写 legacy；启动后由 volatile 事件实时轮换。
      keyView = readyKeyView(initialEntry)
      mountRouteAndEvents()
      try {
        startRuntime(initialEntry, materializeJdxbConfig(jdxb))
      } catch (err) {
        // 启动配置非法/不同步同样 fail-closed；保留管理与入口设置事件，允许本机用户用合法同步值原地修复（F4）。
        currentError = err
        runtime = null
        activeSecret = null
        keyView = readyKeyView(initialEntry)
        const rec = errorRecord(err, 'ERR_JDXB_SETUP')
        log.warn?.(`节点小宝 remote access unavailable (fail closed): ${rec.code}: ${rec.message}`)
        settleReady(currentStatus())
      }
      return stop
    }

    if (initialKeyError) {
      // 任一来源存在但非法：fail-closed，不回退更下层、不自动生成；仍允许之后手动保存合法托管密钥恢复。
      currentError = initialKeyError
      keyView = UNAVAILABLE_KEY_VIEW
      mountRouteAndEvents()
      const rec = errorRecord(initialKeyError, 'ERR_JDXB_INGRESS_CONFIG')
      log.warn?.(`节点小宝 remote access unavailable (fail closed): ${rec.code}: ${rec.message}`)
      settleReady(currentStatus())
      return stop
    }

    if (jdxbIsObject && canAutoProvision(ctx)) {
      // 完全无任何来源且宿主提供 DSH configEditor/fiber/appReady：启动后单飞生成并持久化。
      provisioning = true
      keyView = NOT_READY_KEY_VIEW
      mountRouteAndEvents()
      provisioner = createAccessKeyProvisioner({
        ctx,
        jdxb,
        log,
        onSettled: (outcome) => {
          provisioning = false
          if (stopped) {
            settleReady(currentStatus())
            return
          }
          if (outcome && (outcome.status === 'persisted' || outcome.status === 'existing')) {
            let entry = null
            let failure = null
            try {
              entry = resolveAccessSecretEntry(jdxb, process.env)
            } catch (err) {
              failure = err
            }
            if (entry) {
              keyView = readyKeyView(entry)
              if (reconfigureRequested) {
                // 自动生成与入口重配并发时：由单飞重配 worker 用最新快照启动，避免两个 runtime 争抢。
                scheduleReconfigureWorker()
              } else {
                applyKeyEntry(entry)
                if (!runtime) settleReady(currentStatus())
              }
            } else {
              applyKeyUnavailable(failure || persistFailedError())
              if (reconfigureRequested) scheduleReconfigureWorker()
              else settleReady(currentStatus())
            }
            return
          }
          if (outcome && outcome.status === 'failed') {
            // 自动生成未持久化成功：绝不发布候选；但若此时宿主配置中已有用户手动保存的合法密钥，则按实时值恢复。
            let liveEntry = null
            let liveFailure = null
            try {
              liveEntry = resolveAccessSecretEntry(jdxb, process.env)
            } catch (err) {
              liveFailure = err
            }
            if (liveEntry) {
              keyView = readyKeyView(liveEntry)
              if (reconfigureRequested) {
                scheduleReconfigureWorker()
              } else {
                applyKeyEntry(liveEntry)
                if (!runtime) settleReady(currentStatus())
              }
              return
            }
            const err = outcome.error || persistFailedError()
            applyKeyUnavailable(liveFailure || err)
            const rec = errorRecord(liveFailure || err, 'JDXB_SECRET_PERSIST_FAILED')
            log.warn?.(`节点小宝 access secret auto-generation failed closed: ${rec.code}: ${rec.message}`)
            if (reconfigureRequested) scheduleReconfigureWorker()
            else settleReady(currentStatus())
            return
          }
          settleReady(currentStatus())
        },
      })
      provisioner.start()
      return stop
    }

    // 完全无来源且宿主不支持自动持久化（或无配置编辑能力）：直接 fail-closed，不创建 runtime、无临时密钥。
    // 仍挂载管理与事件：之后若经受信配置通道写入合法托管密钥/入口设置，可在同一进程内恢复。
    activeSecret = null
    keyView = UNAVAILABLE_KEY_VIEW
    currentError = accessSecretMissingError()
    mountRouteAndEvents()
    const rec = errorRecord(currentError, 'ERR_JDXB_SETUP')
    log.warn?.(`节点小宝 remote access unavailable (fail closed): ${rec.code}: ${rec.message}`)
    settleReady(currentStatus())
    return stop
  } catch (err) {
    const rec = errorRecord(err, 'ERR_JDXB_SETUP')
    log.warn?.(`节点小宝 remote access unavailable (fail closed): ${rec.code}: ${rec.message}`)
    if (runtime) {
      // 理论上 runtime 之前的同步构造已完成；若后续注册出错，仍释放可能已创建的资源。
      try { runtime.stop() } catch { /* ignore */ }
    }
    if (initialEntry && keyView === UNAVAILABLE_KEY_VIEW) keyView = readyKeyView(initialEntry)
    return mountJdxbUnavailable(ctx, { compat, error: rec, log, accessKey: () => keyView })
  }
}

// ── Legacy UUMit/frp 兼容路径（仅显式 mode:'uumit'，动态加载，默认节点小宝路径不导入）──────

// 目录选择器接管：仅旧 UUMit 浏览器面板需要；默认节点小宝模式不禁用宿主选择器也不提供该门。
const PICKER_GATE = 'uumitRemotePickerGate'

function releasePickerGate(ctx, log) {
  if (typeof ctx?.get !== 'function' || typeof ctx?.provide !== 'function') return
  const picker = () => {
    try {
      return ctx.get('directoryPicker')
    } catch {
      return undefined
    }
  }
  const open = () => {
    if (picker() !== undefined) return
    try {
      ctx.provide(PICKER_GATE, {})
    } catch (err) {
      log.warn?.(`directory picker gate not provided: ${err && err.message}`)
    }
  }
  if (picker() === undefined) {
    open()
    return
  }
  let opened = false
  let off
  const onService = (name, value) => {
    if (opened || name !== 'directoryPicker' || value !== undefined) return
    opened = true
    try {
      if (typeof off === 'function') off()
    } catch {
      // 监听器已随上下文释放
    }
    open()
  }
  if (typeof ctx.on === 'function') off = ctx.on('internal/service', onService)
}

function registerLegacyManagementRoute(ctx, handler, disposers, log, prefix) {
  if (typeof ctx?.webServer?.register !== 'function') return false
  try {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: prefix,
      auth: 'anonymous',
      handler: (req, res) =>
        Promise.resolve()
          .then(() => handler(req, res))
          .catch((err) => {
            log.warn?.(`management page failed: ${err && err.message}`)
            if (!res.headersSent) res.writeHead(500)
            res.end()
          }),
    })
    if (typeof dispose === 'function') disposers.push(dispose)
    return true
  } catch (err) {
    log.warn?.(`management route unavailable: ${err && err.message}`)
    return false
  }
}

function mountLegacyTool(ctx, registerTool, agent, origin) {
  const mount = (sub) => {
    try {
      const d = registerTool(sub, agent, origin)
      if (typeof d !== 'function') return
      if (typeof sub.effect === 'function') sub.effect(() => d)
      else if (typeof sub.on === 'function') sub.on('dispose', d)
    } catch {
      // 工具注册失败不影响旧远程访问路径
    }
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], mount)
      return
    } catch {
      // 回落到直接读取
    }
  }
  if (ctx.tools) mount(ctx)
}

function legacyDegradedAgent(compat, config, origin) {
  const unavailable = () => Promise.reject(Object.assign(new Error('插件与当前 DSH 不兼容，相关操作已暂停'), { status: 503, code: 'PLUGIN_UNAVAILABLE' }))
  const baseApi = typeof config?.apiBase === 'string' && config.apiBase.trim() ? config.apiBase.trim() : (process.env.UUMIT_API_BASE || 'https://api.uumit.com')
  return {
    status() {
      return {
        state: 'unavailable',
        revoked: false,
        plugin_version: VERSION,
        api_base: baseApi,
        web_base: null,
        dsh_origin: (() => { try { return origin ? origin() : null } catch { return null } })(),
        pairing: null,
        device: null,
        service: null,
        paused: false,
        tunnel: null,
        issue: compat.reason || 'incompatible',
        last_error: null,
        compat: publicCompat(compat),
      }
    },
    service: () => null,
    rule: () => null,
    api: {},
    startPairing: unavailable,
    cancelPairing() {},
    pairWithCode: unavailable,
    unpair: unavailable,
    goOnline: unavailable,
    refreshConfig: unavailable,
    async reportStatus() {},
    stop() {},
  }
}

function mountLegacyDegraded(ctx, config, compat, log, deps) {
  const disposers = []
  const origin = () => safeOrigin(ctx)
  const agent = legacyDegradedAgent(compat, config, origin)
  const handler = deps.createManagementHandler({ agent, connection: managementConnection(ctx), log })
  registerLegacyManagementRoute(ctx, handler, disposers, log, deps.LOCAL_ONLY_PREFIX)
  mountLegacyTool(ctx, deps.registerTool, agent, origin)
  log.warn?.(`UUMit legacy remote access degraded: host ${compat.host_kind} dsh ${compat.dsh_version}; missing ${compat.missing.join(', ') || compat.reason}`)
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    disposeAll(disposers)
  }
  onDispose(ctx, stop)
  return stop
}

function mountLegacyFull(ctx, config, compat, log, deps) {
  const disposers = []
  const origin = () => ctx.webServer.getOrigin()
  const store = new deps.Store(config.home || deps.defaultHome())
  const innerAuth = new InnerAuth(ctx.connection, origin, { ctx })
  const proxy = new LoopbackProxy({ origin, innerAuth, log })
  const tunnelServer = deps.createTunnelServer(proxy, log)
  const agent = new deps.RemoteAgent({
    store,
    dshOrigin: origin,
    version: VERSION,
    config,
    log,
    hostKind: compat.host_kind,
    dshVersion: compat.dsh_version,
    compat: publicCompat(compat),
    onWorkConn: (stream, rule) => tunnelServer.accept(stream, rule),
  })

  const handler = deps.createManagementHandler({ agent, connection: managementConnection(ctx), log })
  registerLegacyManagementRoute(ctx, handler, disposers, log, deps.LOCAL_ONLY_PREFIX)
  mountLegacyTool(ctx, deps.registerTool, agent, origin)

  agent.init().catch((err) => log.warn?.(`remote access start failed: ${err && err.message}`))
  try {
    log.info?.(`UUMit legacy remote access ready: ${origin()}${deps.LOCAL_ONLY_PREFIX}/ (${compat.host_kind}, DSH ${compat.dsh_version})`)
  } catch {
    // 监听地址尚不可用
  }

  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try {
      agent.stop()
    } catch {
      // 已释放
    }
    try {
      proxy.close()
    } catch {
      // 已关闭
    }
    try {
      tunnelServer.server.close()
    } catch {
      // 已关闭
    }
    disposeAll(disposers)
  }
  onDispose(ctx, stop)
  return stop
}

async function mountLegacy(ctx, rawConfig, log) {
  // 只有显式 mode:'uumit' 才走到这里；动态 import 让默认节点小宝路径不加载旧控制面/UI 模块。
  const [{ RemoteAgent }, { Store, defaultHome }, { createTunnelServer }, { createManagementHandler }, { registerTool }, { LOCAL_ONLY_PREFIX }] = await Promise.all([
    import('./src/agent.js'),
    import('./src/control/store.js'),
    import('./src/proxy/loopback.js'),
    import('./src/ui/routes.js'),
    import('./src/tool.js'),
    import('./src/proxy/gate.js'),
  ])
  const deps = { RemoteAgent, Store, defaultHome, createTunnelServer, createManagementHandler, registerTool, LOCAL_ONLY_PREFIX }
  const config = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {}
  try {
    releasePickerGate(ctx, log)
  } catch (err) {
    log.warn?.(`directory picker gate skipped: ${err && err.message}`)
  }

  const host = detectHost(ctx)
  const capabilities = probeCapabilities(ctx)
  const compat = evaluateCompatibility({ pkg: PACKAGE, host, capabilities })
  if (compat.level !== 'ok') return mountLegacyDegraded(ctx, config, compat, log, deps)

  try {
    return mountLegacyFull(ctx, config, compat, log, deps)
  } catch (err) {
    log.warn?.(`plugin initialization failed, falling back to degraded mode: ${err && err.message}`)
    return mountLegacyDegraded(ctx, config, { ...compat, level: 'degraded', reason: 'init-failed', missing: [...compat.missing, `init:${err && err.message ? err.message : String(err)}`] }, log, deps)
  }
}

/**
 * Cordis 插件入口。默认返回节点小宝 stop 函数（挂有 ready/status/snapshot/address/runtime 便于驱动与自检）。
 * 显式 mode:'uumit' 返回 Promise<stop function>（动态加载旧 UUMit/frp legacy）。
 */
export function apply(ctx, config = {}) {
  const log = loggerOf(ctx)
  let mode
  try {
    mode = resolvePluginMode(config)
  } catch (err) {
    const rec = errorRecord(err, 'ERR_JDXB_PLUGIN_MODE')
    log.warn?.(`节点小宝 remote access unavailable (fail closed): ${rec.code}: ${rec.message}`)
    return mountJdxbUnavailable(ctx, { error: rec, log })
  }
  if (mode === 'uumit') return mountLegacy(ctx, config, log)
  return mountJdxb(ctx, config, log)
}