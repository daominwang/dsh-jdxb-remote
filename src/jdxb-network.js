// Shared JDXB network-mode helpers.
// Default mode remains loopback-only. Mesh mode is explicit opt-in and allows HTTP only
// for NodeBabyLink virtual addresses in the RFC 6598 100.64.0.0/10 shared address range.

export const JDXB_NETWORK_LOOPBACK = 'loopback'
export const JDXB_NETWORK_MESH = 'jdxb-mesh'

/** True only for a canonical dotted IPv4 literal inside 100.64.0.0/10. */
export function isJdxbMeshIpv4Host(host) {
  if (typeof host !== 'string') return false
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const nums = []
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return false
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return false
    nums.push(n)
  }
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127
}
