import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import {
  generateAccessSecret,
  validateAccessSecret,
  readManagedAccessSecret,
  resolveEffectiveAccessKey,
  hasAnyConfiguredSource,
  isManagedAccessSecretUpdate,
  persistFailedError,
  readyKeyView,
  NOT_READY_KEY_VIEW,
  UNAVAILABLE_KEY_VIEW,
  JDXB_SECRET_PERSIST_FAILED,
  JDXB_SECRET_GENERATION_FAILED,
  JDXB_MANAGED_ACCESS_SECRET_KEY,
  ACCESS_KEY_SOURCES,
} from '../../src/ingress/jdxb/access-key.js'
import { validateAccessSecret as configValidate, resolveAccessSecretEntry, readManagedAccessSecretField } from '../../src/ingress/jdxb/config.js'
import { loadJdxbIngressConfig, describeJdxbIngressConfig } from '../../src/ingress/jdxb/index.js'
import * as plugin from '../../index.js'
import { newSecret, isolateJdxbEnv, createVolatile, tempDir, PUBLIC } from './helpers.js'

test('密钥模块：唯一校验器复用 config.js；生成值为 CSPRNG 32 字节 → 64 位小写 hex 且通过校验', () => {
  assert.equal(validateAccessSecret, configValidate, '必须复用同一校验函数')
  assert.equal(JDXB_MANAGED_ACCESS_SECRET_KEY, 'managedAccessSecret')
  assert.deepEqual([...ACCESS_KEY_SOURCES], ['managed', 'legacy-env', 'legacy-config'])
  const seen = new Set()
  for (let i = 0; i < 24; i += 1) {
    const secret = generateAccessSecret()
    assert.equal(typeof secret, 'string')
    assert.match(secret, /^[0-9a-f]{64}$/)
    assert.equal(secret.length, 64)
    assert.equal(validateAccessSecret(secret, 'managedAccessSecret'), secret)
    seen.add(secret)
  }
  assert.equal(seen.size, 24, '每次生成应独立随机')
  const bytes = crypto.randomBytes(32)
  assert.equal(generateAccessSecret(() => bytes), bytes.toString('hex'))
})

test('密钥模块：生成结果极端不合规时安全重试，始终失败则固定错误且不回显候选值', () => {
  const weak = Buffer.alloc(32, 0xab) // 'abab...' 仅 2 种字符
  let calls = 0
  assert.throws(
    () => generateAccessSecret(() => { calls += 1; return weak }),
    (err) => {
      assert.equal(err.code, JDXB_SECRET_GENERATION_FAILED)
      assert.ok(!err.message.includes('abab') && !err.message.includes('ab'.repeat(8)))
      return true
    },
  )
  assert.equal(calls, 4, '有限次重试后 fail closed，不降低门槛')
  const good = crypto.randomBytes(32)
  let n = 0
  const secret = generateAccessSecret(() => (++n === 1 ? weak : good))
  assert.equal(secret, good.toString('hex'))
  assert.equal(n, 2)
  for (const bad of [null, Buffer.alloc(31), Buffer.alloc(33), 'x', 42]) {
    assert.throws(() => generateAccessSecret(() => bad), (err) => err.code === JDXB_SECRET_GENERATION_FAILED && !String(err.message).includes('ab'))
  }
})

test('密钥模块：统一校验规则（长度/空白控制字符/字符种类/熵）且错误不回显候选值', () => {
  const weak = [
    'short-but-random-ABCDEFGH',
    'a'.repeat(64),
    'abcd'.repeat(8),
    'secret'.repeat(6),
    ' '.repeat(32) + 'x',
    newSecret() + ' with space',
    newSecret() + '\u0000',
    newSecret() + '\u007f',
    '\u0001' + newSecret(),
  ]
  for (const candidate of weak) {
    assert.throws(
      () => validateAccessSecret(candidate, 'managedAccessSecret'),
      (err) => {
        assert.equal(err.code, 'JDXB_INGRESS_CONFIG_INVALID')
        assert.match(err.message, /managedAccessSecret/)
        assert.ok(!err.message.includes(candidate))
        assert.ok(!err.message.includes(candidate.slice(0, 10)))
        return true
      },
    )
  }
  for (const bad of [undefined, null, '', 42, {}, [], true]) {
    assert.throws(() => validateAccessSecret(bad, 'managedAccessSecret'), /managedAccessSecret/)
  }
  for (const strong of [crypto.randomBytes(32).toString('hex'), newSecret(), crypto.randomBytes(24).toString('base64')]) {
    assert.equal(validateAccessSecret(strong, 'managedAccessSecret'), strong)
  }
})

test('密钥模块：托管字段兼容 Volatile 引用/普通字符串；空串与缺失等价', () => {
  const s = newSecret()
  assert.deepEqual(readManagedAccessSecret({ managedAccessSecret: s }), { present: true, value: s })
  const v = createVolatile(s)
  assert.equal(v.ref.get(), s)
  assert.deepEqual(readManagedAccessSecret({ managedAccessSecret: v.ref }), { present: true, value: s })
  v.set(undefined)
  assert.deepEqual(readManagedAccessSecret({ managedAccessSecret: v.ref }), { present: false, value: undefined })
  assert.deepEqual(readManagedAccessSecretField({ managedAccessSecret: '' }), { present: false, value: undefined })
  for (const absent of [{}, null, undefined, [], 'str']) assert.deepEqual(readManagedAccessSecret(absent), { present: false, value: undefined })
  for (const invalid of [42, true, {}, [], { get: 1 }, { get() { throw new Error('boom') } }, { get: () => 42 }]) {
    assert.equal(readManagedAccessSecret({ managedAccessSecret: invalid }).present, true, '非空但不可用按存在处理')
  }
})

test('有效密钥优先级：managed > JDXB_ACCESS_SECRET > JDXB_ACCESS_SECRET_FILE > accessSecretFile > accessSecret', (t) => {
  const restoreEnv = isolateJdxbEnv()
  const dir = tempDir('jdxb-key-resolve-')
  t.after(() => { restoreEnv(); fs.rmSync(dir, { recursive: true, force: true }) })
  const envSecret = newSecret()
  const envFileSecret = newSecret()
  const cfgFileSecret = newSecret()
  const inlineSecret = newSecret()
  const managedPlain = newSecret()
  const managedRefValue = newSecret()
  const envFile = path.join(dir, 'env-secret.txt')
  const cfgFile = path.join(dir, 'cfg-secret.txt')
  fs.writeFileSync(envFile, envFileSecret + '\n', { mode: 0o600 })
  fs.writeFileSync(cfgFile, '\r\n' + cfgFileSecret + '\r\n', { mode: 0o600 })
  try {
    assert.equal(resolveEffectiveAccessKey({}, {}), null, '完全无来源')
    assert.deepEqual(resolveEffectiveAccessKey({ accessSecret: inlineSecret }, {}), { secret: inlineSecret, source: 'legacy-config' })
    assert.deepEqual(resolveEffectiveAccessKey({ accessSecretFile: cfgFile, accessSecret: inlineSecret }, {}), { secret: cfgFileSecret, source: 'legacy-config' })
    assert.deepEqual(resolveEffectiveAccessKey({ accessSecretFile: cfgFile, accessSecret: inlineSecret }, { JDXB_ACCESS_SECRET_FILE: envFile }), { secret: envFileSecret, source: 'legacy-env' })
    assert.deepEqual(resolveEffectiveAccessKey({ accessSecretFile: cfgFile, accessSecret: inlineSecret }, { JDXB_ACCESS_SECRET: envSecret, JDXB_ACCESS_SECRET_FILE: envFile }), { secret: envSecret, source: 'legacy-env' })
    // 空环境变量按未设置处理。
    assert.deepEqual(resolveEffectiveAccessKey({ accessSecretFile: cfgFile }, { JDXB_ACCESS_SECRET: '', JDXB_ACCESS_SECRET_FILE: '' }), { secret: cfgFileSecret, source: 'legacy-config' })
    // managed 普通字符串与 Volatile 引用都优先于所有 legacy 来源。
    const fullEnv = { JDXB_ACCESS_SECRET: envSecret, JDXB_ACCESS_SECRET_FILE: envFile }
    assert.deepEqual(resolveEffectiveAccessKey({ managedAccessSecret: managedPlain, accessSecretFile: cfgFile, accessSecret: inlineSecret }, fullEnv), { secret: managedPlain, source: 'managed' })
    const ref = createVolatile(managedRefValue).ref
    assert.deepEqual(resolveEffectiveAccessKey({ managedAccessSecret: ref, accessSecret: inlineSecret }, fullEnv), { secret: managedRefValue, source: 'managed' })
    // 托管字段空串/缺失按未配置处理 → 回落 legacy。
    assert.deepEqual(resolveEffectiveAccessKey({ managedAccessSecret: '', accessSecret: inlineSecret }, fullEnv), { secret: envSecret, source: 'legacy-env' })
    assert.deepEqual(resolveEffectiveAccessKey({ managedAccessSecret: undefined, accessSecret: inlineSecret }, {}), { secret: inlineSecret, source: 'legacy-config' })
    const emptyRef = createVolatile('').ref
    assert.deepEqual(resolveEffectiveAccessKey({ managedAccessSecret: emptyRef, accessSecret: inlineSecret }, {}), { secret: inlineSecret, source: 'legacy-config' })
  } finally {
    restoreEnv()
  }
})

test('有效密钥 fail-closed：非法托管值不回退 legacy、不回显；各 legacy 来源非法也不静默降级', (t) => {
  const restoreEnv = isolateJdxbEnv()
  t.after(restoreEnv)
  const goodLegacy = newSecret()
  const weak = 'abcd'.repeat(16)
  for (const badManaged of [weak, ' '.repeat(32) + 'x', 42, {}, { get: () => weak }]) {
    assert.throws(
      () => resolveEffectiveAccessKey({ managedAccessSecret: badManaged, accessSecret: goodLegacy }, { JDXB_ACCESS_SECRET: goodLegacy }),
      (err) => {
        assert.equal(err.code, 'JDXB_INGRESS_CONFIG_INVALID')
        assert.match(err.message, /managedAccessSecret/)
        assert.ok(!err.message.includes(weak) && !err.message.includes(goodLegacy))
        return true
      },
    )
  }
  assert.throws(() => resolveEffectiveAccessKey({ accessSecret: goodLegacy }, { JDXB_ACCESS_SECRET: weak }), (err) => err.code === 'JDXB_INGRESS_CONFIG_INVALID' && /JDXB_ACCESS_SECRET/.test(err.message) && !err.message.includes(weak))
  const v = createVolatile(undefined)
  v.set(weak)
  assert.throws(() => resolveEffectiveAccessKey({ managedAccessSecret: v.ref, accessSecret: goodLegacy }, {}), /managedAccessSecret/)
  assert.throws(() => resolveEffectiveAccessKey(null, {}), (err) => err.code === 'JDXB_INGRESS_CONFIG_INVALID')
})

test('自动生成前置存在性检查与 volatile 路径判断', () => {
  const s = newSecret()
  assert.equal(hasAnyConfiguredSource([undefined, {}, null], {}), false)
  assert.equal(hasAnyConfiguredSource([{}], { JDXB_ACCESS_SECRET: 'short', JDXB_ACCESS_SECRET_FILE: '' }), true, '存在但非法也算已有来源')
  assert.equal(hasAnyConfiguredSource([{}], { JDXB_ACCESS_SECRET: '', JDXB_ACCESS_SECRET_FILE: 'somewhere' }), true)
  assert.equal(hasAnyConfiguredSource([{}], { JDXB_ACCESS_SECRET: '', JDXB_ACCESS_SECRET_FILE: '' }), false)
  assert.equal(hasAnyConfiguredSource([{ managedAccessSecret: createVolatile(undefined).ref }, {}], {}), false)
  assert.equal(hasAnyConfiguredSource([{ managedAccessSecret: createVolatile('').ref }], {}), false)
  assert.equal(hasAnyConfiguredSource([{ managedAccessSecret: createVolatile(s).ref }], {}), true)
  assert.equal(hasAnyConfiguredSource([{ managedAccessSecret: 42 }], {}), true)
  assert.equal(hasAnyConfiguredSource([{ accessSecret: s }], {}), true)
  assert.equal(hasAnyConfiguredSource([{ accessSecret: '' }], {}), false)
  assert.equal(hasAnyConfiguredSource([{ accessSecretFile: '/tmp/x' }], {}), true)
  assert.equal(hasAnyConfiguredSource([{}, { accessSecret: s }], {}), true, 'inherited 兜底也算')
  assert.equal(isManagedAccessSecretUpdate([['jdxb', 'managedAccessSecret']]), true)
  assert.equal(isManagedAccessSecretUpdate([['jdxb', 'other'], ['jdxb', 'managedAccessSecret']]), true)
  assert.equal(isManagedAccessSecretUpdate(['jdxb.managedAccessSecret']), true)
  assert.equal(isManagedAccessSecretUpdate([['jdxb', 'other']]), false)
  assert.equal(isManagedAccessSecretUpdate([]), false)
  assert.equal(isManagedAccessSecretUpdate(undefined), true, '未知负载按可能变化处理')
})

test('安全视图与 ingress 配置：托管优先、非法 fail-closed、toJSON/describe 不含秘密', () => {
  const restoreEnv = isolateJdxbEnv()
  try {
    const managed = newSecret()
    const inline = newSecret()
    const ref = createVolatile(managed).ref
    const config = loadJdxbIngressConfig({ publicUrl: PUBLIC, managedAccessSecret: ref, accessSecret: inline }, {})
    assert.equal(config.accessSecret, managed)
    assert.ok(!JSON.stringify(config).includes(managed))
    assert.ok(!JSON.stringify(config).includes(inline))
    assert.ok(!JSON.stringify(describeJdxbIngressConfig(config)).includes(managed))
    assert.equal(resolveAccessSecretEntry({ managedAccessSecret: ref, accessSecret: inline }, {}).source, 'managed')
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, managedAccessSecret: 'a'.repeat(64), accessSecret: inline }, {}), (err) => err.code === 'JDXB_INGRESS_CONFIG_INVALID' && !err.message.includes(inline))
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC }, {}), (err) => err.code === 'JDXB_INGRESS_CONFIG_INVALID' && /accessSecret/.test(err.message))
    const view = readyKeyView({ secret: managed, source: 'managed' })
    assert.deepEqual({ ...view }, { status: 'ready', key: managed, source: 'managed' })
    assert.equal(NOT_READY_KEY_VIEW.status, 'not-ready')
    assert.equal(UNAVAILABLE_KEY_VIEW.status, 'unavailable')
    const failed = persistFailedError()
    assert.equal(failed.code, JDXB_SECRET_PERSIST_FAILED)
    assert.ok(Object.isFrozen(failed))
    assert.ok(!failed.message.includes(managed))
  } finally { restoreEnv() }
})

test('Config 导出：纯 Node 无法解析宿主共享包时未定义；解析到 schemastery 时声明托管密钥 role(secret)+volatile 与入口端口/publicUrl volatile 叶子', () => {
  if (plugin.Config === undefined) {
    // 当前仓库无 node_modules：属契约允许的纯 Node 单测降级。
  } else {
    assert.equal(typeof plugin.Config, 'function')
  }
  assert.equal(plugin.name, 'uumit-remote')
  const indexUrl = new URL('../../index.js', import.meta.url).href
  const probe = [
    "import { registerHooks } from 'node:module'",
    "const calls = []",
    "const fake = `const calls = []; globalThis.__schemaCalls = calls; function make(type) { const node = { type, meta: {}, role(r) { calls.push(['role', r]); node.meta.role = r; return node }, volatile() { calls.push(['volatile']); node.meta.volatile = true; return node }, step() { return node }, min() { return node }, max() { return node } }; return node } export default { object(dict) { return { type: 'object', dict } }, string() { return make('string') }, number() { return make('number') } }`",
    "const source = 'data:text/javascript,' + encodeURIComponent(fake).replace(/#/g, '%23')",
    "registerHooks({ resolve(specifier, context, nextResolve) { if (specifier === '@deepseek-ai/schemastery') return { url: source, shortCircuit: true }; return nextResolve(specifier, context) } })",
    "const plugin = await import(process.env.PROBE_INDEX_URL)",
    "const schema = plugin.Config",
    "const leaf = schema.dict.jdxb.dict.managedAccessSecret",
    "const port = schema.dict.jdxb.dict.ingressPort",
    "const pub = schema.dict.jdxb.dict.publicUrl",
    "process.stdout.write(JSON.stringify({ hasSchema: Boolean(schema), topKeys: Object.keys(schema.dict), jdxbKeys: Object.keys(schema.dict.jdxb.dict), leafType: leaf.type, role: leaf.meta.role, volatile: leaf.meta.volatile === true, hasDefault: 'default' in leaf.meta, portType: port.type, portRole: port.meta.role || null, portVolatile: port.meta.volatile === true, pubType: pub.type, pubRole: pub.meta.role || null, pubVolatile: pub.meta.volatile === true, calls: globalThis.__schemaCalls }))",
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, PROBE_INDEX_URL: indexUrl },
  })
  assert.equal(child.status, 0, (child.stderr || '').slice(0, 2000))
  const out = JSON.parse(child.stdout)
  assert.equal(out.hasSchema, true)
  assert.deepEqual(out.topKeys, ['jdxb'])
  assert.deepEqual(out.jdxbKeys, ['managedAccessSecret', 'ingressPort', 'publicUrl'])
  assert.equal(out.leafType, 'string')
  assert.equal(out.role, 'secret')
  assert.equal(out.volatile, true)
  assert.equal(out.hasDefault, false)
  assert.equal(out.portType, 'number')
  assert.equal(out.portRole, null)
  assert.equal(out.portVolatile, true)
  assert.equal(out.pubType, 'string')
  assert.equal(out.pubRole, null)
  assert.equal(out.pubVolatile, true)
  assert.deepEqual(out.calls, [['role', 'secret'], ['volatile'], ['volatile'], ['volatile']])
})
