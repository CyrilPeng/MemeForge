import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isLoopbackUrl } from '../shared/loopback.mjs'

function isPrivateIp(address) {
  const version = isIP(address)
  if (version === 4) {
    const [a, b] = address.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    )
  }
  if (version === 6) {
    const value = address.toLowerCase()
    if (value.startsWith('::ffff:')) return isPrivateIp(value.slice(7))
    return (
      value === '::' ||
      value === '::1' ||
      value.startsWith('fc') ||
      value.startsWith('fd') ||
      value.startsWith('fe80')
    )
  }
  return false
}

// A hostname counts as private when it resolves to any loopback, link-local or
// private address, or when it cannot be resolved at all.
export async function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(host)) return isPrivateIp(host)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  try {
    const addresses = await lookup(host, { all: true })
    return addresses.length === 0 || addresses.some(({ address }) => isPrivateIp(address))
  } catch {
    return true
  }
}

// A provider the operator runs on this machine or inside the same network may
// legitimately return image URLs on private addresses.
export async function providerAllowsPrivateTargets(settings) {
  const base = settings.image.baseUrl
  if (!base) return false
  if (isLoopbackUrl(base)) return true
  try {
    return await isPrivateHost(new URL(base).hostname)
  } catch {
    return false
  }
}

export async function assertPublicImageUrl(url) {
  const target = new URL(url)
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('生成图片的地址无效')
  if (await isPrivateHost(target.hostname))
    throw new Error('模型返回的图片地址指向本机或内网，已拒绝下载。')
}
