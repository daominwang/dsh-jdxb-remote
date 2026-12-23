import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadJdxbCarrierConfig } from '../../src/carrier/jdxb/index.js'
import { JdxbCarrierConfigError } from '../../src/carrier/jdxb/config.js'

const isFieldError = (field) => (err) => err instanceof TypeError && err instanceof JdxbCarrierConfigError && err.code === 'ERR_JDXB_CARRIER_CONFIG' && String(err.field).startsWith(field)

test('配置：默认值、只读、仅含三个非秘密字段且不触碰额外输入', () => {
  const inputReads = []
  const input = new Proxy({
    accessSecret: 'SENTINEL-ACCESS-SECRET-NEVER-RETURN',
    accessSecretFile: 'SENTINEL-FILE-PATH',
    sessionTtlSec: 1234,
    unrelated: 'SENTINEL-UNRELATED',
  }, { get(target, key) { if (typeof key === 'string') inputReads.push(key); return target[key] } })
  const envReads = []
  const env = new Proxy({
    JDXB_ACCESS_SECRET: 'SENTINEL-ENV-ACCESS-SECRET',
    JDXB_ACCESS_SECRET_FILE: 'SENTINEL-ENV-FILE',
    UUMIT_TOKEN: 'SENTINEL-UUMIT-TOKEN',
    UUMIT_DEVICE_CREDENTIAL: 'SENTINEL-UUMIT-CREDENTIAL',
  }, { get(target, key) { if (typeof key === 'string') envReads.push(key); return target[key] } })
  const config = loadJdxbCarrierConfig(input, env)
  assert.deepEqual(config, { ingressHost: '127.0.0.1', ingressPort: 0, publicUrl: null })
  assert.ok(Object.isFrozen(config))
  assert.deepEqual(Object.keys(config), ['ingressHost', 'ingressPort', 'publicUrl'])
  const serialized = JSON.stringify(config)
  for (const sentinel of ['SENTINEL', 'accessSecret', 'sessionTtlSec', 'unrelated']) assert.ok(!serialized.includes(sentinel))
  assert.deepEqual([...new Set(envReads)].sort(), ['JDXB_INGRESS_HOST', 'JDXB_INGRESS_PORT', 'JDXB_NETWORK', 'JDXB_PUBLIC_URL'])
  assert.deepEqual([...new Set(inputReads)].sort(), ['ingressHost', 'ingressPort', 'network', 'publicUrl'])
  assert.deepEqual(loadJdxbCarrierConfig(undefined, {}), { ingressHost: '127.0.0.1', ingressPort: 0, publicUrl: null })
  assert.deepEqual(loadJdxbCarrierConfig(undefined, null), { ingressHost: '127.0.0.1', ingressPort: 0, publicUrl: null })
})

test('配置：非法顶层输入同步抛错且错误含字段名不含值', () => {
  for (const bad of [null, [], 'x', 42, true, () => {}]) {
    assert.throws(() => loadJdxbCarrierConfig(bad, {}), (err) => err instanceof TypeError && err.field === 'input')
  }
})

test('配置：默认 env 读取 process.env，非空环境变量覆盖配置', () => {
  const keys = ['JDXB_INGRESS_HOST', 'JDXB_INGRESS_PORT', 'JDXB_NETWORK', 'JDXB_PUBLIC_URL']
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  try {
    process.env.JDXB_INGRESS_HOST = '127.0.0.1'
    process.env.JDXB_INGRESS_PORT = '43123'
    process.env.JDXB_PUBLIC_URL = 'https://Dsh.Example.Test:443/'
    assert.deepEqual(loadJdxbCarrierConfig(), { ingressHost: '127.0.0.1', ingressPort: 43123, publicUrl: 'https://dsh.example.test' })
    assert.deepEqual(loadJdxbCarrierConfig({ ingressPort: 1111, publicUrl: 'https://config.example.test' }), { ingressHost: '127.0.0.1', ingressPort: 43123, publicUrl: 'https://dsh.example.test' })
    assert.equal(typeof loadJdxbCarrierConfig(), 'object')
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
})

test('配置：ingressHost 仅接受字面量 127.0.0.1，拒绝一切非回环值', () => {
  assert.equal(loadJdxbCarrierConfig({ ingressHost: '127.0.0.1' }, {}).ingressHost, '127.0.0.1')
  assert.equal(loadJdxbCarrierConfig({ ingressHost: undefined }, { JDXB_INGRESS_HOST: undefined }).ingressHost, '127.0.0.1')
  const badHosts = [
    '0.0.0.0', '::', '[::1]', 'localhost', 'LOCALHOST', '127.0.0.2', '127.0.0.1:8080',
    '192.168.1.20', '10.0.0.1', '192.0.2.10-SENTINEL-HOST', 'example.test', '127.0.0.1.example.test',
    ' 127.0.0.1', '127.0.0.1 ', '127.0.0.1\n', '\t127.0.0.1', '127.0.0.1/all', '', ' ', '::ffff:127.0.0.1',
    null, 0, false, true, ['127.0.0.1'], { host: '127.0.0.1' },
  ]
  for (const value of badHosts) {
    assert.throws(() => loadJdxbCarrierConfig({ ingressHost: value }, {}), (err) => {
      assert.ok(isFieldError('ingressHost')(err), 'expected ingressHost error for ' + String(value))
      assert.ok(err.message.includes('ingressHost'))
      assert.ok(!err.message.includes('SENTINEL-HOST'))
      return true
    })
  }
  assert.equal(loadJdxbCarrierConfig({ ingressHost: '0.0.0.0' }, { JDXB_INGRESS_HOST: '127.0.0.1' }).ingressHost, '127.0.0.1')
  assert.throws(() => loadJdxbCarrierConfig({ ingressHost: '127.0.0.1' }, { JDXB_INGRESS_HOST: '0.0.0.0' }), isFieldError('ingressHost'))
  for (const value of ['0.0.0.0', '::', 'localhost', ' 127.0.0.1', '127.0.0.1 ', '127.0.0.1\n', '', ' ', '127.0.0.1/32']) {
    if (value === '') {
      assert.equal(loadJdxbCarrierConfig({}, { JDXB_INGRESS_HOST: value }).ingressHost, '127.0.0.1')
      assert.throws(() => loadJdxbCarrierConfig({ ingressHost: '0.0.0.0' }, { JDXB_INGRESS_HOST: value }), isFieldError('ingressHost'))
      continue
    }
    assert.throws(() => loadJdxbCarrierConfig({}, { JDXB_INGRESS_HOST: value }), isFieldError('ingressHost'))
  }
  for (const value of [127, null, ['127.0.0.1']]) {
    assert.throws(() => loadJdxbCarrierConfig({ ingressHost: value }, {}), isFieldError('ingressHost'))
  }
  assert.throws(() => loadJdxbCarrierConfig({}, { JDXB_INGRESS_HOST: 127 }), isFieldError('ingressHost'))
  assert.equal(loadJdxbCarrierConfig({}, { JDXB_INGRESS_HOST: '' }).ingressHost, '127.0.0.1')
})

test('配置：ingressPort 为 0..65535 的十进制整数，环境变量优先', () => {
  for (const port of [0, 1, 80, 8443, 65535]) {
    assert.equal(loadJdxbCarrierConfig({ ingressPort: port }, {}).ingressPort, port)
  }
  assert.equal(loadJdxbCarrierConfig({ ingressPort: -0 }, {}).ingressPort, 0)
  assert.equal(loadJdxbCarrierConfig({ ingressPort: 1234 }, { JDXB_INGRESS_PORT: '4321' }).ingressPort, 4321)
  assert.equal(loadJdxbCarrierConfig({ ingressPort: 'not-a-port' }, { JDXB_INGRESS_PORT: '4321' }).ingressPort, 4321)
  assert.equal(loadJdxbCarrierConfig({ ingressPort: 1234 }, { JDXB_INGRESS_PORT: '0' }).ingressPort, 0)
  assert.equal(loadJdxbCarrierConfig({ ingressPort: 1234 }, { JDXB_INGRESS_PORT: '00080' }).ingressPort, 80)
  assert.equal(loadJdxbCarrierConfig({ ingressPort: 1234 }, { JDXB_INGRESS_PORT: '' }).ingressPort, 1234)
  assert.equal(loadJdxbCarrierConfig({ ingressPort: 1234 }, { JDXB_INGRESS_PORT: null }).ingressPort, 1234)
  for (const value of [-1, -80, 65536, 70000, 1.5, 0.1, 80.01, NaN, Infinity, -Infinity, '80', 'PORT-SENTINEL', '', null, true, {}, [], 2 ** 60]) {
    assert.throws(() => loadJdxbCarrierConfig({ ingressPort: value }, {}), (err) => {
      assert.ok(isFieldError('ingressPort')(err), 'expected ingressPort error for ' + String(value))
      assert.ok(err.message.includes('ingressPort'))
      assert.ok(!err.message.includes('PORT-SENTINEL'))
      return true
    })
  }
  const badEnv = ['-1', '-0', '+80', '65536', '70000', '1.5', '80.0', '1e3', '0x50', 'abc', '80abc', '80 80', ' 80', '80 ', '80\n', '\t80', '80,81', 'NaN', 'Infinity', ' ', 'PORT-ENV-SENTINEL']
  for (const value of badEnv) {
    assert.throws(() => loadJdxbCarrierConfig({ ingressPort: 1234 }, { JDXB_INGRESS_PORT: value }), (err) => {
      assert.ok(isFieldError('ingressPort')(err), 'expected ingressPort error for env ' + JSON.stringify(value))
      assert.ok(!err.message.includes('PORT-ENV-SENTINEL'))
      return true
    })
  }
  for (const value of [80, ['80']]) {
    assert.throws(() => loadJdxbCarrierConfig({}, { JDXB_INGRESS_PORT: value }), isFieldError('ingressPort'))
  }
  assert.equal(loadJdxbCarrierConfig({}, { JDXB_INGRESS_PORT: null }).ingressPort, 0)
  assert.throws(() => loadJdxbCarrierConfig({}, { JDXB_INGRESS_PORT: '999999999999999999999999999999999999' }), isFieldError('ingressPort'))
})

test('配置：publicUrl 规范化小写 scheme/host、保留非默认端口、去掉默认端口与尾斜杠', () => {
  const cases = [
    ['https://Dsh.Example.Test:443/', 'https://dsh.example.test'],
    ['https://Dsh.Example.Test:443', 'https://dsh.example.test'],
    ['HTTPS://EXAMPLE.COM/', 'https://example.com'],
    ['https://Example.COM', 'https://example.com'],
    ['https://example.com:8443/', 'https://example.com:8443'],
    ['HTTPS://EXAMPLE.COM:8443', 'https://example.com:8443'],
    ['  https://Dsh.Example.Test:443/  ', 'https://dsh.example.test'],
    ['http://127.0.0.1:8787/', 'http://127.0.0.1:8787'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://LOCALHOST:80/', 'http://localhost'],
    ['http://[::1]:8787/', 'http://[::1]:8787'],
    ['https://localhost:8443/', 'https://localhost:8443'],
    ['https://127.0.0.1:8443/', 'https://127.0.0.1:8443'],
    ['https://[::1]:443/', 'https://[::1]'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(loadJdxbCarrierConfig({ publicUrl: input }, {}).publicUrl, expected, input)
  }
  assert.equal(loadJdxbCarrierConfig({}, {}).publicUrl, null)
  assert.equal(loadJdxbCarrierConfig({ publicUrl: null }, {}).publicUrl, null)
  assert.equal(loadJdxbCarrierConfig({ publicUrl: undefined }, {}).publicUrl, null)
  const withEnv = { JDXB_PUBLIC_URL: 'https://Env.Example.Test:8443/' }
  assert.equal(loadJdxbCarrierConfig({ publicUrl: 'https://config.example.test' }, withEnv).publicUrl, 'https://env.example.test:8443')
  assert.equal(loadJdxbCarrierConfig({ publicUrl: 'not a url' }, withEnv).publicUrl, 'https://env.example.test:8443')
  assert.equal(loadJdxbCarrierConfig({ publicUrl: 'https://config.example.test/' }, { JDXB_PUBLIC_URL: '' }).publicUrl, 'https://config.example.test')
  assert.equal(loadJdxbCarrierConfig({ publicUrl: 'https://config.example.test/' }, { JDXB_PUBLIC_URL: null }).publicUrl, 'https://config.example.test')
})

test('配置：publicUrl 拒绝相对/非 http(s)/凭据/路径/query/hash/公网明文 http', () => {
  const invalid = [
    '', '   ', 'example.com', '//example.com', '/path', 'ftp://example.com', 'ws://example.com', 'wss://example.com',
    'javascript:alert(1)', 'file:///etc/passwd', 'https:example.com', 'https:/example.com', 'https:\\example.com',
    'https://user:pass@example.com', 'https://user@example.com', 'https://@example.com', 'https://user:pass@example.com/',
    'https://example.com/path', 'https://example.com//', 'https://example.com/a/b', 'https://example.com/.', 'https://example.com/..',
    'https://example.com/?q=1', 'https://example.com?q=1', 'https://example.com/?', 'https://example.com?',
    'https://example.com/#frag', 'https://example.com#frag', 'https://example.com/#', 'https://example.com#',
    'https://example.com/path?q=1#x', 'https://example.com\\evil.test', 'https://example.com\\@evil.test',
    'https://', 'https:///', 'https:///path', 'https:// example.com', 'https://exa mple.com', 'https://example.com:99999',
    'https://example.com:abc', 'https://example.com:', 'https://[::1', 'https://exa\tmple.com',
    'http://example.com', 'http://example.com:80/', 'http://192.168.1.5:8080', 'http://10.0.0.1', 'http://127.0.0.2',
    'http://localhost.evil.example', 'http://evil-localhost', 'http://[::ffff:127.0.0.1]', 'http://0.0.0.0',
    123, true, {}, [], ['https://example.com'],
  ]
  for (const value of invalid) {
    assert.throws(() => loadJdxbCarrierConfig({ publicUrl: value }, {}), (err) => {
      assert.ok(isFieldError('publicUrl')(err), 'expected publicUrl error for ' + JSON.stringify(value))
      assert.ok(err.message.includes('publicUrl'))
      return true
    })
  }
  const secretUrl = 'https://alice:s3cr3t-URL-SENTINEL@Example.Test/path?token=SENTINEL#frag'
  assert.throws(() => loadJdxbCarrierConfig({ publicUrl: secretUrl }, {}), (err) => {
    assert.ok(isFieldError('publicUrl')(err))
    assert.ok(!err.message.includes('alice'))
    assert.ok(!err.message.includes('s3cr3t-URL-SENTINEL'))
    assert.ok(!err.message.includes(secretUrl))
    assert.ok(!String(err.stack).includes('s3cr3t-URL-SENTINEL'))
    return true
  })
  for (const value of ['http://example.com', 'https://example.com/path', 'not a url', 'https://user:pass@example.com', '   ']) {
    assert.throws(() => loadJdxbCarrierConfig({}, { JDXB_PUBLIC_URL: value }), isFieldError('publicUrl'))
  }
  for (const value of [443, true, ['https://example.com']]) {
    assert.throws(() => loadJdxbCarrierConfig({ publicUrl: value }, {}), isFieldError('publicUrl'))
  }
  assert.throws(() => loadJdxbCarrierConfig({}, { JDXB_PUBLIC_URL: 443 }), isFieldError('publicUrl'))
})
