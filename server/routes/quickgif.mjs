import { estimateQuickGif, generateQuickGif, requireQuickGifEstimate } from '../quick-gif.mjs'
import { quickGifSchema } from '../schemas.mjs'
import {
  matchesSettingsVersion,
  settingsChanged,
  settingsVersionSchema,
} from '../settings-version.mjs'

export function registerQuickgif(app, context) {
  const {
    store,
    runner,
    quickGif,
    webdav,
    env,
    authentication,
    chatting,
    editing,
    ensureIdle,
    editProject,
    prepareArtworkPreview,
    abortOnClose,
    sendGifReview,
  } = context
  function checkSettings(request, response, next) {
    const version = settingsVersionSchema.parse(request.body?.settingsVersion)
    if (version && !matchesSettingsVersion(version, store.settingsClock))
      return response.status(409).json({ error: settingsChanged })
    next()
  }
  app.post('/api/quick-gif/estimate', checkSettings, (request, response) => {
    const options = quickGifSchema.parse(request.body)
    response.json(estimateQuickGif(options, structuredClone(store.settings)))
  })
  app.post('/api/quick-gif', checkSettings, async (request, response) => {
    const options = quickGifSchema.parse(request.body)
    const settings = structuredClone(store.settings)
    requireQuickGifEstimate(estimateQuickGif(options, settings), request.body?.estimateId)
    const { buffer, animation } = await generateQuickGif({
      options,
      settings,
      signal: abortOnClose(response),
    })
    if (request.accepts(['gif', 'json']) === 'json')
      return response.json({
        preview: 'data:image/gif;base64,' + buffer.toString('base64'),
        animation,
      })
    response.type('image/gif').send(buffer)
  })
  app.get('/api/quick-gif/jobs/latest', (_request, response) => response.json(quickGif.describe()))
  app.post('/api/quick-gif/jobs', checkSettings, async (request, response) => {
    response.status(202).json(
      await quickGif.start({
        ...quickGifSchema.parse(request.body),
        estimateId: request.body?.estimateId,
      }),
    )
  })
  app.post('/api/quick-gif/jobs/:id/retry/estimate', checkSettings, (request, response) => {
    response.json(quickGif.estimateRetry(request.params.id))
  })
  app.post('/api/quick-gif/jobs/:id/retry', checkSettings, async (request, response) => {
    response.status(202).json(await quickGif.retry(request.params.id, request.body?.estimateId))
  })
  app.post('/api/quick-gif/jobs/:id/cancel', (request, response) => {
    response.json(quickGif.cancel(request.params.id))
  })
  app.get('/api/quick-gif/jobs/:id/result', async (request, response) => {
    response.type('image/gif').send(await quickGif.result(request.params.id))
  })
  app.get('/api/quick-gif/jobs/:id/result/frames', async (request, response) => {
    await sendGifReview(request, response, await quickGif.result(request.params.id))
  })
}
