import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { loadJdxbIngressConfig, describeJdxbIngressConfig } from '../../src/ingress/jdxb/index.js'
import { newSecret } from './helpers.js'

const PUBLIC = 'https://dsh.example.test'

test('配置：规范化 publicUrl 与默认 TTL，返回冻结对象且不序列化秘密', () => {
  const secret = newSecret()
  const config = loadJdxbIngressConfig({ publicUrl: 'https://DSH.Example.Test:443/', accessSecret: secret }, {})
  assert.equal(config.publicUrl, 'https://dsh.example.test')
  assert.equal(config.scheme, 'https')
  assert.equal(config.host, 'dsh.example.test')
  assert.equal(config.sessionTtlSec, 43200)
  assert.equal(config.accessSecret, secret)
  assert.ok(Object.isFrozen(config))
  assert.deepEqual(Object.keys(config).sort(), ['accessSecret', 'host', 'publicUrl', 'scheme', 'sessionTtlSec'])

  // 即使误把配置对象交给 JSON.stringify，也不会有 accessSecret。
  const serialized = JSON.stringify(config)
  assert.ok(!serialized.includes(secret))
  assert.equal(JSON.parse(serialized).accessSecret, undefined)
  assert.equal(JSON.parse(serialized).publicUrl, 'https://dsh.example.test')

  const summary = describeJdxbIngressConfig(config)
  assert.deepEqual({ ...summary }, {
    mode: 'private',
    publicUrl: 'https://dsh.example.test',
    scheme: 'https',
    host: 'dsh.example.test',
    sessionTtlSec: 43200,
    secureCookie: true,
  })
  assert.ok(!JSON.stringify(summary).includes(secret))
  assert.deepEqual(JSON.parse(JSON.stringify(config)), { ...summary })

  const withPort = loadJdxbIngressConfig({ publicUrl: 'https://My-Mac.Example.Test:8443/', accessSecret: secret }, {})
  assert.equal(withPort.publicUrl, 'https://my-mac.example.test:8443')
  assert.equal(withPort.host, 'my-mac.example.test:8443')
  assert.equal(withPort.scheme, 'https')

  for (const [input, expectedUrl, expectedHost] of [
    ['http://127.0.0.1:3080/', 'http://127.0.0.1:3080', '127.0.0.1:3080'],
    ['http://localhost:3080', 'http://localhost:3080', 'localhost:3080'],
    ['http://[::1]:3080/', 'http://[::1]:3080', '[::1]:3080'],
    ['https://localhost:8443/', 'https://localhost:8443', 'localhost:8443'],
  ]) {
    const cfg = loadJdxbIngressConfig({ publicUrl: input, accessSecret: secret }, {})
    assert.equal(cfg.publicUrl, expectedUrl)
    assert.equal(cfg.host, expectedHost)
    assert.equal(cfg.scheme, input.startsWith('http:') ? 'http' : 'https')
  }

  for (const ttl of [1, 60, 2_592_000]) {
    assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, sessionTtlSec: ttl }, {}).sessionTtlSec, ttl)
  }

  // 与 carrier 共用插件 jdxb 子对象：carrier 专属字段被忽略，不干扰 ingress 配置。
  const shared = loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, ingressHost: '127.0.0.1', ingressPort: 0 }, {})
  assert.equal(shared.publicUrl, PUBLIC)
  assert.equal(shared.accessSecret, secret)
})

test('配置：拒绝非法 publicUrl 与 TTL', () => {
  const secret = newSecret()
  const badUrls = [
    undefined, null, '', 123,
    'http://public.example.test', 'http://127.0.0.2:3080',
    'https://user:pass@dsh.example.test', 'https://user@dsh.example.test',
    'https://dsh.example.test/?x=1', 'https://dsh.example.test?',
    'https://dsh.example.test/#x', 'https://dsh.example.test#',
    'https://dsh.example.test/app', 'ftp://dsh.example.test',
    'dsh.example.test', '/relative',
  ]
  for (const publicUrl of badUrls) {
    assert.throws(
      () => loadJdxbIngressConfig({ publicUrl, accessSecret: secret }, {}),
      (err) => /publicUrl/.test(err.message) && !err.message.includes(secret) && err.code === 'JDXB_INGRESS_CONFIG_INVALID',
      `publicUrl=${String(publicUrl)}`
    )
  }
  for (const sessionTtlSec of [0, -1, 1.5, 2_592_001, '60', NaN, Infinity]) {
    assert.throws(
      () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, sessionTtlSec }, {}),
      (err) => /sessionTtlSec/.test(err.message) && !err.message.includes(secret),
      `ttl=${String(sessionTtlSec)}`
    )
  }
})

test('配置：只支持单主人 private，granted/public 配置与权限键均被拒绝', () => {
  const secret = newSecret()
  const accepted = loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, mode: 'private', tier: 'private', visibility: 'private' }, {})
  assert.equal(accepted.accessSecret, secret)
  const rejectedPartials = [
    { tier: 'granted' }, { tier: 'public' }, { tier: 'disabled' },
    { mode: 'granted' }, { mode: 'public' }, { mode: 'owner' },
    { accessMode: 'public' }, { accessTier: 'granted' }, { callerTier: 'public' },
    { visibility: 'granted' }, { sharing: 'public' }, { audience: 'public' }, { access: 'public' }, { permission: 'granted' },
    { public: true }, { granted: true }, { allowPublic: true }, { allowGranted: true }, { enablePublic: true }, { enableGranted: true },
  ]
  for (const partial of rejectedPartials) {
    assert.throws(
      () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret, ...partial }, {}),
      (err) => /only|not supported|private/.test(err.message) && /private/.test(err.message) && !err.message.includes(secret),
      JSON.stringify(partial)
    )
  }
  for (const [env, key] of [
    [{ JDXB_TIER: 'public' }, 'JDXB_TIER'],
    [{ JDXB_TIER: 'granted' }, 'JDXB_TIER'],
    [{ JDXB_MODE: 'public' }, 'JDXB_MODE'],
    [{ JDXB_ACCESS_MODE: 'granted' }, 'JDXB_ACCESS_MODE'],
    [{ JDXB_ACCESS_TIER: 'public' }, 'JDXB_ACCESS_TIER'],
  ]) {
    assert.throws(
      () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret }, env),
      (err) => err.message.includes(key) && /private/.test(err.message) && !err.message.includes(secret),
      JSON.stringify(env)
    )
  }
  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret }, { JDXB_TIER: 'private', JDXB_MODE: 'private' }).accessSecret, secret)
})

test('配置：访问秘密需 >=32 字符且具备高熵，错误信息不回显候选值', () => {
  const missing = () => loadJdxbIngressConfig({ publicUrl: PUBLIC }, {})
  assert.throws(missing, /accessSecret/)
  const weak = [
    'short-but-random-ABCDEFGH',
    'a'.repeat(64),
    'abcd'.repeat(8),
    'secret'.repeat(6),
    'password'.repeat(4),
    ' '.repeat(32) + 'x',
    `${newSecret()} with space`,
  ]
  for (const candidate of weak) {
    assert.throws(
      () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: candidate }, {}),
      (err) => {
        assert.match(err.message, /accessSecret/)
        assert.ok(!err.message.includes(candidate))
        assert.ok(!err.message.includes(candidate.slice(0, 12)))
        return true
      },
      `candidate length ${candidate.length}`
    )
  }
  for (const bad of [42, {}, [], true]) {
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: bad }, {}), /accessSecret/)
  }
  for (const strong of [
    crypto.randomBytes(32).toString('base64url'),
    crypto.randomBytes(32).toString('hex'),
    crypto.randomBytes(32).toString('base64'),
    crypto.randomBytes(24).toString('base64'),
  ]) {
    assert.ok(strong.length >= 32)
    const cfg = loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: strong }, {})
    assert.equal(cfg.accessSecret, strong)
  }
})

test('配置：JDXB_* 环境变量非空时覆盖配置，空值回退；错误不回显秘密', () => {
  const envSecret = newSecret()
  const cfgSecret = newSecret()
  const config = loadJdxbIngressConfig(
    { publicUrl: 'https://config.example.test', accessSecret: cfgSecret, sessionTtlSec: 60 },
    {
      JDXB_PUBLIC_URL: 'https://ENV.Example.Test:443/',
      JDXB_ACCESS_SECRET: envSecret,
      JDXB_SESSION_TTL_SEC: '120',
    },
  )
  assert.equal(config.publicUrl, 'https://env.example.test')
  assert.equal(config.host, 'env.example.test')
  assert.equal(config.accessSecret, envSecret)
  assert.equal(config.sessionTtlSec, 120)

  const fallback = loadJdxbIngressConfig(
    { publicUrl: 'https://config.example.test', accessSecret: cfgSecret, sessionTtlSec: 60 },
    { JDXB_PUBLIC_URL: '', JDXB_ACCESS_SECRET: '', JDXB_SESSION_TTL_SEC: '' },
  )
  assert.equal(fallback.publicUrl, 'https://config.example.test')
  assert.equal(fallback.accessSecret, cfgSecret)
  assert.equal(fallback.sessionTtlSec, 60)

  for (const badTtl of ['1.5', '0', '2592001', '-1', '12abc', ' 60', '1e3']) {
    assert.throws(
      () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: cfgSecret }, { JDXB_SESSION_TTL_SEC: badTtl }),
      (err) => /sessionTtlSec/.test(err.message) && /JDXB_SESSION_TTL_SEC/.test(err.message) && !err.message.includes(cfgSecret),
      badTtl
    )
  }
  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: cfgSecret }, { JDXB_SESSION_TTL_SEC: '1' }).sessionTtlSec, 1)
  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: cfgSecret }, { JDXB_SESSION_TTL_SEC: '2592000' }).sessionTtlSec, 2_592_000)

  assert.throws(
    () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: cfgSecret }, { JDXB_PUBLIC_URL: 'http://public.example.test' }),
    (err) => /publicUrl/.test(err.message) && /JDXB_PUBLIC_URL/.test(err.message) && !err.message.includes(cfgSecret),
  )
  const weakEnv = 'z'.repeat(64)
  assert.throws(
    () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: cfgSecret }, { JDXB_ACCESS_SECRET: weakEnv }),
    (err) => /accessSecret/.test(err.message) && /JDXB_ACCESS_SECRET/.test(err.message) && !err.message.includes(weakEnv) && !err.message.includes(cfgSecret),
  )
})

test('配置：秘密文件读取剥离首尾换行、优先级正确；错误不回显内容；POSIX 权限受限', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jdxb-ingress-config-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const writeSecret = (name, content, mode = 0o600) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, content, { mode })
    if (process.platform !== 'win32') fs.chmodSync(file, mode)
    return file
  }
  const secret1 = newSecret()
  const secret2 = newSecret()
  const secret3 = newSecret()
  const secret4 = newSecret()
  const file1 = writeSecret('s1.txt', `${secret1}\n`, 0o600)
  const file2 = writeSecret('s2.txt', `\r\n${secret2}\r\n\r\n`, 0o600)
  const file3 = writeSecret('s3.txt', secret3, 0o600)
  const file4 = writeSecret('s4.txt', secret4 + '\n', 0o600)

  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: file1 }, {}).accessSecret, secret1)
  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: file2 }, {}).accessSecret, secret2)
  // 秘密文件优先于内联 accessSecret。
  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: file1, accessSecret: newSecret() }, {}).accessSecret, secret1)
  // 环境 JDXB_ACCESS_SECRET_FILE 优先于配置中的 accessSecretFile 与内联秘密。
  assert.equal(
    loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: file1, accessSecret: newSecret() }, { JDXB_ACCESS_SECRET_FILE: file2 }).accessSecret,
    secret2,
  )
  // 环境 JDXB_ACCESS_SECRET 优先于任何文件。
  assert.equal(
    loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: file1, accessSecret: secret3 }, { JDXB_ACCESS_SECRET: secret4, JDXB_ACCESS_SECRET_FILE: file2 }).accessSecret,
    secret4,
  )
  // 空环境文件变量回退到配置 accessSecretFile，再回退内联。
  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: file3, accessSecret: secret4 }, { JDXB_ACCESS_SECRET_FILE: '' }).accessSecret, secret3)
  assert.equal(loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecret: secret4 }, { JDXB_ACCESS_SECRET_FILE: '' }).accessSecret, secret4)

  // 错误信息不得包含文件里的秘密内容。
  const weakContent = 'weakfile' + 'a'.repeat(40)
  const weakFile = writeSecret('weak.txt', weakContent + '\n', 0o600)
  assert.throws(
    () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: weakFile }, {}),
    (err) => /accessSecret/.test(err.message) && /high-entropy/.test(err.message) && !err.message.includes(weakContent) && !err.message.includes('weakfile'),
  )
  const hugeFile = writeSecret('huge.txt', secret1 + 'x'.repeat(17_000), 0o600)
  assert.throws(
    () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: hugeFile }, {}),
    (err) => /accessSecretFile/.test(err.message) && /too large/.test(err.message) && !err.message.includes(secret1),
  )
  assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: path.join(dir, 'missing.txt') }, {}), (err) => /accessSecretFile/.test(err.message) && /cannot be read/.test(err.message))
  assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: dir }, {}), (err) => /accessSecretFile/.test(err.message) && /regular file/.test(err.message))
  assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: 123 }, {}), /accessSecretFile/)
  assert.throws(
    () => loadJdxbIngressConfig({ publicUrl: PUBLIC }, { JDXB_ACCESS_SECRET_FILE: path.join(dir, 'missing-env.txt') }),
    (err) => /accessSecretFile/.test(err.message) && /JDXB_ACCESS_SECRET_FILE/.test(err.message),
  )

  if (process.platform !== 'win32') {
    const openFile = writeSecret('open.txt', secret1 + '\n', 0o644)
    assert.throws(
      () => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: openFile }, {}),
      (err) => /accessSecretFile/.test(err.message) && /permissions are too open/.test(err.message) && !err.message.includes(secret1),
    )
    const groupFile = writeSecret('group.txt', secret1 + '\n', 0o640)
    assert.throws(() => loadJdxbIngressConfig({ publicUrl: PUBLIC, accessSecretFile: groupFile }, {}), /permissions are too open/)
  }
})
