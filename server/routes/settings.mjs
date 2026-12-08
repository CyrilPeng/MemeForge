import { checkImage, normalizePortrait, normalizeSticker } from '../images.mjs'
import { listCaptionFonts } from '../fonts.mjs'
import { defaultPlan, MATERIAL_SPECS } from '../specs.mjs'
import { dogSvg } from '../../shared/sticker-illustration.mjs'
import { sameServiceOrigin } from '../../shared/loopback.mjs'
import { captionSchema, publicSettings, settingsSchema } from '../schemas.mjs'
import { generateImage, planWithProvider, probeProvider } from '../providers.mjs'
import manifest from '../../package.json' with { type: 'json' }

function mergeSettings(current, input, clearKeys = []) {
  const merged = {
    ...current,
    ...input,
    chat: { ...current.chat, ...input.chat },
    image: { ...current.image, ...input.image },
    gif: { ...current.gif, ...input.gif },
  }
  for (const kind of ['chat', 'image']) {
    if (!input[kind]?.apiKey?.trim()) {
      // Reuse a saved key only when the request still goes to the same service.
      merged[kind].apiKey = sameServiceOrigin(current[kind].baseUrl, merged[kind].baseUrl)
        ? current[kind].apiKey
        : ''
    }
    if (clearKeys.includes(kind)) merged[kind].apiKey = ''
    delete merged[kind].hasApiKey
  }
  return settingsSchema.parse(merged)
}

export function registerSettings(app, context) {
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
  app.get('/api/health', (_request, response) =>
    response.json({ ok: true, version: env.MEME_FORGE_VERSION || manifest.version }),
  )
  app.get('/api/fonts', async (_request, response) => response.json(await listCaptionFonts()))
  app.get('/api/settings', (_request, response) => response.json(publicSettings(store.settings)))
  app.put('/api/settings', async (request, response) => {
    const { clearKeys = [], ...input } = request.body
    const settings = mergeSettings(store.settings, input, clearKeys)
    await store.saveSettings(settings)
    response.json(publicSettings(settings))
  })
  app.post('/api/settings/test/:kind', async (request, response) => {
    if (!['chat', 'image'].includes(request.params.kind))
      return response.status(400).json({ error: '模型类型无效' })
    const { clearKeys = [], ...input } = request.body || {}
    const settings = mergeSettings(store.settings, input, clearKeys)
    response.json(await probeProvider(settings, request.params.kind))
  })
  app.post('/api/settings/smoke/:kind', async (request, response) => {
    const { kind } = request.params
    if (kind !== 'chat' && kind !== 'image')
      return response.status(400).json({ error: '模型类型无效' })
    const { clearKeys = [], withReference = true, ...input } = request.body || {}
    const settings = mergeSettings(store.settings, input, clearKeys)
    const signal = abortOnClose(response)
    if (kind === 'chat') {
      const result = await planWithProvider({
        settings,
        signal,
        project: { plan: defaultPlan(8), messages: [] },
        message:
          '请直接给出一份可应用的方案。为戴黄色围巾的橘猫制作 8 张办公日常表情，含标签和动作。',
      })
      if (!result.plan)
        return response
          .status(422)
          .json({ error: result.warning || '模型响应了，但没有生成可应用的方案。' })
      return response.json({ kind, model: settings.chat.model, plan: result.plan })
    }
    const references = []
    if (withReference) {
      if (settings.image.protocol === 'images' && !settings.image.supportsEdits)
        return response
          .status(400)
          .json({ error: '当前配置禁用了参考图编辑。可开启编辑，或改用文生图试跑。' })
      references.push({ bytes: await normalizePortrait(Buffer.from(dogSvg(0))) })
    }
    const prompt = withReference
      ? 'Draw the same friendly sticker character as the reference, waving hello with one paw. Keep its shape, colors and scarf. Transparent or plain white background, no text.'
      : 'Draw an original orange cat wearing a mint green scarf, waving with one paw. Bold cartoon outline, full body. Transparent or plain white background, no text.'
    const original = await generateImage({
      settings,
      signal,
      prompt,
      references,
      label: '生图试跑',
    })
    const png = await normalizeSticker(original, '', 'none')
    const inspection = await checkImage(png, 240, 240)
    response.json({
      kind,
      model: settings.image.model,
      withReference: Boolean(withReference),
      inspection,
      preview: 'data:image/png;base64,' + png.toString('base64'),
    })
  })
  app.get('/api/material-specs', (_request, response) => response.json(MATERIAL_SPECS))
  app.post('/api/text-sticker-preview', async (request, response) => {
    const caption = captionSchema.parse(request.body?.caption)
    const png = await normalizeSticker(null, caption, 'text-only')
    response.json({ preview: 'data:image/png;base64,' + png.toString('base64') })
  })
}
