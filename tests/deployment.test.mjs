import test from 'node:test'
import assert from 'node:assert/strict'
import { get, request } from 'node:http'
import { createApp } from '../server/index.mjs'
import {
  authenticationAddress,
  createAuthenticationLimiter,
  deploymentOptions,
  checkWorkspaceAccess,
} from '../server/deployment.mjs'
import { listen, temporaryDirectory } from './helpers.mjs'
import { seedLegacyProject } from './sticker-fixtures.mjs'

const publicDeployment = {
  MEME_FORGE_MODE: 'container',
  MEME_FORGE_PUBLIC_ORIGIN: 'https://studio.example.com',
}
const credentials = {
  MEME_FORGE_AUTH_USERNAME: 'studio',
  MEME_FORGE_AUTH_PASSWORD: 'password',
}
const browserNavigation = {
  'Sec-Fetch-Site': 'cross-site',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Dest': 'document',
}

test('生产服务默认监听回环，容器显式开启内部监听并限制代理的站点来源', () => {
  assert.equal(deploymentOptions({}).host, '127.0.0.1')
  assert.equal(deploymentOptions({ PORT: '0' }).port, 0)
  assert.throws(() => deploymentOptions({ HOST: '0.0.0.0' }), /容器模式/u)
  assert.equal(deploymentOptions({ MEME_FORGE_MODE: 'container' }).host, '0.0.0.0')
  assert.throws(
    () =>
      deploymentOptions({
        MEME_FORGE_MODE: 'container',
        MEME_FORGE_PUBLIC_ORIGIN: 'http://studio.example.com',
      }),
    /HTTPS/u,
  )
  const { publicOrigin } = deploymentOptions({
    ...publicDeployment,
    ...credentials,
  })
  assert.equal(checkWorkspaceAccess({ host: '127.0.0.1:8787' }, publicOrigin), undefined)
  assert.equal(
    checkWorkspaceAccess(
      { host: 'studio.example.com', origin: 'https://studio.example.com' },
      publicOrigin,
    ),
    undefined,
  )
  assert.equal(
    checkWorkspaceAccess(
      { host: 'studio.example.com', origin: 'http://127.0.0.1:8787' },
      publicOrigin,
    ).status,
    403,
  )
  assert.equal(checkWorkspaceAccess({ host: 'other.example.com' }, publicOrigin).status, 403)
  assert.equal(
    checkWorkspaceAccess(
      { host: 'studio.example.com', 'sec-fetch-site': 'cross-site' },
      publicOrigin,
    ).status,
    403,
  )
})

test('域名请求只使用明确配置的反代提供的客户端地址', () => {
  const options = { ...publicDeployment, ...credentials }
  assert.throws(
    () => deploymentOptions({ ...options, MEME_FORGE_TRUSTED_PROXY_IP: 'proxy.example.com' }),
    /MEME_FORGE_TRUSTED_PROXY_IP/u,
  )
  const { publicOrigin, trustedProxyIp } = deploymentOptions({
    ...options,
    MEME_FORGE_TRUSTED_PROXY_IP: '192.0.2.10',
  })
  const headers = { host: 'studio.example.com', 'x-real-ip': '203.0.113.20' }
  const forwarded = authenticationAddress(headers, '192.0.2.10', publicOrigin, trustedProxyIp)
  assert.ok(forwarded)
  assert.equal(
    authenticationAddress(headers, '::ffff:192.0.2.10', publicOrigin, trustedProxyIp),
    forwarded,
  )
  assert.equal(
    authenticationAddress(headers, '192.0.2.11', publicOrigin, trustedProxyIp),
    authenticationAddress({}, '192.0.2.11'),
  )
  assert.equal(
    authenticationAddress(headers, '192.0.2.10', publicOrigin),
    authenticationAddress({}, '192.0.2.10'),
  )
  assert.equal(
    authenticationAddress(
      { ...headers, 'x-real-ip': '203.0.113.20, 203.0.113.21' },
      '192.0.2.10',
      publicOrigin,
      trustedProxyIp,
    ),
    authenticationAddress({}, '192.0.2.10'),
  )
})

test('登录配置允许两项留空，拒绝缺少凭据和无效的用户名', () => {
  assert.equal(deploymentOptions({}).authentication, undefined)
  assert.equal(deploymentOptions({ MEME_FORGE_MODE: 'container' }).authentication, undefined)
  assert.throws(() => deploymentOptions(publicDeployment), /域名部署需要/u)
  assert.throws(
    () => deploymentOptions({ ...publicDeployment, MEME_FORGE_PROXY_AUTH: 'true' }),
    /MEME_FORGE_TRUSTED_PROXY_IP/u,
  )
  for (const env of [
    { MEME_FORGE_AUTH_USERNAME: 'studio' },
    { MEME_FORGE_AUTH_PASSWORD: 'password' },
    { MEME_FORGE_AUTH_USERNAME: 'studio:admin', MEME_FORGE_AUTH_PASSWORD: 'password' },
    { MEME_FORGE_AUTH_USERNAME: 'studio', MEME_FORGE_AUTH_PASSWORD: 'line\nbreak' },
  ]) {
    assert.throws(() => deploymentOptions(env), /MEME_FORGE_AUTH_USERNAME/u)
  }
})

test('登录失败次数过多会暂时拒绝，冷却结束后恢复，成功登录清空记录', () => {
  const limiter = createAuthenticationLimiter()
  const now = Date.now()
  for (let attempt = 0; attempt < 4; attempt++) limiter.recordFailure('1.2.3.4', now)
  assert.equal(limiter.retryAfter('1.2.3.4', now), 0)
  limiter.recordFailure('1.2.3.4', now)
  assert.ok(limiter.retryAfter('1.2.3.4', now) > 0)
  assert.equal(limiter.retryAfter('1.2.3.4', now + 60_000), 0)
  limiter.recordFailure('1.2.3.4', now)
  limiter.clear('1.2.3.4')
  assert.equal(limiter.retryAfter('1.2.3.4', now), 0)
})

test('容器登录保护页面、素材和 API，认证后仍校验请求来源', async (test) => {
  const dataDirectory = await temporaryDirectory(test)
  const { app, store } = await createApp({
    dataDirectory,
    env: {
      MEME_FORGE_MODE: 'container',
      MEME_FORGE_PUBLIC_ORIGIN: 'https://studio.example.com',
      MEME_FORGE_AUTH_USERNAME: '西瓜喵',
      MEME_FORGE_AUTH_PASSWORD: '密钥:$literal#password',
    },
  })
  const base = await listen(test, app)
  const project = await seedLegacyProject(store)
  const asset = Object.values(project.stickers).find(({ gif }) => gif).gif
  for (const route of ['/', asset.url, '/api/health']) {
    const guest = await fetch(base + route)
    assert.equal(guest.status, 401, route)
    assert.equal(guest.headers.get('www-authenticate'), 'Basic realm="Meme Forge", charset="UTF-8"')
  }
  const wrong = await fetch(base + '/api/health', {
    headers: { Authorization: 'Basic ' + Buffer.from('西瓜喵:wrong').toString('base64') },
  })
  assert.equal(wrong.status, 401)
  const headers = {
    Authorization: 'Basic ' + Buffer.from('西瓜喵:密钥:$literal#password').toString('base64'),
    Origin: base,
  }
  const health = await fetch(base + '/api/health', { headers })
  assert.equal(health.status, 200)
  const authorizedAsset = await fetch(base + asset.url, { headers })
  assert.equal(authorizedAsset.status, 200)
  assert.equal(authorizedAsset.headers.get('cache-control'), 'private, no-store')
  const crossSite = await fetch(base + '/api/health', {
    headers: { ...headers, Origin: 'https://other.example.com' },
  })
  assert.equal(crossSite.status, 403)

  const navigate = (route, method, headers) =>
    new Promise((resolve, reject) => {
      request(base + route, { method, headers }, (response) => {
        response.resume()
        resolve(response)
      })
        .on('error', reject)
        .end()
    })
  const fromExternalLink = await navigate('/', 'GET', browserNavigation)
  assert.equal(fromExternalLink.statusCode, 401)
  assert.match(fromExternalLink.headers['www-authenticate'], /^Basic/u)
  for (const [route, method, dest] of [
    ['/', 'GET', 'iframe'],
    ['/', 'POST', 'document'],
    ['/api/health', 'GET', 'document'],
    [asset.url, 'GET', 'document'],
  ]) {
    const blocked = await navigate(route, method, {
      ...headers,
      ...browserNavigation,
      'Sec-Fetch-Dest': dest,
    })
    assert.equal(blocked.statusCode, 403, route)
  }
})

test('反代认证模式只接受可信代理发到指定域名的请求，容器健康检查可直连', async (test) => {
  const { app } = await createApp({
    dataDirectory: await temporaryDirectory(test),
    env: {
      ...publicDeployment,
      MEME_FORGE_TRUSTED_PROXY_IP: '127.0.0.1',
      MEME_FORGE_PROXY_AUTH: 'true',
    },
  })
  const base = await listen(test, app)
  assert.equal((await fetch(base + '/api/health')).status, 200)
  assert.equal((await fetch(base + '/api/projects')).status, 403)
  const proxy = await new Promise((resolve, reject) =>
    get(base + '/api/projects', { headers: { Host: 'studio.example.com' } }, (response) => {
      response.resume()
      resolve(response)
    }).on('error', reject),
  )
  assert.equal(proxy.statusCode, 200)
  assert.equal(proxy.headers['cache-control'], 'private, no-store')
})

test('反代下按客户端限制密码校验，冷却不影响其他客户端或登录提示', async (test) => {
  const dataDirectory = await temporaryDirectory(test)
  const { app } = await createApp({
    dataDirectory,
    env: {
      MEME_FORGE_MODE: 'container',
      MEME_FORGE_PUBLIC_ORIGIN: 'https://studio.example.com',
      MEME_FORGE_TRUSTED_PROXY_IP: '127.0.0.1',
      MEME_FORGE_AUTH_USERNAME: 'studio',
      MEME_FORGE_AUTH_PASSWORD: 'password',
    },
  })
  const base = await listen(test, app)
  const client = '203.0.113.20'
  const otherClient = '203.0.113.21'
  const wrong = 'Basic ' + Buffer.from('studio:wrong').toString('base64')
  const correct = 'Basic ' + Buffer.from('studio:password').toString('base64')
  const health = (ip, authorization) =>
    new Promise((resolve, reject) => {
      get(
        base + '/api/health',
        {
          headers: {
            Host: 'studio.example.com',
            'X-Real-IP': ip,
            ...(authorization && { Authorization: authorization }),
          },
          signal: AbortSignal.timeout(5000),
        },
        (response) => {
          response.resume()
          resolve(response)
        },
      ).on('error', reject)
    })
  for (let attempt = 0; attempt < 6; attempt++) {
    assert.equal((await health(client)).statusCode, 401)
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await health(client, wrong)).statusCode, 401)
  }
  const blocked = await health(client, wrong)
  assert.equal(blocked.statusCode, 429)
  assert.ok(Number(blocked.headers['retry-after']) > 0)
  assert.equal((await health(client)).statusCode, 401)
  assert.equal((await health(otherClient, wrong)).statusCode, 401)
  assert.equal((await health(client, correct)).statusCode, 429)
  assert.equal((await health(otherClient, correct)).statusCode, 200)
})
