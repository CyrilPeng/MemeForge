import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function normalizedAddress(value) {
  if (typeof value !== 'string') return
  const address = value.trim()
  if (!address || address.includes('%')) return
  const family = isIP(address)
  if (family)
    return new URL('http://[' + (family === 4 ? '::ffff:' + address : address) + ']').hostname
}

function matchesPublicHost(host, publicOrigin) {
  return Boolean(publicOrigin && URL.parse('https://' + host)?.host === publicOrigin.host)
}

export function authenticationAddress(headers, remoteAddress, publicOrigin, trustedProxyIp) {
  const peer = normalizedAddress(remoteAddress)
  if (matchesPublicHost(headers.host, publicOrigin) && peer && peer === trustedProxyIp)
    return normalizedAddress(headers['x-real-ip']) ?? peer
  return peer
}

export function workspaceAuthorization(env) {
  const username = env.MEME_FORGE_AUTH_USERNAME || ''
  const password = env.MEME_FORGE_AUTH_PASSWORD || ''
  if (!username && !password) return
  if (
    !username.trim() ||
    !password.trim() ||
    /[:\p{Cc}]/u.test(username) ||
    /\p{Cc}/u.test(password)
  ) {
    throw new Error(
      '请同时填写 MEME_FORGE_AUTH_USERNAME 和 MEME_FORGE_AUTH_PASSWORD。用户名不能含冒号，两项均不能含控制字符。',
    )
  }
  return 'Basic ' + Buffer.from(username + ':' + password, 'utf8').toString('base64')
}

const credentialDigest = (token) =>
  createHash('sha256').update(Buffer.from(token, 'base64')).digest()

export function matchesWorkspaceAuthorization(header, authentication) {
  const token = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})$/iu.exec(header || '')?.[1]
  return Boolean(token && timingSafeEqual(credentialDigest(token), authentication))
}

export function deploymentOptions(env) {
  const mode = env.MEME_FORGE_MODE || 'local'
  if (mode !== 'local' && mode !== 'container')
    throw new Error('MEME_FORGE_MODE 请使用 local 或 container。')
  const requestedHost = env.HOST || (mode === 'container' ? '0.0.0.0' : '127.0.0.1')
  if (!LOOPBACK.has(requestedHost) && !(mode === 'container' && requestedHost === '0.0.0.0'))
    throw new Error('请使用本机回环地址，或在容器模式下设置 HOST=0.0.0.0。')
  const host = requestedHost === '[::1]' ? '::1' : requestedHost
  const port = Number(env.PORT || 8787)
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('PORT 请使用 0–65535 的整数。')

  const configuredOrigin = env.MEME_FORGE_PUBLIC_ORIGIN?.trim()
  const publicOrigin = configuredOrigin && URL.parse(configuredOrigin)
  if (
    configuredOrigin &&
    (mode !== 'container' ||
      publicOrigin?.protocol !== 'https:' ||
      publicOrigin.pathname !== '/' ||
      publicOrigin.username ||
      publicOrigin.password ||
      publicOrigin.search ||
      publicOrigin.hash ||
      LOOPBACK.has(publicOrigin.hostname))
  )
    throw new Error('容器的 MEME_FORGE_PUBLIC_ORIGIN 请填写完整的 HTTPS 站点源。')
  const configuredProxy = env.MEME_FORGE_TRUSTED_PROXY_IP?.trim()
  const trustedProxyIp = normalizedAddress(configuredProxy)
  if (configuredProxy && !trustedProxyIp)
    throw new Error('MEME_FORGE_TRUSTED_PROXY_IP 请填写直接连接工作台的反代 IP。')
  const authorization = workspaceAuthorization(env)
  const proxyAuthentication = !authorization && env.MEME_FORGE_PROXY_AUTH === 'true'
  if (proxyAuthentication && (!publicOrigin || !trustedProxyIp))
    throw new Error('反代认证需要配置 MEME_FORGE_PUBLIC_ORIGIN 和 MEME_FORGE_TRUSTED_PROXY_IP。')
  if (publicOrigin && !authorization && !proxyAuthentication)
    throw new Error('域名部署需要设置工作台用户名和密码，或明确启用 MEME_FORGE_PROXY_AUTH。')
  return {
    host,
    port,
    publicOrigin,
    trustedProxyIp,
    proxyAuthentication,
    proxySecret: env.MEME_FORGE_PROXY_SECRET?.trim() || '',
    authentication: authorization && credentialDigest(authorization.slice(6)),
  }
}

export function createAuthenticationLimiter({
  attempts = 5,
  cooldown = 30_000,
  globalAttempts = 30,
  globalCooldown = 60_000,
  capacity = 4096,
} = {}) {
  const failures = new Map()
  let global = { count: 0, until: 0 }
  let saturatedUntil = 0
  function current(address, now) {
    const record = failures.get(address)
    if (record && record.until > now) return record
    failures.delete(address)
  }
  return {
    retryAfter(address, now = Date.now()) {
      if (saturatedUntil > now) return Math.ceil((saturatedUntil - now) / 1000)
      // Rotating source addresses must not buy unlimited attempts.
      if (global.until > now && global.count >= globalAttempts)
        return Math.ceil((global.until - now) / 1000)
      const record = current(address, now)
      return record && record.count >= attempts ? Math.ceil((record.until - now) / 1000) : 0
    },
    recordFailure(address, now = Date.now()) {
      const count = (current(address, now)?.count ?? 0) + 1
      failures.delete(address)
      failures.set(address, { count, until: now + cooldown })
      global = { count: (global.until > now ? global.count : 0) + 1, until: now + globalCooldown }
      if (failures.size > capacity) {
        for (const [key, record] of failures) if (record.until <= now) failures.delete(key)
        // A full table blocks everyone instead of letting an attacker flush other records.
        if (failures.size > capacity) saturatedUntil = now + cooldown
      }
    },
    clear(address) {
      failures.delete(address)
    },
  }
}

export function matchesProxySecret(header, secret) {
  if (!secret) return true
  if (typeof header !== 'string') return false
  const digest = (value) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(header), digest(secret))
}

export function checkWorkspaceAccess(headers, publicOrigin, { method, path } = {}) {
  const host = headers.host && URL.parse(`http://${headers.host}`)
  if (!host || host.username || host.password || host.pathname !== '/' || host.search || host.hash)
    return { status: 400, error: '请求地址无效' }

  const publicHost = matchesPublicHost(headers.host, publicOrigin)
  if (!publicHost && !LOOPBACK.has(host.hostname))
    return { status: 403, error: '此工作台仅允许从配置的地址访问。' }
  if (headers.origin) {
    const origin = URL.parse(headers.origin)
    const allowed = publicHost
      ? origin?.origin === publicOrigin.origin
      : origin && LOOPBACK.has(origin.hostname) && ['http:', 'https:'].includes(origin.protocol)
    if (!allowed) return { status: 403, error: '不允许跨站访问工作台。' }
  }
  const workbenchNavigation =
    method === 'GET' &&
    path === '/' &&
    headers['sec-fetch-mode'] === 'navigate' &&
    headers['sec-fetch-dest'] === 'document'
  if (headers['sec-fetch-site'] === 'cross-site' && !workbenchNavigation)
    return { status: 403, error: '不允许跨站访问工作台。' }
}

export function trustedProxyRequest(request, publicOrigin, trustedProxyIp) {
  const peer = normalizedAddress(request.socket.remoteAddress)
  if (matchesPublicHost(request.headers.host, publicOrigin)) return peer === trustedProxyIp
  return (
    request.method === 'GET' &&
    request.path === '/api/health' &&
    (peer === normalizedAddress('127.0.0.1') || peer === normalizedAddress('::1'))
  )
}
