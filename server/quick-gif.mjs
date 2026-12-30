import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { planStickerAnimation, renderStickerGif, supportsStoryboard } from './animation.mjs'
import { checkImage, normalizeSticker } from './images.mjs'
import { generateImage, safeProviderError } from './providers.mjs'
import { supportsDrawing, supportsPlanning } from './schemas.mjs'
import { readImageUpload } from './sticker-assets.mjs'
import { acceptsReferenceImages } from '../shared/image-capabilities.mjs'
import { estimateCost } from '../shared/model-cost.mjs'

const RECORD = 'quick-gif/job.json'
const active = (job) => job && ['queued', 'running'].includes(job.status)

// Quotes are recomputed from the current settings, so restarting the service
// invalidates an open quote without touching the saved job.
const quoteKey = randomBytes(32)

export function quickGifCalls(
  options,
  { hasSource = false, hasReference = Boolean(options.dataUrl), hasAnimation = false } = {},
) {
  const imageCalls =
    Number(!hasSource && !hasReference) +
    (options.gifMode === 'ai'
      ? options.frames
      : Number(['storyboard', 'native'].includes(options.gifMode)))
  const planningCalls = Number(
    options.gifMode === 'storyboard' && options.autoPlan && !hasAnimation && !options.animation,
  )
  return { imageCalls, planningCalls }
}

export function estimateQuickGif(options, settings, state = {}) {
  const calls = quickGifCalls(options, state)
  const { dataUrl, ...rest } = options
  const estimateId = createHmac('sha256', quoteKey)
    .update(
      JSON.stringify([
        rest,
        dataUrl ? createHash('sha256').update(dataUrl).digest('hex') : null,
        state,
        settings.proxyUrl,
        settings.image,
        settings.gif.endpoint,
        settings.chat,
        settings.pricing,
      ]),
    )
    .digest('base64url')
  return {
    ...calls,
    estimateId,
    cost: estimateCost(settings, { image: calls.imageCalls, chat: calls.planningCalls }),
    model: calls.imageCalls ? settings.image.model : '本地处理',
    planningModel: calls.planningCalls ? settings.chat.model : null,
  }
}

export function requireQuickGifEstimate(estimate, estimateId) {
  if (!estimate.imageCalls && !estimate.planningCalls) return
  if (estimateId === undefined)
    throw Object.assign(new Error('请先查看并确认本次模型调用估算。'), {
      status: 409,
      code: 'estimate_required',
      estimate,
    })
  if (estimateId !== estimate.estimateId)
    throw Object.assign(new Error('估算已变化，请核对新的估算后再确认。'), {
      status: 409,
      code: 'estimate_changed',
      estimate,
    })
}

function validateMode(options, settings, hasSource) {
  let error
  if (options.gifMode === 'native' && !settings.gif.endpoint)
    error = '请先配置自定义 GIF 接口地址。'
  if (options.gifMode === 'ai' && !acceptsReferenceImages(settings.image))
    error = 'AI 逐帧需要参考图编辑。请开启编辑，或选择本地预览动效。'
  if (options.gifMode === 'storyboard' && !supportsStoryboard(settings))
    error = 'AI 动作分镜需要配置生图模型并启用参考图编辑。'
  if (
    !error &&
    ((!hasSource && !options.dataUrl && !supportsDrawing(settings)) ||
      (options.gifMode === 'native'
        ? !supportsDrawing(settings, settings.gif.endpoint)
        : options.gifMode === 'ai' && !supportsDrawing(settings)))
  )
    error = '请在「模型连接」配置生图服务，或上传图片后选择本地预览动效。'
  if (
    options.gifMode === 'storyboard' &&
    options.autoPlan &&
    !options.animation &&
    !supportsPlanning(settings)
  )
    error = '请在「模型连接」配置 LLM 后使用自动规划。'
  if (error) throw Object.assign(new Error(error), { status: 400 })
}

export async function generateQuickGif({
  options,
  settings,
  signal,
  source,
  reference,
  onStage,
  onAnimation,
  onSource,
}) {
  validateMode(options, settings, source || reference)
  const prompt =
    options.prompt ||
    'Animate the specific expression or prop shown in the reference with one small action and a clear payoff.'
  let animation
  if (options.gifMode === 'storyboard') {
    animation = options.animation
    if (!animation) {
      if (options.autoPlan) await onStage?.('planning')
      animation = await planStickerAnimation({
        settings,
        signal,
        plan: { character: '', style: '' },
        sticker: { id: '01', label: '单张动图' },
        action: prompt,
        autoPlan: options.autoPlan,
      })
      await onAnimation?.(animation)
    }
  }
  if (!source) {
    await onStage?.('base')
    const stillBrief =
      options.gifMode === 'storyboard'
        ? 'Draw only the setup pose just before the requested action begins. Follow any explicit starting pose. If the action starts by lifting a limb or prop, keep it down in its starting position. Leave room for the upcoming gesture.\nSticker and upcoming action: '
        : 'Original isolated chat sticker: '
    const original =
      reference ??
      (options.dataUrl
        ? (await readImageUpload(options.dataUrl)).bytes
        : await generateImage({
            settings,
            signal,
            prompt:
              stillBrief +
              prompt +
              '\nFull subject centered on a transparent or plain white background. No text.',
            label: '单张 GIF 底图',
          }))
    source = await normalizeSticker(original, '', 'none')
    await onSource?.(source)
  }
  signal?.throwIfAborted()
  const { buffer } = await renderStickerGif({
    settings,
    options,
    signal,
    source,
    prompt,
    animation,
    label: '单张 GIF',
    onStage,
  })
  signal?.throwIfAborted()
  await checkImage(buffer, 240, 240, { gif: true })
  return { buffer, animation }
}

export class QuickGifJobs {
  constructor(store) {
    this.store = store
    this.directory = path.join(store.directory, 'quick-gif')
  }

  async initialize() {
    this.job = await this.store.readJson(RECORD, null)
    if (active(this.job)) {
      this.job.status = 'failed'
      this.job.error = '服务已重启，可以从已保存的阶段重试。'
      await this.save(this.job)
    }
  }

  save(job) {
    return this.store.writeJson(RECORD, job)
  }

  filename(id, kind) {
    return path.join(this.directory, id + (kind === 'result' ? '-result.gif' : '-' + kind + '.png'))
  }

  successfulId(job = this.job) {
    return job?.status === 'completed' ? job.id : job?.lastSuccessfulId
  }

  describe(job = this.job) {
    if (!job) return null
    const { id, status, stage, error, animation, options } = job
    return {
      id,
      status,
      stage,
      error,
      animation,
      prompt: options.prompt,
      gifMode: options.gifMode,
      frames: options.frames,
      retryEstimate: quickGifCalls(this.retryOptions(job), this.retryState(job)),
      lastSuccessfulUrl:
        this.successfulId(job) && '/api/quick-gif/jobs/' + this.successfulId(job) + '/result',
      resultUrl: status === 'completed' ? '/api/quick-gif/jobs/' + id + '/result' : undefined,
    }
  }

  retryOptions(job) {
    return { ...job.options, animation: job.animation ?? job.options.animation }
  }

  retryState(job) {
    return {
      hasSource: job.hasSource,
      hasReference: job.hasReference,
      hasAnimation: Boolean(job.animation),
    }
  }

  current(id) {
    if (!this.job || this.job.id !== id)
      throw Object.assign(new Error('找不到这次单张动图任务。'), { status: 404 })
    return this.job
  }

  estimateRetry(id) {
    const job = this.current(id)
    const settings = structuredClone(this.store.settings)
    validateMode(this.retryOptions(job), settings, job.hasSource || job.hasReference)
    return estimateQuickGif(this.retryOptions(job), settings, this.retryState(job))
  }

  async start({ dataUrl, estimateId, ...options }) {
    if (this.starting || active(this.job))
      throw Object.assign(new Error('已有一张动图正在生成。'), { status: 409 })
    const settings = structuredClone(this.store.settings)
    validateMode(options, settings, Boolean(dataUrl))
    requireQuickGifEstimate(estimateQuickGif({ dataUrl, ...options }, settings), estimateId)
    this.starting = true
    try {
      const job = {
        id: randomUUID(),
        options,
        status: 'queued',
        stage: 'queued',
        hasReference: Boolean(dataUrl),
        lastSuccessfulId: this.successfulId(),
      }
      if (dataUrl) {
        const { bytes } = await readImageUpload(dataUrl)
        await fs.mkdir(this.directory, { recursive: true })
        await fs.writeFile(this.filename(job.id, 'reference'), bytes)
      }
      await this.save(job)
      const previous = this.job
      this.job = job
      this.launch(job, settings)
      if (previous) {
        await Promise.allSettled(
          (previous.id === job.lastSuccessfulId
            ? ['reference', 'source']
            : ['reference', 'source', 'result']
          ).map((kind) => fs.rm(this.filename(previous.id, kind), { force: true })),
        )
      }
      return this.describe(job)
    } finally {
      this.starting = false
    }
  }

  async retry(id, estimateId) {
    const job = this.current(id)
    if (this.starting || !['failed', 'cancelled'].includes(job.status))
      throw Object.assign(new Error('此任务当前无法重试。'), { status: 409 })
    const settings = structuredClone(this.store.settings)
    const options = this.retryOptions(job)
    validateMode(options, settings, job.hasSource || job.hasReference)
    requireQuickGifEstimate(estimateQuickGif(options, settings, this.retryState(job)), estimateId)
    const queued = { ...job, status: 'queued', stage: 'queued', error: undefined }
    this.starting = true
    try {
      await this.save(queued)
      this.job = queued
      this.launch(queued, settings)
      return this.describe(queued)
    } finally {
      this.starting = false
    }
  }

  cancel(id) {
    const job = this.current(id)
    if (active(job)) this.controller?.abort()
    return this.describe(job)
  }

  interrupt() {
    this.stopping = true
    this.controller?.abort()
  }

  async result(id) {
    if (id !== this.successfulId())
      throw Object.assign(new Error('动图还未生成。'), { status: 404 })
    return fs.readFile(this.filename(id, 'result'))
  }

  launch(job, settings) {
    const controller = new AbortController()
    if (this.stopping) controller.abort()
    this.controller = controller
    setImmediate(() => void this.run(job, settings, controller))
  }

  async run(job, settings, controller) {
    const signal = controller.signal
    try {
      signal.throwIfAborted()
      job.status = 'running'
      const source = job.hasSource ? await fs.readFile(this.filename(job.id, 'source')) : undefined
      const reference =
        job.hasReference && !source
          ? await fs.readFile(this.filename(job.id, 'reference'))
          : undefined
      const { buffer, animation } = await generateQuickGif({
        options: { ...job.options, animation: job.animation ?? job.options.animation },
        settings,
        signal,
        source,
        reference,
        onStage: async (stage) => {
          signal.throwIfAborted()
          job.stage = stage
          await this.save(job)
        },
        onAnimation: async (animation) => {
          job.animation = animation
          await this.save(job)
        },
        onSource: async (bytes) => {
          await fs.writeFile(this.filename(job.id, 'source'), bytes)
          job.hasSource = true
          await this.save(job)
        },
      })
      await fs.writeFile(this.filename(job.id, 'result'), buffer)
      signal.throwIfAborted()
      const previousId = job.lastSuccessfulId
      const finished = {
        ...job,
        animation,
        status: 'completed',
        stage: 'finished',
        lastSuccessfulId: job.id,
      }
      await this.save(finished)
      Object.assign(job, finished)
      if (previousId && previousId !== job.id)
        await fs.rm(this.filename(previousId, 'result'), { force: true }).catch(() => {})
    } catch (error) {
      const failed = {
        ...job,
        status: signal.aborted ? 'cancelled' : 'failed',
        error: signal.aborted ? '已取消生成。' : safeProviderError(error, settings),
      }
      await this.save(failed).catch(() => {})
      Object.assign(job, failed)
    } finally {
      if (this.controller === controller) this.controller = undefined
    }
  }
}
