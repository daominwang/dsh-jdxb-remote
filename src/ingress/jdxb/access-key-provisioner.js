// 新装/完全无密钥来源时的启动后自动生成与持久化（DSH configEditor）。
// 约束：绝不在 apply 内等待 edit；仅当插件激活且宿主就绪后在宏任务中单飞执行；
// 锁内复查已有来源；写失败丢弃候选，绝不把未持久化的临时密钥发布给 ingress。
import crypto from 'node:crypto'
import {
  generateAccessSecret,
  hasAnyConfiguredSource,
  readManagedAccessSecret,
  persistFailedError,
} from './access-key.js'

const ACTIVE_FIBER_STATE = 2
const RETRY_DELAY_MS = 25
const WAIT_TIMEOUT_MS = 10000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeGet(ctx, name) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

function safeFiber(ctx) {
  try {
    return ctx && typeof ctx === 'object' ? ctx.fiber : undefined
  } catch {
    return undefined
  }
}

/** 当前宿主是否具备 DSH 配置生命周期能力（appReady / configEditor / fiber 任一可探测）。 */
export function canAutoProvision(ctx) {
  if (!ctx || typeof ctx !== 'object') return false
  if (safeGet(ctx, 'appReady') !== undefined && safeGet(ctx, 'appReady') !== null) return true
  if (safeGet(ctx, 'configEditor') !== undefined && safeGet(ctx, 'configEditor') !== null) return true
  const fiber = safeFiber(ctx)
  return fiber !== undefined && fiber !== null && typeof fiber === 'object'
}

function fiberActive(ctx) {
  const fiber = safeFiber(ctx)
  if (fiber === undefined || fiber === null) return true
  if (typeof fiber !== 'object') return false
  if (fiber.state !== ACTIVE_FIBER_STATE) return false
  if (fiber.uid === null || fiber.uid === undefined) return false
  if (!fiber.entry || typeof fiber.entry !== 'object') return false
  return true
}

/**
 * @param {{ ctx: object, jdxb: object, env?: () => object, onSettled?: (outcome: object) => void, randomBytes?: Function, retryDelayMs?: number, waitTimeoutMs?: number }} options
 * outcome: { status: 'persisted', entry: { secret, source:'managed' } } | { status:'existing' } | { status:'failed', error } | { status:'cancelled' }
 */
export function createAccessKeyProvisioner({
  ctx,
  jdxb,
  env = () => process.env,
  onSettled,
  randomBytes = crypto.randomBytes,
  retryDelayMs = RETRY_DELAY_MS,
  waitTimeoutMs = WAIT_TIMEOUT_MS,
} = {}) {
  let started = false
  let cancelled = false
  let settled = false
  let attemptStarted = false
  let triggerTimer = null
  let retryTimer = null
  let deadlineTimer = null
  let cancelReady = null
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  function clearTimer(timer) {
    if (timer === null) return
    try { clearTimeout(timer) } catch { /* ignore */ }
  }
  function releaseReady() {
    const off = cancelReady
    cancelReady = null
    if (typeof off === 'function') {
      try { off() } catch { /* ignore */ }
    }
  }
  function failure() {
    return { status: 'failed', error: persistFailedError() }
  }
  function finish(outcome) {
    if (settled) return
    settled = true
    clearTimer(triggerTimer); triggerTimer = null
    clearTimer(retryTimer); retryTimer = null
    clearTimer(deadlineTimer); deadlineTimer = null
    releaseReady()
    try { onSettled?.(outcome) } catch { /* 调用方状态处理失败不得抛出未捕获异常 */ }
    resolveDone(outcome)
  }
  function scheduleAttempt(delay) {
    if (settled || cancelled || attemptStarted) return
    clearTimer(retryTimer)
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!settled && !cancelled) begin()
    }, delay)
  }
  function begin() {
    if (settled || cancelled || attemptStarted) return
    if (!fiberActive(ctx)) {
      scheduleAttempt(retryDelayMs)
      return
    }
    attemptStarted = true
    clearTimer(retryTimer); retryTimer = null
    Promise.resolve().then(attempt).catch(() => { finish(failure()) })
  }

  async function attempt() {
    if (cancelled || settled) return
    const editor = safeGet(ctx, 'configEditor')
    const fiber = safeFiber(ctx)
    const entry = fiber && typeof fiber === 'object' ? fiber.entry : undefined
    if (!editor || typeof editor.edit !== 'function' || !entry || typeof entry !== 'object') {
      finish(failure())
      return
    }
    let candidate = null
    let skipped = false
    let callbackFailed = false
    try {
      await editor.edit(entry, (current, inherited) => {
        if (cancelled || settled) {
          skipped = true
          candidate = null
          return current
        }
        try {
          const envNow = typeof env === 'function' ? env() : env
          const currentJdxb = isPlainObject(current) && Object.prototype.hasOwnProperty.call(current, 'jdxb') ? current.jdxb : undefined
          const inheritedJdxb = isPlainObject(inherited) && Object.prototype.hasOwnProperty.call(inherited, 'jdxb') ? inherited.jdxb : undefined
          if (hasAnyConfiguredSource([currentJdxb, inheritedJdxb, jdxb], envNow)) {
            skipped = true
            candidate = null
            return current
          }
          const base = isPlainObject(current) ? current : {}
          if (Object.prototype.hasOwnProperty.call(base, 'jdxb') && base.jdxb !== undefined && base.jdxb !== null && !isPlainObject(base.jdxb)) {
            throw new Error('jdxb config must be an object')
          }
          const baseJdxb = isPlainObject(base.jdxb) ? base.jdxb : {}
          const secret = generateAccessSecret(randomBytes)
          candidate = secret
          // 展开 current/jdxb 以保留既有 legacy 字段与未知旧字段。
          return { ...base, jdxb: { ...baseJdxb, managedAccessSecret: secret } }
        } catch (err) {
          callbackFailed = true
          candidate = null
          throw err
        }
      })
    } catch {
      candidate = null
      finish(failure())
      return
    }
    if (cancelled || settled) {
      candidate = null
      finish({ status: 'cancelled' })
      return
    }
    if (callbackFailed) {
      candidate = null
      finish(failure())
      return
    }
    if (skipped) {
      candidate = null
      finish({ status: 'existing' })
      return
    }
    if (candidate === null) {
      finish(failure())
      return
    }
    // 仅在 edit resolve 且同一个 volatile 引用确实已更新为候选值后才发布。
    let published = readManagedAccessSecret(jdxb)
    if (!(published.present && published.value === candidate)) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (cancelled || settled) {
        candidate = null
        finish({ status: 'cancelled' })
        return
      }
      published = readManagedAccessSecret(jdxb)
    }
    if (!(published.present && published.value === candidate)) {
      candidate = null
      finish(failure())
      return
    }
    const secret = candidate
    candidate = null
    finish({ status: 'persisted', entry: { secret, source: 'managed' } })
  }

  function start() {
    if (started || settled || cancelled) return done
    started = true
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null
      finish(failure())
    }, waitTimeoutMs)
    const appReady = safeGet(ctx, 'appReady')
    let registered = false
    if (appReady && typeof appReady.onReady === 'function') {
      try {
        const off = appReady.onReady(() => {
          if (cancelled || settled || attemptStarted || triggerTimer !== null) return
          // 外层宏任务：即使 onReady 已就绪同步回调，也不在 apply 尚未返回时调用 editor。
          triggerTimer = setTimeout(() => {
            triggerTimer = null
            if (!cancelled && !settled) begin()
          }, 0)
        })
        if (typeof off === 'function') cancelReady = off
        registered = true
      } catch {
        registered = false
      }
    }
    if (!registered) scheduleAttempt(0)
    return done
  }

  function cancel() {
    if (cancelled) return
    cancelled = true
    finish({ status: 'cancelled' })
  }

  return { start, cancel, done }
}
