import 'dotenv/config'
import express from 'express'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { Store } from './store.mjs'
import { JobRunner } from './jobs.mjs'
import { reviewGif } from './images.mjs'
import { QuickGifJobs } from './quick-gif.mjs'
import { readStickerArtwork, renderGifArtwork } from './captions.mjs'
import { ProjectSync } from './project-sync.mjs'
import { validationMessage } from './schemas.mjs'
import { safeProviderError } from './providers.mjs'
import {
  authenticationAddress,
  checkWorkspaceAccess,
  createAuthenticationLimiter,
  deploymentOptions,
  matchesProxySecret,
  matchesWorkspaceAuthorization,
  trustedProxyRequest,
} from './deployment.mjs'
import { registerAssets } from './routes/assets.mjs'
import { registerCharacters } from './routes/characters.mjs'
import { registerExport } from './routes/export.mjs'
import { registerGeneration } from './routes/generation.mjs'
import { registerProjects } from './routes/projects.mjs'
import { registerQuickgif } from './routes/quickgif.mjs'
import { registerSettings } from './routes/settings.mjs'
import { registerStickers } from './routes/stickers.mjs'
import { registerWebdav } from './routes/webdav.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function assertIdle(project, chatting) {
  if (
    chatting.has(project.id) ||
    project.jobs.some((job) => ['running', 'queued'].includes(job.status))
  )
    throw Object.assign(new Error('这份作品正在规划或生成，请等待完成后修改。'), {
      status: 409,
      code: 'project_busy',
    })
}

function abortOnClose(response) {
  const controller = new AbortController()
  response.once('close', () => {
    if (!response.writableEnded) controller.abort()
  })
  return controller.signal
}

async function sendGifReview(request, response, buffer) {
  const frame = z.coerce.number().int().min(1).max(60).optional().parse(request.query.frame)
  const review = await reviewGif(buffer, frame)
  if (frame !== undefined) response.type('image/png').send(review)
  else response.json(review)
}

function findStickerAsset(project, filename) {
  const format = path.extname(filename).slice(1).toLowerCase()
  if (format !== 'png' && format !== 'gif')
    throw Object.assign(new Error('表情预览文件名无效。'), { status: 400 })
  for (const [stickerId, state] of Object.entries(project.stickers)) {
    const asset =
      state[format]?.filename === filename
        ? state[format]
        : state.versions.find((version) => version.type === format && version.filename === filename)
    if (asset) return { asset, stickerId, format }
  }
  throw Object.assign(new Error('找不到这张表情。'), { status: 404 })
}

export async function createApp({
  dataDirectory = process.env.DATA_DIR || path.join(repositoryRoot, '.data'),
  env = process.env,
} = {}) {
  const { publicOrigin, authentication, trustedProxyIp, proxyAuthentication, proxySecret } =
    deploymentOptions(env)
  if (proxyAuthentication && !proxySecret)
    console.warn(
      '反代认证已启用但未设置 MEME_FORGE_PROXY_SECRET，工作台无法确认反代是否已完成登录。',
    )
  const protectedWorkspace = Boolean(authentication || proxyAuthentication)
  const store = await new Store(dataDirectory, { env }).initialize()
  const webdav = await new ProjectSync(store).initialize()
  const runner = new JobRunner(store)
  const quickGif = new QuickGifJobs(store)
  await quickGif.initialize()
  const app = express()
  let stopping = false
  const chatting = new Set()
  const editing = new Set()
  const artworkPreviews = new Map()

  async function prepareArtworkPreview(project, filename, response) {
    const { asset, stickerId, format } = findStickerAsset(project, filename)
    const key = `${project.id}/${asset.id}`
    let pending = artworkPreviews.get(key)
    if (pending) {
      artworkPreviews.delete(key)
      artworkPreviews.set(key, pending)
    } else {
      pending =
        format === 'gif'
          ? renderGifArtwork(store, project, stickerId, asset)
          : readStickerArtwork(store, project, asset)
      if (artworkPreviews.size >= 64) artworkPreviews.delete(artworkPreviews.keys().next().value)
      artworkPreviews.set(key, pending)
    }
    try {
      const bytes = await pending
      if (!protectedWorkspace)
        response.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
      return { bytes, format }
    } catch (error) {
      if (artworkPreviews.get(key) === pending) artworkPreviews.delete(key)
      // A legacy GIF may be missing the original motion or artwork needed to recover it.
      if (!asset.bakedCaption || ![409, 'ENOENT'].includes(error.status ?? error.code)) throw error
      return { bytes: await store.readAsset(project.id, asset), format }
    }
  }
  function ensureIdle(project) {
    assertIdle(project, chatting)
    if (editing.has(project.id))
      throw Object.assign(new Error('正在处理这份作品，请稍后再试。'), {
        status: 409,
        code: 'project_busy',
      })
  }

  async function editProject(project, operation) {
    ensureIdle(project)
    editing.add(project.id)
    try {
      return await operation()
    } finally {
      editing.delete(project.id)
    }
  }
  // An estimate must describe the artwork the user actually saw. The quote
  // itself subsequently binds the individual inputs used at admission.
  function checkProjectRevision(request, response, next) {
    const expected = request.get('If-Match')
    if (expected === undefined) return next()
    const project = store.getProject(request.params.id)
    if (expected === '"' + project.revision + '"') return next()
    response.status(409).json({
      code: 'project_changed',
      error: '作品已更新，请核对最新素材后再确认。',
      project,
    })
  }
  app.disable('x-powered-by')
  const authenticationLimiter = createAuthenticationLimiter()
  app.use((request, response, next) => {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Frame-Options', 'DENY')
    if (protectedWorkspace) response.setHeader('Cache-Control', 'private, no-store')
    else if (request.path.startsWith('/api/')) response.setHeader('Cache-Control', 'no-store')
    const denial = checkWorkspaceAccess(request.headers, publicOrigin, request)
    if (denial) return response.status(denial.status).json({ error: denial.error })
    if (proxyAuthentication && !trustedProxyRequest(request, publicOrigin, trustedProxyIp))
      return response.status(403).json({ error: '请通过配置的 HTTPS 反代访问工作台。' })
    if (
      proxyAuthentication &&
      !matchesProxySecret(request.get('X-Meme-Forge-Proxy-Secret'), proxySecret)
    )
      return response.status(403).json({ error: '反代未提供有效的工作台密钥。' })
    if (!authentication) return next()

    const authorization = request.get('Authorization')
    const address =
      authorization &&
      authenticationAddress(
        request.headers,
        request.socket.remoteAddress,
        publicOrigin,
        trustedProxyIp,
      )
    if (address) {
      const retryAfter = authenticationLimiter.retryAfter(address)
      if (retryAfter) {
        response.setHeader('Retry-After', String(retryAfter))
        return response.status(429).json({ error: '登录尝试过于频繁，请稍后再试。' })
      }
    }
    if (matchesWorkspaceAuthorization(authorization, authentication)) {
      if (address) authenticationLimiter.clear(address)
      return next()
    }
    if (address) authenticationLimiter.recordFailure(address)
    response.setHeader('WWW-Authenticate', 'Basic realm="Meme Forge", charset="UTF-8"')
    return response.status(401).json({ error: '请输入工作台的用户名和密码。' })
  })
  app.use(express.json({ limit: '32mb' }))
  app.use((_request, response, next) => {
    if (stopping) return response.status(503).json({ error: '工作台正在退出，请稍后重试。' })
    next()
  })

  const context = {
    store,
    runner,
    quickGif,
    webdav,
    env,
    authentication: protectedWorkspace,
    chatting,
    editing,
    ensureIdle,
    editProject,
    checkProjectRevision,
    prepareArtworkPreview,
    abortOnClose,
    sendGifReview,
  }
  registerSettings(app, context)
  registerCharacters(app, context)
  registerWebdav(app, context)
  registerQuickgif(app, context)
  registerProjects(app, context)
  registerStickers(app, context)
  registerGeneration(app, context)
  registerExport(app, context)
  registerAssets(app, context)

  app.use('/api', (_request, response) => response.status(404).json({ error: '接口不存在' }))
  app.use(express.static(path.join(repositoryRoot, 'dist'), { cacheControl: !protectedWorkspace }))
  app.use((request, response, next) => {
    if (request.method !== 'GET' || !request.accepts('html')) return next()
    response.sendFile(
      path.join(repositoryRoot, 'dist', 'index.html'),
      { cacheControl: !protectedWorkspace },
      (error) => {
        if (error) next(error)
      },
    )
  })
  app.use((error, _request, response, _next) => {
    if (response.headersSent) return
    response.setHeader('Cache-Control', 'no-store')
    const status = error instanceof z.ZodError ? 400 : error.status || 500
    // File system and other system errors may carry local paths; keep them in the log only.
    const internal = !(error instanceof z.ZodError) && !error.status && Boolean(error.code)
    if (internal) console.error(error)
    response.status(status).json({
      error: internal
        ? '本地数据文件暂时不可用，请稍后重试。'
        : safeProviderError(new Error(validationMessage(error)), store.settings),
      ...(error.code === 'project_busy' && { code: 'project_busy' }),
    })
  })
  function interrupt() {
    stopping = true
    runner.interrupt()
    quickGif.interrupt()
  }
  return { app, store, runner, interrupt }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { host, port } = deploymentOptions(process.env)
  const dataDirectory = process.env.DATA_DIR || path.join(repositoryRoot, '.data')
  const { lockWorkspace } = await import('./workspace-lock.mjs')
  await lockWorkspace(dataDirectory)
  const { app, interrupt } = await createApp({ dataDirectory })
  const server = app.listen(port, host)
  server.on('listening', () => {
    const urlHost = host.includes(':') ? `[${host}]` : host
    console.log(`Meme Forge ready at http://${urlHost}:${server.address().port}`)
  })
  let fallbackPort = port !== 0 && process.env.MEME_FORGE_FALLBACK_PORT === '1'
  server.on('error', (error) => {
    if (fallbackPort && ['EADDRINUSE', 'EACCES'].includes(error.code)) {
      fallbackPort = false
      server.listen(0, host)
      return
    }
    console.error(error)
    process.exitCode = 1
    process.stdin.pause()
  })
  let closing = false
  function shutdown() {
    if (closing) return
    closing = true
    process.stdin.pause()
    server.close()
    interrupt()
    // Leave the event loop alive for pending checkpoints and atomic file
    // replacements. Drop long-lived clients before the container's grace limit.
    setTimeout(() => server.closeAllConnections(), 1000).unref()
    setTimeout(() => process.exit(1), 8000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  if (process.env.MEME_FORGE_EXIT_ON_STDIN_END === '1') {
    process.stdin.resume()
    process.stdin.once('end', shutdown)
  }
}
