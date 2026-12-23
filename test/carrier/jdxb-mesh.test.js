import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadJdxbCarrierConfig, JdxbCarrier } from '../../src/carrier/jdxb/index.js'
import { JdxbCarrierConfigError } from '../../src/carrier/jdxb/config.js'
import { defaultHandler, request } from './helpers.js'

const isFieldError = (field) => (err) => err instanceof TypeError && err instanceof JdxbCarrierConfigError && err.code === 'ERR_JDXB_CARRIER_CONFIG' && String(err.field).startsWith(field)

test('mesh 配置：显式 opt-in 才接受 0.0.0.0 绑定与 100.64/10 明文 HTTP origin', () => {
  const cfg = loadJdxbCarrierConfig({ network: 'jdxb-mesh', ingressHost: '0.0.0.0', ingressPort: 18443, publicUrl: 'http://100.64.1.2:18443/' }, {})
  assert.deepEqual(cfg, { ingressHost: '0.0.0.0', ingressPort: 18443, publicUrl: 'http://100.64.1.2:18443', network: 'jdxb-mesh' })
  assert.ok(Object.isFrozen(cfg))
  assert.equal(loadJdxbCarrierConfig({ network: 'jdxb-mesh', ingressHost: '127.0.0.1', publicUrl: 'https://dsh.example.test' }, {}).ingressHost, '127.0.0.1')
  const envCfg = loadJdxbCarrierConfig({ network: 'loopback', ingressHost: '127.0.0.1', ingressPort: 1, publicUrl: 'https://ignored.example' }, { JDXB_NETWORK: 'jdxb-mesh', JDXB_INGRESS_HOST: '0.0.0.0', JDXB_INGRESS_PORT: '18443', JDXB_PUBLIC_URL: 'http://100.64.1.2:18443/' })
  assert.deepEqual(envCfg, cfg)
  assert.equal(loadJdxbCarrierConfig({ network: 'jdxb-mesh' }, {}).ingressHost, '0.0.0.0')
  assert.equal(loadJdxbCarrierConfig({ network: 'jdxb-mesh', publicUrl: null }, {}).publicUrl, null)
})

test('mesh 配置：默认模式仍拒绝通配绑定和虚拟网明文 HTTP；mesh 也拒绝其他地址/错误范围', () => {
  assert.throws(() => loadJdxbCarrierConfig({ publicUrl: 'http://100.64.1.2:18443' }, {}), isFieldError('publicUrl'))
  assert.throws(() => loadJdxbCarrierConfig({ ingressHost: '0.0.0.0' }, {}), isFieldError('ingressHost'))
  for (const bad of ['', 'mesh', 'public', null, 1, false]) {
    assert.throws(() => loadJdxbCarrierConfig({ network: bad }, {}), isFieldError('network'))
  }
  for (const bad of ['mesh', 'public', 1, false]) {
    assert.throws(() => loadJdxbCarrierConfig({}, { JDXB_NETWORK: bad }), isFieldError('network'))
  }
  assert.equal(loadJdxbCarrierConfig({}, { JDXB_NETWORK: '' }).ingressHost, '127.0.0.1')
  for (const bad of ['192.168.1.2', 'localhost', '::', '[::1]', '100.64.1.2', '0.0.0.1']) {
    assert.throws(() => loadJdxbCarrierConfig({ network: 'jdxb-mesh', ingressHost: bad }, {}), isFieldError('ingressHost'))
  }
  for (const good of ['http://100.64.0.0:18443', 'http://100.127.255.255:18443', 'http://100.64.1.2:18443']) {
    assert.equal(loadJdxbCarrierConfig({ network: 'jdxb-mesh', publicUrl: good }, {}).publicUrl, good)
  }
  for (const bad of ['http://100.63.255.255:18443', 'http://100.128.0.1:18443', 'http://192.168.1.5:18443', 'http://10.0.0.1:18443', 'http://example.com:18443', 'http://100.64.1.2.evil.test:18443', 'http://100.64.1.2:18443/path']) {
    assert.throws(() => loadJdxbCarrierConfig({ network: 'jdxb-mesh', publicUrl: bad }, {}), isFieldError('publicUrl'), bad)
  }
})

test('mesh 监听：0.0.0.0 显式绑定后可由本地接口访问并由 stop 正常回收', async (t) => {
  const config = loadJdxbCarrierConfig({ network: 'jdxb-mesh', ingressHost: '0.0.0.0', ingressPort: 0, publicUrl: 'http://100.64.1.2:18443' }, {})
  const carrier = new JdxbCarrier({ config, handler: defaultHandler })
  carrier.on('error', () => {})
  t.after(async () => { await carrier.stop() })
  const started = await carrier.start()
  assert.equal(started.state, 'listening')
  assert.equal(started.address.host, '0.0.0.0')
  assert.ok(started.address.port > 0)
  assert.equal(started.address.url, `http://0.0.0.0:${started.address.port}/`)
  assert.equal(started.publicUrl, 'http://100.64.1.2:18443')
  const response = await request(`http://127.0.0.1:${started.address.port}/mesh-check`)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.toString('utf8'), 'ok')
  const stopped = await carrier.stop()
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.address, null)
})
