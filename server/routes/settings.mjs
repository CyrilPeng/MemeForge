import { checkImage, normalizePortrait, normalizeSticker } from '../images.mjs'
import { listCaptionFonts } from '../fonts.mjs'
import { defaultPlan, MATERIAL_SPECS } from '../specs.mjs'
import { dogSvg } from '../../shared/sticker-illustration.mjs'
import { acceptsReferenceImages } from '../../shared/image-capabilities.mjs'
import { captionSchema } from '../schemas.mjs'
import {
  feedbackRedactor,
  mergeSettings,
  SettingsConflict,
  settingsSnapshot,
} from '../settings-update.mjs'
import { generateImage, planWithProvider, probeProvider } from '../providers.mjs'
import manifest from '../../package.json' with { type: 'json' }

export function registerSettings(app, context) {
  const { store, env, abortOnClose } = context
  function prepareTrial(request, response, next) {
    const { kind } = request.params
    if (kind !== 'chat' && kind !== 'image' && kind !== 'vision')
      return response.status(400).json({ error: '模型类型无效' })
    const settings = mergeSettings(store.settings, store.settingsClock, request.body, kind)
    response.locals.settings = settings
    response.locals.redact = feedbackRedactor(store.settings, settings)
    next()
  }
  app.get('/api/health', (_request, response) =>
    response.json({ ok: true, version: env.MEME_FORGE_VERSION || manifest.version }),
  )
  app.get('/api/fonts', async (_request, response) => response.json(await listCaptionFonts()))
  app.get('/api/settings', (_request, response) => response.json(settingsSnapshot(store)))
  app.put('/api/settings', async (request, response) => {
    await store.saveSettings((current, clock) => mergeSettings(current, clock, request.body))
    response.json(settingsSnapshot(store))
  })
  app.post('/api/settings/test/:kind', prepareTrial, async (request, response) => {
    const { settings, redact } = response.locals
    response.json(redact(await probeProvider(settings, request.params.kind)))
  })
  app.post('/api/settings/smoke/:kind', prepareTrial, async (request, response) => {
    const { kind } = request.params
    if (kind === 'vision') return response.status(400).json({ error: '请在作品中发起视觉质检。' })
    const { withReference = true } = request.body || {}
    const { settings, redact } = response.locals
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
          .json({ error: redact(result.warning) || '模型响应了，但没有生成可应用的方案。' })
      return response.json({ kind, model: redact(settings.chat.model), plan: redact(result.plan) })
    }
    const references = []
    if (withReference) {
      if (!acceptsReferenceImages(settings.image))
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
      model: redact(settings.image.model),
      withReference: Boolean(withReference),
      inspection,
      preview: 'data:image/png;base64,' + png.toString('base64'),
    })
  })
  app.use('/api/settings', (error, _request, response, next) => {
    if (error instanceof SettingsConflict)
      return response.status(409).json({
        error: error.message,
        fields: error.fields,
        changed: error.changed,
        settings: error.settings,
      })
    if (response.locals.redact)
      return response
        .status(error.status || 502)
        .json({ error: response.locals.redact(error.message) })
    next(error)
  })
  app.get('/api/material-specs', (_request, response) => response.json(MATERIAL_SPECS))
  app.post('/api/text-sticker-preview', async (request, response) => {
    const caption = captionSchema.parse(request.body?.caption)
    const png = await normalizeSticker(null, caption, 'text-only')
    response.json({ preview: 'data:image/png;base64,' + png.toString('base64') })
  })
}
