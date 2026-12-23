import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { webcrypto } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const source = readFileSync(join(root, 'client.js'), 'utf8')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const plain = (v) => JSON.parse(JSON.stringify(v))

const OLD_KEY = 'Ab3dE5gH7jK9mN1pQ2sT4vW6xY8zC0fG'
const NEW_KEY = 'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lm'
const NEW_KEY_2 = 'Mn7Bv6Cx5Za4Sd3Fg2Hj1Kl0Pq9We8Rt'
const patternFill = (i) => (i * 37 + 11) & 0xff
const otherFill = (i) => (i * 53 + 91) & 0xff
const hexOfFill = (fill) => Array.from({ length: 32 }, (_, i) => fill(i).toString(16).padStart(2, '0')).join('')
const GEN_1 = hexOfFill(patternFill)
const GEN_2 = hexOfFill(otherFill)

function makeCrypto(fill) {
  const calls = []
  return {
    calls,
    getRandomValues(array) {
      calls.push({ length: array.length, tag: Object.prototype.toString.call(array) })
      for (let i = 0; i < array.length; i++) array[i] = fill(i)
      return array
    },
  }
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, async json() { return body } }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// 极简 React hooks 运行时：只实现本客户端用到的 createElement/useState/useRef/useEffect，用于组件交互测试。
function createReactHarness() {
  let current = null
  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
      }
    },
    useState(initial) {
      const ctx = current
      assert.ok(ctx, 'useState must run during render')
      const i = ctx.index++
      if (!(i in ctx.hooks)) ctx.hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      const hook = ctx.hooks[i]
      const set = (next) => {
        const value = typeof next === 'function' ? next(hook.value) : next
        if (!Object.is(value, hook.value)) {
          hook.value = value
          if (ctx.instance.mounted) ctx.instance.dirty = true
        }
      }
      return [hook.value, set]
    },
    useRef(initial) {
      const ctx = current
      const i = ctx.index++
      if (!(i in ctx.hooks)) ctx.hooks[i] = { current: initial }
      return ctx.hooks[i]
    },
    useEffect(fn, deps) {
      const ctx = current
      const i = ctx.index++
      if (!(i in ctx.hooks)) ctx.hooks[i] = { cleanup: undefined, deps: undefined, initialized: false }
      ctx.effects.push({ hook: ctx.hooks[i], fn, deps })
    },
  }
  function sameDeps(a, b) {
    if (!a || !b || a.length !== b.length) return false
    return a.every((v, i) => Object.is(v, b[i]))
  }
  function mount(Component, props) {
    const instance = { mounted: true, dirty: false, renders: 0 }
    const hooks = []
    let tree = null
    function renderPass() {
      instance.dirty = false
      const ctx = { hooks, index: 0, effects: [], instance }
      current = ctx
      try { tree = Component(props) } finally { current = null }
      instance.renders++
      for (const eff of ctx.effects) {
        const h = eff.hook
        if (!h.initialized || !sameDeps(h.deps, eff.deps)) {
          if (typeof h.cleanup === 'function') {
            const cleanup = h.cleanup
            h.cleanup = undefined
            cleanup()
          }
          h.initialized = true
          h.deps = eff.deps
          const returned = eff.fn()
          if (typeof returned === 'function') h.cleanup = returned
        }
      }
    }
    function flushRender() {
      let guard = 0
      do { renderPass() } while (instance.dirty && ++guard < 40)
    }
    flushRender()
    return {
      get tree() { return tree },
      instance,
      flushRender,
      async settle(turns = 28) {
        for (let i = 0; i < turns; i++) {
          if (instance.mounted) flushRender()
          await Promise.resolve()
        }
        if (instance.mounted) flushRender()
      },
      unmount() {
        if (!instance.mounted) return
        instance.mounted = false
        for (const h of hooks) {
          if (h && typeof h.cleanup === 'function') {
            const cleanup = h.cleanup
            h.cleanup = undefined
            cleanup()
          }
        }
      },
    }
  }
  return { React, mount }
}

function loadClient(options = {}) {
  let registered = null
  let nextId = 1
  const timers = new Map()
  const cleared = []
  const window = { __ModuleLoader__: { load(entry) { registered = entry } } }
  if (options.location !== undefined) window.location = options.location
  if (options.crypto !== undefined) window.crypto = options.crypto
  if (options.fetch !== undefined) window.fetch = options.fetch
  if (options.navigator !== undefined) window.navigator = options.navigator
  const sandbox = {
    window,
    URL,
    setTimeout(fn, delay) { const id = nextId++; timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { if (timers.delete(id)) cleared.push(id) },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(registered, 'client.js must call window.__ModuleLoader__.load')
  const requested = []
  const react = options.react || createReactHarness().React
  const exports = registered.factory((name) => {
    requested.push(name)
    if (name === 'react') return react
    throw new Error('unexpected module request: ' + name)
  })
  return {
    registered, exports, window, requested, timers, cleared,
    pendingDelays() { return [...timers.values()].map((t) => t.delay) },
    runNextTimer() {
      const first = timers.entries().next().value
      if (!first) return null
      const [id, timer] = first
      timers.delete(id)
      timer.fn()
      return { id, delay: timer.delay }
    },
    // 入口轮询同时存在 250ms 间隔与 8000ms 截止计时器：按最早到期触发，模拟真实时钟顺序。
    runEarliestTimer() {
      let chosen = null
      for (const [id, timer] of timers) {
        if (!chosen || timer.delay < chosen.timer.delay) chosen = { id, timer }
      }
      if (!chosen) return null
      timers.delete(chosen.id)
      chosen.timer.fn()
      return { id: chosen.id, delay: chosen.timer.delay }
    },
    runTimerWithDelay(delay) {
      for (const [id, timer] of timers) {
        if (timer.delay !== delay) continue
        timers.delete(id)
        timer.fn()
        return { id, delay: timer.delay }
      }
      return null
    },
  }
}

// 模拟 DSH LocaleRuntime 的公开契约：register/bind/subscribe/getSnapshot，以及按声明链回落。
// 默认活动语言 zh；测试可切到 en 或未注册字典的 fr 验证回落。
function createMockLocale(initial = 'zh') {
  const dicts = new Map()
  const listeners = new Set()
  const registrations = []
  const bound = new Map()
  const chains = { zh: ['zh', 'en'], en: ['en'], ja: ['ja', 'en'], es: ['es', 'en'], fr: ['fr', 'en'], de: ['de', 'en'], ru: ['ru', 'en'], pt: ['pt', 'en'] }
  let active = initial
  let revision = 0
  function notify(localeChanged) {
    revision++
    for (const fn of [...listeners]) fn(localeChanged)
  }
  return {
    getSnapshot() { return { active, revision, locales: [{ id: 'zh', label: '中文', fallback: 'en' }, { id: 'en', label: 'English' }] } },
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    register(ns, localeOrDicts, dict) {
      const pairs = typeof localeOrDicts === 'string' ? [[localeOrDicts, dict]] : Object.entries(localeOrDicts)
      let map = dicts.get(ns)
      if (!map) { map = new Map(); dicts.set(ns, map) }
      for (const [id] of pairs) {
        if (!/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(id)) throw new Error('locale id "' + id + '" is not a BCP 47-style tag')
        if (map.has(id)) throw new Error('locale namespace "' + ns + '" already has locale "' + id + '"')
      }
      for (const [id, entries] of pairs) {
        map.set(id, entries)
        registrations.push({ ns, locale: id, entries })
      }
      notify(false)
      return () => {
        let removed = false
        for (const [id, entries] of pairs) {
          if (map.get(id) === entries) { map.delete(id); removed = true }
        }
        if (removed) notify(false)
      }
    },
    bind(ns) {
      if (!bound.has(ns)) {
        bound.set(ns, function (key) {
          for (const id of chains[active] || [active, 'en']) {
            const entries = dicts.get(ns) && dicts.get(ns).get(id)
            if (entries && typeof entries[key] === 'string') return entries[key]
          }
          return key
        })
      }
      return bound.get(ns)
    },
    // 测试辅助：切换宿主活动语言并按真实服务的方式通知订阅者（不触发 locale/change 之外的多余行为）。
    setActive(id) { active = id; notify(true) },
    get active() { return active },
    get revision() { return revision },
    get registrations() { return registrations },
    get dicts() { return dicts },
    get listenerCount() { return listeners.size },
  }
}

function createForm(overrides = {}) {
  let snap = { status: 'ready', value: {}, base: undefined, user: undefined, revision: 5, writable: true, ...overrides }
  const listeners = new Set()
  const mutateCalls = []
  let handler = null
  let subscribed = 0
  let unsubscribed = 0
  const form = {
    getSnapshot() { return snap },
    subscribe(fn) {
      subscribed++
      listeners.add(fn)
      return () => { if (listeners.delete(fn)) unsubscribed++ }
    },
    mutate(ops, expectedRevision) {
      mutateCalls.push({ ops: structuredClone(ops), expectedRevision })
      return handler ? handler(ops, expectedRevision) : Promise.resolve(true)
    },
    set() { throw new Error('nested field must use mutate, not form.set') },
    unset() { throw new Error('nested field must use mutate, not form.unset') },
  }
  return {
    form, mutateCalls,
    get subscribed() { return subscribed },
    get unsubscribed() { return unsubscribed },
    get listenerCount() { return listeners.size },
    update(patch) { snap = { ...snap, ...patch }; for (const fn of [...listeners]) fn() },
    onMutate(fn) { handler = fn },
  }
}

function makeIngressSettings(overrides = {}) {
  const base = {
    editable: true,
    reasons: [],
    envOverrides: { ingressPort: false, publicUrl: false },
    configured: { ingressPort: 19443, publicUrl: 'https://dsh.example.test:19443' },
  }
  if (overrides.envOverrides) base.envOverrides = { ...base.envOverrides, ...overrides.envOverrides }
  if (overrides.configured) base.configured = { ...base.configured, ...overrides.configured }
  return { ...base, ...overrides, envOverrides: base.envOverrides, configured: base.configured }
}

function makeIngressStatus(overrides = {}) {
  const base = {
    mode: 'jdxb',
    state: 'listening',
    private_only: true,
    public_mapping: 'unverified',
    listener: { host: '127.0.0.1', port: 19443, url: 'http://127.0.0.1:19443' },
    public_url: 'https://dsh.example.test:19443',
    last_error: null,
    ingress_settings: makeIngressSettings(),
  }
  return { ...base, ...overrides }
}

function ingressStatusResponse(data) {
  return jsonResponse(200, { ok: true, data })
}

function mountSettings(options = {}) {
  const rh = createReactHarness()
  const fc = options.formController || createForm(options.form)
  const location = options.location === undefined ? { hostname: '127.0.0.1', protocol: 'http:' } : options.location
  const crypto = options.crypto === undefined ? makeCrypto(patternFill) : options.crypto
  const statusFetchCalls = []
  const retryFetchCalls = []
  const clipboardWrites = []
  const keyFetch = typeof options.fetch === 'function' ? options.fetch : null
  const statusFetch = typeof options.statusFetch === 'function' ? options.statusFetch : null
  const retryFetch = typeof options.retryFetch === 'function' ? options.retryFetch : null
  // 旧访问密钥 fetch 计数只路由 /jdxb-remote/api/access-key；status 与同值 retry 各自使用可单独注入的桩。
  const routerFetch = (url, init) => {
    if (url === '/jdxb-remote/api/ingress/retry') {
      retryFetchCalls.push({ url, options: init })
      if (retryFetch) return retryFetch(url, init)
      return Promise.resolve(jsonResponse(202, { ok: true, data: { accepted: true } }))
    }
    if (url === '/jdxb-remote/api/status') {
      statusFetchCalls.push({ url, options: init })
      if (statusFetch) return statusFetch(url, init)
      return Promise.resolve(ingressStatusResponse(makeIngressStatus()))
    }
    if (keyFetch) return keyFetch(url, init)
    return Promise.reject(new Error('fetch unavailable'))
  }
  const clipboard = options.clipboard === undefined
    ? { writeText(text) { clipboardWrites.push(text); return Promise.resolve() } }
    : options.clipboard
  const navigator = options.navigator !== undefined ? options.navigator : (clipboard ? { clipboard } : {})
  const client = loadClient({ react: rh.React, location, crypto, fetch: routerFetch, navigator })
  const log = { inject: [], register: [], dispose: 0 }
  let getNames = []
  // options.locale === null 用来模拟没有 locale 服务的宿主；undefined 使用默认中文活动语言。
  const locale = options.locale === undefined ? createMockLocale('zh') : options.locale
  const effectDisposers = []
  const ctx = {
    slots: {
      inject(name, fn) { log.inject.push(name); return fn() },
      register(spec, comp) { log.register.push({ spec, comp }); return () => { log.dispose++ } },
    },
    configForms: {
      get(name) {
        getNames.push(name)
        return fc.form
      },
    },
  }
  if (locale) {
    ctx.locale = locale
    ctx.effect = function (fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effectDisposers.push(dispose)
      return dispose
    }
  }
  client.exports.apply(ctx)
  assert.equal(log.register.length, 1, 'apply must register the bundle config component')
  const view = rh.mount(log.register[0].comp, { view: 'page' })
  return {
    rh, client, exports: client.exports, log, fc, view, crypto, locale, effectDisposers,
    statusFetchCalls, retryFetchCalls, clipboard, clipboardWrites,
    get getNames() { return getNames },
  }
}

function textOf(tree) {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  return (tree.children || []).map(textOf).join(' ')
}

function findAll(tree, pred, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (pred(tree)) out.push(tree)
  for (const child of tree.children || []) findAll(child, pred, out)
  return out
}

function byData(tree, name) {
  return findAll(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, name))[0]
}

function ui(view) {
  const tree = view.tree
  return {
    tree,
    input: byData(tree, 'data-jdxb-access-key-input'),
    reveal: byData(tree, 'data-jdxb-reveal-key'),
    generate: byData(tree, 'data-jdxb-generate-key'),
    save: byData(tree, 'data-jdxb-save-key'),
    readStatus: byData(tree, 'data-jdxb-key-status'),
    notice: byData(tree, 'data-jdxb-key-notice'),
    formStatus: byData(tree, 'data-jdxb-form-status'),
    entrySection: byData(tree, 'data-jdxb-ingress-settings'),
    entryTitle: byData(tree, 'data-jdxb-ingress-title'),
    entryStatus: byData(tree, 'data-jdxb-ingress-status'),
    loginUrl: byData(tree, 'data-jdxb-ingress-login-url'),
    actualPort: byData(tree, 'data-jdxb-ingress-actual-port'),
    targetPort: byData(tree, 'data-jdxb-ingress-target-port'),
    copy: byData(tree, 'data-jdxb-copy-ingress-url'),
    copyNotice: byData(tree, 'data-jdxb-copy-notice'),
    portInput: byData(tree, 'data-jdxb-ingress-port-input'),
    savePort: byData(tree, 'data-jdxb-save-ingress-port'),
    ingressNotice: byData(tree, 'data-jdxb-ingress-notice'),
    retryWarning: byData(tree, 'data-jdxb-ingress-retry-warning'),
    disabledReason: byData(tree, 'data-jdxb-ingress-disabled-reason'),
  }
}

function ingressStatusText(view) {
  return textOf(ui(view).entryStatus)
}

function ingressNoticeText(view) {
  const node = ui(view).ingressNotice
  return node ? textOf(node) : ''
}

function copyNoticeText(view) {
  const node = ui(view).copyNotice
  return node ? textOf(node) : ''
}

function noticeText(view) {
  const node = ui(view).notice
  return node ? textOf(node) : ''
}

function readStatusText(view) {
  return textOf(ui(view).readStatus)
}

// ---------------------------------------------------------------------------
// 模块格式、注册与静态边界
// ---------------------------------------------------------------------------

test('client.js 是 DSH 加载器认的工厂格式：id 与包名一致，只向 loader 取 React', () => {
  const { registered, exports, requested } = loadClient()
  assert.equal(registered.id, 'dsh-jdxb')
  assert.equal(registered.id, pkg.name)
  assert.equal(typeof registered.factory, 'function')
  assert.deepEqual(plain(requested), ['react'])
  assert.deepEqual(plain(exports.inject), ['slots', 'configForms', 'locale'])
  assert.equal(exports.name, 'uumit-remote')
  assert.equal(typeof exports.apply, 'function')
  assert.equal(typeof exports.generateAccessKey, 'function')
  assert.equal(typeof exports.validateAccessSecret, 'function')
  assert.equal(typeof exports.fetchAccessKey, 'function')
  assert.equal(exports.ACCESS_KEY_PATH, '/jdxb-remote/api/access-key')
  assert.deepEqual(plain(exports.SECRET_PATH), ['jdxb', 'managedAccessSecret'])
})

test('旧 UUMit 侧栏/管理面板的导出与入口已全部移除', () => {
  const { exports } = loadClient()
  for (const old of ['mountManager', 'isLocalPage', 'pairingCode', 'updateFingerprint', 'diagnosticsText', 'updateInstruction', 'readDismiss', 'writeDismiss', 'hasSeenOnboarding', 'markOnboardingSeen', 'shouldAutoOpenOnboarding']) {
    assert.equal(exports[old], undefined, 'old export must be gone: ' + old)
  }
  assert.doesNotMatch(source, /sidebar\.footer\.action/)
  assert.doesNotMatch(source, /mountManager/)
  assert.doesNotMatch(source, /createPortal/)
})

test('apply 仅在插件启用时注册 plugins.bundle.config，key 为包名 dsh-jdxb', () => {
  const { exports } = loadClient()
  const injected = []
  const registered = []
  let disposeCalls = 0
  const ctx = {
    slots: {
      inject(name, fn) { injected.push(name); return fn() },
      register(spec, comp) { registered.push({ spec, comp }); return () => { disposeCalls++ } },
    },
    configForms: { get() { throw new Error('apply must not eagerly read the form') } },
  }
  // 未启用（未调用 apply）时没有任何注册
  assert.equal(injected.length, 0)
  exports.apply(ctx)
  assert.deepEqual(plain(injected), ['plugins.bundle.config'])
  assert.equal(registered.length, 1)
  assert.deepEqual(plain(registered[0].spec), { name: 'plugins.bundle.config', key: 'dsh-jdxb' })
  assert.equal(typeof registered[0].comp, 'function')
  // register 返回的 disposer 原样交还 slots.inject
  assert.equal(typeof ctx.slots.inject('plugins.bundle.config', () => () => { disposeCalls++ }), 'function')
})

test('client.js 不接触持久化存储、全局 DOM、日志、数学随机或旧写入接口', () => {
  for (const forbidden of ['localStorage', 'sessionStorage', 'document.cookie', 'document.body', 'document.createElement', 'window.document', 'console.', 'Math.random(', 'randomUUID', '/uumit-remote/api', 'XMLHttpRequest', 'eval(']) {
    assert.ok(!source.includes(forbidden), 'client.js must not contain: ' + forbidden)
  }
  const writeMethods = [...source.matchAll(/method:\s*['"](POST|PUT|PATCH|DELETE)['"]/g)].map((match) => match[1])
  assert.deepEqual(writeMethods, ['POST'], 'the only write-shaped request is the same-origin ingress retry trigger')
  const retryStart = source.indexOf('function retryIngressBinding')
  assert.ok(retryStart > 0, 'retryIngressBinding helper must exist')
  const retryEnd = source.indexOf('\n    function ', retryStart + 10)
  assert.ok(retryEnd > retryStart)
  const retrySource = source.slice(retryStart, retryEnd)
  assert.equal((retrySource.match(/method:\s*['"]POST['"]/g) || []).length, 1)
  assert.ok(retrySource.includes('INGRESS_RETRY_PATH'))
  assert.ok(!/\bbody\s*:/.test(retrySource), 'retry POST has no request body')
  assert.doesNotMatch(retrySource, /authorization|managedAccessSecret/i)
  assert.doesNotMatch(source, /authorization/i)
  assert.match(source, /id:\s*'dsh-jdxb'/)
  assert.match(source, /'\/jdxb-remote\/api\/access-key'/)
})

// ---------------------------------------------------------------------------
// 纯函数：校验、生成、只读接口结果判定
// ---------------------------------------------------------------------------

test('validateAccessSecret 与 Host 同规则，错误不回显候选值', () => {
  const { exports } = loadClient()
  assert.deepEqual(plain(exports.validateAccessSecret(OLD_KEY)), { ok: true })
  assert.deepEqual(plain(exports.validateAccessSecret(GEN_1)), { ok: true })
  assert.equal(exports.validateAccessSecret(GEN_1).ok, true)

  const cases = [
    ['', 'empty'],
    [null, 'empty'],
    [42, 'empty'],
    [OLD_KEY + ' ', 'characters'],
    [OLD_KEY.slice(0, 8) + '\t' + OLD_KEY.slice(8), 'characters'],
    [OLD_KEY.slice(0, 8) + '\u0000' + OLD_KEY.slice(8), 'characters'],
    [OLD_KEY.slice(0, 31), 'too-short'],
    ['短'.repeat(31), 'too-short'],
    ['ab12'.repeat(16), 'too-few-characters'],
    ['a'.repeat(200), 'too-few-characters'],
    ['abcdefgh'.repeat(4), 'low-entropy'],
  ]
  for (const [candidate, code] of cases) {
    const result = exports.validateAccessSecret(candidate)
    assert.equal(result.ok, false, 'should reject: ' + code)
    assert.equal(result.code, code)
    assert.deepEqual(Object.keys(result).sort(), ['code', 'ok'], 'validator returns machine codes only; UI copy is localized')
    assert.ok(!JSON.stringify(result).includes('message'))
    if (typeof candidate === 'string' && candidate.length >= 4) {
      assert.ok(!JSON.stringify(result).includes(candidate), 'result must not echo the candidate')
    }
  }
  // 32 个不同码点恰好 160 bit；7 种字符即使重复也不足 8 种
  assert.equal(exports.validateAccessSecret('abcdefg'.repeat(5)).code, 'too-few-characters')
})

test('generateAccessKey 用 Web Crypto 的 32 字节得到恰好 64 位小写 hex，不降级到弱随机', () => {
  const { exports } = loadClient()
  const crypto = makeCrypto(patternFill)
  const key = exports.generateAccessKey(crypto)
  assert.equal(key, GEN_1)
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(key.length, 64)
  assert.equal(crypto.calls.length, 1)
  assert.equal(crypto.calls[0].length, 32)
  assert.equal(exports.validateAccessSecret(key).ok, true)

  const real = exports.generateAccessKey(webcrypto)
  assert.match(real, /^[0-9a-f]{64}$/)
  assert.equal(exports.validateAccessSecret(real).ok, true)
  assert.notEqual(real, exports.generateAccessKey(webcrypto))

  assert.throws(() => exports.generateAccessKey({}), /JDXB_CRYPTO_UNAVAILABLE/)
  assert.throws(() => exports.generateAccessKey(null), /JDXB_CRYPTO_UNAVAILABLE|JDXB_KEY_GENERATION_FAILED/)
  assert.throws(() => exports.generateAccessKey(makeCrypto(() => 0)), /JDXB_KEY_GENERATION_FAILED/)
})

test('fetchAccessKey 只读 GET 同源 no-store，严格区分 200/503/401/403/404/网络失败', async () => {
  const { exports } = loadClient()
  const calls = []
  const ready = await exports.fetchAccessKey((url, options) => {
    calls.push({ url, options })
    return Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'legacy-config' } }))
  })
  assert.deepEqual(plain(ready), { kind: 'ready', key: OLD_KEY, source: 'legacy-config' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/jdxb-remote/api/access-key')
  assert.deepEqual(plain(calls[0].options), { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })

  const statusCases = [
    [jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_NOT_READY', message: 'access key is not ready' } }), { kind: 'preparing' }],
    [jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE', message: 'access key is unavailable' } }), { kind: 'unavailable', reason: 'host' }],
    [jsonResponse(503, {}), { kind: 'unavailable', reason: 'host' }],
    [jsonResponse(401, { ok: false, error: { code: 'UNAUTHORIZED' } }), { kind: 'local-only' }],
    [jsonResponse(403, { ok: true, data: { key: OLD_KEY, source: 'managed' } }), { kind: 'local-only' }],
    [jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND' } }), { kind: 'unsupported' }],
    [jsonResponse(500, { ok: false, error: { code: 'JDXB_MANAGEMENT_ERROR' } }), { kind: 'unavailable', reason: 'host' }],
    [jsonResponse(200, { ok: true, data: { key: 'too-short', source: 'managed' } }), { kind: 'unavailable', reason: 'invalid-response' }],
    [jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } }), { kind: 'ready', key: OLD_KEY, source: 'managed' }],
    [jsonResponse(200, { ok: false, data: { key: OLD_KEY, source: 'managed' } }), { kind: 'unavailable', reason: 'invalid-response' }],
  ]
  for (const [response, expected] of statusCases) {
    const result = await exports.fetchAccessKey(() => Promise.resolve(response))
    assert.deepEqual(plain(result), expected, 'status ' + response.status)
  }
  assert.deepEqual(plain(await exports.fetchAccessKey(() => Promise.reject(new Error('offline ' + OLD_KEY)))), { kind: 'unavailable', reason: 'network' })
  assert.deepEqual(plain(await exports.fetchAccessKey(() => Promise.resolve({ status: 200, json() { return Promise.reject(new Error('bad json')) } }))), { kind: 'unavailable', reason: 'network' })
  assert.deepEqual(plain(await exports.fetchAccessKey(() => { throw new Error('sync throw') })), { kind: 'unavailable', reason: 'network' })
})

// ---------------------------------------------------------------------------
// 读取状态与展示
// ---------------------------------------------------------------------------

test('挂载后从 configForms.get(uumit-remote) 订阅，读取只读接口填入当前密钥，默认隐藏并可切换显示', async () => {
  const calls = []
  const fetch = (url, options) => { calls.push({ url, options }); return Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) }
  const s = mountSettings({ fetch })
  await s.view.settle()
  assert.ok(s.getNames.length >= 1)
  assert.ok(s.getNames.every((name) => name === 'uumit-remote'))
  assert.equal(s.fc.subscribed, 1)
  assert.equal(s.fc.listenerCount, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/jdxb-remote/api/access-key')
  assert.deepEqual(plain(calls[0].options), { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
  let u = ui(s.view)
  assert.equal(u.input.props.value, OLD_KEY)
  assert.equal(u.input.props.type, 'password')
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'ready')
  assert.equal(readStatusText(s.view), '当前访问密钥已填入输入框。')
  assert.equal(u.notice, undefined)
  assert.equal(u.generate.props.disabled, false)
  assert.equal(u.save.props.disabled, false)
  assert.equal(u.reveal.props.disabled, false)
  assert.equal(textOf(u.reveal), '显示')
  assert.equal(textOf(u.generate), '随机生成')
  assert.equal(textOf(u.save), '保存')
  assert.equal(s.fc.mutateCalls.length, 0)

  u.reveal.props.onClick()
  await s.view.settle(2)
  u = ui(s.view)
  assert.equal(u.input.props.type, 'text')
  assert.equal(u.input.props.value, OLD_KEY)
  assert.equal(textOf(u.reveal), '隐藏')
  assert.equal(u.reveal.props['aria-pressed'], 'true')
  u.reveal.props.onClick()
  await s.view.settle(2)
  u = ui(s.view)
  assert.equal(u.input.props.type, 'password')
  assert.equal(textOf(u.reveal), '显示')
})

test('旧配置来源生效时提示：保存后优先使用托管新密钥，但不删除旧配置', async () => {
  for (const source of ['legacy-env', 'legacy-config']) {
    const fetch = () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source } }))
    const s = mountSettings({ fetch })
    await s.view.settle()
    const status = readStatusText(s.view)
    assert.match(status, /旧配置/)
    assert.match(status, /优先使用新密钥/)
    assert.match(status, /不会被删除/)
    assert.equal(ui(s.view).input.props.value, OLD_KEY)
    assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'ready')
  }
})

test('从远程入口打开：不请求密钥、不显示旧值或伪造值，提示在本机桌面管理并锁定输入', async () => {
  const calls = []
  const fetch = () => { calls.push(1); return Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) }
  const s = mountSettings({ fetch, location: { hostname: 'dsh--my-desktop.jdxb.example', protocol: 'https:' } })
  await s.view.settle()
  assert.equal(calls.length, 0, 'remote page must not even attempt to read the key')
  const u = ui(s.view)
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'local-only')
  assert.match(readStatusText(s.view), /本机桌面/)
  assert.match(readStatusText(s.view), /访问密钥/)
  assert.equal(u.input.props.value, '')
  assert.equal(u.input.props.disabled, true)
  assert.equal(u.generate.props.disabled, true)
  assert.equal(u.save.props.disabled, true)
  assert.equal(u.reveal.props.disabled, true)
  assert.equal(u.notice, undefined)
  assert.ok(!textOf(s.view.tree).includes(OLD_KEY))
  assert.equal(s.fc.mutateCalls.length, 0)
  assert.equal(s.view.tree.props['data-jdxb-access-settings'] !== undefined, true)
})

test('本机页面读取返回 403：只显示本机主人提示并锁定，不把响应体当作密钥', async () => {
  const calls = []
  const fetch = () => { calls.push(1); return Promise.resolve(jsonResponse(403, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) }
  const s = mountSettings({ fetch })
  await s.view.settle()
  assert.equal(calls.length, 1)
  const u = ui(s.view)
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'local-only')
  assert.match(readStatusText(s.view), /本机桌面/)
  assert.equal(u.input.props.value, '')
  assert.equal(u.input.props.disabled, true)
  assert.equal(u.generate.props.disabled, true)
  assert.equal(u.save.props.disabled, true)
  assert.equal(u.notice, undefined)
})

test('503 NOT_READY 按 0.75s→1.5s→… 有限退避重试，就绪后填入当前密钥', async () => {
  let calls = 0
  const fetch = () => {
    calls++
    if (calls <= 2) return Promise.resolve(jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_NOT_READY' } }))
    return Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } }))
  }
  const s = mountSettings({ fetch })
  await s.view.settle()
  assert.equal(calls, 1)
  assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'preparing')
  assert.match(readStatusText(s.view), /正在准备访问密钥/)
  assert.equal(ui(s.view).input.props.value, '')
  assert.deepEqual(s.client.pendingDelays(), [750])
  // 尚未就绪时仍允许手动保存（表单可写）
  assert.equal(ui(s.view).save.props.disabled, false)

  assert.equal(s.client.runNextTimer().delay, 750)
  await s.view.settle()
  assert.equal(calls, 2)
  assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'preparing')
  assert.deepEqual(s.client.pendingDelays(), [1500])

  assert.equal(s.client.runNextTimer().delay, 1500)
  await s.view.settle()
  assert.equal(calls, 3)
  assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'ready')
  assert.equal(ui(s.view).input.props.value, OLD_KEY)
  assert.equal(s.client.timers.size, 0)
})

test('503 NOT_READY 重试次数有上限，耗尽后停止并提示尚未就绪', async () => {
  let calls = 0
  const fetch = () => { calls++; return Promise.resolve(jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_NOT_READY' } })) }
  const s = mountSettings({ fetch })
  await s.view.settle()
  assert.equal(calls, 1)
  const delays = s.exports.RETRY_DELAYS
  assert.equal(delays.length, 6)
  for (let i = 0; i < delays.length; i++) {
    assert.deepEqual(s.client.pendingDelays(), [delays[i]])
    assert.equal(s.client.runNextTimer().delay, delays[i])
    await s.view.settle()
    assert.equal(calls, 2 + i)
  }
  assert.equal(s.client.timers.size, 0, 'no infinite polling after retry budget')
  assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'not-ready')
  assert.match(readStatusText(s.view), /尚未就绪/)
  assert.equal(ui(s.view).input.props.value, '')
  await s.view.settle()
  assert.equal(calls, 7)
  assert.equal(ui(s.view).generate.props.disabled, false)
  assert.equal(ui(s.view).save.props.disabled, false)
})

test('503 UNAVAILABLE 与网络失败提示暂不可用；仍可手动填写并保存恢复', async () => {
  let current = OLD_KEY
  let phase = 0
  const calls = []
  const fetch = (url, options) => {
    calls.push({ url, options })
    if (phase === 0) return Promise.resolve(jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE', message: 'access key is unavailable' } }))
    return Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } }))
  }
  const fc = createForm()
  fc.onMutate((ops, revision) => {
    current = ops[0].value
    fc.update({ revision: revision + 1 })
    return Promise.resolve(true)
  })
  const s = mountSettings({ fetch, formController: fc })
  await s.view.settle()
  let u = ui(s.view)
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'unavailable')
  assert.match(readStatusText(s.view), /暂时读不到当前密钥/)
  assert.equal(u.input.props.value, '')
  assert.equal(u.generate.props.disabled, false)
  assert.equal(u.save.props.disabled, false)
  assert.equal(u.input.props.disabled, false)

  u.input.props.onChange({ target: { value: NEW_KEY } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.deepEqual(plain(fc.mutateCalls[0].ops), [{ op: 'set', path: ['jdxb', 'managedAccessSecret'], value: NEW_KEY }])
  assert.equal(fc.mutateCalls[0].expectedRevision, 5)
  u = ui(s.view)
  assert.equal(u.input.props.value, NEW_KEY)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'ok')
  assert.match(noticeText(s.view), /保存成功/)
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'ready')

  // 网络拒绝
  const offline = mountSettings({ fetch: () => Promise.reject(new Error('offline')) })
  await offline.view.settle()
  assert.equal(ui(offline.view).readStatus.props['data-jdxb-key-status'], 'network')
  assert.match(readStatusText(offline.view), /无法连接本机服务/)
  assert.equal(ui(offline.view).input.props.value, '')
  assert.equal(ui(offline.view).generate.props.disabled, false)
  assert.equal(ui(offline.view).save.props.disabled, false)
})

test('404 提示当前插件版本不支持读取密钥，不填入任何值', async () => {
  const s = mountSettings({ fetch: () => Promise.resolve(jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND' } })) })
  await s.view.settle()
  const u = ui(s.view)
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'unsupported')
  assert.match(readStatusText(s.view), /不支持在这里读取密钥/)
  assert.match(readStatusText(s.view), /更新插件/)
  assert.equal(u.input.props.value, '')
  assert.equal(u.notice, undefined)
})

// ---------------------------------------------------------------------------
// 随机生成与手动保存
// ---------------------------------------------------------------------------

test('随机生成：Web Crypto 32 字节→64 位小写 hex，替换输入框并立即保存；保存中禁用，成功后显示已生成并保存', async () => {
  let current = OLD_KEY
  const calls = []
  const fetch = (url, options) => {
    calls.push({ url, options })
    return Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } }))
  }
  const fc = createForm()
  const pending = deferred()
  fc.onMutate((ops, revision) => {
    pending.recorded = { ops, revision }
    return pending.promise
  })
  const crypto = makeCrypto(patternFill)
  const s = mountSettings({ fetch, formController: fc, crypto })
  await s.view.settle()
  assert.equal(ui(s.view).input.props.value, OLD_KEY)
  assert.equal(crypto.calls.length, 0)

  ui(s.view).generate.props.onClick()
  await s.view.settle(3)
  assert.equal(crypto.calls.length, 1)
  assert.equal(crypto.calls[0].length, 32)
  assert.match(GEN_1, /^[0-9a-f]{64}$/)
  assert.equal(GEN_1.length, 64)
  assert.notEqual(GEN_1, OLD_KEY)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(fc.mutateCalls[0].expectedRevision, 5)
  assert.deepEqual(plain(fc.mutateCalls[0].ops), [{ op: 'set', path: ['jdxb', 'managedAccessSecret'], value: GEN_1 }])
  assert.equal(pending.recorded.ops[0].value, GEN_1)
  let u = ui(s.view)
  assert.equal(u.input.props.value, GEN_1, 'generated value replaces the input immediately')
  assert.equal(u.input.props.disabled, true)
  assert.equal(u.generate.props.disabled, true)
  assert.equal(u.save.props.disabled, true)
  assert.equal(textOf(u.save), '保存中…')
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'saving')
  assert.match(noticeText(s.view), /正在保存新生成的密钥/)
  assert.doesNotMatch(noticeText(s.view), /保存成功|已保存|已生效|已生成并保存/)

  current = GEN_1
  fc.update({ revision: 6 })
  pending.resolve(true)
  await s.view.settle()
  u = ui(s.view)
  assert.equal(calls.length, 2, 'successful save re-reads access-key as the authoritative display')
  assert.equal(calls[1].url, '/jdxb-remote/api/access-key')
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'ok')
  assert.match(noticeText(s.view), /新密钥已生成并保存/)
  assert.match(noticeText(s.view), /已立即生效/)
  assert.equal(u.input.props.value, GEN_1)
  assert.equal(u.input.props.disabled, false)
  assert.equal(u.generate.props.disabled, false)
  assert.equal(u.save.props.disabled, false)
  assert.equal(textOf(u.save), '保存')
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'ready')
  assert.equal(readStatusText(s.view), '当前访问密钥已填入输入框。')
})

test('手动修改后保存：先按 5.3 校验，再写入托管字段并重新读取权威值；下一次保存使用订阅到的新 revision', async () => {
  let current = OLD_KEY
  const calls = []
  const fetch = (url, options) => {
    calls.push({ url, options })
    return Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } }))
  }
  const fc = createForm()
  fc.onMutate((ops, revision) => {
    current = ops[0].value
    fc.update({ revision: revision + 1 })
    return Promise.resolve(true)
  })
  const s = mountSettings({ fetch, formController: fc })
  await s.view.settle()
  ui(s.view).input.props.onChange({ target: { value: NEW_KEY } })
  await s.view.settle(2)
  assert.equal(ui(s.view).input.props.value, NEW_KEY)
  assert.equal(ui(s.view).notice, undefined)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.deepEqual(plain(fc.mutateCalls[0].ops), [{ op: 'set', path: ['jdxb', 'managedAccessSecret'], value: NEW_KEY }])
  assert.equal(fc.mutateCalls[0].expectedRevision, 5)
  assert.equal(calls.length, 2)
  let u = ui(s.view)
  assert.equal(u.input.props.value, NEW_KEY)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'ok')
  assert.match(noticeText(s.view), /保存成功/)
  assert.match(noticeText(s.view), /已立即生效/)
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'ready')

  u.input.props.onChange({ target: { value: NEW_KEY_2 } })
  await s.view.settle(2)
  assert.equal(ui(s.view).notice, undefined, 'editing again clears the previous save status')
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 2)
  assert.deepEqual(plain(fc.mutateCalls[1].ops), [{ op: 'set', path: ['jdxb', 'managedAccessSecret'], value: NEW_KEY_2 }])
  assert.equal(fc.mutateCalls[1].expectedRevision, 6)
  assert.equal(calls.length, 3)
  assert.equal(ui(s.view).input.props.value, NEW_KEY_2)
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'ok')
})

test('手动输入不合法：不发保存请求，字段级错误不回显候选值，输入保留供修改', async () => {
  const calls = []
  const fetch = () => { calls.push(1); return Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) }
  const fc = createForm()
  const s = mountSettings({ fetch, formController: fc })
  await s.view.settle()
  const weak = 'short-secret'
  ui(s.view).input.props.onChange({ target: { value: weak } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 0, 'invalid input must never reach mutate')
  assert.equal(calls.length, 1, 'no refresh request either')
  const u = ui(s.view)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'error')
  assert.equal(u.notice.props.role, 'alert')
  assert.match(noticeText(s.view), /至少需要 32 个字符/)
  assert.ok(!noticeText(s.view).includes(weak))
  assert.equal(u.input.props.value, weak)
  assert.equal(u.input.props['aria-label'], '访问密钥')
  assert.deepEqual(plain(u.input.props.style.borderColor), 'var(--dsw-alias-state-error-primary, #dc2626)')
  assert.equal(u.save.props.disabled, false)
})

test('保存返回 false（冲突/拒绝）：显示未生效、保留手动输入，并在恢复后的 revision 上重试成功', async () => {
  let current = OLD_KEY
  let calls = 0
  const fetch = (url, options) => {
    calls++
    return Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } }))
  }
  const fc = createForm()
  fc.onMutate((ops, revision) => {
    if (fc.mutateCalls.length === 1) {
      // 模拟其他写入者已推进 revision，Host 恢复读取后镜像前进
      fc.update({ revision: revision + 1 })
      return Promise.resolve(false)
    }
    current = ops[0].value
    fc.update({ revision: revision + 1 })
    return Promise.resolve(true)
  })
  const s = mountSettings({ fetch, formController: fc })
  await s.view.settle()
  ui(s.view).input.props.onChange({ target: { value: NEW_KEY } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  let u = ui(s.view)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'error')
  assert.match(noticeText(s.view), /保存未生效/)
  assert.doesNotMatch(noticeText(s.view), /保存成功|已保存|已生效|已生成并保存|新密钥已立即/)
  assert.equal(u.input.props.value, NEW_KEY, 'manual candidate stays for retry')
  assert.equal(u.save.props.disabled, false)
  assert.equal(u.generate.props.disabled, false)
  assert.equal(calls, 2, 'after a refusal the component re-reads the authoritative key')
  assert.equal(current, OLD_KEY)

  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 2)
  assert.equal(fc.mutateCalls[1].expectedRevision, 6, 'retry uses the revision received from the subscribed form')
  assert.equal(current, NEW_KEY)
  u = ui(s.view)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'ok')
  assert.match(noticeText(s.view), /保存成功/)
  assert.equal(u.input.props.value, NEW_KEY)
  assert.equal(calls, 3)
})

test('保存传输失败 reject：不谎报成功、不回显异常文本，手动输入可重试', async () => {
  let current = OLD_KEY
  let calls = 0
  const fetch = () => { calls++; return Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } })) }
  const fc = createForm()
  fc.onMutate((ops, revision) => {
    if (fc.mutateCalls.length === 1) return Promise.reject(new Error('transport exploded for ' + NEW_KEY))
    current = ops[0].value
    fc.update({ revision: revision + 1 })
    return Promise.resolve(true)
  })
  const s = mountSettings({ fetch, formController: fc })
  await s.view.settle()
  ui(s.view).input.props.onChange({ target: { value: NEW_KEY } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  let u = ui(s.view)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'error')
  assert.match(noticeText(s.view), /保存失败/)
  assert.match(noticeText(s.view), /新密钥未生效/)
  assert.doesNotMatch(noticeText(s.view), /保存成功|已保存|已生效|已生成并保存|transport exploded/)
  assert.ok(!noticeText(s.view).includes(NEW_KEY))
  assert.equal(u.input.props.value, NEW_KEY)
  assert.equal(u.input.props.disabled, false)
  assert.equal(u.save.props.disabled, false)
  assert.equal(u.generate.props.disabled, false)
  assert.equal(calls, 1, 'no refresh when transport is down')

  ui(s.view).save.props.onClick()
  await s.view.settle()
  u = ui(s.view)
  assert.equal(fc.mutateCalls.length, 2)
  assert.equal(calls, 2)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'ok')
  assert.match(noticeText(s.view), /保存成功/)
  assert.equal(u.input.props.value, NEW_KEY)
})

test('随机生成后保存失败：回滚未持久化的候选值，不把它显示为当前生效密钥', async () => {
  for (const failure of ['false', 'reject']) {
    let current = OLD_KEY
    let calls = 0
    const fetch = () => { calls++; return Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } })) }
    const fc = createForm()
    fc.onMutate((ops, revision) => {
      if (failure === 'false') {
        // 其他写入者已改成另一把密钥，Host 拒绝本次写入并恢复读取
        current = NEW_KEY_2
        fc.update({ revision: revision + 1 })
        return Promise.resolve(false)
      }
      return Promise.reject(new Error('network down with ' + ops[0].value))
    })
    const s = mountSettings({ fetch, formController: fc, crypto: makeCrypto(patternFill) })
    await s.view.settle()
    ui(s.view).generate.props.onClick()
    await s.view.settle()
    const u = ui(s.view)
    assert.equal(fc.mutateCalls.length, 1, failure)
    assert.equal(fc.mutateCalls[0].ops[0].value, GEN_1, failure)
    assert.equal(u.notice.props['data-jdxb-key-notice'], 'error', failure)
    assert.match(noticeText(s.view), failure === 'false' ? /保存未生效/ : /保存失败/, failure)
    assert.doesNotMatch(noticeText(s.view), /保存成功|已保存|已生效|已生成并保存|网络|network down/, failure)
    assert.ok(!noticeText(s.view).includes(GEN_1), failure)
    assert.notEqual(u.input.props.value, GEN_1, 'unsaved generated candidate must not remain displayed as current: ' + failure)
    assert.equal(u.input.props.value, failure === 'false' ? NEW_KEY_2 : OLD_KEY, failure)
    assert.equal(u.input.props.disabled, false, failure)
    assert.equal(u.save.props.disabled, false, failure)
    assert.equal(u.generate.props.disabled, false, failure)
    assert.equal(calls, failure === 'false' ? 2 : 1, failure)
    if (failure === 'false') assert.equal(calls, 2)
  }
})

test('保存中禁用重复提交：连续点击保存或随机生成只发生一次 mutate、一次生成', async () => {
  let current = OLD_KEY
  const fetch = () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } }))
  const fc = createForm()
  const pending = deferred()
  fc.onMutate((ops, revision) => pending.promise.then((accepted) => {
    if (accepted) {
      current = ops[0].value
      fc.update({ revision: revision + 1 })
    }
    return accepted
  }))
  const crypto = makeCrypto(patternFill)
  const s = mountSettings({ fetch, formController: fc, crypto })
  await s.view.settle()
  ui(s.view).input.props.onChange({ target: { value: NEW_KEY } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  // 同一渲染帧内重复触发：状态尚未重渲染，但同步单飞标志必须拦住
  ui(s.view).save.props.onClick()
  ui(s.view).generate.props.onClick()
  await s.view.settle(3)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(fc.mutateCalls[0].ops[0].value, NEW_KEY)
  assert.equal(crypto.calls.length, 0, 'generate must not run while a save is in flight')
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'saving')
  assert.equal(ui(s.view).save.props.disabled, true)
  assert.equal(ui(s.view).generate.props.disabled, true)
  assert.equal(ui(s.view).input.props.value, NEW_KEY)
  pending.resolve(true)
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'ok')
  assert.equal(ui(s.view).input.props.value, NEW_KEY)
})

test('生成前 Web Crypto 不可用：不替换输入框、不调用 mutate、显示错误', async () => {
  const fetch = () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } }))
  const fc = createForm()
  const s = mountSettings({ fetch, formController: fc, crypto: { getRandomValues: null } })
  await s.view.settle()
  ui(s.view).generate.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 0)
  const u = ui(s.view)
  assert.equal(u.input.props.value, OLD_KEY)
  assert.equal(u.notice.props['data-jdxb-key-notice'], 'error')
  assert.match(noticeText(s.view), /无法安全生成随机密钥/)
  assert.equal(u.generate.props.disabled, false)
})

// ---------------------------------------------------------------------------
// 表单订阅、禁用与卸载
// ---------------------------------------------------------------------------

test('配置表单 loading/只读/unavailable 时禁用保存与随机生成，订阅到 ready+writable 后启用', async () => {
  const fetch = () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } }))
  const fc = createForm({ status: 'loading', writable: false, revision: undefined })
  const s = mountSettings({ fetch, formController: fc })
  await s.view.settle()
  let u = ui(s.view)
  assert.equal(u.input.props.value, OLD_KEY, 'key reading is independent from form readiness')
  assert.equal(u.save.props.disabled, true)
  assert.equal(u.generate.props.disabled, true)
  assert.equal(u.formStatus.props['data-jdxb-form-status'], 'loading')
  assert.match(textOf(u.formStatus), /正在连接插件设置/)
  // 即使绕过 disabled 直接触发处理器，也不得调用 mutate
  u.save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 0)
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'error')
  assert.match(noticeText(s.view), /无法保存设置/)

  fc.update({ status: 'ready', writable: true, revision: 2 })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.save.props.disabled, false)
  assert.equal(u.generate.props.disabled, false)
  assert.equal(u.formStatus, undefined)

  fc.update({ writable: false })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.save.props.disabled, true)
  assert.equal(u.generate.props.disabled, true)
  assert.equal(u.formStatus.props['data-jdxb-form-status'], 'ready')
  assert.match(textOf(u.formStatus), /只读/)

  fc.update({ status: 'unavailable', writable: true })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.save.props.disabled, true)
  assert.equal(u.generate.props.disabled, true)
  assert.equal(u.formStatus.props['data-jdxb-form-status'], 'unavailable')
  assert.match(textOf(u.formStatus), /插件设置当前不可用/)
})

test('卸载时退订、清除重试计时器，迟到响应不再更新界面', async () => {
  // 有待执行的 NOT_READY 重试计时器
  const retrying = mountSettings({ fetch: () => Promise.resolve(jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_NOT_READY' } })) })
  await retrying.view.settle()
  assert.equal(retrying.fc.listenerCount, 1)
  assert.equal(retrying.client.timers.size, 1)
  const rendersBefore = retrying.view.instance.renders
  retrying.view.unmount()
  assert.equal(retrying.fc.unsubscribed, 1)
  assert.equal(retrying.fc.listenerCount, 0)
  assert.equal(retrying.client.timers.size, 0)
  assert.equal(retrying.client.cleared.length, 1)
  await retrying.view.settle()
  assert.equal(retrying.view.instance.renders, rendersBefore)

  // 读取请求在卸载后才返回：忽略迟到结果
  const pending = deferred()
  const late = mountSettings({ fetch: () => pending.promise })
  await late.view.settle(3)
  assert.equal(ui(late.view).input.props.value, '')
  const before = late.view.instance.renders
  const treeBefore = late.view.tree
  late.view.unmount()
  assert.equal(late.fc.unsubscribed, 1)
  pending.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } }))
  await late.view.settle()
  assert.equal(late.view.instance.renders, before)
  assert.equal(late.view.tree, treeBefore)
})

// ---------------------------------------------------------------------------
// DSH locale 接入、英文界面与运行时语言切换
// ---------------------------------------------------------------------------

const CJK = /[\u3400-\u9fff]/
const EXPECTED_MESSAGE_KEYS = [
  'action.generate', 'action.hide', 'action.save', 'action.saving', 'action.show',
  'aria.hideKey', 'aria.showKey', 'field.label', 'field.placeholder',
  'form.loading', 'form.readOnly', 'form.unavailable', 'lead',
  'notice.cryptoFailed', 'notice.notWritableGenerated', 'notice.notWritableManual', 'notice.refused',
  'notice.rejectedGenerated', 'notice.rejectedManual', 'notice.savedGenerated', 'notice.savedManual',
  'notice.savedRefreshed', 'notice.savingGenerated', 'notice.savingManual',
  'read.checking', 'read.legacy', 'read.localOnly', 'read.network', 'read.notReady', 'read.preparing', 'read.ready', 'read.unavailable', 'read.unsupported',
  'title', 'validation.characters', 'validation.empty', 'validation.low-entropy', 'validation.too-few-characters', 'validation.too-short',
  // 追加的入口地址/端口设置文案（保持按排序参与断言；原 39 键不变）。
  'ingress.action.applying', 'ingress.action.copy', 'ingress.action.save', 'ingress.action.saving',
  'ingress.address.label', 'ingress.copy.done', 'ingress.copy.failed', 'ingress.errorCodeUnknown', 'ingress.lead',
  'ingress.notice.invalidConfig', 'ingress.notice.notWritable', 'ingress.notice.ok', 'ingress.notice.permission', 'ingress.notice.refused', 'ingress.notice.rejected', 'ingress.notice.saving', 'ingress.notice.switching', 'ingress.notice.timeout', 'ingress.notice.unconfirmedCode', 'ingress.notice.unsupported',
  'ingress.port.actual', 'ingress.port.hint', 'ingress.port.inputLabel', 'ingress.port.placeholder', 'ingress.port.target', 'ingress.port.unknown',
  'ingress.readonly.disabled', 'ingress.readonly.envBoth', 'ingress.readonly.envPort', 'ingress.readonly.envUrl', 'ingress.readonly.formLoading', 'ingress.readonly.formNotReady', 'ingress.readonly.formReadOnly', 'ingress.readonly.formUnavailable', 'ingress.readonly.noUrl', 'ingress.readonly.stopped', 'ingress.readonly.unsupported',
  'ingress.retry.failed',
  'ingress.status.errorInUse', 'ingress.status.errorInvalid', 'ingress.status.errorOther', 'ingress.status.errorUnavailable', 'ingress.status.invalid', 'ingress.status.listening', 'ingress.status.listeningInvalid', 'ingress.status.loading', 'ingress.status.localOnly', 'ingress.status.network', 'ingress.status.starting', 'ingress.status.startingPort', 'ingress.status.stopped', 'ingress.status.stopping', 'ingress.status.unavailable', 'ingress.status.unsupported',
  'ingress.title', 'ingress.validation.empty', 'ingress.validation.format', 'ingress.validation.range',
].sort()

function messagesOf(s, language) {
  const map = s.locale && s.locale.dicts.get('dsh-jdxb')
  assert.ok(map, 'locale namespace dsh-jdxb must be registered')
  const entries = map.get(language)
  assert.ok(entries, 'dictionary ' + language + ' must be registered')
  return entries
}

function headingsOf(view) {
  return findAll(view.tree, (n) => typeof n.type === 'string' && /^h[1-6]$/.test(n.type))
}

test('接入 DSH locale 服务：通过 ctx.effect 注册 dsh-jdxb 的 zh/en 完整字典并可释放', async () => {
  const s = mountSettings({ fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) })
  await s.view.settle()
  assert.deepEqual(s.locale.registrations.map((r) => [r.ns, r.locale]), [['dsh-jdxb', 'zh'], ['dsh-jdxb', 'en']])
  const zh = messagesOf(s, 'zh')
  const en = messagesOf(s, 'en')
  assert.deepEqual(Object.keys(zh).sort(), EXPECTED_MESSAGE_KEYS)
  assert.deepEqual(Object.keys(en).sort(), EXPECTED_MESSAGE_KEYS, 'zh and en must carry identical key sets')
  assert.equal(EXPECTED_MESSAGE_KEYS.length, 97)
  assert.equal(EXPECTED_MESSAGE_KEYS.filter((key) => !key.startsWith('ingress.')).length, 39, 'the original 39 access-key keys stay intact')
  for (const key of EXPECTED_MESSAGE_KEYS) {
    for (const [language, dict] of [['zh', zh], ['en', en]]) {
      assert.equal(typeof dict[key], 'string', language + ' ' + key + ' type')
      assert.ok(dict[key].length > 0, language + ' ' + key + ' non-empty')
      assert.equal(dict[key], dict[key].trim(), language + ' ' + key + ' trimmed')
      assert.notEqual(dict[key], key, language + ' ' + key + ' must be translated, not the raw key')
    }
    assert.match(zh[key], CJK, 'zh ' + key + ' should contain Chinese copy')
    assert.doesNotMatch(en[key], CJK, 'en ' + key + ' must not leak Chinese copy')
    assert.notEqual(zh[key], en[key], key + ' should be localized')
  }
  assert.equal(zh.title, '访问密钥')
  assert.equal(en.title, 'Access key')
  assert.equal(en['action.generate'], 'Generate randomly')
  assert.equal(en['action.save'], 'Save')
  assert.equal(en['action.saving'], 'Saving…')
  assert.equal(en['field.placeholder'], 'Enter an access key, or generate one')
  assert.equal(en['aria.showKey'], 'Show access key')
  assert.equal(en['aria.hideKey'], 'Hide access key')
  assert.equal(zh['ingress.title'], '远程访问入口')
  assert.equal(en['ingress.title'], 'Remote access entry')
  assert.equal(en['ingress.action.copy'], 'Copy address')
  assert.equal(en['ingress.action.save'], 'Save port')
  assert.equal(en['ingress.status.localOnly'], 'The remote access entry can only be viewed and managed on the local desktop running DSH. This page does not read or show the entry address.')
  assert.match(zh['ingress.readonly.envPort'], /启动环境已覆盖/)
  assert.match(zh['ingress.readonly.envPort'], /页面修改不生效/)
  assert.match(zh['ingress.readonly.envPort'], /已禁用编辑/)
  assert.match(en['ingress.readonly.envPort'], /startup environment overrides/)
  assert.match(en['ingress.readonly.envPort'], /editing is disabled/)
  assert.match(zh['ingress.retry.failed'], /同值重试请求未获接受/)
  assert.match(zh['ingress.retry.failed'], /仍在等待入口状态确认/)
  assert.match(en['ingress.retry.failed'], /same-value retry request was not accepted/)
  assert.match(en['ingress.retry.failed'], /Still waiting for the entry status to confirm/)
  // 每个字面量 translate('key') 都必须命中字典
  const literalKeys = [...source.matchAll(/translate\(([^()]*)\)/g)].flatMap((m) => [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]))
  assert.ok(literalKeys.length >= 10, 'expected direct literal translate calls incl. ternaries, got ' + literalKeys.length + ': ' + literalKeys.join(','))
  for (const expected of ['title', 'lead', 'field.placeholder', 'field.label', 'action.generate', 'action.save', 'action.saving', 'action.show', 'action.hide', 'aria.showKey', 'aria.hideKey']) {
    assert.ok(literalKeys.includes(expected), 'literal key should be exercised in source: ' + expected)
  }
  for (const expected of ['ingress.title', 'ingress.lead', 'ingress.address.label', 'ingress.port.actual', 'ingress.port.target', 'ingress.port.hint', 'ingress.action.copy', 'ingress.port.inputLabel', 'ingress.port.placeholder', 'ingress.port.unknown', 'ingress.errorCodeUnknown']) {
    assert.ok(literalKeys.includes(expected), 'literal ingress key should be exercised in source: ' + expected)
  }
  for (const illegal of ['ingress.response', 'ingress.notice', 'ingress.status', 'ingress.readonly', 'ingress.copy', 'ingress.validation']) {
    assert.ok(!literalKeys.includes(illegal), 'dynamic prefix must not be passed to translate directly: ' + illegal)
  }
  for (const key of literalKeys) {
    assert.ok(Object.prototype.hasOwnProperty.call(zh, key), 'zh dictionary missing literal key ' + key)
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), 'en dictionary missing literal key ' + key)
  }
  // 字典注册挂在 ctx.effect 上，释放后命名空间清空
  assert.equal(s.effectDisposers.length, 1)
  s.effectDisposers[0]()
  assert.equal(s.locale.dicts.get('dsh-jdxb').size, 0)
})

test('英文宿主界面（en）：标题、说明、占位符、按钮、aria 与状态均为英文，设置项标题只渲染一次', async () => {
  const s = mountSettings({ locale: createMockLocale('en'), fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) })
  await s.view.settle()
  const en = messagesOf(s, 'en')
  const u = ui(s.view)
  const headings = headingsOf(s.view)
  assert.equal(headings.length, 2, 'the settings component renders the access-key heading plus the appended entry heading')
  assert.equal(headings[0].type, 'h3')
  assert.equal(textOf(headings[0]), 'Access key')
  assert.equal(textOf(headings[0]), en.title)
  assert.equal(headings[0].props.id, 'jdxb-access-key-title')
  assert.equal(headings[1].type, 'h3')
  assert.equal(headings[1].props.id, 'jdxb-ingress-title')
  assert.equal(textOf(headings[1]), en['ingress.title'])
  assert.equal(textOf(headings[1]), 'Remote access entry')
  assert.equal(s.view.tree.props['aria-labelledby'], 'jdxb-access-key-title')
  assert.equal(s.view.tree.children[0].props.id, 'jdxb-access-key-title')
  assert.equal(u.entrySection.type, 'section')
  assert.equal(u.entrySection.props['data-jdxb-ingress-settings'] !== undefined, true)
  assert.equal(u.entrySection.props['aria-labelledby'], 'jdxb-ingress-title')
  assert.equal(u.entryTitle.props.id, 'jdxb-ingress-title')
  const visible = textOf(s.view.tree)
  assert.doesNotMatch(visible, CJK, 'English UI must not show Chinese copy: ' + visible)
  assert.equal((visible.match(/Access key/g) || []).length, 1, 'localized title phrase appears once in the ready state')
  assert.equal((visible.match(/访问密钥/g) || []).length, 0)
  assert.equal(textOf(u.readStatus), 'The current access key has been filled in.')
  assert.equal(textOf(u.readStatus), en['read.ready'])
  assert.equal(u.readStatus.props['data-jdxb-key-status'], 'ready')
  assert.ok(textOf(s.view.tree.children[1]).includes('Signs you in to this DSH remote access page'))
  assert.equal(u.input.props.value, OLD_KEY)
  assert.equal(u.input.props.type, 'password')
  assert.equal(u.input.props.placeholder, en['field.placeholder'])
  assert.equal(u.input.props['aria-label'], en['field.label'])
  assert.equal(u.input.props['aria-label'], 'Access key')
  assert.equal(textOf(u.reveal), 'Show')
  assert.equal(u.reveal.props['aria-label'], en['aria.showKey'])
  assert.equal(u.reveal.props['aria-label'], 'Show access key')
  assert.equal(u.reveal.props['aria-pressed'], 'false')
  assert.equal(textOf(u.generate), 'Generate randomly')
  assert.equal(textOf(u.generate), en['action.generate'])
  assert.equal(textOf(u.save), 'Save')
  assert.equal(textOf(u.save), en['action.save'])
  assert.equal(u.generate.props.disabled, false)
  assert.equal(u.save.props.disabled, false)
  assert.equal(u.notice, undefined)
  for (const leaked of ['访问密钥', '随机生成', '保存', '显示', '隐藏', 'read.ready', 'action.save']) {
    assert.ok(!visible.includes(leaked), 'English UI leaked: ' + leaked)
  }
  u.reveal.props.onClick()
  await s.view.settle(2)
  const shown = ui(s.view)
  assert.equal(shown.input.props.type, 'text')
  assert.equal(textOf(shown.reveal), 'Hide')
  assert.equal(shown.reveal.props['aria-label'], en['aria.hideKey'])
  assert.equal(shown.reveal.props['aria-label'], 'Hide access key')
  assert.equal(shown.reveal.props['aria-pressed'], 'true')
  assert.doesNotMatch(textOf(s.view.tree), CJK)
  assert.equal(headingsOf(s.view).length, 2)
  assert.equal(headingsOf(s.view)[0].props.id, 'jdxb-access-key-title')
  assert.equal(headingsOf(s.view)[1].props.id, 'jdxb-ingress-title')
})

test('英文界面的读取与表单状态全部走 en 字典（preparing/not-ready/unavailable/network/local-only/unsupported/legacy/loading/readOnly）', async () => {
  // legacy 来源提示
  {
    const s = mountSettings({ locale: createMockLocale('en'), fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'legacy-env' } })) })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    assert.equal(readStatusText(s.view), en['read.legacy'])
    assert.match(readStatusText(s.view), /legacy source/)
    assert.doesNotMatch(textOf(s.view.tree), CJK)
  }
  // NOT_READY → 有限重试 → not-ready
  {
    let calls = 0
    const s = mountSettings({ locale: createMockLocale('en'), fetch: () => { calls++; return Promise.resolve(jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_NOT_READY' } })) } })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    assert.equal(readStatusText(s.view), en['read.preparing'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    for (let i = 0; i < s.exports.RETRY_DELAYS.length; i++) {
      s.client.runNextTimer()
      await s.view.settle()
      if (i < s.exports.RETRY_DELAYS.length - 1) assert.equal(readStatusText(s.view), en['read.preparing'])
    }
    assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'not-ready')
    assert.equal(readStatusText(s.view), en['read.notReady'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    assert.equal(calls, 7)
  }
  // UNAVAILABLE
  {
    const s = mountSettings({ locale: createMockLocale('en'), fetch: () => Promise.resolve(jsonResponse(503, { ok: false, error: { code: 'JDXB_KEY_UNAVAILABLE' } })) })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'unavailable')
    assert.equal(readStatusText(s.view), en['read.unavailable'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
  }
  // 网络失败
  {
    const s = mountSettings({ locale: createMockLocale('en'), fetch: () => Promise.reject(new Error('offline')) })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'network')
    assert.equal(readStatusText(s.view), en['read.network'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
  }
  // 404 当前版本不支持
  {
    const s = mountSettings({ locale: createMockLocale('en'), fetch: () => Promise.resolve(jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND' } })) })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'unsupported')
    assert.equal(readStatusText(s.view), en['read.unsupported'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
  }
  // 远程入口：不请求密钥，英文提示在本机桌面管理并保持锁定
  {
    let fetched = 0
    const s = mountSettings({ locale: createMockLocale('en'), location: { hostname: 'jdxb.example', protocol: 'https:' }, fetch: () => { fetched++; return Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) } })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    assert.equal(fetched, 0)
    assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'local-only')
    assert.equal(readStatusText(s.view), en['read.localOnly'])
    assert.match(readStatusText(s.view), /local desktop running DSH/)
    assert.equal(ui(s.view).input.props.value, '')
    assert.equal(ui(s.view).input.props.disabled, true)
    assert.equal(ui(s.view).save.props.disabled, true)
    assert.equal(ui(s.view).generate.props.disabled, true)
    assert.equal(ui(s.view).notice, undefined)
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    assert.equal(s.fc.mutateCalls.length, 0)
  }
  // 表单 loading → 只读 → unavailable
  {
    const fc = createForm({ status: 'loading', writable: false, revision: undefined })
    const s = mountSettings({ locale: createMockLocale('en'), formController: fc, fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    assert.equal(textOf(ui(s.view).formStatus), en['form.loading'])
    assert.equal(textOf(ui(s.view).formStatus), 'Connecting to plugin settings, please wait…')
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    fc.update({ status: 'ready', writable: false })
    await s.view.settle()
    assert.equal(textOf(ui(s.view).formStatus), en['form.readOnly'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    fc.update({ status: 'unavailable', writable: true })
    await s.view.settle()
    assert.equal(textOf(ui(s.view).formStatus), en['form.unavailable'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    assert.equal(ui(s.view).save.props.disabled, true)
  }
})

test('英文界面交互状态：校验错误、保存中、成功、拒绝均为英文且失败不谎报成功', async () => {
  let current = OLD_KEY
  const fetch = () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } }))
  const fc = createForm()
  const first = deferred()
  fc.onMutate((ops, revision) => {
    if (fc.mutateCalls.length === 1) {
      return first.promise.then((accepted) => {
        if (accepted) {
          current = ops[0].value
          fc.update({ revision: revision + 1 })
        }
        return accepted
      })
    }
    if (fc.mutateCalls.length === 2) {
      fc.update({ revision: revision + 1 })
      return Promise.resolve(false)
    }
    current = ops[0].value
    fc.update({ revision: revision + 1 })
    return Promise.resolve(true)
  })
  const s = mountSettings({ locale: createMockLocale('en'), fetch, formController: fc })
  await s.view.settle()
  const en = messagesOf(s, 'en')

  // 校验错误（保留输入，不发 mutate）
  ui(s.view).input.props.onChange({ target: { value: 'short' } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 0)
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'error')
  assert.equal(noticeText(s.view), en['validation.too-short'])
  assert.match(noticeText(s.view), /at least 32 characters/)
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 保存中：按钮与提示均为英文，禁用重复提交
  ui(s.view).input.props.onChange({ target: { value: NEW_KEY } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle(3)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(noticeText(s.view), en['notice.savingManual'])
  assert.equal(noticeText(s.view), 'Saving…')
  assert.equal(textOf(ui(s.view).save), en['action.saving'])
  assert.equal(ui(s.view).save.props.disabled, true)
  assert.equal(ui(s.view).generate.props.disabled, true)
  assert.equal(ui(s.view).input.props.disabled, true)
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 成功
  first.resolve(true)
  await s.view.settle()
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'ok')
  assert.equal(noticeText(s.view), en['notice.savedManual'])
  assert.match(noticeText(s.view), /Saved successfully/)
  assert.equal(ui(s.view).save.props.disabled, false)
  assert.equal(ui(s.view).input.props.value, NEW_KEY)
  assert.equal(ui(s.view).readStatus.props['data-jdxb-key-status'], 'ready')
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // Host 拒绝 false：不得出现成功字样
  ui(s.view).input.props.onChange({ target: { value: NEW_KEY_2 } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 2)
  assert.equal(fc.mutateCalls[1].expectedRevision, 6)
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'error')
  assert.equal(noticeText(s.view), en['notice.refused'])
  assert.match(noticeText(s.view), /^Not saved:/)
  assert.doesNotMatch(noticeText(s.view), /Saved successfully|is active now|generated, saved|成功|已生效|已保存/)
  assert.equal(ui(s.view).input.props.value, NEW_KEY_2)
  assert.equal(ui(s.view).save.props.disabled, false)
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 重试成功
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 3)
  assert.equal(fc.mutateCalls[2].expectedRevision, 7)
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'ok')
  assert.equal(noticeText(s.view), en['notice.savedManual'])
  assert.equal(ui(s.view).input.props.value, NEW_KEY_2)
  assert.doesNotMatch(textOf(s.view.tree), CJK)
})

test('英文界面随机生成：生成中/保存中/成功与 Web Crypto 不可用提示均为英文', async () => {
  let current = OLD_KEY
  const pending = deferred()
  const fc = createForm()
  fc.onMutate((ops, revision) => pending.promise.then((accepted) => {
    if (accepted) {
      current = ops[0].value
      fc.update({ revision: revision + 1 })
    }
    return accepted
  }))
  const s = mountSettings({ locale: createMockLocale('en'), fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: current, source: 'managed' } })), formController: fc, crypto: makeCrypto(patternFill) })
  await s.view.settle()
  const en = messagesOf(s, 'en')
  ui(s.view).generate.props.onClick()
  await s.view.settle(3)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(fc.mutateCalls[0].ops[0].value, GEN_1)
  assert.equal(ui(s.view).input.props.value, GEN_1)
  assert.equal(noticeText(s.view), en['notice.savingGenerated'])
  assert.equal(noticeText(s.view), 'Saving the newly generated key…')
  assert.equal(textOf(ui(s.view).save), en['action.saving'])
  assert.equal(ui(s.view).save.props.disabled, true)
  assert.equal(ui(s.view).generate.props.disabled, true)
  assert.doesNotMatch(textOf(s.view.tree), CJK)
  pending.resolve(true)
  await s.view.settle()
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'ok')
  assert.equal(noticeText(s.view), en['notice.savedGenerated'])
  assert.match(noticeText(s.view), /The new key was generated, saved, and is now active/)
  assert.equal(ui(s.view).input.props.value, GEN_1)
  assert.equal(ui(s.view).save.props.disabled, false)
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  const noCrypto = mountSettings({ locale: createMockLocale('en'), fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })), crypto: { getRandomValues: null } })
  await noCrypto.view.settle()
  ui(noCrypto.view).generate.props.onClick()
  await noCrypto.view.settle()
  assert.equal(noticeText(noCrypto.view), messagesOf(noCrypto, 'en')['notice.cryptoFailed'])
  assert.equal(ui(noCrypto.view).notice.props['data-jdxb-key-notice'], 'error')
  assert.equal(ui(noCrypto.view).input.props.value, OLD_KEY)
  assert.equal(noCrypto.fc.mutateCalls.length, 0)
  assert.doesNotMatch(textOf(noCrypto.view.tree), CJK)
})

test('运行时切换宿主语言即时重渲染全部文案（含既有提示）；未注册语言与缺失 locale 服务安全回落英文', async () => {
  const locale = createMockLocale('zh')
  const s = mountSettings({ locale, fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'legacy-config' } })) })
  await s.view.settle()
  const zh = messagesOf(s, 'zh')
  const en = messagesOf(s, 'en')
  assert.equal(locale.listenerCount, 1, 'component subscribes to locale changes')
  assert.equal(headingsOf(s.view).length, 2)
  assert.equal(headingsOf(s.view)[0].props.id, 'jdxb-access-key-title')
  assert.equal(textOf(headingsOf(s.view)[0]), '访问密钥')
  assert.equal(textOf(headingsOf(s.view)[0]), zh.title)
  assert.equal(headingsOf(s.view)[1].props.id, 'jdxb-ingress-title')
  assert.equal(textOf(headingsOf(s.view)[1]), zh['ingress.title'])
  assert.equal(readStatusText(s.view), zh['read.legacy'])
  assert.equal(textOf(ui(s.view).generate), '随机生成')
  assert.equal(textOf(ui(s.view).save), '保存')
  // 留下一个中文校验错误提示，随后切到英文时应随语言一起变
  ui(s.view).input.props.onChange({ target: { value: 'short' } })
  await s.view.settle(2)
  ui(s.view).save.props.onClick()
  await s.view.settle()
  assert.equal(noticeText(s.view), zh['validation.too-short'])
  assert.match(textOf(s.view.tree), CJK)

  locale.setActive('en')
  await s.view.settle()
  assert.equal(headingsOf(s.view).length, 2, 'access-key heading stays first; entry heading is appended after switching')
  assert.equal(headingsOf(s.view)[0].props.id, 'jdxb-access-key-title')
  assert.equal(textOf(headingsOf(s.view)[0]), 'Access key')
  assert.equal(textOf(headingsOf(s.view)[0]), en.title)
  assert.equal(headingsOf(s.view)[1].props.id, 'jdxb-ingress-title')
  assert.equal(textOf(headingsOf(s.view)[1]), en['ingress.title'])
  assert.equal(readStatusText(s.view), en['read.legacy'])
  assert.equal(textOf(ui(s.view).reveal), en['action.show'])
  assert.equal(ui(s.view).reveal.props['aria-label'], en['aria.hideKey'].replace('Hide', 'Show'))
  assert.equal(ui(s.view).input.props.placeholder, en['field.placeholder'])
  assert.equal(ui(s.view).input.props['aria-label'], en['field.label'])
  assert.equal(textOf(ui(s.view).generate), en['action.generate'])
  assert.equal(textOf(ui(s.view).save), en['action.save'])
  assert.equal(ui(s.view).notice.props['data-jdxb-key-notice'], 'error')
  assert.equal(noticeText(s.view), en['validation.too-short'])
  assert.doesNotMatch(textOf(s.view.tree), CJK, 'after switching to en no Chinese copy remains: ' + textOf(s.view.tree))

  // 宿主可选的其他语言没有本插件字典：按 LocaleRuntime 回落链使用英文
  locale.setActive('fr')
  await s.view.settle()
  assert.equal(textOf(headingsOf(s.view)[0]), en.title)
  assert.equal(readStatusText(s.view), en['read.legacy'])
  assert.equal(textOf(ui(s.view).generate), en['action.generate'])
  assert.equal(noticeText(s.view), en['validation.too-short'])
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 切回中文
  locale.setActive('zh')
  await s.view.settle()
  assert.equal(textOf(headingsOf(s.view)[0]), zh.title)
  assert.equal(readStatusText(s.view), zh['read.legacy'])
  assert.equal(textOf(ui(s.view).save), '保存')
  assert.equal(noticeText(s.view), zh['validation.too-short'])

  s.view.unmount()
  assert.equal(locale.listenerCount, 0, 'locale subscription is removed on unmount')
  assert.equal(s.fc.unsubscribed, 1)

  // 没有 locale 服务（旧宿主/极简嵌入）时不抛错，安全回落英文，不渲染内部键
  const fallback = mountSettings({ locale: null, fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } })) })
  await fallback.view.settle()
  assert.equal(fallback.effectDisposers.length, 0)
  assert.equal(textOf(headingsOf(fallback.view)[0]), 'Access key')
  assert.equal(readStatusText(fallback.view), 'The current access key has been filled in.')
  assert.equal(textOf(ui(fallback.view).generate), en['action.generate'])
  assert.equal(textOf(ui(fallback.view).save), en['action.save'])
  assert.equal(ui(fallback.view).input.props.placeholder, en['field.placeholder'])
  assert.doesNotMatch(textOf(fallback.view.tree), CJK)
  for (const rawKey of ['read.ready', 'action.save', 'title']) assert.ok(!textOf(fallback.view.tree).includes(rawKey))
})

// ---------------------------------------------------------------------------
// 本地化元数据与精简详情文档
// ---------------------------------------------------------------------------

function readLocale(name) {
  return JSON.parse(readFileSync(join(root, 'locale', name), 'utf8'))
}

test('locale/zh.json、locale/en.json 提供精简的 meta.title/description/detail，detail 指向包内 Markdown', () => {
  const zh = readLocale('zh.json')
  const en = readLocale('en.json')
  for (const [language, doc, detail] of [['zh', zh, 'docs/DETAIL.zh.md'], ['en', en, 'docs/DETAIL.en.md']]) {
    assert.ok(doc.meta && typeof doc.meta === 'object', language + ' meta')
    for (const field of ['title', 'description', 'detail']) {
      assert.equal(typeof doc.meta[field], 'string', language + ' meta.' + field)
      assert.ok(doc.meta[field].trim().length > 0, language + ' meta.' + field + ' non-empty')
      assert.equal(doc.meta[field], doc.meta[field].trim(), language + ' meta.' + field + ' trimmed')
    }
    assert.ok(doc.meta.title.length <= 40)
    assert.ok(doc.meta.description.length <= 120, 'meta.description is one short sentence')
    assert.equal(doc.meta.detail, detail)
    assert.ok(!doc.meta.detail.startsWith('/') && !doc.meta.detail.includes('..') && !doc.meta.detail.includes('\\\\'))
    assert.ok(existsSync(join(root, ...detail.split('/'))), detail + ' exists')
    assert.ok(doc.meta.description.endsWith(language === 'zh' ? '。' : '.'))
    assert.ok(!/[0-9a-f]{32,}/i.test(JSON.stringify(doc)), 'locale files must not embed key-like samples')
  }
  assert.match(zh.meta.title, /JDXB/)
  assert.match(en.meta.title, /JDXB/)
  assert.notEqual(zh.meta.description, en.meta.description)
  assert.notEqual(zh.meta.title, en.meta.title)
})

test('docs/DETAIL.zh.md 与 DETAIL.en.md 只保留简短步骤、不带 Markdown 标题（本地化标题只由组件渲染一次）', () => {
  const zh = readFileSync(join(root, 'docs', 'DETAIL.zh.md'), 'utf8')
  const en = readFileSync(join(root, 'docs', 'DETAIL.en.md'), 'utf8')
  for (const [language, doc] of [['zh', zh], ['en', en]]) {
    assert.ok(doc.trim().length > 80, language + ' detail has content')
    assert.ok(doc.trim().length <= 1200, language + ' detail stays concise, got ' + doc.trim().length)
    assert.ok(!doc.includes('!['), language + ' detail has no images')
    assert.ok(!/<img\b/i.test(doc), language + ' detail has no html images')
    assert.ok(!/^#{1,6}\s/m.test(doc), language + ' detail has no Markdown heading; only the component renders the localized title')
    assert.ok(!/^[^\n]+\n[=-]{3,}\s*$/m.test(doc), language + ' detail has no setext heading')
    assert.ok(!/[0-9a-f]{32,}/i.test(doc), language + ' detail must not contain key-like samples')
    assert.ok(!doc.includes('$env:') && !doc.includes('cordis.patch.yml'), language + ' detail omits configuration dumps')
  }
  // 中文步骤
  assert.match(zh, /随机生成/)
  assert.match(zh, /保存/)
  assert.match(zh, /立即生效/)
  assert.match(zh, /节点小宝/)
  assert.match(zh, /组网/)
  assert.match(zh, /映射/)
  assert.match(zh, /登录页/)
  assert.match(zh, /输入访问密钥/)
  assert.match(zh, /自动生成/)
  assert.ok(zh.indexOf('随机生成') < zh.indexOf('节点小宝'))
  assert.ok(zh.indexOf('节点小宝') < zh.indexOf('登录页'))
  // English steps
  assert.match(en, /Generate randomly/i)
  assert.match(en, /Save/)
  assert.match(en, /take[s]? effect/i)
  assert.match(en, /Xiaobao|node-baby/i)
  assert.match(en, /mesh/i)
  assert.match(en, /mapping/i)
  assert.match(en, /sign-in page/i)
  assert.match(en, /enter the access key/i)
  assert.match(en, /automatically/i)
  assert.ok(en.indexOf('Generate randomly') < en.indexOf('mesh'))
  assert.ok(en.indexOf('mesh') < en.indexOf('sign-in page'))
})

test('入口状态展示：starting/EADDRINUSE/unavailable(public_url null)/listening 字段无效均清晰提示且不伪造可复制地址；目标端口只取 configured 合法整数', async () => {
  {
    const status = makeIngressStatus({
      state: 'starting',
      listener: null,
      public_url: 'https://entry.example.test:24600',
      last_error: null,
      ingress_settings: makeIngressSettings({ configured: { ingressPort: 24600, publicUrl: 'https://entry.example.test:24600' } }),
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'starting')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.startingPort'].replace('{port}', '24600'))
    assert.match(ingressStatusText(s.view), /正在准备中/)
    assert.match(ingressStatusText(s.view), /24600/)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.actualPort, undefined)
    assert.equal(textOf(u.targetPort), '24600')
    assert.equal(u.copy.props.disabled, true)
    assert.equal(u.portInput.props.disabled, false, 'valid public_url + editable status allows preparing the next port')
    assert.equal(u.savePort.props.disabled, true)
    assert.equal(u.disabledReason, undefined)
    assert.ok(!textOf(s.view.tree).includes('/__jdxb/login'))
    ui(s.view).copy.props.onClick()
    await s.view.settle(2)
    assert.equal(s.clipboardWrites.length, 0)
  }
  {
    const status = makeIngressStatus({
      state: 'starting',
      listener: null,
      public_url: null,
      last_error: null,
      ingress_settings: makeIngressSettings({ configured: { ingressPort: 0, publicUrl: null } }),
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'starting')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.starting'], 'configured ingressPort 0 is temporary/unset, never shown as actual/target')
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.actualPort, undefined)
    assert.equal(u.targetPort, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
    assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.noUrl')
    assert.equal(textOf(u.disabledReason), zh['ingress.readonly.noUrl'])
  }
  {
    const status = makeIngressStatus({
      state: 'unavailable',
      listener: null,
      public_url: null,
      last_error: { code: 'JDXB_INGRESS_SETTINGS_INVALID', message: 'bad config secret ' + OLD_KEY },
      ingress_settings: makeIngressSettings({ editable: true, configured: { ingressPort: 24601, publicUrl: 'https://old.example.test:24601' } }),
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'unavailable')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.errorInvalid'])
    assert.match(ingressStatusText(s.view), /配置无效或不同步/)
    assert.match(ingressStatusText(s.view), /当前入口不可用/)
    assert.equal(u.loginUrl, undefined, 'null public_url never falls back to desktop origin')
    assert.equal(u.actualPort, undefined)
    assert.equal(textOf(u.targetPort), '24601', 'target comes from configured.ingressPort only when 1..65535 integer')
    assert.equal(u.copy.props.disabled, true)
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
    assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.noUrl')
    assert.equal(textOf(u.disabledReason), zh['ingress.readonly.noUrl'])
    const visible = textOf(s.view.tree)
    assert.ok(!visible.includes('__jdxb/login'))
    assert.ok(!visible.includes('old.example.test'))
    assert.ok(!visible.includes('127.0.0.1'))
    assert.ok(!visible.includes('secret'))
    assert.ok(!visible.includes(OLD_KEY))
    ui(s.view).savePort.props.onClick()
    await s.view.settle(3)
    assert.equal(s.fc.mutateCalls.length, 0)
  }
  {
    const origin = 'https://entry.example.test:24602'
    const status = makeIngressStatus({
      state: 'error',
      listener: null,
      public_url: origin,
      last_error: { code: 'EADDRINUSE', message: 'secret ' + OLD_KEY },
      ingress_settings: makeIngressSettings({ configured: { ingressPort: 24602, publicUrl: origin } }),
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'error')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.errorInUse'].replace('{port}', '24602'))
    assert.match(ingressStatusText(s.view), /已被占用/)
    assert.match(ingressStatusText(s.view), /24602/)
    assert.match(ingressStatusText(s.view), /未监听/)
    assert.equal(u.loginUrl, undefined, 'target public_url of an error status is not an active address')
    assert.equal(u.actualPort, undefined)
    assert.equal(textOf(u.targetPort), '24602')
    assert.equal(u.copy.props.disabled, true)
    assert.ok(!textOf(s.view.tree).includes('__jdxb/login'))
    assert.ok(!textOf(s.view.tree).includes('secret'))
    assert.equal(u.portInput.props.disabled, false, 'editable error status can be retried with another/same port')
    assert.equal(u.savePort.props.disabled, true)
    assert.equal(u.disabledReason, undefined)
  }
  for (const bad of [
    { listener: { host: '127.0.0.1', port: 0, url: 'http://127.0.0.1:0' }, public_url: 'https://entry.example.test:24604' },
    { listener: { host: '127.0.0.1', port: 24604, url: 'http://127.0.0.1:24604' }, public_url: 'https://entry.example.test:24604/path' },
    { listener: null, public_url: null },
  ]) {
    const status = makeIngressStatus({
      listener: bad.listener,
      public_url: bad.public_url,
      ingress_settings: makeIngressSettings({ configured: { ingressPort: 24604, publicUrl: 'https://entry.example.test:24604' } }),
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'invalid')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.listeningInvalid'])
    assert.match(ingressStatusText(s.view), /状态显示正在监听/)
    assert.match(ingressStatusText(s.view), /无法提供可复制的登录地址/)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.actualPort, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.equal(textOf(u.targetPort), '24604')
    assert.ok(!textOf(s.view.tree).includes('__jdxb/login'))
  }
})

test('旧版/缺失 ingress_settings、401/403、404、5xx、网络失败、无效 JSON 响应：按本机只读/旧版/暂不可用处理，不伪造可编辑或泄漏入口', async () => {
  // 200 但缺少 ingress_settings：仍展示真实 listening 与复制，但禁用编辑并提示版本不支持。
  {
    const origin = 'https://gateway.example.test:23456'
    const legacyStatus = makeIngressStatus({
      listener: { host: '127.0.0.1', port: 23456, url: 'http://127.0.0.1:23456' },
      public_url: origin,
      ingress_settings: undefined,
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(legacyStatus)) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    let u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'listening')
    assert.equal(textOf(u.loginUrl), origin + '/__jdxb/login')
    assert.equal(textOf(u.actualPort), '23456')
    assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.unsupported')
    assert.equal(textOf(u.disabledReason), zh['ingress.readonly.unsupported'])
    assert.match(textOf(u.disabledReason), /不支持在详情页修改入口端口/)
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
    assert.equal(u.copy.props.disabled, false)
    ui(s.view).copy.props.onClick()
    await s.view.settle()
    assert.deepEqual([...s.clipboardWrites], [origin + '/__jdxb/login'])
    assert.equal(s.fc.mutateCalls.length, 0)
  }
  // 404：当前版本不支持。
  {
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND' } })) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(s.statusFetchCalls.length, 1)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'unsupported')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.unsupported'])
    assert.match(ingressStatusText(s.view), /不支持在详情页管理入口/)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.actualPort, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
    ui(s.view).savePort.props.onClick()
    await s.view.settle(3)
    assert.equal(s.fc.mutateCalls.length, 0)
  }
  // 401/403：本机主人校验拒绝，不把响应体里的假入口/密钥当状态。
  for (const code of [401, 403]) {
    const fakeStatus = makeIngressStatus({
      public_url: 'https://leak.example.test:29999',
      listener: { host: '0.0.0.0', port: 29999, url: 'http://127.0.0.1:29999' },
      ingress_settings: makeIngressSettings({ configured: { ingressPort: 29999, publicUrl: 'https://leak.example.test:29999' } }),
    })
    const s = mountSettings({
      fetch: () => Promise.resolve(jsonResponse(code, { ok: true, data: { key: OLD_KEY, source: 'managed' } })),
      statusFetch: () => Promise.resolve(jsonResponse(code, { ok: true, data: fakeStatus })),
    })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    assert.equal(s.statusFetchCalls.length, 1)
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'local-only', 'status ' + code)
    assert.equal(ingressStatusText(s.view), zh['ingress.status.localOnly'])
    assert.match(ingressStatusText(s.view), /仅本机桌面可管理|仅可在运行 DSH 的本机桌面查看和管理/)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.actualPort, undefined)
    assert.equal(u.targetPort, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
    assert.equal(u.ingressNotice, undefined)
    const visible = textOf(s.view.tree)
    for (const leaked of ['leak.example.test', '29999', '__jdxb/login', OLD_KEY]) assert.ok(!visible.includes(leaked), 'status ' + code + ' leaked ' + leaked)
    ui(s.view).savePort.props.onClick()
    ui(s.view).copy.props.onClick()
    await s.view.settle(3)
    assert.equal(s.fc.mutateCalls.length, 0)
    assert.equal(s.clipboardWrites.length, 0)
  }
  // 网络失败（status reject）：暂不可用提示，无密钥/异常原文泄漏。
  {
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.reject(new Error('offline for ' + OLD_KEY)) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(s.statusFetchCalls.length, 1)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'network')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.network'])
    assert.match(ingressStatusText(s.view), /暂时无法连接本机服务/)
    assert.match(ingressStatusText(s.view), /读不到入口状态/)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.actualPort, undefined)
    assert.equal(u.targetPort, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
    assert.ok(!textOf(s.view.tree).includes(OLD_KEY))
    assert.ok(!textOf(s.view.tree).includes('offline for'))
    assert.equal(textOf(u.loginUrl || { children: [] }), '')
  }
  // 500/503：主机暂不可用。
  for (const code of [500, 503]) {
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(jsonResponse(code, { ok: false, error: { code: 'INTERNAL' } })) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'unavailable', 'HTTP ' + code)
    assert.equal(ingressStatusText(s.view), zh['ingress.status.unavailable'])
    assert.match(ingressStatusText(s.view), /入口状态暂时不可用/)
    assert.match(ingressStatusText(s.view), /已禁用编辑/)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
  }
  // 200 但 ok:false / 无效 state：无效响应，不采用其中的 public_url。
  for (const response of [
    jsonResponse(200, { ok: false, data: makeIngressStatus({ public_url: 'https://fake.example.test:28888' }) }),
    jsonResponse(200, { ok: true, data: { state: 'bogus', public_url: 'https://fake.example.test:28888', listener: { host: '127.0.0.1', port: 28888, url: 'http://127.0.0.1:28888' }, secret: OLD_KEY } }),
  ]) {
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(response) })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'invalid')
    assert.equal(ingressStatusText(s.view), zh['ingress.status.invalid'])
    assert.match(ingressStatusText(s.view), /响应无效/)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.actualPort, undefined)
    assert.equal(u.targetPort, undefined)
    assert.equal(u.copy.props.disabled, true)
    const visible = textOf(s.view.tree)
    assert.ok(!visible.includes('fake.example.test'))
    assert.ok(!visible.includes('28888'))
    assert.ok(!visible.includes(OLD_KEY))
  }
  // JSON 解析失败：按网络不可用提示。
  {
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve({ status: 200, json() { return Promise.reject(new Error('broken json ' + OLD_KEY)) } }) })
    await s.view.settle()
    const u = ui(s.view)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'network')
    assert.equal(ingressStatusText(s.view), messagesOf(s, 'zh')['ingress.status.network'])
    assert.ok(!textOf(s.view.tree).includes('broken json'))
  }
})

test('入口设置实现边界：不写死端口/组网 IP、不读桌面 origin、不用存储/整段写入；只有访问密钥与入口两处 mutate、两处只读 GET 与唯一无请求体的同源 retry POST', () => {
  assert.ok(!source.includes('18443'), 'client.js must not hardcode 18443')
  assert.ok(!source.includes('100.64.1.2'), 'client.js must not hardcode mesh IP')
  assert.ok(!source.includes('59613'), 'client.js must not hardcode desktop port')
  assert.ok(!/location\.(origin|host|hostname|port)\b/.test(source), 'client.js must not derive entry from desktop location')
  assert.ok(!/getOrigin\s*\(/.test(source), 'client.js must not call host getOrigin')
  assert.ok(!source.includes('form.set(') && !source.includes('form.unset(') && !source.includes('settings.update'))
  assert.equal((source.match(/form\.mutate\(/g) || []).length, 2, 'exactly two mutate call sites: access key and ingress pair')
  assert.equal((source.match(/method: 'GET'/g) || []).length, 2, 'both status/key reads are GET only')
  const writeMethods = [...source.matchAll(/method:\s*['"](POST|PUT|PATCH|DELETE)['"]/g)].map((match) => match[1])
  assert.deepEqual(writeMethods, ['POST'], 'only the ingress retry trigger may use a write-shaped request')
  const retryStart = source.indexOf('function retryIngressBinding')
  const retryEnd = source.indexOf('\n    function ', retryStart + 10)
  assert.ok(retryStart > 0 && retryEnd > retryStart)
  const retrySource = source.slice(retryStart, retryEnd)
  assert.equal((retrySource.match(/method:\s*['"]POST['"]/g) || []).length, 1)
  assert.ok(retrySource.includes('INGRESS_RETRY_PATH'))
  assert.ok(!/\bbody\s*:/.test(retrySource), 'retry request has no body')
  assert.ok(retrySource.includes("credentials: 'same-origin'"))
  assert.ok(retrySource.includes("cache: 'no-store'"))
  assert.ok(retrySource.includes("headers: { accept: 'application/json' }"))
  assert.doesNotMatch(retrySource, /authorization|managedAccessSecret|accessSecret/i)
  assert.ok(source.includes("'/__jdxb/login'"))
  assert.ok(source.includes("'/jdxb-remote/api/status'"))
  assert.ok(source.includes("path: ['jdxb', 'ingressPort']"))
  assert.ok(source.includes("path: ['jdxb', 'publicUrl']"))
  assert.ok(source.includes('clipboard.writeText(target.loginUrl)'), 'clipboard writes only the derived full login URL')
  assert.ok(!source.includes('statusFetch'))
  assert.ok(!source.includes('retryFetch'))
  assert.ok(!source.includes('setInterval('), 'polling uses one-shot timers, never overlapping intervals')
})

// ---------------------------------------------------------------------------
// 远程访问入口：只读/禁用原因、输入边界与表单门控
// ---------------------------------------------------------------------------

test('无效端口输入：保存按钮禁用，绕过点击也不 mutate；字段级本地化错误保留输入，修正后恢复可保存', async () => {
  const fc = createForm({ revision: 90 })
  const s = mountSettings({ fetch: KEY_OK, formController: fc })
  await s.view.settle()
  const zh = messagesOf(s, 'zh')
  const cases = [
    ['', 'empty'], ['0', 'range'], ['65536', 'range'], ['999999', 'range'],
    ['018443', 'format'], ['01', 'format'], ['-1', 'format'], ['+80', 'format'], ['12.5', 'format'], ['1e4', 'format'],
    ['abc', 'format'], [' 80', 'format'], ['80 ', 'format'], ['80\n', 'format'], ['１２３', 'format'],
  ]
  for (const [raw, code] of cases) {
    ui(s.view).portInput.props.onChange({ target: { value: raw } })
    await s.view.settle(2)
    let u = ui(s.view)
    assert.equal(u.portInput.props.value, raw, 'raw input retained: ' + JSON.stringify(raw))
    assert.equal(u.savePort.props.disabled, true, 'invalid input disables save: ' + JSON.stringify(raw))
    assert.equal(fc.mutateCalls.length, 0)
    u.savePort.props.onClick()
    await s.view.settle(3)
    u = ui(s.view)
    assert.equal(fc.mutateCalls.length, 0, 'even bypassing disabled must not mutate: ' + JSON.stringify(raw))
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'error', JSON.stringify(raw))
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'validation', JSON.stringify(raw))
    assert.equal(u.ingressNotice.props.id, 'jdxb-ingress-port-error', JSON.stringify(raw))
    assert.equal(u.ingressNotice.props.role, 'alert', JSON.stringify(raw))
    assert.equal(ingressNoticeText(s.view), zh['ingress.validation.' + code], JSON.stringify(raw))
    assert.equal(u.portInput.props['aria-invalid'], 'true', JSON.stringify(raw))
    assert.equal(u.portInput.props['aria-describedby'], 'jdxb-ingress-port-hint jdxb-ingress-port-error', JSON.stringify(raw))
    assert.equal(u.portInput.props.disabled, false, 'input remains editable for correction')
    assert.equal(u.portInput.props.value, raw, 'invalid value is kept for editing')
    assert.equal(s.statusFetchCalls.length, 1, 'validation never fetches status')
    assert.ok(!ingressNoticeText(s.view).includes(OLD_KEY))
    assert.equal(textOf(u.loginUrl), 'https://dsh.example.test:19443/__jdxb/login', 'actual entry display unchanged')
  }
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  const u = ui(s.view)
  assert.equal(u.portInput.props.value, '19555')
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(u.portInput.props['aria-invalid'], 'false')
  assert.equal(u.portInput.props['aria-describedby'], 'jdxb-ingress-port-hint')
  assert.equal(u.ingressNotice, undefined, 'editing clears previous validation error')
  assert.equal(fc.mutateCalls.length, 0)
})

test('远程入口页面：不请求 status 或密钥，不展示伪造/缓存入口；仅本地化本机管理提示，复制/输入/保存全部禁用', async () => {
  const status = makeIngressStatus()
  let keyCalls = 0
  const s = mountSettings({
    fetch: (url, options) => { keyCalls++; return KEY_OK() },
    statusFetch: () => Promise.resolve(ingressStatusResponse(status)),
    location: { hostname: 'mesh-phone.jdxb.example', protocol: 'https:' },
  })
  await s.view.settle()
  assert.equal(keyCalls, 0, 'remote page never requests access-key')
  assert.equal(s.statusFetchCalls.length, 0, 'remote page never requests status')
  assert.equal(s.retryFetchCalls.length, 0, 'remote page never calls retry POST')
  let u = ui(s.view)
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'local-only')
  assert.equal(ingressStatusText(s.view), messagesOf(s, 'zh')['ingress.status.localOnly'])
  assert.match(ingressStatusText(s.view), /仅可在运行 DSH 的本机桌面查看和管理/)
  assert.match(ingressStatusText(s.view), /不会读取或显示入口地址/)
  assert.equal(u.loginUrl, undefined)
  assert.equal(u.actualPort, undefined)
  assert.equal(u.targetPort, undefined)
  assert.equal(u.copy.props.disabled, true)
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.portInput.props.value, '')
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.ingressNotice, undefined)
  const visible = textOf(s.view.tree)
  for (const leaked of ['dsh.example.test', '19443', '__jdxb/login', '127.0.0.1', OLD_KEY]) {
    assert.ok(!visible.includes(leaked), 'remote page leaked: ' + leaked)
  }
  ui(s.view).copy.props.onClick()
  ui(s.view).savePort.props.onClick()
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(3)
  assert.equal(s.clipboardWrites.length, 0)
  assert.equal(s.fc.mutateCalls.length, 0)
  assert.equal(s.statusFetchCalls.length, 0)
  assert.equal(s.retryFetchCalls.length, 0, 'remote page retry counter stays zero even after bypass clicks')
  assert.equal(keyCalls, 0)
})

test('环境变量覆盖只读：禁用编辑并明确提示启动环境已覆盖/页面修改不生效/已禁用编辑；实际 listener/public_url 与复制仍可用，独立于表单 writable', async () => {
  const actualOrigin = 'https://env-entry.example.test:26444'
  const actualListener = { host: '0.0.0.0', port: 26444, url: 'http://127.0.0.1:26444' }
  const cases = [
    { name: 'port', settings: { reasons: ['ENV_JDXB_INGRESS_PORT'], envOverrides: { ingressPort: true, publicUrl: false } }, key: 'ingress.readonly.envPort', mentions: ['JDXB_INGRESS_PORT', '启动环境已覆盖', '页面修改不生效', '已禁用编辑', '仍显示实际生效的入口'] },
    { name: 'url', settings: { reasons: ['ENV_JDXB_PUBLIC_URL'], envOverrides: { ingressPort: false, publicUrl: true } }, key: 'ingress.readonly.envUrl', mentions: ['JDXB_PUBLIC_URL', '启动环境已覆盖', '页面修改不生效', '已禁用编辑', '仍显示实际生效的入口'] },
    { name: 'both', settings: { reasons: ['ENV_JDXB_INGRESS_PORT', 'ENV_JDXB_PUBLIC_URL'], envOverrides: { ingressPort: true, publicUrl: true } }, key: 'ingress.readonly.envBoth', mentions: ['JDXB_INGRESS_PORT', 'JDXB_PUBLIC_URL', '启动环境已覆盖', '页面修改不生效', '已禁用编辑', '仍显示实际生效的入口'] },
  ]
  for (const c of cases) {
    const status = makeIngressStatus({
      listener: actualListener,
      public_url: actualOrigin,
      ingress_settings: makeIngressSettings({ editable: false, reasons: c.settings.reasons, envOverrides: c.settings.envOverrides, configured: { ingressPort: 19443, publicUrl: 'https://configured.example.test:19443' } }),
    })
    const fc = createForm({ status: 'ready', writable: false, revision: 9 })
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)), formController: fc })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    let u = ui(s.view)
    assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], c.key, c.name)
    assert.equal(textOf(u.disabledReason), zh[c.key], c.name)
    for (const mention of c.mentions) assert.ok(textOf(u.disabledReason).includes(mention), c.name + ' missing ' + mention)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'listening', c.name)
    assert.equal(textOf(u.loginUrl), actualOrigin + '/__jdxb/login', c.name)
    assert.equal(textOf(u.actualPort), '26444', c.name)
    assert.equal(u.targetPort, undefined, c.name)
    assert.equal(u.portInput.props.disabled, true, c.name)
    assert.equal(u.savePort.props.disabled, true, c.name)
    assert.equal(u.portInput.props.value, '', c.name)
    assert.equal(u.copy.props.disabled, false, c.name + ': copy does not depend on editable/form writable')
    const visible = textOf(s.view.tree)
    assert.ok(!visible.includes('configured.example.test'), c.name + ': configured.publicUrl is not rendered as active')
    assert.ok(!visible.includes('19443'), c.name + ': configured port is not rendered as actual/target while listening')
    // 绕过 disabled 直接调用处理器也不能写入。
    u.portInput.props.onChange({ target: { value: '26445' } })
    await s.view.settle(2)
    u = ui(s.view)
    assert.equal(u.savePort.props.disabled, true, c.name)
    u.savePort.props.onClick()
    await s.view.settle(3)
    assert.equal(fc.mutateCalls.length, 0, c.name + ': env read-only must block mutate')
    assert.equal(s.retryFetchCalls.length, 0, c.name + ': environment override read-only never calls retry POST')
    // 复制仍得到实际生效的环境入口地址。
    u.copy.props.onClick()
    await s.view.settle()
    assert.deepEqual([...s.clipboardWrites], [actualOrigin + '/__jdxb/login'], c.name)
    assert.equal(copyNoticeText(s.view), '已复制完整登录地址。', c.name)
    assert.equal(s.statusFetchCalls.length, 1, c.name)
    assert.equal(fc.mutateCalls.length, 0, c.name)
  }
  // 插件停止的只读原因也本地化并可区分。
  const stoppedStatus = makeIngressStatus({ ingress_settings: makeIngressSettings({ editable: false, reasons: ['PLUGIN_STOPPED'], envOverrides: { ingressPort: false, publicUrl: false } }) })
  const stopped = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(stoppedStatus)) })
  await stopped.view.settle()
  const zh = messagesOf(stopped, 'zh')
  const u = ui(stopped.view)
  assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.stopped')
  assert.equal(textOf(u.disabledReason), zh['ingress.readonly.stopped'])
  assert.match(textOf(u.disabledReason), /插件当前已停止/)
  assert.match(textOf(u.disabledReason), /已禁用编辑/)
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.copy.props.disabled, false)
  assert.equal(textOf(u.loginUrl), 'https://dsh.example.test:19443/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19443')
})

test('启用门控：status 可编辑但表单 loading/缺数值 revision/只读/unavailable 时禁用端口输入与保存并显示本地化原因；复制不依赖表单，就绪后启用', async () => {
  const status = makeIngressStatus({
    listener: { host: '127.0.0.1', port: 24444, url: 'http://127.0.0.1:24444' },
    public_url: 'https://entry.example.test:24444',
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 24444, publicUrl: 'https://entry.example.test:24444' } }),
  })
  const fc = createForm({ status: 'loading', writable: false, revision: undefined })
  const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)), formController: fc })
  await s.view.settle()
  const zh = messagesOf(s, 'zh')
  let u = ui(s.view)
  assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.formLoading')
  assert.equal(textOf(u.disabledReason), zh['ingress.readonly.formLoading'])
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.copy.props.disabled, false)
  assert.equal(textOf(u.loginUrl), 'https://entry.example.test:24444/__jdxb/login')
  assert.equal(textOf(u.actualPort), '24444')
  u.copy.props.onClick()
  await s.view.settle()
  assert.deepEqual([...s.clipboardWrites], ['https://entry.example.test:24444/__jdxb/login'])
  u.savePort.props.onClick()
  await s.view.settle(3)
  assert.equal(fc.mutateCalls.length, 0)

  fc.update({ status: 'ready', writable: true, revision: undefined })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.formNotReady')
  assert.equal(textOf(u.disabledReason), zh['ingress.readonly.formNotReady'])
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.copy.props.disabled, false)

  fc.update({ revision: 7 })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.disabledReason, undefined, 'ready + writable + numeric revision enables the port input')
  assert.equal(u.portInput.props.disabled, false)
  assert.equal(u.savePort.props.disabled, true, 'empty input still cannot be saved')
  u.portInput.props.onChange({ target: { value: '24555' } })
  await s.view.settle(2)
  u = ui(s.view)
  assert.equal(u.portInput.props.value, '24555')
  assert.equal(u.savePort.props.disabled, false)

  fc.update({ writable: false })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.formReadOnly')
  assert.equal(textOf(u.disabledReason), zh['ingress.readonly.formReadOnly'])
  assert.match(textOf(u.disabledReason), /只读/)
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.copy.props.disabled, false, 'copy still works when form is not writable')
  ui(s.view).copy.props.onClick()
  await s.view.settle()
  assert.equal(s.clipboardWrites.length, 2)
  assert.equal(copyNoticeText(s.view), '已复制完整登录地址。')

  fc.update({ status: 'unavailable', writable: true })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.formUnavailable')
  assert.equal(textOf(u.disabledReason), zh['ingress.readonly.formUnavailable'])
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.copy.props.disabled, false)
  u.savePort.props.onClick()
  await s.view.settle(3)
  assert.equal(fc.mutateCalls.length, 0)

  fc.update({ status: 'ready', writable: true })
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.disabledReason, undefined)
  assert.equal(u.portInput.props.disabled, false)
  assert.equal(u.portInput.props.value, '24555', 'previous valid input retained while disabled')
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(u.copy.props.disabled, false)
})

test('轮询其他终态：配置无效/不可用立即失败并禁用保存；其他 error/unavailable 显示安全 code，不泄漏 message/密钥，定时器清理', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const scenarios = [
    {
      name: 'unavailable-invalid',
      status: { state: 'unavailable', listener: null, public_url: null, last_error: { code: 'JDXB_INGRESS_SETTINGS_INVALID', message: 'bad config secret ' + OLD_KEY }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: null } }) },
      noticeKey: 'ingress.notice.invalidConfig',
      code: null,
      summaryKind: 'unavailable',
      summaryKey: 'ingress.status.errorInvalid',
      editable: false,
      readonlyKey: 'ingress.readonly.noUrl',
    },
    {
      name: 'error-other',
      status: { state: 'error', listener: null, public_url: ENTRY_TARGET, last_error: { code: 'EACCES', message: 'secret bind failure ' + OLD_KEY }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) },
      noticeKey: 'ingress.notice.unconfirmedCode',
      code: 'EACCES',
      summaryKind: 'error',
      summaryKey: 'ingress.status.errorOther',
      editable: true,
      readonlyKey: null,
    },
    {
      name: 'unavailable-other',
      status: { state: 'unavailable', listener: null, public_url: ENTRY_TARGET, last_error: { code: 'JDXB_INGRESS_KEY_UNAVAILABLE', message: 'secret unavailable ' + OLD_KEY }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) },
      noticeKey: 'ingress.notice.unconfirmedCode',
      code: 'JDXB_INGRESS_KEY_UNAVAILABLE',
      summaryKind: 'unavailable',
      summaryKey: 'ingress.status.errorUnavailable',
      editable: true,
      readonlyKey: null,
    },
    {
      name: 'error-without-code',
      status: { state: 'error', listener: null, public_url: ENTRY_TARGET, last_error: null, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) },
      noticeKey: 'ingress.notice.unconfirmedCode',
      code: null,
      summaryKind: 'error',
      summaryKey: 'ingress.status.errorOther',
      editable: true,
      readonlyKey: null,
    },
  ]
  for (const sc of scenarios) {
    const finalStatus = makeIngressStatus(sc.status)
    const responses = [oldStatus, finalStatus]
    let statusCalls = 0
    const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
    const fc = createForm({ revision: 40 })
    fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
    const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(statusCalls, 1, sc.name)
    assert.equal(fc.mutateCalls.length, 1, sc.name)
    const tick = s.client.runEarliestTimer()
    assert.equal(tick.delay, 250, sc.name)
    await s.view.settle()
    assert.equal(statusCalls, 2, sc.name)
    assert.equal(s.client.timers.size, 0, sc.name + ': terminal outcome clears interval + deadline')
    assert.equal(fc.mutateCalls.length, 1, sc.name)
    let u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'error', sc.name)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], sc.code === null && sc.noticeKey === 'ingress.notice.unconfirmedCode' ? 'not-effective' : sc.noticeKey === 'ingress.notice.invalidConfig' ? 'invalid-config' : 'not-effective', sc.name)
    const expectedNotice = zh[sc.noticeKey].split('{code}').join(sc.code || zh['ingress.errorCodeUnknown'])
    assert.equal(ingressNoticeText(s.view), expectedNotice, sc.name)
    assert.doesNotMatch(ingressNoticeText(s.view), /保存成功|已生效|已保存|已成功|端口已保存/, sc.name)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], sc.summaryKind, sc.name)
    const expectedSummary = zh[sc.summaryKey].split('{code}').join(sc.code || zh['ingress.errorCodeUnknown'])
    assert.equal(ingressStatusText(s.view), expectedSummary, sc.name)
    assert.equal(u.loginUrl, undefined, sc.name + ': no active login URL')
    assert.equal(u.actualPort, undefined, sc.name)
    assert.equal(u.copy.props.disabled, true, sc.name)
    assert.equal(textOf(u.targetPort), '19555', sc.name)
    assert.ok(!textOf(s.view.tree).includes('/__jdxb/login'), sc.name)
    assert.ok(!textOf(s.view.tree).includes('secret bind failure'), sc.name + ': raw last_error.message never rendered')
    assert.ok(!textOf(s.view.tree).includes(OLD_KEY), sc.name)
    if (sc.editable) {
      assert.equal(u.disabledReason, undefined, sc.name)
      assert.equal(u.portInput.props.disabled, false, sc.name)
      assert.equal(u.portInput.props.value, '19555', sc.name)
      assert.equal(u.savePort.props.disabled, false, sc.name)
    } else {
      assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], sc.readonlyKey, sc.name)
      assert.equal(textOf(u.disabledReason), zh[sc.readonlyKey], sc.name)
      assert.equal(u.portInput.props.disabled, true, sc.name)
      assert.equal(u.savePort.props.disabled, true, sc.name)
    }
  }
})

test('保存后 8s 预算内始终未确认目标 listening：明确超时、不报成功、清理计时器，随后重读到的旧 listening 只作为当前实际状态', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const starting = makeIngressStatus({
    state: 'starting',
    listener: null,
    public_url: ENTRY_TARGET,
    last_error: null,
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }),
  })
  let statusCalls = 0
  const statusFetch = () => {
    statusCalls++
    const data = statusCalls === 1 || statusCalls === 33 ? oldStatus : starting
    return Promise.resolve(ingressStatusResponse(data))
  }
  const fc = createForm({ revision: 50 })
  fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  assert.equal(statusCalls, 1)
  assert.equal(fc.mutateCalls.length, 1)
  assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000])
  // 预算 8000ms / 间隔 250ms = 32 个轮询窗口：前 31 次间隔轮询看到的都是 starting，不构成成功。
  // 假计时器不推进真实时钟，因此显式驱动 31 次 250ms 间隔，再触发 8000ms 截止计时器。
  let ticks = 0
  for (let i = 0; i < 31; i++) {
    const t = s.client.runEarliestTimer()
    assert.ok(t, 'interval timer ' + i)
    ticks++
    assert.equal(t.delay, 250, 'tick ' + ticks)
    await s.view.settle()
    assert.equal(statusCalls, 2 + i, 'poll ' + ticks)
    assert.equal(ui(s.view).ingressNotice.props['data-jdxb-ingress-notice'], 'pending', 'tick ' + ticks)
    assert.equal(ui(s.view).ingressNotice.props['data-jdxb-ingress-outcome'], 'switching', 'tick ' + ticks)
    assert.equal(ui(s.view).loginUrl, undefined, 'tick ' + ticks)
    assert.equal(ui(s.view).copy.props.disabled, true, 'tick ' + ticks)
  }
  assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000], 'deadline and next interval still pending before budget ends')
  const deadlineTick = s.client.runTimerWithDelay(8000)
  assert.ok(deadlineTick, 'deadline timer must exist')
  assert.equal(deadlineTick.delay, 8000, 'deadline fires at the 8000ms budget boundary')
  ticks++
  await s.view.settle()
  assert.equal(ticks, 32, '31 polls at 250ms intervals then the 8000ms deadline')
  assert.equal(statusCalls, 33, '31 polls + initial read + one post-timeout refresh')
  const u = ui(s.view)
  assert.equal(s.client.timers.size, 0, 'timeout clears both interval and deadline timers')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'timeout')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'timeout')
  assert.equal(u.ingressNotice.props.role, 'alert')
  const zh = messagesOf(s, 'zh')
  assert.equal(ingressNoticeText(s.view), zh['ingress.notice.timeout'].replace('{port}', '19555'))
  assert.match(ingressNoticeText(s.view), /切换超时/)
  assert.match(ingressNoticeText(s.view), /未确认/)
  assert.match(ingressNoticeText(s.view), /19555/)
  assert.doesNotMatch(ingressNoticeText(s.view), /保存成功|已生效|已保存|已成功|端口已保存/)
  assert.notEqual(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  // 超时后刷新到的是旧 listening（旧端口/旧 URL）：仅作为当前实际状态显示，绝不是新目标成功。
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'listening')
  assert.equal(textOf(u.loginUrl), oldOrigin + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19443')
  assert.notEqual(textOf(u.loginUrl), ENTRY_TARGET + '/__jdxb/login')
  assert.equal(u.targetPort, undefined)
  assert.equal(u.portInput.props.value, '19555', 'target input retained for retry')
  assert.equal(u.portInput.props.disabled, false)
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(fc.mutateCalls.length, 1, 'timeout never resaves or mutates again')
})

test('超时后重新保存：旧轮询迟到的成功响应被作废，不能覆盖新尝试或提前报成功；新目标确认才成功', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const statusA = makeIngressStatus({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) })
  const targetB = 'https://entry.example.test:19556'
  const statusB = makeIngressStatus({ public_url: targetB, listener: { host: '127.0.0.1', port: 19556, url: 'http://127.0.0.1:19556' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19556, publicUrl: targetB } }) })
  const lateA = deferred()
  let statusCalls = 0
  const statusFetch = () => {
    statusCalls++
    if (statusCalls === 1) return Promise.resolve(ingressStatusResponse(oldStatus))
    if (statusCalls === 2) return lateA.promise
    if (statusCalls === 3) return Promise.resolve(ingressStatusResponse(oldStatus))
    return Promise.resolve(ingressStatusResponse(statusB))
  }
  const fc = createForm({ revision: 60 })
  fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(statusCalls, 1)
  let t = s.client.runEarliestTimer()
  assert.equal(t.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 2, 'first attempt poll is now in flight and unresolved')
  assert.deepEqual(s.client.pendingDelays(), [8000], 'only the deadline remains while one request is in flight')
  t = s.client.runEarliestTimer()
  assert.equal(t.delay, 8000)
  await s.view.settle()
  assert.equal(statusCalls, 3, 'timeout refresh read issued')
  let u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'timeout')
  assert.equal(textOf(u.loginUrl), oldOrigin + '/__jdxb/login')
  // 用户改为新端口重新保存。
  ui(s.view).portInput.props.onChange({ target: { value: '19556' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 2)
  assert.deepEqual(plain(fc.mutateCalls[1].ops), [
    { op: 'set', path: ['jdxb', 'ingressPort'], value: 19556 },
    { op: 'set', path: ['jdxb', 'publicUrl'], value: targetB },
  ])
  assert.equal(fc.mutateCalls[1].expectedRevision, 61)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.match(ingressNoticeText(s.view), /19556/)
  // 旧尝试的迟到响应现在才返回“新端口 19555 listening”：必须被忽略。
  lateA.resolve(ingressStatusResponse(statusA))
  await s.view.settle()
  u = ui(s.view)
  assert.equal(statusCalls, 3, 'late response triggers no new request')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending', 'stale success must not mark new attempt as ok')
  assert.match(ingressNoticeText(s.view), /19556/)
  assert.equal(u.loginUrl, undefined)
  assert.equal(u.copy.props.disabled, true)
  assert.equal(textOf(u.targetPort), '19556')
  assert.equal(s.client.timers.size, 2)
  const tick = s.client.runEarliestTimer()
  assert.equal(tick.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 4)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  assert.equal(ingressNoticeText(s.view), '端口已保存并生效：入口正在端口 19556 上监听。')
  assert.equal(textOf(u.loginUrl), targetB + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19556')
  assert.equal(s.client.timers.size, 0)
  assert.equal(fc.mutateCalls.length, 2)
})

test('保存中与轮询中禁用重复提交：连续点击保存/输入只发生一次 mutate、一个轮询链，成功后恢复可编辑', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const newStatus = makeIngressStatus({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) })
  let statusCalls = 0
  const statusFetch = () => Promise.resolve(ingressStatusResponse(statusCalls++ === 0 ? oldStatus : newStatus))
  const pending = deferred()
  const fc = createForm({ revision: 70 })
  fc.onMutate((ops, revision) => pending.promise.then((accepted) => { if (accepted) fc.update({ revision: revision + 1 }); return accepted }))
  const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  ui(s.view).savePort.props.onClick()
  ui(s.view).portInput.props.onChange({ target: { value: '19999' } })
  await s.view.settle(4)
  assert.equal(fc.mutateCalls.length, 1)
  let u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'saving')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'saving')
  assert.equal(ingressNoticeText(s.view), '正在保存端口设置…')
  assert.equal(textOf(u.savePort), '保存中…')
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.portInput.props.value, '19555', 'input changes during save are ignored')
  assert.equal(s.client.timers.size, 0, 'no poll timer before mutate resolves true')
  assert.equal(statusCalls, 1)
  pending.resolve(true)
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(textOf(u.savePort), '生效中…')
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.portInput.props.disabled, true)
  assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000])
  ui(s.view).savePort.props.onClick()
  ui(s.view).savePort.props.onClick()
  ui(s.view).portInput.props.onChange({ target: { value: '20000' } })
  await s.view.settle(4)
  assert.equal(fc.mutateCalls.length, 1, 'clicks during polling are ignored')
  assert.equal(s.client.timers.size, 2, 'no duplicate polling chain created')
  assert.equal(statusCalls, 1)
  const tick = s.client.runEarliestTimer()
  assert.equal(tick.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 2)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  assert.equal(ingressNoticeText(s.view), '端口已保存并生效：入口正在端口 19555 上监听。')
  assert.equal(textOf(u.loginUrl), ENTRY_TARGET + '/__jdxb/login')
  assert.equal(u.portInput.props.disabled, false)
  assert.equal(u.portInput.props.value, '19555')
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(s.client.timers.size, 0)
  assert.equal(fc.mutateCalls.length, 1)
})

test('卸载清理入口轮询计时器并使迟到 status 响应失效；初始读取迟到也不更新已卸载界面', async () => {
  {
    const pendingInitial = deferred()
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => pendingInitial.promise })
    await s.view.settle(3)
    assert.equal(s.statusFetchCalls.length, 1)
    const renders = s.view.instance.renders
    const tree = s.view.tree
    s.view.unmount()
    pendingInitial.resolve(ingressStatusResponse(makeIngressStatus()))
    await s.view.settle()
    assert.equal(s.view.instance.renders, renders)
    assert.equal(s.view.tree, tree)
  }
  {
    const oldOrigin = 'https://entry.example.test:19443'
    const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
    const newStatus = makeIngressStatus({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) })
    const pollPending = deferred()
    let statusCalls = 0
    const statusFetch = () => {
      statusCalls++
      if (statusCalls === 1) return Promise.resolve(ingressStatusResponse(oldStatus))
      if (statusCalls === 2) return pollPending.promise
      return Promise.resolve(ingressStatusResponse(newStatus))
    }
    const fc = createForm({ revision: 80 })
    fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
    const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
    await s.view.settle()
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(statusCalls, 1)
    assert.equal(s.client.timers.size, 2)
    const tick = s.client.runEarliestTimer()
    assert.equal(tick.delay, 250)
    await s.view.settle()
    assert.equal(statusCalls, 2, 'poll request is in flight')
    assert.deepEqual(s.client.pendingDelays(), [8000], 'only deadline timer still pending while fetch is unresolved')
    const rendersBefore = s.view.instance.renders
    const treeBefore = s.view.tree
    const clearedBefore = s.client.cleared.length
    s.view.unmount()
    assert.equal(s.fc.listenerCount, 0, 'form subscription removed')
    assert.equal(s.client.timers.size, 0, 'deadline/interval timers cleared on unmount')
    assert.ok(s.client.cleared.length > clearedBefore, 'pending deadline timer was explicitly cleared')
    pollPending.resolve(ingressStatusResponse(newStatus))
    await s.view.settle()
    assert.equal(s.view.instance.renders, rendersBefore, 'late status response after unmount must not render')
    assert.equal(s.view.tree, treeBefore)
    assert.equal(statusCalls, 2, 'no follow-up poll scheduled after unmount')
    assert.equal(fc.mutateCalls.length, 1)
  }
})

// ---------------------------------------------------------------------------
// 远程访问入口：手动保存、轮询终态与失败恢复
// ---------------------------------------------------------------------------

test('手动保存端口：用当前 revision 一次 mutate 原子写入两个 ops（number + 同 scheme/host 仅换端口 URL）；旧 listening 不算成功，目标 listening 匹配后才成功', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const newOrigin = 'https://entry.example.test:19555'
  const newStatus = makeIngressStatus({
    public_url: newOrigin,
    listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' },
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: newOrigin } }),
  })
  let statusCalls = 0
  const statusFetch = () => {
    statusCalls++
    const data = statusCalls === 1 || statusCalls === 2 ? oldStatus : newStatus
    return Promise.resolve(ingressStatusResponse(data))
  }
  const fc = createForm({ revision: 11 })
  fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  let u = ui(s.view)
  assert.equal(textOf(u.loginUrl), oldOrigin + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19443')
  assert.equal(u.portInput.props.disabled, false)
  assert.equal(u.portInput.props.value, '')
  assert.equal(u.savePort.props.disabled, true, 'empty port input is not saveable')
  assert.equal(textOf(u.savePort), '保存端口')
  assert.equal(u.disabledReason, undefined)

  u.portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  u = ui(s.view)
  assert.equal(u.portInput.props.value, '19555')
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(u.portInput.props['aria-invalid'], 'false')
  u.savePort.props.onClick()
  await s.view.settle()

  assert.equal(fc.mutateCalls.length, 1)
  assert.deepEqual(plain(fc.mutateCalls[0].ops), [
    { op: 'set', path: ['jdxb', 'ingressPort'], value: 19555 },
    { op: 'set', path: ['jdxb', 'publicUrl'], value: newOrigin },
  ])
  assert.equal(typeof fc.mutateCalls[0].ops[0].value, 'number')
  assert.equal(fc.mutateCalls[0].ops.length, 2, 'only the two ingress fields are written in this single mutate')
  assert.equal(fc.mutateCalls[0].expectedRevision, 11)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'switching')
  assert.equal(textOf(u.savePort), '生效中…')
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(textOf(u.targetPort), '19555')
  assert.equal(u.loginUrl, undefined, 'old active address is not presented as confirmed during switch')
  assert.equal(u.copy.props.disabled, true)
  assert.match(ingressNoticeText(s.view), /19555/)
  assert.doesNotMatch(ingressNoticeText(s.view), /保存成功|已生效|已保存|已成功/)
  assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000])
  assert.equal(statusCalls, 1, 'mutate true alone triggers no status request until poll timer')

  // 第一次轮询仍返回旧的 listening：不是成功，继续等待。
  let t = s.client.runEarliestTimer()
  assert.equal(t.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 2)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'switching')
  assert.equal(u.loginUrl, undefined)
  assert.equal(u.copy.props.disabled, true)
  assert.equal(textOf(u.targetPort), '19555')
  assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000])
  assert.equal(fc.mutateCalls.length, 1, 'polling never calls mutate again')

  // 第二次轮询返回目标端口的 listening：此时才报最终成功。
  t = s.client.runEarliestTimer()
  assert.equal(t.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 3)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'applied')
  assert.equal(ingressNoticeText(s.view), '端口已保存并生效：入口正在端口 19555 上监听。')
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'listening')
  assert.equal(ingressStatusText(s.view), '入口正在监听。')
  assert.equal(textOf(u.loginUrl), newOrigin + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19555')
  assert.equal(u.targetPort, undefined)
  assert.equal(u.copy.props.disabled, false)
  assert.equal(u.portInput.props.disabled, false)
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(textOf(u.savePort), '保存端口')
  assert.equal(s.client.timers.size, 0)
  assert.equal(fc.mutateCalls.length, 1)
  ui(s.view).copy.props.onClick()
  await s.view.settle()
  assert.deepEqual([...s.clipboardWrites], [newOrigin + '/__jdxb/login'])
})

test('保存后轮询必须同时匹配目标端口与归一化 public_url：新端口配旧 URL、旧端口配新 URL、不同 host 都不算成功', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const responses = [
    oldStatus,
    makeIngressStatus({ public_url: oldOrigin, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) }),
    makeIngressStatus({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19443, url: 'http://127.0.0.1:19443' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) }),
    makeIngressStatus({ public_url: 'https://other.example.test:19555', listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) }),
    makeIngressStatus({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) }),
  ]
  let statusCalls = 0
  const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
  const fc = createForm({ revision: 3 })
  fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.deepEqual(plain(fc.mutateCalls[0].ops[1]), { op: 'set', path: ['jdxb', 'publicUrl'], value: ENTRY_TARGET })
  for (let poll = 1; poll <= 3; poll++) {
    const t = s.client.runEarliestTimer()
    assert.equal(t.delay, 250)
    await s.view.settle()
    const u = ui(s.view)
    assert.equal(statusCalls, 1 + poll, 'poll ' + poll)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending', 'mismatch ' + poll + ' is not success')
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.equal(textOf(u.targetPort), '19555')
    assert.equal(s.client.timers.size, 2, 'deadline + next single interval remain')
  }
  const finalTick = s.client.runEarliestTimer()
  assert.equal(finalTick.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 5)
  const u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  assert.equal(textOf(u.loginUrl), ENTRY_TARGET + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19555')
  assert.equal(s.client.timers.size, 0)
})

test('轮询收到 EADDRINUSE：立即终止并显示端口占用/未监听，不显示成功或可复制目标 URL；释放后同值重试成功', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const inUse = makeIngressStatus({
    state: 'error',
    listener: null,
    public_url: ENTRY_TARGET,
    last_error: { code: 'EADDRINUSE', message: 'listen EADDRINUSE secret ' + OLD_KEY },
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }),
  })
  const recovered = makeIngressStatus({
    public_url: ENTRY_TARGET,
    listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' },
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }),
  })
  const responses = [oldStatus, inUse, recovered]
  let statusCalls = 0
  const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
  const fc = createForm({ revision: 20 })
  fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(statusCalls, 1)
  const t = s.client.runEarliestTimer()
  assert.equal(t.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 2)

  let u = ui(s.view)
  assert.equal(s.client.timers.size, 0, 'EADDRINUSE clears interval and deadline immediately')
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'error')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'in-use')
  assert.equal(u.ingressNotice.props.role, 'alert')
  const text = ingressNoticeText(s.view)
  assert.match(text, /已被占用/)
  assert.match(text, /19555/)
  assert.match(text, /未监听/)
  assert.match(text, /旧入口已停用/)
  assert.doesNotMatch(text, /保存成功|已生效|已保存|成功/)
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'error')
  assert.equal(ingressStatusText(s.view), text)
  assert.equal(u.loginUrl, undefined, 'target public_url on error is not an active copyable entry')
  assert.equal(u.actualPort, undefined)
  assert.equal(u.copy.props.disabled, true)
  assert.equal(textOf(u.targetPort), '19555')
  assert.ok(!textOf(s.view.tree).includes('/__jdxb/login'), 'neither old nor target login URL is shown as usable')
  assert.ok(!textOf(s.view.tree).includes('EADDRINUSE secret'))
  assert.ok(!textOf(s.view.tree).includes(OLD_KEY))
  assert.equal(u.savePort.props.disabled, false, 'same valid input remains retryable after freeing port')
  assert.equal(u.portInput.props.disabled, false)
  assert.equal(u.portInput.props.value, '19555')
  ui(s.view).copy.props.onClick()
  await s.view.settle(2)
  assert.equal(s.clipboardWrites.length, 0, 'disabled copy never writes the target URL on EADDRINUSE')

  // 释放占用后再次保存同一对目标值，恢复成功。
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 2)
  assert.equal(fc.mutateCalls[1].expectedRevision, 21)
  assert.deepEqual(plain(fc.mutateCalls[1].ops), plain(fc.mutateCalls[0].ops))
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(statusCalls, 2, 'no poll before the retry interval')
  await s.view.settle(2)
  const retryTick = s.client.runEarliestTimer()
  assert.equal(retryTick.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 3)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'applied')
  assert.equal(ingressNoticeText(s.view), '端口已保存并生效：入口正在端口 19555 上监听。')
  assert.equal(textOf(u.loginUrl), ENTRY_TARGET + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19555')
  assert.equal(u.copy.props.disabled, false)
  assert.equal(s.client.timers.size, 0)
  ui(s.view).copy.props.onClick()
  await s.view.settle()
  assert.deepEqual([...s.clipboardWrites], [ENTRY_TARGET + '/__jdxb/login'])
})

test('mutate 返回 false 或 reject：不报成功、不启动轮询、保留输入；重试使用订阅到的新 revision，目标 listening 后才成功', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const newStatus = makeIngressStatus({
    public_url: ENTRY_TARGET,
    listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' },
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }),
  })
  for (const failure of ['false', 'reject']) {
    const responses = [oldStatus, newStatus]
    let statusCalls = 0
    const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
    const fc = createForm({ revision: 30 })
    fc.onMutate((ops, revision) => {
      if (fc.mutateCalls.length === 1) {
        if (failure === 'false') {
          fc.update({ revision: revision + 1 })
          return Promise.resolve(false)
        }
        return Promise.reject(new Error('transport exploded for ' + OLD_KEY + ' ' + NEW_KEY))
      }
      fc.update({ revision: revision + 1 })
      return Promise.resolve(true)
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
    await s.view.settle()
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(fc.mutateCalls.length, 1, failure)
    assert.equal(fc.mutateCalls[0].expectedRevision, 30, failure)
    let u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'error', failure)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], failure === 'false' ? 'refused' : 'rejected', failure)
    const text = ingressNoticeText(s.view)
    if (failure === 'false') {
      assert.match(text, /^保存未生效/)
      assert.match(text, /端口未切换/)
    } else {
      assert.match(text, /^保存失败/)
      assert.match(text, /端口未切换/)
      assert.ok(!text.includes('transport exploded'))
      assert.ok(!text.includes(OLD_KEY))
      assert.ok(!text.includes(NEW_KEY))
    }
    assert.doesNotMatch(text, /保存成功|已生效|已保存|已成功|端口已保存/)
    assert.equal(u.portInput.props.value, '19555', failure + ': user input kept for retry')
    assert.equal(u.portInput.props.disabled, false, failure)
    assert.equal(u.savePort.props.disabled, false, failure)
    assert.equal(statusCalls, 1, failure + ': false/reject never enters status polling')
    assert.equal(s.client.timers.size, 0, failure)
    assert.equal(textOf(u.loginUrl), oldOrigin + '/__jdxb/login', failure + ': actual unchanged entry remains displayed')
    assert.equal(textOf(u.actualPort), '19443', failure)
    assert.equal(s.clipboardWrites.length, 0, failure)

    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(fc.mutateCalls.length, 2, failure)
    assert.equal(fc.mutateCalls[1].expectedRevision, failure === 'false' ? 31 : 30, failure + ': retry uses the current form revision')
    assert.deepEqual(plain(fc.mutateCalls[1].ops), [
      { op: 'set', path: ['jdxb', 'ingressPort'], value: 19555 },
      { op: 'set', path: ['jdxb', 'publicUrl'], value: ENTRY_TARGET },
    ])
    assert.equal(statusCalls, 1, failure + ': still no poll before accepted')
    u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending', failure)
    const tick = s.client.runEarliestTimer()
    assert.equal(tick.delay, 250, failure)
    await s.view.settle()
    assert.equal(statusCalls, 2, failure)
    u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok', failure)
    assert.equal(textOf(u.loginUrl), ENTRY_TARGET + '/__jdxb/login', failure)
    assert.equal(textOf(u.actualPort), '19555', failure)
    assert.equal(s.client.timers.size, 0, failure)
  }
})

// ---------------------------------------------------------------------------
// 远程访问入口：纯函数、状态读取、展示与复制
// ---------------------------------------------------------------------------

const KEY_OK = () => Promise.resolve(jsonResponse(200, { ok: true, data: { key: OLD_KEY, source: 'managed' } }))
const ENTRY_TARGET = 'https://entry.example.test:19555'

test('validateIngressPort 严格只接受 1..65535 的十进制整数：拒绝空、0、越界、小数、科学计数、前导零、空白与符号', () => {
  const { exports } = loadClient()
  assert.equal(exports.STATUS_PATH, '/jdxb-remote/api/status')
  assert.equal(exports.STATUS_POLL_INTERVAL_MS, 250)
  assert.equal(exports.STATUS_POLL_TIMEOUT_MS, 8000)
  for (const [raw, port] of [['1', 1], ['80', 80], ['443', 443], ['19443', 19443], ['65535', 65535]]) {
    const result = exports.validateIngressPort(raw)
    assert.deepEqual(plain(result), { ok: true, port }, 'valid ' + raw)
  }
  const invalid = [
    ['', 'empty'], [null, 'empty'], [undefined, 'empty'], [123, 'empty'],
    ['0', 'range'], ['65536', 'range'], ['999999', 'range'],
    ['00', 'format'], ['01', 'format'], ['00080', 'format'], ['018443', 'format'],
    ['-1', 'format'], ['+80', 'format'], ['80.0', 'format'], ['1e3', 'format'], ['0x50', 'format'],
    [' 80', 'format'], ['80 ', 'format'], ['80\n', 'format'], ['80\t', 'format'],
    ['abc', 'format'], ['NaN', 'format'], ['Infinity', 'format'], ['１２３', 'format'], ['80/80', 'format'],
  ]
  for (const [raw, code] of invalid) {
    const result = exports.validateIngressPort(raw)
    assert.deepEqual(plain(result), { ok: false, code }, 'invalid ' + JSON.stringify(raw))
  }
})

test('入口地址只从 status.public_url 推导：同 scheme/host 仅替换端口，默认端口规范化，拒绝凭据/路径/查询/片段/非 http(s)', () => {
  const { exports } = loadClient()
  assert.equal(exports.buildIngressLoginUrl('https://Entry.Example.Test:24443'), 'https://entry.example.test:24443/__jdxb/login')
  assert.equal(exports.buildIngressLoginUrl('https://entry.example.test:443'), 'https://entry.example.test/__jdxb/login')
  assert.equal(exports.buildIngressLoginUrl('http://10.20.30.40:28111'), 'http://10.20.30.40:28111/__jdxb/login')
  for (const bad of ['', null, 42, 'ftp://entry.example.test', 'javascript:alert(1)', 'https://user:pass@entry.example.test', 'https://entry.example.test/path', 'https://entry.example.test/', 'https://entry.example.test?x=1', 'https://entry.example.test#frag', 'https://entry.example.test:0', ' https://entry.example.test', 'https://entry.example.test\\path']) {
    assert.equal(exports.buildIngressLoginUrl(bad), null, 'reject public url ' + String(bad))
  }
  assert.equal(exports.buildIngressTargetUrl('https://dsh.example.test:19443', 19555), 'https://dsh.example.test:19555')
  assert.equal(exports.buildIngressTargetUrl('https://dsh.example.test:19443', 443), 'https://dsh.example.test')
  assert.equal(exports.buildIngressTargetUrl('http://entry.example.test', 80), 'http://entry.example.test')
  assert.equal(exports.buildIngressTargetUrl('http://entry.example.test:8080', 80), 'http://entry.example.test')
  assert.equal(exports.buildIngressTargetUrl('https://entry.example.test', 80), 'https://entry.example.test:80')
  assert.equal(exports.buildIngressTargetUrl('https://entry.example.test:19443', 0), null)
  assert.equal(exports.buildIngressTargetUrl('https://entry.example.test:19443', 65536), null)
  assert.equal(exports.buildIngressTargetUrl('https://entry.example.test:19443', 19555.5), null)
  assert.equal(exports.buildIngressTargetUrl('https://user:pass@entry.example.test:19443', 19555), null)
  assert.equal(exports.buildIngressTargetUrl('https://entry.example.test:19443/path', 19555), null)
})

test('fetchIngressStatus 只读同源 GET no-store：严格区分 200/401/403/404/5xx/网络/无效响应，丢弃 message 等敏感原文', async () => {
  const { exports } = loadClient()
  const calls = []
  const secret = 'super-secret-last-error-message'
  const ready = await exports.fetchIngressStatus((url, options) => {
    calls.push({ url, options })
    return Promise.resolve(jsonResponse(200, {
      ok: true,
      data: {
        state: 'listening',
        listener: { host: '127.0.0.1', port: 23456, url: 'http://127.0.0.1:23456' },
        public_url: 'https://gateway.example.test:23456',
        last_error: { code: 'EADDRINUSE', message: secret },
        ingress_settings: { editable: true, reasons: [], envOverrides: { ingressPort: false, publicUrl: false }, configured: { ingressPort: 23456, publicUrl: 'https://gateway.example.test:23456' }, leak: secret },
        extra: secret,
      },
    }))
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/jdxb-remote/api/status')
  assert.deepEqual(plain(calls[0].options), { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
  assert.equal(ready.kind, 'ready')
  assert.equal(ready.status.state, 'listening')
  assert.equal(ready.status.listener.port, 23456)
  assert.equal(ready.status.publicUrl, 'https://gateway.example.test:23456')
  assert.equal(ready.status.lastError.code, 'EADDRINUSE')
  assert.equal(ready.status.ingressSettings.editable, true)
  assert.equal(ready.status.ingressSettings.configured.ingressPort, 23456)
  assert.ok(!JSON.stringify(ready).includes(secret), 'raw last_error.message / unknown fields must be dropped')
  assert.ok(!JSON.stringify(ready).includes('leak'))

  const cases = [
    [jsonResponse(401, { ok: true, data: makeIngressStatus() }), { kind: 'local-only' }],
    [jsonResponse(403, { ok: true, data: makeIngressStatus() }), { kind: 'local-only' }],
    [jsonResponse(404, { ok: true, data: makeIngressStatus() }), { kind: 'unsupported' }],
    [jsonResponse(500, { ok: true, data: makeIngressStatus() }), { kind: 'unavailable', reason: 'host' }],
    [jsonResponse(503, { ok: false }), { kind: 'unavailable', reason: 'host' }],
    [jsonResponse(302, {}), { kind: 'unavailable', reason: 'host' }],
    [jsonResponse(200, { ok: false, data: makeIngressStatus() }), { kind: 'unavailable', reason: 'invalid-response' }],
    [jsonResponse(200, { ok: true, data: [] }), { kind: 'unavailable', reason: 'invalid-response' }],
    [jsonResponse(200, { ok: true, data: { state: 'weird-state', public_url: 'https://x.test' } }), { kind: 'unavailable', reason: 'invalid-response' }],
    [jsonResponse(200, { ok: true }), { kind: 'unavailable', reason: 'invalid-response' }],
  ]
  for (const [response, expected] of cases) {
    const result = await exports.fetchIngressStatus(() => Promise.resolve(response))
    assert.deepEqual(plain(result), expected, 'status ' + response.status)
  }
  const legacy = await exports.fetchIngressStatus(() => Promise.resolve(jsonResponse(200, { ok: true, data: { state: 'listening', listener: { host: '127.0.0.1', port: 23456, url: 'http://127.0.0.1:23456' }, public_url: 'https://gateway.example.test:23456', last_error: null } })))
  assert.equal(legacy.kind, 'ready')
  assert.equal(legacy.status.ingressSettings, null, 'missing ingress_settings is not fabricated as editable')
  const badJson = await exports.fetchIngressStatus(() => Promise.resolve({ status: 200, json() { return Promise.reject(new Error('bad json ' + secret)) } }))
  assert.deepEqual(plain(badJson), { kind: 'unavailable', reason: 'network' })
  const throwJson = await exports.fetchIngressStatus(() => Promise.resolve({ status: 200, json() { throw new Error('sync json ' + secret) } }))
  assert.deepEqual(plain(throwJson), { kind: 'unavailable', reason: 'invalid-response' })
  const rejected = await exports.fetchIngressStatus(() => Promise.reject(new Error('offline ' + secret)))
  assert.deepEqual(plain(rejected), { kind: 'unavailable', reason: 'network' })
  const syncThrow = await exports.fetchIngressStatus(() => { throw new Error('sync offline ' + secret) })
  assert.deepEqual(plain(syncThrow), { kind: 'unavailable', reason: 'network' })
  assert.ok(!JSON.stringify([badJson, throwJson, rejected, syncThrow]).includes(secret))
})

test('activeIngressOf 与 classifyIngressPoll：只有真实 listening 且端口/归一化 public_url 同时匹配目标才算成功', async () => {
  const { exports } = loadClient()
  const model = async (overrides) => {
    const outcome = await exports.fetchIngressStatus(() => Promise.resolve(ingressStatusResponse(makeIngressStatus(overrides))))
    assert.equal(outcome.kind, 'ready')
    return outcome.status
  }
  const ok = await model({ public_url: 'https://entry.example.test:19555', listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' } })
  assert.deepEqual(plain(exports.activeIngressOf(ok)), { loginUrl: 'https://entry.example.test:19555/__jdxb/login', port: 19555 })
  assert.equal(exports.activeIngressOf(await model({ state: 'error', listener: null, last_error: { code: 'EADDRINUSE' } })), null)
  assert.equal(exports.activeIngressOf(await model({ listener: { host: '127.0.0.1', port: 0, url: 'http://127.0.0.1:0' } })), null)
  assert.equal(exports.activeIngressOf(await model({ public_url: 'https://entry.example.test:19555/path' })), null)

  const attempt = { targetPort: 19555, targetUrl: 'https://entry.example.test:19555' }
  assert.equal(exports.classifyIngressPoll(await model({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' } }), attempt).kind, 'success')
  assert.equal(exports.classifyIngressPoll(await model({}), attempt).kind, 'pending', 'old listening/old port/old URL is not success')
  assert.equal(exports.classifyIngressPoll(await model({ public_url: 'https://entry.example.test:19443', listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' } }), attempt).kind, 'pending', 'new port with old public_url is not success')
  assert.equal(exports.classifyIngressPoll(await model({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19443, url: 'http://127.0.0.1:19443' } }), attempt).kind, 'pending', 'new URL with old listener port is not success')
  assert.equal(exports.classifyIngressPoll(await model({ state: 'starting', listener: null, public_url: ENTRY_TARGET }), attempt).kind, 'pending')
  assert.equal(exports.classifyIngressPoll(await model({ state: 'error', listener: null, public_url: ENTRY_TARGET, last_error: { code: 'EADDRINUSE' } }), attempt).kind, 'in-use')
  assert.equal(exports.classifyIngressPoll(await model({ state: 'unavailable', listener: null, public_url: null, last_error: { code: 'JDXB_INGRESS_SETTINGS_INVALID' } }), attempt).kind, 'invalid')
  assert.equal(exports.classifyIngressPoll(await model({ state: 'error', listener: null, public_url: ENTRY_TARGET, last_error: { code: 'EACCES' } }), attempt).kind, 'error')
  assert.equal(exports.classifyIngressPoll(await model({ state: 'unavailable', listener: null, public_url: ENTRY_TARGET, last_error: { code: 'OTHER_SAFE_CODE' } }), attempt).kind, 'unavailable')
})

test('本机详情页读取 status：展示 public_url + /__jdxb/login 与实际 listener.port；复制只写入该完整登录地址，不依赖桌面 origin/configured', async () => {
  const keyCalls = []
  const actualOrigin = 'https://gateway.example.test:23456'
  const status = makeIngressStatus({
    listener: { host: '0.0.0.0', port: 23456, url: 'http://127.0.0.1:59613' },
    public_url: actualOrigin,
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 11111, publicUrl: 'https://configured.example.test:11111' } }),
  })
  const s = mountSettings({
    fetch: (url, options) => { keyCalls.push({ url, options }); return KEY_OK() },
    statusFetch: () => Promise.resolve(ingressStatusResponse(status)),
  })
  await s.view.settle()
  assert.equal(keyCalls.length, 1)
  assert.equal(keyCalls[0].url, '/jdxb-remote/api/access-key')
  assert.equal(s.statusFetchCalls.length, 1)
  assert.equal(s.statusFetchCalls[0].url, '/jdxb-remote/api/status')
  assert.deepEqual(plain(s.statusFetchCalls[0].options), { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
  let u = ui(s.view)
  assert.equal(textOf(u.entryTitle), '远程访问入口')
  assert.equal(u.entryTitle.props.id, 'jdxb-ingress-title')
  assert.equal(u.entrySection.props['data-jdxb-ingress-settings'] !== undefined, true)
  assert.equal(u.entrySection.props['aria-labelledby'], 'jdxb-ingress-title')
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'listening')
  assert.equal(ingressStatusText(s.view), '入口正在监听。')
  assert.equal(textOf(u.loginUrl), actualOrigin + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '23456')
  assert.equal(u.targetPort, undefined)
  assert.equal(textOf(u.copy), '复制地址')
  assert.equal(u.copy.props.disabled, false)
  assert.equal(u.ingressNotice, undefined)
  assert.equal(u.notice, undefined, 'old access-key notice remains absent')
  assert.equal(u.input.props.value, OLD_KEY)
  const visible = textOf(s.view.tree)
  assert.ok(visible.includes(actualOrigin + '/__jdxb/login'))
  assert.ok(!visible.includes('127.0.0.1'), 'listener.url / desktop origin must never be rendered')
  assert.ok(!visible.includes('59613'), 'desktop port must never be rendered')
  assert.ok(!visible.includes('configured.example.test'), 'configured.publicUrl is not an active address')
  assert.ok(!visible.includes('11111'), 'old configured port is not shown as actual/target')
  assert.equal(visible.includes(OLD_KEY), false, 'access key must not appear in rendered text')
  u.copy.props.onClick()
  await s.view.settle()
  assert.deepEqual([...s.clipboardWrites], [actualOrigin + '/__jdxb/login'])
  assert.equal(s.clipboardWrites.length, 1)
  assert.ok(!s.clipboardWrites[0].includes(OLD_KEY))
  u = ui(s.view)
  assert.equal(u.copyNotice.props['data-jdxb-copy-notice'], 'ok')
  assert.equal(copyNoticeText(s.view), '已复制完整登录地址。')
  assert.equal(s.statusFetchCalls.length, 1, 'copy never requests status')
  assert.equal(s.fc.mutateCalls.length, 0, 'copy never mutates config')
})

test('复制失败、同步抛错、剪贴板缺失都不抛未处理异常且只显示本地化失败；卸载后迟到剪贴板结果被忽略', async () => {
  const status = makeIngressStatus()
  {
    const writes = []
    const s = mountSettings({
      fetch: KEY_OK,
      statusFetch: () => Promise.resolve(ingressStatusResponse(status)),
      clipboard: { writeText(text) { writes.push(text); return Promise.reject(new Error('denied for ' + OLD_KEY)) } },
    })
    await s.view.settle()
    ui(s.view).copy.props.onClick()
    await s.view.settle()
    const u = ui(s.view)
    assert.deepEqual(writes, ['https://dsh.example.test:19443/__jdxb/login'])
    assert.equal(u.copyNotice.props['data-jdxb-copy-notice'], 'error')
    assert.match(copyNoticeText(s.view), /复制失败/)
    assert.match(copyNoticeText(s.view), /无法写入剪贴板/)
    assert.ok(!copyNoticeText(s.view).includes(OLD_KEY))
    assert.ok(!copyNoticeText(s.view).includes('denied'))
    assert.equal(u.notice, undefined)
    assert.equal(u.copy.props.disabled, false)
  }
  {
    const s = mountSettings({
      fetch: KEY_OK,
      statusFetch: () => Promise.resolve(ingressStatusResponse(status)),
      clipboard: { writeText() { throw new Error('sync boom ' + OLD_KEY) } },
    })
    await s.view.settle()
    ui(s.view).copy.props.onClick()
    await s.view.settle()
    assert.equal(ui(s.view).copyNotice.props['data-jdxb-copy-notice'], 'error')
    assert.match(copyNoticeText(s.view), /复制失败/)
    assert.ok(!copyNoticeText(s.view).includes('sync boom'))
  }
  {
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)), clipboard: null })
    await s.view.settle()
    let u = ui(s.view)
    assert.equal(u.copy.props.disabled, false, 'copy button still offered; missing API is reported on click')
    u.copy.props.onClick()
    await s.view.settle()
    u = ui(s.view)
    assert.equal(u.copyNotice.props['data-jdxb-copy-notice'], 'error')
    assert.match(copyNoticeText(s.view), /复制失败/)
  }
  {
    const s = mountSettings({ fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(status)), clipboard: {} })
    await s.view.settle()
    ui(s.view).copy.props.onClick()
    await s.view.settle()
    assert.equal(ui(s.view).copyNotice.props['data-jdxb-copy-notice'], 'error')
    assert.match(copyNoticeText(s.view), /复制失败/)
  }
  {
    const pending = deferred()
    const writes = []
    const s = mountSettings({
      fetch: KEY_OK,
      statusFetch: () => Promise.resolve(ingressStatusResponse(status)),
      clipboard: { writeText(text) { writes.push(text); return pending.promise } },
    })
    await s.view.settle()
    ui(s.view).copy.props.onClick()
    await s.view.settle(3)
    assert.deepEqual(writes, ['https://dsh.example.test:19443/__jdxb/login'])
    assert.equal(ui(s.view).copyNotice, undefined, 'no success/failure before clipboard settles')
    const rendersBefore = s.view.instance.renders
    const treeBefore = s.view.tree
    s.view.unmount()
    pending.resolve()
    await s.view.settle()
    assert.equal(s.view.instance.renders, rendersBefore)
    assert.equal(s.view.tree, treeBefore)
  }
})

// ---------------------------------------------------------------------------
// 远程访问入口：英文界面完整交互与异常矩阵
// ---------------------------------------------------------------------------

test('英文入口完整流程：标题/说明/实际地址/复制/无效端口/保存中/轮询成功均为英文，无 CJK、无原始键名', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const newStatus = makeIngressStatus({ public_url: ENTRY_TARGET, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) })
  const responses = [oldStatus, oldStatus, newStatus]
  let statusCalls = 0
  const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
  const fc = createForm({ revision: 100 })
  fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  const en = messagesOf(s, 'en')
  let u = ui(s.view)
  assert.equal(textOf(u.entryTitle), 'Remote access entry')
  assert.equal(textOf(u.entryTitle), en['ingress.title'])
  assert.equal(ingressStatusText(s.view), en['ingress.status.listening'])
  assert.equal(ingressStatusText(s.view), 'The entry is listening.')
  assert.equal(textOf(u.loginUrl), oldOrigin + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19443')
  assert.equal(textOf(u.copy), 'Copy address')
  assert.equal(textOf(u.copy), en['ingress.action.copy'])
  assert.equal(textOf(u.savePort), 'Save port')
  assert.equal(textOf(u.savePort), en['ingress.action.save'])
  assert.equal(u.portInput.props.placeholder, en['ingress.port.placeholder'])
  assert.equal(u.portInput.props['aria-label'], en['ingress.port.inputLabel'])
  assert.equal(u.portInput.props['aria-label'], 'Entry port (1–65535)')
  assert.equal(u.disabledReason, undefined)
  let visible = textOf(s.view.tree)
  assert.doesNotMatch(visible, CJK, 'English ingress UI must not show Chinese: ' + visible)
  for (const raw of ['ingress.title', 'ingress.lead', 'ingress.status.listening', 'ingress.action.copy', 'ingress.action.save', 'ingress.port.hint', 'ingress.address.label', 'ingress.port.actual']) {
    assert.ok(!visible.includes(raw), 'raw i18n key leaked: ' + raw)
  }
  assert.ok(visible.includes(en['ingress.lead']))
  assert.ok(visible.includes(en['ingress.address.label']))
  assert.ok(visible.includes(en['ingress.port.actual']))
  assert.ok(visible.includes(en['ingress.port.hint']))

  // 复制成功英文提示。
  ui(s.view).copy.props.onClick()
  await s.view.settle()
  assert.equal(copyNoticeText(s.view), en['ingress.copy.done'])
  assert.equal(copyNoticeText(s.view), 'Full sign-in address copied.')
  assert.deepEqual([...s.clipboardWrites], [oldOrigin + '/__jdxb/login'])
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 无效端口：字段级英文校验错误，保存禁用。
  ui(s.view).portInput.props.onChange({ target: { value: '018443' } })
  await s.view.settle(2)
  u = ui(s.view)
  assert.equal(u.savePort.props.disabled, true)
  u.savePort.props.onClick()
  await s.view.settle()
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'validation')
  assert.equal(ingressNoticeText(s.view), en['ingress.validation.format'])
  assert.match(ingressNoticeText(s.view), /leading zeros/)
  assert.equal(u.ingressNotice.props.role, 'alert')
  assert.equal(u.portInput.props['aria-invalid'], 'true')
  assert.equal(u.portInput.props.value, '018443')
  assert.equal(fc.mutateCalls.length, 0)
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 有效端口：保存中 → 生效中 → 目标 listening 成功。
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  u = ui(s.view)
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(u.portInput.props['aria-invalid'], 'false')
  u.savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(ingressNoticeText(s.view), en['ingress.notice.switching'].replace('{port}', '19555'))
  assert.match(ingressNoticeText(s.view), /Waiting for the entry to start listening on port 19555/)
  assert.equal(textOf(u.savePort), en['ingress.action.applying'])
  assert.equal(textOf(u.savePort), 'Applying…')
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.portInput.props.disabled, true)
  assert.equal(u.loginUrl, undefined)
  assert.equal(u.copy.props.disabled, true)
  assert.ok(visible !== textOf(s.view.tree))
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 轮询旧 listening：仍未成功。
  let tick = s.client.runEarliestTimer()
  assert.equal(tick.delay, 250)
  await s.view.settle()
  u = ui(s.view)
  assert.equal(statusCalls, 2)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(u.loginUrl, undefined)
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 目标 listening：英文最终成功。
  tick = s.client.runEarliestTimer()
  assert.equal(tick.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 3)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'applied')
  assert.equal(ingressNoticeText(s.view), en['ingress.notice.ok'].replace('{port}', '19555'))
  assert.equal(ingressNoticeText(s.view), 'Port saved and active: the entry is listening on port 19555.')
  assert.equal(textOf(u.loginUrl), ENTRY_TARGET + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19555')
  assert.equal(textOf(u.savePort), en['ingress.action.save'])
  assert.equal(u.savePort.props.disabled, false)
  assert.equal(s.client.timers.size, 0)
  visible = textOf(s.view.tree)
  assert.doesNotMatch(visible, CJK, 'English ingress success UI must not show Chinese: ' + visible)
  for (const raw of ['ingress.title', 'ingress.notice.ok', 'ingress.action.save', 'ingress.status.listening']) assert.ok(!visible.includes(raw))
})

test('英文入口只读/失败矩阵：环境覆盖、复制失败、false/reject、starting/unavailable/403/404/网络/无效响应均为英文且不泄漏 CJK/原文', async () => {
  const envOrigin = 'https://env.example.test:26444'
  {
    const envStatus = makeIngressStatus({
      listener: { host: '0.0.0.0', port: 26444, url: 'http://127.0.0.1:26444' },
      public_url: envOrigin,
      ingress_settings: makeIngressSettings({ editable: false, reasons: ['ENV_JDXB_INGRESS_PORT', 'ENV_JDXB_PUBLIC_URL'], envOverrides: { ingressPort: true, publicUrl: true }, configured: { ingressPort: 19443, publicUrl: 'https://configured.example.test:19443' } }),
    })
    const s = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(envStatus)), formController: createForm({ writable: false }) })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    const u = ui(s.view)
    assert.equal(u.disabledReason.props['data-jdxb-ingress-disabled-reason'], 'ingress.readonly.envBoth')
    assert.equal(textOf(u.disabledReason), en['ingress.readonly.envBoth'])
    assert.match(textOf(u.disabledReason), /startup environment overrides/)
    assert.match(textOf(u.disabledReason), /editing is disabled/)
    assert.match(textOf(u.disabledReason), /actual active entry/)
    assert.equal(textOf(u.loginUrl), envOrigin + '/__jdxb/login')
    assert.equal(textOf(u.actualPort), '26444')
    assert.equal(u.portInput.props.disabled, true)
    assert.equal(u.savePort.props.disabled, true)
    assert.equal(u.copy.props.disabled, false)
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    ui(s.view).copy.props.onClick()
    await s.view.settle()
    assert.deepEqual([...s.clipboardWrites], [envOrigin + '/__jdxb/login'])
    assert.equal(copyNoticeText(s.view), en['ingress.copy.done'])
    assert.doesNotMatch(textOf(s.view.tree), CJK)
  }
  {
    const s = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch: () => Promise.resolve(ingressStatusResponse(makeIngressStatus())), clipboard: { writeText() { return Promise.reject(new Error('denied ' + OLD_KEY)) } } })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    ui(s.view).copy.props.onClick()
    await s.view.settle()
    assert.equal(ui(s.view).copyNotice.props['data-jdxb-copy-notice'], 'error')
    assert.equal(copyNoticeText(s.view), en['ingress.copy.failed'])
    assert.match(copyNoticeText(s.view), /Copy failed/)
    assert.ok(!copyNoticeText(s.view).includes('denied'))
    assert.doesNotMatch(textOf(s.view.tree), CJK)
  }
  for (const failure of ['false', 'reject']) {
    const oldStatus = makeIngressStatus()
    const calls = { status: 0 }
    const statusFetch = () => { calls.status++; return Promise.resolve(ingressStatusResponse(oldStatus)) }
    const fc = createForm({ revision: 110 })
    fc.onMutate((ops, revision) => {
      if (failure === 'false') { fc.update({ revision: revision + 1 }); return Promise.resolve(false) }
      return Promise.reject(new Error('upstream down ' + OLD_KEY))
    })
    const s = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch, formController: fc })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    const u = ui(s.view)
    assert.equal(fc.mutateCalls.length, 1, failure)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'error', failure)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], failure === 'false' ? 'refused' : 'rejected', failure)
    const expectedKey = failure === 'false' ? 'ingress.notice.refused' : 'ingress.notice.rejected'
    assert.equal(ingressNoticeText(s.view), en[expectedKey], failure)
    assert.match(ingressNoticeText(s.view), failure === 'false' ? /^Not saved:/ : /^Save failed:/)
    assert.doesNotMatch(ingressNoticeText(s.view), /Port saved|saved and active|Saved successfully|is active now|upstream down/)
    assert.ok(!ingressNoticeText(s.view).includes(OLD_KEY))
    assert.equal(u.portInput.props.value, '19555')
    assert.equal(u.savePort.props.disabled, false)
    assert.equal(calls.status, 1, failure + ': no polling')
    assert.equal(s.client.timers.size, 0, failure)
    assert.doesNotMatch(textOf(s.view.tree), CJK, failure)
  }
  const starting = makeIngressStatus({ state: 'starting', listener: null, public_url: ENTRY_TARGET, last_error: null, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) })
  const unavailableInvalid = makeIngressStatus({ state: 'unavailable', listener: null, public_url: null, last_error: { code: 'JDXB_INGRESS_SETTINGS_INVALID' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: null } }) })
  const matrix = [
    { name: 'starting', fetch: () => Promise.resolve(ingressStatusResponse(starting)), kind: 'starting', key: 'ingress.status.startingPort', values: { port: '19555' } },
    { name: 'unavailable-invalid', fetch: () => Promise.resolve(ingressStatusResponse(unavailableInvalid)), kind: 'unavailable', key: 'ingress.status.errorInvalid' },
    { name: 'local-only-403', fetch: () => Promise.resolve(jsonResponse(403, { ok: true, data: makeIngressStatus({ public_url: 'https://leak.example.test:29999', listener: { host: '0.0.0.0', port: 29999, url: 'http://127.0.0.1:29999' } }) })), kind: 'local-only', key: 'ingress.status.localOnly' },
    { name: 'unsupported-404', fetch: () => Promise.resolve(jsonResponse(404, { ok: false })), kind: 'unsupported', key: 'ingress.status.unsupported' },
    { name: 'network', fetch: () => Promise.reject(new Error('offline ' + OLD_KEY)), kind: 'network', key: 'ingress.status.network' },
    { name: 'invalid-response', fetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { state: 'bogus', secret: OLD_KEY } })), kind: 'invalid', key: 'ingress.status.invalid' },
    { name: 'unavailable-host', fetch: () => Promise.resolve(jsonResponse(500, { ok: false })), kind: 'unavailable', key: 'ingress.status.unavailable' },
  ]
  for (const item of matrix) {
    const s = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch: item.fetch })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    const u = ui(s.view)
    let expected = en[item.key]
    if (item.values) for (const [name, value] of Object.entries(item.values)) expected = expected.split('{' + name + '}').join(value)
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], item.kind, item.name)
    assert.equal(ingressStatusText(s.view), expected, item.name)
    const visible = textOf(s.view.tree)
    assert.doesNotMatch(visible, CJK, item.name + ' English UI leaked Chinese: ' + visible)
    assert.ok(!visible.includes('ingress.'), item.name + ' leaked raw i18n key')
    assert.ok(!visible.includes('leak.example.test'), item.name)
    assert.ok(!visible.includes('29999'), item.name)
    assert.ok(!visible.includes('offline ' + OLD_KEY), item.name)
    assert.ok(!visible.includes(OLD_KEY), item.name)
    assert.equal(u.loginUrl, undefined, item.name)
    assert.equal(u.actualPort, undefined, item.name)
    assert.equal(u.copy.props.disabled, true, item.name)
    assert.equal(u.savePort.props.disabled, true, item.name)
  }
})

test('英文入口超时与占用终态：提示为英文、明确未确认/未监听，不出现成功字样或 CJK', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const starting = makeIngressStatus({ state: 'starting', listener: null, public_url: ENTRY_TARGET, last_error: null, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) })
  let statusCalls = 0
  const statusFetch = () => {
    statusCalls++
    return Promise.resolve(ingressStatusResponse(statusCalls === 1 || statusCalls === 33 ? oldStatus : starting))
  }
  const fc = createForm({ revision: 120 })
  fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch, formController: fc })
  await s.view.settle()
  const en = messagesOf(s, 'en')
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  for (let i = 0; i < 31; i++) {
    const t = s.client.runEarliestTimer()
    assert.equal(t.delay, 250)
    await s.view.settle()
    assert.equal(ui(s.view).ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
    assert.doesNotMatch(textOf(s.view.tree), CJK)
  }
  assert.ok(s.client.runTimerWithDelay(8000))
  await s.view.settle()
  assert.equal(statusCalls, 33)
  let u = ui(s.view)
  assert.equal(s.client.timers.size, 0)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'timeout')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'timeout')
  assert.equal(ingressNoticeText(s.view), en['ingress.notice.timeout'].replace('{port}', '19555'))
  assert.match(ingressNoticeText(s.view), /timed out/i)
  assert.match(ingressNoticeText(s.view), /unconfirmed/i)
  assert.doesNotMatch(ingressNoticeText(s.view), /Port saved|saved and active|Saved successfully|is active|success/i)
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'listening')
  assert.equal(textOf(u.loginUrl), oldOrigin + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19443')
  assert.doesNotMatch(textOf(s.view.tree), CJK)

  // 英文 EADDRINUSE 终态。
  const inUse = makeIngressStatus({ state: 'error', listener: null, public_url: ENTRY_TARGET, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: ENTRY_TARGET } }) })
  const responses = [oldStatus, inUse]
  let calls2 = 0
  const statusFetch2 = () => Promise.resolve(ingressStatusResponse(responses[Math.min(calls2++, responses.length - 1)]))
  const fc2 = createForm({ revision: 130 })
  fc2.onMutate((ops, revision) => { fc2.update({ revision: revision + 1 }); return Promise.resolve(true) })
  const s2 = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch: statusFetch2, formController: fc2 })
  await s2.view.settle()
  ui(s2.view).portInput.props.onChange({ target: { value: '19555' } })
  await s2.view.settle(2)
  ui(s2.view).savePort.props.onClick()
  await s2.view.settle()
  const tick = s2.client.runEarliestTimer()
  assert.equal(tick.delay, 250)
  await s2.view.settle()
  const u2 = ui(s2.view)
  assert.equal(s2.client.timers.size, 0)
  assert.equal(u2.ingressNotice.props['data-jdxb-ingress-notice'], 'error')
  assert.equal(u2.ingressNotice.props['data-jdxb-ingress-outcome'], 'in-use')
  assert.equal(ingressNoticeText(s2.view), en['ingress.status.errorInUse'].replace('{port}', '19555'))
  assert.match(ingressNoticeText(s2.view), /already in use/)
  assert.match(ingressNoticeText(s2.view), /not listening/)
  assert.match(ingressNoticeText(s2.view), /old entry has been stopped/)
  assert.doesNotMatch(ingressNoticeText(s2.view), /Port saved|saved and active|Saved successfully|is active/i)
  assert.equal(u2.copy.props.disabled, true)
  assert.equal(u2.loginUrl, undefined)
  assert.equal(textOf(u2.targetPort), '19555')
  assert.ok(!textOf(s2.view.tree).includes('/__jdxb/login'))
  assert.doesNotMatch(textOf(s2.view.tree), CJK)
})

// ---------------------------------------------------------------------------
// 远程访问入口：同值重试恢复（POST /jdxb-remote/api/ingress/retry）
// ---------------------------------------------------------------------------

test('retryIngressBinding 只发同源无请求体 POST retry：仅 202 accepted；401/403/404/409/非202/异常回落为安全结果且不回显响应原文', async () => {
  const { exports } = loadClient()
  assert.equal(exports.INGRESS_RETRY_PATH, '/jdxb-remote/api/ingress/retry')
  const secret = 'raw-retry-response-secret ' + OLD_KEY
  const calls = []
  const accepted = await exports.retryIngressBinding((url, options) => {
    calls.push({ url, options })
    return Promise.resolve(jsonResponse(202, { ok: true, data: { accepted: true, message: secret }, raw: secret }))
  })
  assert.deepEqual(plain(accepted), { kind: 'accepted' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/jdxb-remote/api/ingress/retry')
  assert.deepEqual(plain(calls[0].options), { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0].options, 'body'), false, 'retry POST has no request body')
  assert.ok(!JSON.stringify(calls[0]).includes(OLD_KEY), 'retry request carries no access key')
  assert.ok(!JSON.stringify(accepted).includes(secret), 'accepted result never echoes response body')
  const cases = [
    [jsonResponse(401, { ok: false, error: { code: 'UNAUTHORIZED', message: secret } }), { kind: 'forbidden' }],
    [jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: secret } }), { kind: 'forbidden' }],
    [jsonResponse(404, { ok: false, error: { message: secret } }), { kind: 'unsupported' }],
    [jsonResponse(409, { ok: false, error: { message: secret } }), { kind: 'conflict' }],
    [jsonResponse(500, { ok: false, error: { message: secret } }), { kind: 'failed', status: 500 }],
    [jsonResponse(400, { ok: false }), { kind: 'failed', status: 400 }],
    [jsonResponse(200, { ok: true, data: { accepted: true } }), { kind: 'failed', status: 200 }],
    [jsonResponse(204, {}), { kind: 'failed', status: 204 }],
    [jsonResponse(429, {}), { kind: 'failed', status: 429 }],
  ]
  for (const [response, expected] of cases) {
    const result = await exports.retryIngressBinding(() => Promise.resolve(response))
    assert.deepEqual(plain(result), expected, 'status ' + response.status)
    assert.ok(!JSON.stringify(result).includes(secret), 'result must not echo raw response: ' + response.status)
  }
  assert.deepEqual(plain(await exports.retryIngressBinding(() => Promise.resolve({}))), { kind: 'failed', status: 0 })
  assert.deepEqual(plain(await exports.retryIngressBinding(() => Promise.reject(new Error('offline raw ' + secret)))), { kind: 'network' })
  assert.deepEqual(plain(await exports.retryIngressBinding(() => { throw new Error('sync raw ' + secret) })), { kind: 'network' })
  assert.deepEqual(plain(await exports.retryIngressBinding(null)), { kind: 'network' })
})

test('normalizeConfiguredOrigin 仅用于同值 pair 比较：严格按 new URL(...).origin 归一化，解析失败或非 http(s) 返回 null', () => {
  const { exports } = loadClient()
  const equalPairs = [
    ['https://entry.example.test:19555', 'https://entry.example.test:19555'],
    ['HTTPS://Entry.Example.Test:19555/', 'https://entry.example.test:19555'],
    ['https://entry.example.test:443/', 'https://entry.example.test'],
    ['  http://entry.example.test:80  ', 'http://entry.example.test'],
    ['http://entry.example.test:8080', 'http://entry.example.test:8080'],
    ['http://127.0.0.1:19555', 'http://127.0.0.1:19555'],
    ['https://entry.example.test:19555/path?x=1#frag', 'https://entry.example.test:19555'],
    ['https://user:pass@entry.example.test:19555/path', 'https://entry.example.test:19555'],
    ['https://entry.example.test:19555//', 'https://entry.example.test:19555'],
    ['https://entry.example.test:0', 'https://entry.example.test:0'],
  ]
  for (const [raw, expected] of equalPairs) assert.equal(exports.normalizeConfiguredOrigin(raw), expected, raw)
  for (const bad of [null, undefined, 42, '', '   ', 'entry.example.test:19555', 'ftp://entry.example.test:19555', 'javascript:alert(1)', 'https://entry.example.test:65536', 'https://entry.example.test:abc', 'not a url']) {
    assert.equal(exports.normalizeConfiguredOrigin(bad), null, 'reject ' + String(bad))
  }
})

test('EADDRINUSE 后释放并同值再次保存：先一次 mutate（no-op accepted）再 POST retry(202)，retry 完成才启动轮询；仅真实同端口 listening 才成功，单飞防重复', async () => {
  const target = ENTRY_TARGET
  const rawConfiguredUrl = 'HTTPS://Entry.Example.Test:19555/'
  const inUse = makeIngressStatus({
    state: 'error',
    listener: null,
    public_url: target,
    last_error: { code: 'EADDRINUSE', message: 'listen EADDRINUSE secret ' + OLD_KEY },
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: rawConfiguredUrl } }),
  })
  const starting = makeIngressStatus({
    state: 'starting',
    listener: null,
    public_url: target,
    last_error: null,
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: rawConfiguredUrl } }),
  })
  const recovered = makeIngressStatus({
    public_url: target,
    listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' },
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: target } }),
  })
  const responses = [inUse, starting, recovered]
  let statusCalls = 0
  const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
  const retryPending = deferred()
  let retryCalls = 0
  const retryFetch = () => { retryCalls++; return retryPending.promise }
  const fc = createForm({ revision: 71 })
  // 真实 DSH 对同值 set 为 no-op：接受但不推进 revision、不触发事件。
  fc.onMutate(() => Promise.resolve(true))
  const s = mountSettings({ fetch: KEY_OK, statusFetch, retryFetch, formController: fc })
  await s.view.settle()
  let u = ui(s.view)
  assert.equal(statusCalls, 1)
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'error')
  assert.equal(u.loginUrl, undefined)
  assert.equal(textOf(u.targetPort), '19555')
  assert.equal(u.portInput.props.disabled, false)
  u.portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  u = ui(s.view)
  assert.equal(u.portInput.props.value, '19555')
  assert.equal(u.savePort.props.disabled, false)
  // 同一渲染帧重复触发：同步单飞标志必须只允许一次 mutate / 一次 retry。
  u.savePort.props.onClick()
  u.savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.deepEqual(plain(fc.mutateCalls[0].ops), [
    { op: 'set', path: ['jdxb', 'ingressPort'], value: 19555 },
    { op: 'set', path: ['jdxb', 'publicUrl'], value: target },
  ])
  assert.equal(fc.mutateCalls[0].expectedRevision, 71)
  assert.equal(s.retryFetchCalls.length, 1)
  assert.equal(retryCalls, 1)
  assert.equal(s.retryFetchCalls[0].url, '/jdxb-remote/api/ingress/retry')
  assert.deepEqual(plain(s.retryFetchCalls[0].options), { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
  assert.equal(Object.prototype.hasOwnProperty.call(s.retryFetchCalls[0].options, 'body'), false)
  assert.ok(!JSON.stringify(s.retryFetchCalls).includes(OLD_KEY))
  assert.equal(statusCalls, 1, 'no status poll while retry response is still pending')
  assert.deepEqual(s.client.pendingDelays(), [8000], 'only the overall deadline runs before retry settles; the next poll is not scheduled yet')
  assert.equal(s.client.timers.size, 1)
  const originalDeadlineId = [...s.client.timers.keys()][0]
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'switching')
  assert.equal(u.loginUrl, undefined)
  assert.equal(u.copy.props.disabled, true)
  assert.equal(u.retryWarning, undefined)
  assert.equal(u.savePort.props.disabled, true)
  assert.equal(u.portInput.props.disabled, true)
  // retry 未返回前再次点击/输入全部忽略。
  u.savePort.props.onClick()
  u.savePort.props.onClick()
  u.portInput.props.onChange({ target: { value: '19999' } })
  await s.view.settle(3)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(s.retryFetchCalls.length, 1)
  assert.equal(statusCalls, 1)
  assert.equal(ui(s.view).portInput.props.value, '19555')
  // 202 accepted 只表示宿主已受理：仍不是成功，且此刻才开始原轮询。
  retryPending.resolve(jsonResponse(202, { ok: true, data: { accepted: true } }))
  await s.view.settle()
  assert.equal(s.retryFetchCalls.length, 1)
  assert.equal(statusCalls, 1, 'retry 202 alone does not count as success')
  assert.ok(s.client.timers.has(originalDeadlineId), 'retry completion keeps the original deadline timer; budget is not reset or extended')
  assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000])
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'switching')
  assert.equal(u.retryWarning, undefined)
  ui(s.view).savePort.props.onClick()
  await s.view.settle(3)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(s.retryFetchCalls.length, 1)
  // 第一次轮询 starting：仍未成功。
  let tick = s.client.runEarliestTimer()
  assert.equal(tick.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 2)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(u.loginUrl, undefined)
  assert.equal(s.retryFetchCalls.length, 1)
  // 第二次轮询同端口 listening + 同 origin：真实成功且无第二次 retry。
  tick = s.client.runEarliestTimer()
  assert.equal(tick.delay, 250)
  await s.view.settle()
  assert.equal(statusCalls, 3)
  u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'applied')
  assert.equal(ingressNoticeText(s.view), '端口已保存并生效：入口正在端口 19555 上监听。')
  assert.equal(textOf(u.loginUrl), target + '/__jdxb/login')
  assert.equal(textOf(u.actualPort), '19555')
  assert.equal(u.retryWarning, undefined)
  assert.equal(s.client.timers.size, 0)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(s.retryFetchCalls.length, 1)
})

test('首次保存、EADDRINUSE 后改到不同端口、configured 同端口但 origin 不同、其他 error 终态：均只 mutate，不调用 retry', async () => {
  const oldOrigin = 'https://entry.example.test:19443'
  const targetA = ENTRY_TARGET
  const targetB = 'https://entry.example.test:19556'
  const oldStatus = makeIngressStatus({ public_url: oldOrigin, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19443, publicUrl: oldOrigin } }) })
  const scenarios = [
    {
      name: 'first-save-from-listening',
      initial: oldStatus,
      input: '19555',
      expectedUrl: targetA,
      finalStatus: makeIngressStatus({ public_url: targetA, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) }),
    },
    {
      name: 'different-port-after-eaddrinuse',
      initial: makeIngressStatus({ state: 'error', listener: null, public_url: targetA, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) }),
      input: '19556',
      expectedUrl: targetB,
      finalStatus: makeIngressStatus({ public_url: targetB, listener: { host: '127.0.0.1', port: 19556, url: 'http://127.0.0.1:19556' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19556, publicUrl: targetB } }) }),
    },
    {
      name: 'same-port-different-configured-origin',
      initial: makeIngressStatus({ state: 'error', listener: null, public_url: targetA, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: 'https://other.example.test:19555' } }) }),
      input: '19555',
      expectedUrl: targetA,
      finalStatus: makeIngressStatus({ public_url: targetA, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) }),
    },
    {
      name: 'other-error-same-configured-pair',
      initial: makeIngressStatus({ state: 'error', listener: null, public_url: targetA, last_error: { code: 'EACCES' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) }),
      input: '19555',
      expectedUrl: targetA,
      finalStatus: makeIngressStatus({ public_url: targetA, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) }),
    },
    {
      name: 'eaddrinuse-state-but-listener-not-null',
      initial: makeIngressStatus({ state: 'error', listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, public_url: targetA, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) }),
      input: '19555',
      expectedUrl: targetA,
      finalStatus: makeIngressStatus({ public_url: targetA, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) }),
    },
  ]
  for (const sc of scenarios) {
    let statusCalls = 0
    const statusFetch = () => Promise.resolve(ingressStatusResponse(statusCalls++ === 0 ? sc.initial : sc.finalStatus))
    const fc = createForm({ revision: 80 })
    fc.onMutate((ops, revision) => { fc.update({ revision: revision + 1 }); return Promise.resolve(true) })
    const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
    await s.view.settle()
    assert.equal(statusCalls, 1, sc.name)
    ui(s.view).portInput.props.onChange({ target: { value: sc.input } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(fc.mutateCalls.length, 1, sc.name)
    assert.deepEqual(plain(fc.mutateCalls[0].ops), [
      { op: 'set', path: ['jdxb', 'ingressPort'], value: Number(sc.input) },
      { op: 'set', path: ['jdxb', 'publicUrl'], value: sc.expectedUrl },
    ], sc.name)
    assert.equal(fc.mutateCalls[0].expectedRevision, 80, sc.name)
    assert.equal(s.retryFetchCalls.length, 0, sc.name + ': must not call retry endpoint')
    assert.equal(statusCalls, 1, sc.name + ': normal poll timer only, no immediate status request')
    assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000], sc.name)
    const tick = s.client.runEarliestTimer()
    assert.equal(tick.delay, 250, sc.name)
    await s.view.settle()
    assert.equal(statusCalls, 2, sc.name)
    const u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok', sc.name)
    assert.equal(textOf(u.loginUrl), sc.expectedUrl + '/__jdxb/login', sc.name)
    assert.equal(textOf(u.actualPort), String(Number(sc.input)), sc.name)
    assert.equal(s.retryFetchCalls.length, 0, sc.name)
    assert.equal(s.client.timers.size, 0, sc.name)
  }
})

test('retry 返回 401/403/404/405/409/非202/网络失败：只显示固定安全本地化提示并继续原轮询；不得凭 mutate true 报成功，不泄漏响应原文/密钥，终态清除提示', async () => {
  const target = ENTRY_TARGET
  const rawBody = 'RAW_RETRY_RESPONSE_BODY ' + OLD_KEY
  const inUse = makeIngressStatus({
    state: 'error',
    listener: null,
    public_url: target,
    last_error: { code: 'EADDRINUSE', message: 'still occupied ' + OLD_KEY },
    ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: target } }),
  })
  const failures = [
    { name: '401', warningKind: 'forbidden', retryFetch: () => Promise.resolve(jsonResponse(401, { ok: false, error: { code: 'UNAUTHORIZED', message: rawBody } })) },
    { name: '403', warningKind: 'forbidden', retryFetch: () => Promise.resolve(jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: rawBody } })) },
    { name: '404', warningKind: 'unsupported', retryFetch: () => Promise.resolve(jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: rawBody } })) },
    { name: '405', warningKind: 'failed', retryFetch: () => Promise.resolve(jsonResponse(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: rawBody } })) },
    { name: '409', warningKind: 'failed', retryFetch: () => Promise.resolve(jsonResponse(409, { ok: false, error: { code: 'JDXB_INGRESS_RETRY_NOT_APPLICABLE', message: rawBody } })) },
    { name: '500', warningKind: 'failed', retryFetch: () => Promise.resolve(jsonResponse(500, { ok: false, error: { message: rawBody } })) },
    { name: '200-non202', warningKind: 'failed', retryFetch: () => Promise.resolve(jsonResponse(200, { ok: true, data: { accepted: true, message: rawBody } })) },
    { name: '204-non202', warningKind: 'failed', retryFetch: () => Promise.resolve(jsonResponse(204, { message: rawBody })) },
    { name: 'network-reject', warningKind: 'network', retryFetch: () => Promise.reject(new Error('offline raw ' + rawBody)) },
    { name: 'sync-throw', warningKind: 'network', retryFetch: () => { throw new Error('sync raw ' + rawBody) } },
  ]
  for (const sc of failures) {
    let statusCalls = 0
    const statusFetch = () => Promise.resolve(ingressStatusResponse(statusCalls++ === 0 ? inUse : inUse))
    const fc = createForm({ revision: 90 })
    fc.onMutate(() => Promise.resolve(true))
    const s = mountSettings({ fetch: KEY_OK, statusFetch, retryFetch: sc.retryFetch, formController: fc })
    await s.view.settle()
    const zh = messagesOf(s, 'zh')
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(fc.mutateCalls.length, 1, sc.name)
    assert.equal(s.retryFetchCalls.length, 1, sc.name)
    assert.equal(s.retryFetchCalls[0].url, '/jdxb-remote/api/ingress/retry', sc.name)
    assert.equal(statusCalls, 1, sc.name + ': no GET before retry settles')
    let u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending', sc.name)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'switching', sc.name)
    assert.equal(u.retryWarning !== undefined, true, sc.name + ': safe warning shown')
    assert.equal(u.retryWarning.props['data-jdxb-ingress-retry-warning'], sc.warningKind, sc.name)
    assert.equal(textOf(u.retryWarning), zh['ingress.retry.failed'], sc.name)
    assert.equal(textOf(u.retryWarning), '同值重试请求未获接受，可能没有本机权限、插件版本不支持或服务暂不可用；仍在等待入口状态确认。', sc.name)
    assert.equal(u.loginUrl, undefined, sc.name)
    assert.equal(u.copy.props.disabled, true, sc.name)
    assert.notEqual(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok', sc.name)
    assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000], sc.name + ': original poll still scheduled with one shared budget')
    assert.ok(!textOf(s.view.tree).includes(rawBody), sc.name + ': raw response/exception body never rendered')
    assert.ok(!textOf(s.view.tree).includes(OLD_KEY), sc.name)
    // 随后 GET 仍是 error/EADDRINUSE：新终态失败，不是成功；warning 由终态通知替代。
    const tick = s.client.runEarliestTimer()
    assert.equal(tick.delay, 250, sc.name)
    await s.view.settle()
    assert.equal(statusCalls, 2, sc.name)
    assert.equal(s.retryFetchCalls.length, 1, sc.name + ': no automatic second retry POST')
    assert.equal(fc.mutateCalls.length, 1, sc.name)
    assert.equal(s.client.timers.size, 0, sc.name)
    u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'error', sc.name)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'in-use', sc.name)
    assert.equal(u.retryWarning, undefined, sc.name + ': terminal notice replaces retry warning')
    assert.equal(u.loginUrl, undefined, sc.name)
    assert.equal(u.copy.props.disabled, true, sc.name)
    assert.doesNotMatch(ingressNoticeText(s.view), /端口已保存并生效|保存成功|已生效/, sc.name)
    assert.ok(!textOf(s.view.tree).includes(rawBody), sc.name)
    assert.ok(!textOf(s.view.tree).includes(OLD_KEY), sc.name)
  }
})

test('retry 非202 后仍只认实际 status：真实同端口 listening 才成功并清除提示；HTTP 失败后持续 starting 则共享预算到 8000ms 明确超时（英文文案）', async () => {
  const target = ENTRY_TARGET
  const inUse = makeIngressStatus({ state: 'error', listener: null, public_url: target, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: target } }) })
  const recovered = makeIngressStatus({ public_url: target, listener: { host: '127.0.0.1', port: 19555, url: 'http://127.0.0.1:19555' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: target } }) })
  // A: retry 503 拒绝，但实际 status 随后真实 listening 目标 → 以真实 status 为准成功。
  {
    let statusCalls = 0
    const responses = [inUse, recovered]
    const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
    const retryFetch = () => Promise.resolve(jsonResponse(503, { ok: false, error: { message: 'RAW503' } }))
    const fc = createForm({ revision: 95 })
    fc.onMutate(() => Promise.resolve(true))
    const s = mountSettings({ fetch: KEY_OK, statusFetch, retryFetch, formController: fc })
    await s.view.settle()
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    let u = ui(s.view)
    assert.equal(s.retryFetchCalls.length, 1)
    assert.equal(statusCalls, 1)
    assert.equal(u.retryWarning.props['data-jdxb-ingress-retry-warning'], 'failed')
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
    const tick = s.client.runEarliestTimer()
    assert.equal(tick.delay, 250)
    await s.view.settle()
    assert.equal(statusCalls, 2)
    assert.equal(s.retryFetchCalls.length, 1)
    u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'applied')
    assert.equal(u.retryWarning, undefined)
    assert.equal(textOf(u.loginUrl), target + '/__jdxb/login')
    assert.equal(textOf(u.actualPort), '19555')
    assert.equal(s.client.timers.size, 0)
    assert.ok(!textOf(s.view.tree).includes('RAW503'))
  }
  // B: retry 405，随后 status 一直 starting：不报成功，8000ms 共享预算到点明确超时。
  {
    const starting = makeIngressStatus({ state: 'starting', listener: null, public_url: target, last_error: null, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: target } }) })
    let statusCalls = 0
    const statusFetch = () => {
      statusCalls++
      if (statusCalls === 1) return Promise.resolve(ingressStatusResponse(inUse))
      if (statusCalls === 33) return Promise.resolve(ingressStatusResponse(inUse))
      return Promise.resolve(ingressStatusResponse(starting))
    }
    const retryFetch = () => Promise.resolve(jsonResponse(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'raw405' } }))
    const fc = createForm({ revision: 96 })
    fc.onMutate(() => Promise.resolve(true))
    const s = mountSettings({ locale: createMockLocale('en'), fetch: KEY_OK, statusFetch, retryFetch, formController: fc })
    await s.view.settle()
    const en = messagesOf(s, 'en')
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    let u = ui(s.view)
    assert.equal(s.retryFetchCalls.length, 1)
    assert.equal(u.retryWarning.props['data-jdxb-ingress-retry-warning'], 'failed')
    assert.equal(textOf(u.retryWarning), en['ingress.retry.failed'])
    assert.match(textOf(u.retryWarning), /same-value retry request was not accepted/)
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    assert.ok(!textOf(s.view.tree).includes('raw405'))
    assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000])
    for (let i = 0; i < 31; i++) {
      const tick = s.client.runEarliestTimer()
      assert.equal(tick.delay, 250, 'poll ' + (i + 1))
      await s.view.settle()
      u = ui(s.view)
      assert.equal(statusCalls, 2 + i, 'poll ' + (i + 1))
      assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending', 'poll ' + (i + 1))
      assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'switching', 'poll ' + (i + 1))
      assert.equal(u.retryWarning.props['data-jdxb-ingress-retry-warning'], 'failed', 'poll ' + (i + 1) + ': warning persists while status remains in progress')
      assert.equal(textOf(u.retryWarning), en['ingress.retry.failed'], 'poll ' + (i + 1))
      assert.equal(u.loginUrl, undefined, 'poll ' + (i + 1))
      assert.equal(u.copy.props.disabled, true, 'poll ' + (i + 1))
      assert.doesNotMatch(textOf(s.view.tree), CJK, 'poll ' + (i + 1))
      assert.equal(s.retryFetchCalls.length, 1, 'no automatic repeated retry POST')
    }
    assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000], 'budget still the original single deadline, never reset by retry/polls')
    const deadlineTick = s.client.runTimerWithDelay(8000)
    assert.ok(deadlineTick)
    assert.equal(deadlineTick.delay, 8000)
    await s.view.settle()
    assert.equal(statusCalls, 33, '31 polls + initial read + one post-timeout refresh')
    u = ui(s.view)
    assert.equal(s.client.timers.size, 0)
    assert.equal(fc.mutateCalls.length, 1)
    assert.equal(s.retryFetchCalls.length, 1)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'timeout')
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'timeout')
    assert.equal(ingressNoticeText(s.view), en['ingress.notice.timeout'].replace('{port}', '19555'))
    assert.match(ingressNoticeText(s.view), /timed out/i)
    assert.doesNotMatch(ingressNoticeText(s.view), /Port saved|saved and active|Saved successfully|is active/i)
    assert.equal(u.retryWarning, undefined, 'timeout notice replaces warning')
    assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'error')
    assert.equal(ingressStatusText(s.view), en['ingress.status.errorInUse'].replace('{port}', '19555'))
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.copy.props.disabled, true)
    assert.doesNotMatch(textOf(s.view.tree), CJK)
    assert.ok(!textOf(s.view.tree).includes('raw405'))
  }
})

test('retry 挂起与共享预算：8000ms 到点明确超时、不延长/重置预算；迟到 retry 响应在超时后不调度轮询/不告警/不覆盖超时结果', async () => {
  const target = ENTRY_TARGET
  const inUse = makeIngressStatus({ state: 'error', listener: null, public_url: target, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: target } }) })
  let statusCalls = 0
  const statusFetch = () => { statusCalls++; return Promise.resolve(ingressStatusResponse(inUse)) }
  const hung = deferred()
  let retryCalls = 0
  const retryFetch = () => { retryCalls++; return hung.promise }
  const fc = createForm({ revision: 100 })
  fc.onMutate(() => Promise.resolve(true))
  const s = mountSettings({ fetch: KEY_OK, statusFetch, retryFetch, formController: fc })
  await s.view.settle()
  const zh = messagesOf(s, 'zh')
  ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
  await s.view.settle(2)
  ui(s.view).savePort.props.onClick()
  await s.view.settle()
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(retryCalls, 1)
  assert.equal(statusCalls, 1)
  assert.equal(s.client.timers.size, 1)
  assert.deepEqual(s.client.pendingDelays(), [8000], 'only one original deadline timer while retry hangs')
  const deadlineId = [...s.client.timers.keys()][0]
  let u = ui(s.view)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
  assert.equal(u.retryWarning, undefined)
  const deadlineTick = s.client.runTimerWithDelay(8000)
  assert.ok(deadlineTick)
  assert.equal(deadlineTick.id, deadlineId, 'same original deadline fires; retry did not extend or reset budget')
  await s.view.settle()
  assert.equal(statusCalls, 2, 'one post-timeout refresh read only')
  u = ui(s.view)
  assert.equal(s.client.timers.size, 0)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'timeout')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'timeout')
  assert.equal(ingressNoticeText(s.view), zh['ingress.notice.timeout'].replace('{port}', '19555'))
  assert.match(ingressNoticeText(s.view), /切换超时/)
  assert.doesNotMatch(ingressNoticeText(s.view), /端口已保存并生效|保存成功|已生效/)
  assert.equal(u.retryWarning, undefined)
  assert.equal(u.loginUrl, undefined)
  assert.equal(u.copy.props.disabled, true)
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'error')
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(retryCalls, 1)
  // retry 迟到返回 202：超时结果保持不变，不调度轮询/不产生告警/不变成成功。
  hung.resolve(jsonResponse(202, { ok: true, data: { accepted: true } }))
  await s.view.settle()
  u = ui(s.view)
  assert.equal(statusCalls, 2, 'late retry response triggers no status poll')
  assert.equal(retryCalls, 1)
  assert.equal(s.client.timers.size, 0)
  assert.equal(fc.mutateCalls.length, 1)
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'timeout')
  assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'timeout')
  assert.equal(u.retryWarning, undefined)
  assert.equal(u.loginUrl, undefined)
  assert.equal(u.entryStatus.props['data-jdxb-ingress-status'], 'error')
})

test('卸载使挂起的 retry 响应失效并清理截止计时器；超时后新尝试与旧 retry 迟到结果隔离，旧成功/告警不得覆盖新目标', async () => {
  const targetA = ENTRY_TARGET
  const targetB = 'https://entry.example.test:19556'
  const inUseA = makeIngressStatus({ state: 'error', listener: null, public_url: targetA, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: targetA } }) })
  // A: 卸载时 retry 仍挂起。
  {
    let statusCalls = 0
    const statusFetch = () => { statusCalls++; return Promise.resolve(ingressStatusResponse(inUseA)) }
    const late = deferred()
    let retryCalls = 0
    const retryFetch = () => { retryCalls++; return late.promise }
    const fc = createForm({ revision: 101 })
    fc.onMutate(() => Promise.resolve(true))
    const s = mountSettings({ fetch: KEY_OK, statusFetch, retryFetch, formController: fc })
    await s.view.settle()
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(fc.mutateCalls.length, 1)
    assert.equal(s.retryFetchCalls.length, 1)
    assert.equal(statusCalls, 1)
    assert.deepEqual(s.client.pendingDelays(), [8000])
    assert.equal(ui(s.view).ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
    const rendersBefore = s.view.instance.renders
    const treeBefore = s.view.tree
    const clearedBefore = s.client.cleared.length
    s.view.unmount()
    assert.equal(s.client.timers.size, 0, 'deadline timer cleared on unmount')
    assert.ok(s.client.cleared.length > clearedBefore)
    late.resolve(jsonResponse(202, { ok: true, data: { accepted: true } }))
    await s.view.settle()
    assert.equal(s.view.instance.renders, rendersBefore, 'late retry after unmount never renders')
    assert.equal(s.view.tree, treeBefore)
    assert.equal(s.client.timers.size, 0, 'late retry after unmount never schedules polling')
    assert.equal(statusCalls, 1)
    assert.equal(s.retryFetchCalls.length, 1)
    assert.equal(retryCalls, 1)
  }
  // B: 第一次同值 retry 挂起 → 8000ms 超时 → 新尝试改到端口 B → 旧 retry 迟到 202 被忽略，新目标真实 listening 才成功。
  {
    const recoveredB = makeIngressStatus({ public_url: targetB, listener: { host: '127.0.0.1', port: 19556, url: 'http://127.0.0.1:19556' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19556, publicUrl: targetB } }) })
    const responses = [inUseA, inUseA, recoveredB]
    let statusCalls = 0
    const statusFetch = () => Promise.resolve(ingressStatusResponse(responses[Math.min(statusCalls++, responses.length - 1)]))
    const oldRetry = deferred()
    const retryFetch = () => oldRetry.promise
    const fc = createForm({ revision: 110 })
    fc.onMutate((ops, revision) => {
      if (fc.mutateCalls.length === 2) fc.update({ revision: revision + 1 })
      return Promise.resolve(true)
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch, retryFetch, formController: fc })
    await s.view.settle()
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    assert.equal(fc.mutateCalls.length, 1)
    assert.equal(s.retryFetchCalls.length, 1)
    assert.equal(statusCalls, 1)
    assert.deepEqual(s.client.pendingDelays(), [8000])
    const deadlineTick = s.client.runTimerWithDelay(8000)
    assert.ok(deadlineTick)
    await s.view.settle()
    assert.equal(statusCalls, 2, 'post-timeout refresh read')
    let u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'timeout')
    assert.equal(u.retryWarning, undefined)
    assert.equal(s.client.timers.size, 0)
    // 新尝试：改到不同端口 B（不再满足同 pair 重试条件，不调用 retry）。
    ui(s.view).portInput.props.onChange({ target: { value: '19556' } })
    await s.view.settle(2)
    u = ui(s.view)
    assert.equal(u.portInput.props.value, '19556')
    assert.equal(u.savePort.props.disabled, false)
    assert.equal(u.ingressNotice, undefined)
    u.savePort.props.onClick()
    await s.view.settle()
    assert.equal(fc.mutateCalls.length, 2)
    assert.equal(fc.mutateCalls[1].expectedRevision, 110)
    assert.deepEqual(plain(fc.mutateCalls[1].ops), [
      { op: 'set', path: ['jdxb', 'ingressPort'], value: 19556 },
      { op: 'set', path: ['jdxb', 'publicUrl'], value: targetB },
    ])
    assert.equal(s.retryFetchCalls.length, 1, 'new attempt for a different pair must not call retry')
    assert.equal(statusCalls, 2)
    u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
    assert.match(ingressNoticeText(s.view), /19556/)
    assert.deepEqual(s.client.pendingDelays().sort((a, b) => a - b), [250, 8000])
    // 旧尝试的迟到 retry 响应 202：不得调度新轮询、不得产生告警或成功。
    oldRetry.resolve(jsonResponse(202, { ok: true, data: { accepted: true } }))
    await s.view.settle()
    assert.equal(statusCalls, 2, 'late old retry schedules no status poll')
    assert.equal(s.retryFetchCalls.length, 1)
    assert.equal(s.client.timers.size, 2, 'new attempt keeps its own interval + deadline')
    u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'pending')
    assert.match(ingressNoticeText(s.view), /19556/)
    assert.equal(u.retryWarning, undefined)
    assert.equal(u.loginUrl, undefined)
    assert.equal(u.copy.props.disabled, true)
    // 新尝试轮询到 B 的真实 listening 才成功。
    const tick = s.client.runEarliestTimer()
    assert.equal(tick.delay, 250)
    await s.view.settle()
    assert.equal(statusCalls, 3)
    u = ui(s.view)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok')
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], 'applied')
    assert.equal(ingressNoticeText(s.view), '端口已保存并生效：入口正在端口 19556 上监听。')
    assert.equal(textOf(u.loginUrl), targetB + '/__jdxb/login')
    assert.equal(textOf(u.actualPort), '19556')
    assert.equal(u.retryWarning, undefined)
    assert.equal(s.client.timers.size, 0)
    assert.equal(fc.mutateCalls.length, 2)
    assert.equal(s.retryFetchCalls.length, 1)
  }
})

test('同 pair error 状态下 mutate 返回 false 或 reject：不调用 retry、不启动轮询/不报成功，保留输入', async () => {
  const target = ENTRY_TARGET
  const inUse = makeIngressStatus({ state: 'error', listener: null, public_url: target, last_error: { code: 'EADDRINUSE' }, ingress_settings: makeIngressSettings({ configured: { ingressPort: 19555, publicUrl: target } }) })
  for (const failure of ['false', 'reject']) {
    let statusCalls = 0
    const statusFetch = () => { statusCalls++; return Promise.resolve(ingressStatusResponse(inUse)) }
    const fc = createForm({ revision: 140 })
    fc.onMutate((ops, revision) => {
      if (failure === 'false') { fc.update({ revision: revision + 1 }); return Promise.resolve(false) }
      return Promise.reject(new Error('mutate rejected raw ' + OLD_KEY))
    })
    const s = mountSettings({ fetch: KEY_OK, statusFetch, formController: fc })
    await s.view.settle()
    ui(s.view).portInput.props.onChange({ target: { value: '19555' } })
    await s.view.settle(2)
    ui(s.view).savePort.props.onClick()
    await s.view.settle()
    const u = ui(s.view)
    assert.equal(fc.mutateCalls.length, 1, failure)
    assert.equal(fc.mutateCalls[0].expectedRevision, 140, failure)
    assert.equal(s.retryFetchCalls.length, 0, failure + ': retry POST only after mutate resolves true')
    assert.equal(statusCalls, 1, failure)
    assert.equal(s.client.timers.size, 0, failure)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-notice'], 'error', failure)
    assert.equal(u.ingressNotice.props['data-jdxb-ingress-outcome'], failure === 'false' ? 'refused' : 'rejected', failure)
    assert.equal(u.retryWarning, undefined, failure)
    assert.notEqual(u.ingressNotice.props['data-jdxb-ingress-notice'], 'ok', failure)
    assert.equal(u.portInput.props.value, '19555', failure)
    assert.equal(u.savePort.props.disabled, false, failure)
    assert.ok(!textOf(s.view.tree).includes('mutate rejected raw'), failure)
  }
})
