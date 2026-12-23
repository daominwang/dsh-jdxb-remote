// JDXB carrier configuration: validate and normalize only listener inputs.
// Default mode is loopback-only. An explicit network='jdxb-mesh' opt-in enables a
// wildcard bind for NodeBabyLink virtual-network reachability; it never reads secrets.
import { JDXB_NETWORK_LOOPBACK, JDXB_NETWORK_MESH, isJdxbMeshIpv4Host } from '../../jdxb-network.js'

export const LOOPBACK_HOST = '127.0.0.1'
export const MESH_WILDCARD_HOST = '0.0.0.0'

const LOOPBACK_PUBLIC_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost'])
const DEFAULT_INGRESS_PORT = 0
const MESH_BIND_HOSTS = new Set([LOOPBACK_HOST, MESH_WILDCARD_HOST])

/** Configuration error carrying the offending field name and never its value. */
export class JdxbCarrierConfigError extends TypeError {
  constructor(field, message) {
    super('Invalid JDXB carrier config: ' + field + ' ' + message)
    this.name = 'JdxbCarrierConfigError'
    this.code = 'ERR_JDXB_CARRIER_CONFIG'
    this.field = field
  }
}

function envValue(env, name) {
  if (env === null || env === undefined) return { found: false, value: undefined }
  const value = env[name]
  // Unset and empty environment variables never override configuration.
  if (value === undefined || value === null || value === '') return { found: false, value: undefined }
  return { found: true, value }
}

function networkError(fromEnv) {
  return new JdxbCarrierConfigError('network' + (fromEnv ? ' (JDXB_NETWORK)' : ''), 'must be "loopback" or "jdxb-mesh"')
}

function resolveNetwork(input, env) {
  const fromEnv = envValue(env, 'JDXB_NETWORK')
  if (fromEnv.found) {
    if (fromEnv.value !== JDXB_NETWORK_LOOPBACK && fromEnv.value !== JDXB_NETWORK_MESH) throw networkError(true)
    return fromEnv.value
  }
  if (input.network === undefined) return JDXB_NETWORK_LOOPBACK
  if (input.network !== JDXB_NETWORK_LOOPBACK && input.network !== JDXB_NETWORK_MESH) throw networkError(false)
  return input.network
}

function allowedBindHosts(network) {
  return network === JDXB_NETWORK_MESH ? MESH_BIND_HOSTS : new Set([LOOPBACK_HOST])
}

function defaultBindHost(network) {
  return network === JDXB_NETWORK_MESH ? MESH_WILDCARD_HOST : LOOPBACK_HOST
}

function hostError(network) {
  return new JdxbCarrierConfigError(
    'ingressHost (JDXB_INGRESS_HOST)',
    network === JDXB_NETWORK_MESH
      ? 'must be "0.0.0.0" or "127.0.0.1" in jdxb-mesh network mode'
      : 'must be the literal "127.0.0.1"',
  )
}

function normalizeIngressHost(value, fromEnv, network) {
  if (fromEnv) {
    if (typeof value !== 'string' || !allowedBindHosts(network).has(value)) throw hostError(network)
    return value
  }
  if (value === undefined) return defaultBindHost(network)
  if (typeof value !== 'string' || !allowedBindHosts(network).has(value)) throw hostError(network)
  return value
}

function portError() {
  return new JdxbCarrierConfigError('ingressPort (JDXB_INGRESS_PORT)', 'must be a decimal integer between 0 and 65535')
}

function normalizeIngressPort(value, fromEnv) {
  if (fromEnv) {
    if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) throw portError()
  } else if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw portError()
  }
  const port = fromEnv ? Number(value) : value
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw portError()
  return port === 0 ? 0 : port
}

function publicUrlError(reason) {
  return new JdxbCarrierConfigError('publicUrl (JDXB_PUBLIC_URL)', reason)
}

/** Normalize an absolute http(s) origin; never echoes the supplied value. */
export function normalizePublicUrl(value, network = JDXB_NETWORK_LOOPBACK) {
  if (typeof value !== 'string') {
    throw publicUrlError('must be an absolute http(s) URL without credentials, query, hash or path')
  }
  const raw = value.trim()
  const unusable = raw === '' || /[\s\\]/.test(raw) || /[?#]/.test(raw) || /[\u0000-\u001f\u007f]/.test(raw)
  if (unusable || !/^https?:\/\//i.test(raw)) {
    throw publicUrlError('must be an absolute http(s) URL without credentials, query, hash or path')
  }
  const rest = raw.slice(raw.indexOf('://') + 3)
  const slash = rest.indexOf('/')
  const authority = slash === -1 ? rest : rest.slice(0, slash)
  const path = slash === -1 ? '' : rest.slice(slash)
  if (authority === '' || authority.includes('@') || authority.endsWith(':') || rest.startsWith('/')) {
    throw publicUrlError('must be an absolute http(s) URL without credentials, query, hash or path')
  }
  if (path !== '' && path !== '/') {
    throw publicUrlError('must not include a path other than /')
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    throw publicUrlError('must be an absolute http(s) URL without credentials, query, hash or path')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw publicUrlError('must use http or https')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.pathname !== '/') {
    throw publicUrlError('must be an absolute http(s) URL without credentials, query, hash or path')
  }
  const hostname = String(url.hostname || '').toLowerCase()
  if (hostname === '') throw publicUrlError('must include a hostname')
  if (url.protocol === 'http:' && !LOOPBACK_PUBLIC_HOSTS.has(hostname)) {
    const meshAllowed = network === JDXB_NETWORK_MESH && isJdxbMeshIpv4Host(hostname)
    if (!meshAllowed) {
      throw publicUrlError(
        network === JDXB_NETWORK_MESH
          ? 'must use https unless the host is a loopback host or a JDXB virtual-network IPv4 address in 100.64.0.0/10'
          : 'must use https for non-loopback hosts; http is allowed only for loopback 127.0.0.1, [::1], localhost',
      )
    }
  }
  const origin = url.origin
  if (typeof origin !== 'string' || origin === 'null' || !/^https?:\/\/[^/]+$/.test(origin)) {
    throw publicUrlError('must normalize to an absolute http(s) origin')
  }
  return origin
}

/**
 * Load carrier config from the plugin's jdxb object and an environment map.
 * Non-empty JDXB_* variables override configuration values.
 * @returns {Readonly<{ ingressHost: string, ingressPort: number, publicUrl: string | null, network?: 'jdxb-mesh' }>}
 */
export function loadJdxbCarrierConfig(input = {}, env = process.env) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new JdxbCarrierConfigError('input', 'must be an object')
  }
  const network = resolveNetwork(input, env)
  const hostEnv = envValue(env, 'JDXB_INGRESS_HOST')
  const ingressHost = hostEnv.found ? normalizeIngressHost(hostEnv.value, true, network) : normalizeIngressHost(input.ingressHost, false, network)
  const portEnv = envValue(env, 'JDXB_INGRESS_PORT')
  const ingressPort = portEnv.found ? normalizeIngressPort(portEnv.value, true) : normalizeIngressPort(input.ingressPort === undefined ? DEFAULT_INGRESS_PORT : input.ingressPort, false)
  const publicEnv = envValue(env, 'JDXB_PUBLIC_URL')
  let publicUrl
  if (publicEnv.found) publicUrl = normalizePublicUrl(publicEnv.value, network)
  else if (input.publicUrl === undefined || input.publicUrl === null) publicUrl = null
  else publicUrl = normalizePublicUrl(input.publicUrl, network)
  if (network === JDXB_NETWORK_MESH) return Object.freeze({ ingressHost, ingressPort, publicUrl, network })
  return Object.freeze({ ingressHost, ingressPort, publicUrl })
}

/** Defensive re-validation for callers constructing JdxbCarrier directly. */
export function validateCarrierConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new JdxbCarrierConfigError('config', 'must be an object returned by loadJdxbCarrierConfig')
  }
  const network = config.network === undefined ? JDXB_NETWORK_LOOPBACK : config.network
  if (network !== JDXB_NETWORK_LOOPBACK && network !== JDXB_NETWORK_MESH) throw networkError(false)
  if (config.ingressHost === undefined) throw hostError(network)
  const ingressHost = normalizeIngressHost(config.ingressHost, false, network)
  const portValue = config.ingressPort === undefined ? DEFAULT_INGRESS_PORT : config.ingressPort
  if (typeof portValue !== 'number' || !Number.isInteger(portValue) || portValue < 0 || portValue > 65535) throw portError()
  const ingressPort = portValue === 0 ? 0 : portValue
  let publicUrl = null
  if (config.publicUrl !== undefined && config.publicUrl !== null) publicUrl = normalizePublicUrl(config.publicUrl, network)
  if (network === JDXB_NETWORK_MESH) return Object.freeze({ ingressHost, ingressPort, publicUrl, network })
  return Object.freeze({ ingressHost, ingressPort, publicUrl })
}
