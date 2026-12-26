import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { estimateCost } from '../shared/model-cost.mjs'
import { runSuite } from './suite.mjs'
import { materialReady } from '../shared/material-readiness.mjs'
import { acceptsReferenceImages } from '../shared/image-capabilities.mjs'
import { MATERIAL_SPECS, selectedAppreciationIds } from './specs.mjs'
import {
  composeLocalWechatMaterial,
  wechatIconReference,
  wechatMaterialPrompt,
  wechatMaterialReference,
  wechatPalette,
} from './wechat-materials.mjs'
import {
  animationSignature,
  materialSignature,
  rememberMaterial,
  textMaterialSource,
} from './versions.mjs'
import { saveArtworkSource, saveStaticSticker } from './sticker-assets.mjs'
import { readStickerArtwork } from './captions.mjs'
import { generateImage, safeProviderError } from './providers.mjs'
import {
  planStickerAnimation,
  renderStickerGif,
  supportsStoryboard,
  suiteDuration,
} from './animation.mjs'
import { jobSchema, supportsDrawing, supportsPlanning } from './schemas.mjs'
import {
  normalizePortrait,
  prepareArtwork,
  gridCells,
  cropArtwork,
  composeMaterial,
  checkImage,
  artworkFingerprint,
  artworkLooksDuplicated,
  fitWechatMaterialSize,
  normalizeWechatMaterial,
} from './images.mjs'

function wechatMaterialTargets(project, ids) {
  const optional = new Set(selectedAppreciationIds(project))
  return MATERIAL_SPECS.filter(({ id, wechat }) => {
    if (ids) return ids.includes(id)
    const asset = project.materials[id]
    return (wechat.required || optional.has(id)) && !materialReady(asset, true)
  })
}

export function targetsFor(project, parameters) {
  if (parameters.kind === 'portrait') return [{ id: 'portrait', label: '角色定妆图' }]
  if (parameters.kind === 'materials') {
    const selected =
      parameters.ids ||
      (parameters.materialMode === 'wechat'
        ? wechatMaterialTargets(project).map(({ id }) => id)
        : MATERIAL_SPECS.filter(
            (spec) => !project.materials[spec.id] || project.materials[spec.id].stale,
          ).map(({ id }) => id))
    if (selected.some((id) => !MATERIAL_SPECS.some((spec) => spec.id === id)))
      throw Object.assign(new Error('物料编号无效'), { status: 400 })
    return MATERIAL_SPECS.filter((spec) => selected.includes(spec.id)).map((spec) => ({
      id: spec.id,
      label: spec.name,
    }))
  }
  const selected =
    parameters.ids ||
    project.plan.stickers
      .filter((item) =>
        parameters.kind === 'gif'
          ? project.stickers[item.id]?.png &&
            !project.stickers[item.id]?.stale &&
            (!project.stickers[item.id]?.gif ||
              project.stickers[item.id]?.gifStale ||
              (parameters.gifMode === 'storyboard' &&
                !project.stickers[item.id].gif.animationSignature))
          : !project.stickers[item.id]?.png || project.stickers[item.id]?.stale,
      )
      .map((item) => item.id)
  if (selected.some((id) => !project.plan.stickers.some((item) => item.id === id)))
    throw Object.assign(new Error('表情编号无效'), { status: 400 })
  const targets = project.plan.stickers
    .filter((item) => selected.includes(item.id))
    .map((item) => ({ id: item.id, label: item.label }))
  if (parameters.kind === 'stickers') {
    const fullPack = !parameters.ids || targets.length === project.plan.stickers.length
    const ids = parameters.wechatMaterialIds ?? (project.wechatMode && fullPack ? undefined : [])
    targets.push(
      ...wechatMaterialTargets(project, ids).map(({ id, name }) => ({
        id,
        label: name,
        kind: 'materials',
      })),
    )
  }
  return targets
}

function materialInputs(project, plan, parameters, item) {
  const spec = MATERIAL_SPECS.find(({ id }) => id === item.id)
  const wechat = item.kind === 'materials' || parameters.materialMode === 'wechat'
  const textOnly = plan.textMode === 'text-only'
  const compact = ['cover', 'icon'].includes(spec.id)
  const callsModel = !textOnly && (wechat || (parameters.materialMode === 'ai' && !compact))
  const stickerReference =
    wechat && (!spec.wechat.required || (compact && callsModel))
      ? wechatMaterialReference(project, plan, spec.id)
      : undefined
  const textSticker = textOnly ? textMaterialSource(project) : undefined
  return { spec, wechat, textOnly, compact, callsModel, stickerReference, textSticker }
}

// Quotes can be recomputed without storing drafts or exposing provider keys/extra parameters.
// Restarting the service invalidates an open quote, not the saved job or its completed items.
const quoteKey = randomBytes(32)

function quotedVersions(project, parameters, targets) {
  return targets.map((target) => {
    const kind = target.kind ?? parameters.kind
    if (kind === 'portrait') return project.candidatePortraitId
    if (kind === 'materials') {
      const { stickerReference, textSticker } = materialInputs(
        project,
        project.plan,
        parameters,
        target,
      )
      return [project.materials[target.id]?.id, stickerReference?.asset.id ?? textSticker?.id]
    }
    // Replacing the still also invalidates its current GIF. Saving a storyboard can
    // change gifStale without replacing either asset, so bind the versions only.
    const state = project.stickers[target.id]
    return [state?.png?.id, state?.gif?.id]
  })
}

function executionMode(parameters, batchMode, stickerCount, calls) {
  if (!calls) return '本地处理'
  if (parameters.kind === 'portrait') return '角色定妆'
  if (parameters.kind === 'stickers')
    return batchMode === 'grid' && stickerCount > 1 ? '宫格生图' : '逐张生图'
  if (parameters.kind === 'materials')
    return parameters.materialMode === 'wechat' ? '微信物料生图' : 'AI 物料生图'
  const modes = { ai: 'AI 逐帧', storyboard: 'AI 动作分镜', native: '原生 GIF' }
  return `${modes[parameters.gifMode]} · ${parameters.frames} 帧`
}

export class EstimateConflict extends Error {
  constructor(estimate, missing = false) {
    super(missing ? '请先查看并确认本次模型调用估算。' : '估算已变化，请核对新的估算后再确认。')
    this.status = 409
    this.code = missing ? 'estimate_required' : 'estimate_changed'
    this.estimate = estimate
  }
}

export function estimateJob(project, parameters, settings, resumeOf) {
  const targets = targetsFor(project, parameters)
  const attached = targets.filter(({ kind }) => kind === 'materials').length
  const stickerCount = targets.length - attached
  const textOnly = project.plan.textMode === 'text-only'
  let calls = 0
  if (parameters.kind === 'portrait') calls = 1
  if (parameters.kind === 'stickers' && !textOnly)
    calls =
      settings.image.batchMode === 'grid' && stickerCount > 1
        ? Math.ceil(stickerCount / 8)
        : stickerCount
  if (parameters.kind === 'gif')
    calls =
      parameters.gifMode === 'ai'
        ? targets.length * parameters.frames
        : parameters.gifMode === 'native' || parameters.gifMode === 'storyboard'
          ? targets.length
          : 0
  let materialCalls = textOnly ? 0 : attached
  if (parameters.kind === 'materials' && !textOnly) {
    if (parameters.materialMode === 'wechat') materialCalls = targets.length
    if (parameters.materialMode === 'ai')
      materialCalls = targets.filter((item) => !['cover', 'icon'].includes(item.id)).length
  }
  calls += materialCalls
  const planningCalls =
    parameters.kind === 'gif' &&
    parameters.gifMode === 'storyboard' &&
    targets.length === 1 &&
    parameters.action &&
    parameters.autoPlan
      ? 1
      : 0
  const native = parameters.kind === 'gif' && parameters.gifMode === 'native'
  const imageEndpoint = native ? settings.gif.endpoint : settings.image.baseUrl
  const cannotEdit = calls > 0 && !native && !acceptsReferenceImages(settings.image)
  const animatedReference =
    parameters.kind === 'gif' && ['ai', 'storyboard'].includes(parameters.gifMode)
  const hasCharacterImage = Boolean(project.references.length || project.selectedPortraitId)
  const portraitOnly =
    parameters.kind === 'portrait' && !project.plan.character.trim() && hasCharacterImage
  const referenceUnavailable = cannotEdit && (animatedReference || portraitOnly)
  const usesReference = calls > 0 && (parameters.kind === 'gif' || hasCharacterImage)
  const referenceNotice = !cannotEdit
    ? usesReference
      ? '本次会向模型发送角色或表情底图作为参考。'
      : null
    : animatedReference
      ? '这种动图需要参考图编辑，请更换连接或选择本地轻动效。'
      : portraitOnly
        ? '当前接口不能读取上传的角色图。请开启参考图编辑，或填写角色描述后使用文生图。'
        : hasCharacterImage
          ? '这次只会发送文字描述，不会发送参考图或定妆图，角色外观可能改变。'
          : null
  const estimate = {
    cost: estimateCost(settings, { chat: planningCalls, image: calls }),
    targets,
    calls,
    materialCalls,
    planningCalls,
    needsImageConnection: calls > 0 && !supportsDrawing(settings, imageEndpoint),
    referenceUnavailable,
    referenceNotice,
    model: calls ? settings.image.model : '本地处理',
    planningModel: planningCalls ? settings.chat.model : null,
    connection: calls
      ? [
          URL.parse(imageEndpoint)?.origin,
          native ? '原生 GIF' : settings.image.protocol,
          ...(!native && settings.image.protocol === 'images'
            ? [settings.image.size, settings.image.quality]
            : []),
        ]
          .filter(Boolean)
          .join(' · ')
      : null,
    mode: executionMode(parameters, settings.image.batchMode, stickerCount, calls),
    outputs: targets.length,
  }
  // Saving the user's own storyboard advances the plan revision. Compare every other
  // quoted input (including private provider options) without exposing those values.
  const termsId = createHmac('sha256', quoteKey)
    .update(
      JSON.stringify([
        project.id,
        resumeOf ?? null,
        project.selectedPortraitId,
        parameters,
        estimate,
        calls ? project.references.map(({ id }) => id) : null,
        quotedVersions(project, parameters, targets),
        calls || planningCalls ? settings.proxyUrl : null,
        calls ? settings.image : null,
        planningCalls ? settings.chat : null,
        calls || planningCalls ? settings.pricing : null,
        native ? imageEndpoint : null,
      ]),
    )
    .digest('base64url')
  const planRevision = project.planRevision
  const estimateId = createHmac('sha256', quoteKey)
    .update(JSON.stringify([termsId, planRevision]))
    .digest('base64url')
  return { ...estimate, planRevision, termsId, estimateId }
}

function requireReady(project, parameters, store) {
  if (parameters.kind === 'portrait') {
    if (
      !project.plan.character.trim() &&
      !project.references.length &&
      !store.activePortrait(project)
    )
      throw Object.assign(new Error('请先填写角色描述或上传参考图。'), { status: 400 })
    return
  }
  const textOnly = project.plan.textMode === 'text-only'
  const localMotion = parameters.kind === 'gif' && parameters.gifMode === 'motion'
  if (parameters.kind === 'stickers' && textOnly) return
  if (parameters.kind === 'materials' && textOnly) {
    if (!textMaterialSource(project))
      throw Object.assign(new Error('请先生成至少一张有效的纯文字表情，再制作物料。'), {
        status: 400,
      })
    return
  }
  if (parameters.kind === 'gif' && textOnly && !localMotion)
    throw Object.assign(new Error('纯文字表情请选择本地轻动效。'), { status: 400 })
  if (!(textOnly && localMotion) && (!store.activePortrait(project) || !project.characterLocked))
    throw Object.assign(new Error('请先在角色定妆页选择并锁定一个角色版本。'), { status: 400 })
  if (parameters.kind === 'gif') {
    const targets = targetsFor(project, parameters)
    if (parameters.gifMode === 'ai' && !acceptsReferenceImages(store.settings.image))
      throw Object.assign(new Error('AI 逐帧需要参考图编辑。请开启编辑，或选择本地预览动效。'), {
        status: 400,
      })
    if (parameters.gifMode === 'storyboard') {
      if (!supportsStoryboard(store.settings))
        throw Object.assign(new Error('AI 动作分镜需要配置生图模型并启用参考图编辑。'), {
          status: 400,
        })
      if (parameters.action && targets.length !== 1)
        throw Object.assign(new Error('一句动作描述用于单张动图。批量生成请分别填写动作分镜。'), {
          status: 400,
        })
      if (parameters.action && parameters.autoPlan && !supportsPlanning(store.settings))
        throw Object.assign(new Error('请连接 LLM，或使用动作描述直接生成。'), { status: 400 })
      const missing = targets.filter(
        ({ id }) => !project.plan.stickers.find((item) => item.id === id)?.animation,
      )
      if (missing.length && !parameters.action)
        throw Object.assign(
          new Error(
            '请填写动作描述或补齐这些表情的分镜。' + missing.map(({ label }) => label).join('、'),
          ),
          { status: 400 },
        )
    }
    for (const target of targets) {
      if (!project.stickers[target.id]?.png || project.stickers[target.id].stale)
        throw Object.assign(new Error(`请先生成「${target.label}」的有效静态表情。`), {
          status: 400,
        })
    }
  }
}

const saveFailure = '未能保存任务结果，请检查本地数据目录。'
const shutdownReason = new DOMException('服务正在关闭', 'AbortError')
const interruptionMessage = '服务关闭时任务中断。已完成的素材已保留，可继续生成剩余项目。'

export class JobRunner {
  constructor(store) {
    this.store = store
    this.queue = []
    this.controllers = new Map()
    this.pendingWrites = new Map()
    this.runningLanes = new Map()
    this.stopping = false
  }

  get running() {
    return this.runningLanes.size > 0
  }

  interrupt() {
    if (this.stopping) return
    this.stopping = true
    // Leave queued records on disk for Store.initialize to recover on restart.
    for (const { job } of this.queue) this.controllers.delete(job.id)
    this.queue.length = 0
    for (const { job, controller } of this.runningLanes.values()) {
      if (job.progress === job.total || controller.signal.aborted || !this.controllers.has(job.id))
        continue
      controller.abort(shutdownReason)
    }
  }

  async create(project, parameters, { estimateId, resumeOf } = {}) {
    if (project.jobs.some((job) => ['queued', 'running'].includes(job.status)))
      throw Object.assign(new Error('这份作品有任务正在进行，请等它完成或先取消。'), {
        status: 409,
      })
    const settings = structuredClone(this.store.settings)
    const estimate = estimateJob(project, parameters, settings, resumeOf)
    if (estimateId !== undefined && estimateId !== estimate.estimateId)
      throw new EstimateConflict(estimate)
    if (estimate.referenceUnavailable)
      throw Object.assign(new Error(estimate.referenceNotice), { status: 400 })
    requireReady(project, parameters, this.store)
    if (!estimate.targets.length)
      throw Object.assign(new Error('没有待生成的项目。可选择一张表情或物料重新生成。'), {
        status: 400,
      })
    const usesNativeGif = parameters.kind === 'gif' && parameters.gifMode === 'native'
    if (usesNativeGif && !settings.gif.endpoint)
      throw Object.assign(new Error('请先配置自定义 GIF 接口地址。'), { status: 400 })
    if (estimate.needsImageConnection)
      throw Object.assign(new Error('请在「模型连接」配置生图服务。'), {
        status: 400,
      })
    if ((estimate.calls || estimate.planningCalls) && estimateId === undefined)
      throw new EstimateConflict(estimate, true)
    return this.enqueue(project, parameters, settings, estimate, { estimateId, resumeOf })
  }

  async enqueue(project, parameters, settings, estimate, { estimateId, resumeOf } = {}) {
    if (this.stopping)
      throw Object.assign(new Error('服务正在关闭，请在重启后再提交任务。'), { status: 503 })
    const job = {
      id: randomUUID(),
      projectId: project.id,
      planRevision: project.planRevision,
      portraitId: project.selectedPortraitId,
      ...(resumeOf && { resumeOf }),
      kind: parameters.kind,
      parameters,
      status: 'queued',
      total: estimate.outputs,
      progress: 0,
      succeeded: 0,
      calls: 0,
      ...(estimateId !== undefined && { estimateId }),
      estimatedCalls: estimate.calls + estimate.planningCalls,
      estimatedMode: estimate.mode,
      model: estimate.model,
      items: estimate.targets.map((target) => ({ ...target, status: 'queued' })),
      createdAt: new Date().toISOString(),
    }
    const controller = new AbortController()
    // A provider's Retry-After can be minutes long. Keep local jobs in other
    // projects moving, while serializing all jobs that may call a provider.
    const lane = job.estimatedCalls === 0 ? 'local' : 'model'
    const context = {
      lane,
      project,
      writer: this.store.jobAssetWriter(project),
      job,
      settings,
      plan: structuredClone(project.plan),
      portrait: this.store.activePortrait(project),
      references: [...project.references],
      ...(parameters.kind === 'suite' && { suite: estimate }),
      controller,
    }
    project.jobs.unshift(job)
    this.controllers.set(job.id, controller)
    const write = this.saveProgress(project)
    this.pendingWrites.set(job.id, write)
    try {
      await write
    } catch (error) {
      this.controllers.delete(job.id)
      project.jobs = project.jobs.filter(({ id }) => id !== job.id)
      throw error
    } finally {
      this.pendingWrites.delete(job.id)
    }
    if (this.stopping) {
      this.controllers.delete(job.id)
      return job
    }
    this.queue.push(context)
    setImmediate(() => {
      void this.drain(lane)
    })
    return job
  }

  resumePlan(project, id) {
    const index = project.jobs.findIndex((job) => job.id === id)
    const job = project.jobs[index]
    if (!job?.interrupted)
      throw Object.assign(new Error('找不到可续跑的中断任务。'), { status: 404 })
    if (job.kind === 'suite')
      throw Object.assign(new Error('请在整套创作中重新核对剩余任务。'), { status: 409 })
    const existing = project.jobs.find((candidate) => candidate.resumeOf === id)
    if (existing) return { existing }
    if (
      (job.planRevision !== undefined && job.planRevision !== project.planRevision) ||
      (job.portraitId !== undefined && job.portraitId !== project.selectedPortraitId)
    )
      throw Object.assign(new Error('作品清单或定妆已变更，请按当前清单重新选择需要生成的素材。'), {
        status: 409,
      })
    const completed = new Set()
    for (const later of project.jobs.slice(0, index))
      for (const item of later.items)
        if (item.status === 'completed')
          completed.add((item.phase || item.kind || later.kind) + ':' + item.id)
    const pending = job.items.filter(
      (item) =>
        item.status !== 'completed' && !completed.has((item.kind || job.kind) + ':' + item.id),
    )
    if (!pending.length) throw Object.assign(new Error('这个任务的素材已补齐。'), { status: 409 })
    const primary = pending.filter((item) => item.kind !== 'materials').map(({ id }) => id)
    const materials = pending.filter((item) => item.kind === 'materials').map(({ id }) => id)
    const parameters =
      job.kind === 'stickers' && !primary.length
        ? { kind: 'materials', materialMode: 'wechat', ids: materials, note: job.parameters.note }
        : {
            ...job.parameters,
            ids: job.kind === 'portrait' ? undefined : primary,
            ...(job.kind === 'stickers' && { wechatMaterialIds: materials }),
          }
    return { parameters: jobSchema.parse(parameters) }
  }

  estimateResume(project, id) {
    const { existing, parameters } = this.resumePlan(project, id)
    if (existing) throw Object.assign(new Error('该中断任务已有续跑记录。'), { status: 409 })
    return estimateJob(project, parameters, this.store.settings, id)
  }

  async resume(project, id, ensureIdle, estimateId) {
    const { existing, parameters } = this.resumePlan(project, id)
    if (existing) {
      await this.pendingWrites.get(existing.id)
      return existing
    }
    ensureIdle(project)
    return this.create(project, parameters, { estimateId, resumeOf: id })
  }

  async cancel(project, id) {
    const job = project.jobs.find((item) => item.id === id)
    if (!job) throw Object.assign(new Error('找不到任务'), { status: 404 })
    const controller = this.controllers.get(id)
    // An enqueue can still roll back. Concurrent cancellations must also wait
    // for the same terminal write before returning the project to the caller.
    while (this.pendingWrites.has(id)) await this.pendingWrites.get(id)
    if (!['queued', 'running'].includes(job.status)) return job
    // Once all results have been accepted, a late cancel cannot undo them.
    if (job.progress === job.total || !controller || controller.signal.aborted) return job
    controller.abort()
    if (job.status === 'queued') {
      const index = this.queue.findIndex((context) => context.job.id === id)
      if (index >= 0) this.queue.splice(index, 1)
      await this.finish(project, job, 'cancelled')
      return job
    }
    job.cancelling = true
    this.touch(project)
    return job
  }

  async saveProgress(project) {
    // Retry only the local write. Repeating an item could bill the user again.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.store.saveProject(project)
        return
      } catch (error) {
        if (attempt === 2) throw new Error(saveFailure, { cause: error })
      }
    }
  }

  touch(project) {
    this.store.scheduleSave(project).catch((error) => {
      console.error('进度暂存未完成，素材会在任务结束时保存。', error.message)
    })
  }

  // Publish the terminal status and its revision together. A client seeing a
  // finished job can immediately request a quote or edit the project.
  async finish(project, job, status, error, interrupted = false) {
    this.controllers.delete(job.id)
    const items = job.items.map((item) =>
      ['queued', 'running'].includes(item.status)
        ? {
            ...item,
            status: status === 'cancelled' ? 'cancelled' : 'failed',
            ...(interrupted && { error }),
          }
        : item,
    )
    const finished = {
      ...job,
      status,
      items,
      ...(interrupted && { interrupted: true }),
      ...(error && { error }),
      finishedAt: new Date().toISOString(),
      cancelling: false,
    }
    const snapshot = { ...project, jobs: project.jobs.map((j) => (j === job ? finished : j)) }
    const write = this.saveProgress(snapshot)
    this.pendingWrites.set(job.id, write)
    try {
      await write
    } catch (error) {
      Object.assign(job, finished, { status: 'failed', error: saveFailure })
      throw error
    } finally {
      this.pendingWrites.delete(job.id)
    }
    Object.assign(job, finished)
    Object.assign(project, { ...snapshot, jobs: project.jobs })
  }

  async drain(lane) {
    if (this.stopping || this.runningLanes.has(lane)) return
    try {
      while (!this.stopping) {
        const index = this.queue.findIndex((context) => context.lane === lane)
        if (index < 0) return
        const [context] = this.queue.splice(index, 1)
        this.runningLanes.set(lane, context)
        const { project, job, controller, settings, writer } = context
        let status, message
        let interrupted = false
        try {
          await this.execute(context)
          if (job.progress !== job.total) controller.signal.throwIfAborted()
          status = job.succeeded === job.total ? 'completed' : job.succeeded ? 'partial' : 'failed'
          if (status === 'failed')
            message = job.items.find((item) => item.error)?.error || '生成失败，可以重新尝试。'
        } catch (error) {
          if (controller.signal.aborted)
            await writer
              .discardUnused()
              .catch(() => console.error('未能清理已取消任务的未采用素材。'))
          interrupted = controller.signal.reason === shutdownReason
          status = controller.signal.aborted && !interrupted ? 'cancelled' : 'failed'
          message = interrupted ? interruptionMessage : safeProviderError(error, settings)
        }
        try {
          await this.finish(project, job, status, message, interrupted)
        } catch {
          console.error(saveFailure)
        }
      }
    } finally {
      this.runningLanes.delete(lane)
    }
  }

  async execute(context) {
    const { project, job, settings } = context
    job.status = 'running'
    job.startedAt = new Date().toISOString()
    await this.saveProgress(project)
    context.controller.signal.throwIfAborted()
    if (job.kind === 'suite') return runSuite(this, context)
    const primaryItems = job.items.filter((item) => item.kind !== 'materials')
    if (
      job.kind === 'stickers' &&
      settings.image.batchMode === 'grid' &&
      context.plan.textMode !== 'text-only' &&
      primaryItems.length > 1
    )
      await this.runGrids(context, primaryItems)
    else await this.runItems(context, primaryItems)
    await this.runItems(
      context,
      job.items.filter((item) => item.kind === 'materials'),
    )
  }

  async runItems(context, items) {
    const { project, job, settings, controller } = context
    for (const item of items) {
      controller.signal.throwIfAborted()
      item.status = 'running'
      this.touch(project)
      try {
        if (context.drawing) await context.drawing.run([item], () => this.runItem(context, item))
        else await this.runItem(context, item)
        item.status = 'completed'
        job.succeeded++
      } catch (error) {
        if (controller.signal.aborted) throw error
        item.status = 'failed'
        item.error = safeProviderError(error, settings)
      }
      job.progress++
      await this.saveProgress(project)
    }
  }

  async references(context, { stickerSource } = {}) {
    if (!acceptsReferenceImages(context.settings.image)) return []
    const references = []
    if (stickerSource) references.push({ bytes: stickerSource })
    if (context.portrait)
      references.push({ bytes: await this.store.readAsset(context.project.id, context.portrait) })
    for (const asset of context.references.slice(0, context.portrait ? 1 : 3))
      references.push({ bytes: await this.store.readAsset(context.project.id, asset) })
    return references
  }

  async image(context, prompt, label, references, { opaque = false } = {}) {
    return generateImage({
      settings: context.settings,
      prompt,
      label,
      references,
      opaque,
      signal: context.controller.signal,
      onUsage:
        context.onUsage ??
        (async (record) => {
          context.project.usage.unshift({ ...record, id: randomUUID(), jobId: context.job.id })
          context.job.calls++
          this.touch(context.project)
        }),
    })
  }

  artPrompt(plan, item, note = '') {
    return `Create ONE original chat sticker illustration. Character identity: ${plan.character}. Art style: ${plan.style}. Expression and action: ${item.label}; ${item.prompt}. ${note ? `Additional direction: ${note}.` : ''} Match the reference character's face, colors, proportions, clothing, and outline exactly. Full character centered with clear margins. Transparent background; if unavailable use pure solid white. No text, letters, watermark, borders or grid.`
  }

  async saveSticker(context, item, source, grid) {
    const sticker = context.plan.stickers.find((candidate) => candidate.id === item.id)
    const usesModel = context.plan.textMode !== 'text-only'
    const artwork = usesModel && !grid ? await prepareArtwork(source) : null
    return saveStaticSticker(context.writer, context.project, sticker, artwork?.bytes || source, {
      signal: context.controller.signal,
      model: usesModel ? context.settings.image.model : '本地排版',
      source:
        grid?.asset ||
        (artwork &&
          (await saveArtworkSource(
            context.writer,
            context.project.id,
            `sticker-${item.id}-original.png`,
            artwork,
          ))),
      crop: grid?.crop,
      clipEdges: grid?.clipEdges,
    })
  }

  async runItem(context, item) {
    const { project, plan, settings, job } = context
    const parameters = job.parameters
    const kind = item.phase || job.kind
    if (kind === 'materials' || item.kind === 'materials') return this.runMaterial(context, item)
    if (kind === 'portrait') {
      const prompt = `Original character design for a consistent sticker pack. ${plan.character}. ${plan.style}. ${parameters.note}. Full body, one character only, readable expressive face, iconic silhouette, centered, transparent background or pure white. No text, no watermark, no character sheet.`
      const source = await this.image(context, prompt, '角色定妆', await this.references(context))
      const png = await normalizePortrait(source)
      const asset = await context.writer.asset(project.id, 'portrait.png', png, {
        model: settings.image.model,
        prompt,
      })
      asset.inspection = await checkImage(png, 768, 768)
      context.controller.signal.throwIfAborted()
      project.portraits.push(asset)
      project.candidatePortraitId = asset.id
    }
    if (kind === 'stickers') {
      const sticker = plan.stickers.find((candidate) => candidate.id === item.id)
      const source =
        plan.textMode === 'text-only'
          ? null
          : await this.image(
              context,
              this.artPrompt(plan, sticker, parameters.note),
              `静态表情 ${item.label}`,
              await this.references(context),
            )
      await this.saveSticker(context, item, source)
    }
    if (kind === 'gif') {
      const sticker = plan.stickers.find((candidate) => candidate.id === item.id)
      const sourcePng = project.stickers[item.id].png
      const source = await readStickerArtwork(this.store, project, sourcePng)
      const signal = context.controller.signal
      const onUsage = async (record) => {
        project.usage.unshift({ ...record, id: randomUUID(), jobId: job.id })
        job.calls++
        this.touch(project)
      }
      const designsAction = parameters.gifMode === 'storyboard' && Boolean(parameters.action)
      let animation = sticker.animation
      if (designsAction) {
        if (parameters.autoPlan) {
          item.detail = '正在设计动作分镜'
          this.touch(project)
        }
        animation = await planStickerAnimation({
          settings,
          plan,
          sticker,
          action: parameters.action,
          autoPlan: parameters.autoPlan,
          signal,
          onUsage,
        })
        item.detail = '正在绘制动作分镜'
        this.touch(project)
      }
      const {
        buffer: gif,
        frames: actualFrames,
        storyboard,
      } = await renderStickerGif({
        source,
        options:
          item.phase === 'gif'
            ? { ...parameters, duration: suiteDuration(sticker, parameters.duration) }
            : parameters,
        settings,
        signal,
        prompt: this.artPrompt(plan, sticker, parameters.action || parameters.note),
        inset: context.compositionFixes?.has(item.id),
        label: `GIF ${item.label}`,
        animation,
        references: ['ai', 'storyboard'].includes(parameters.gifMode)
          ? await this.references(context, { stickerSource: source })
          : undefined,
        onFrame: async (frame) => {
          item.detail = `正在生成第 ${frame}/${parameters.frames} 帧`
          this.touch(project)
        },
        onUsage,
      })
      const asset = await context.writer.asset(project.id, `sticker-${item.id}.gif`, gif, {
        model: parameters.gifMode === 'motion' ? '本地轻动效' : settings.image.model,
      })
      asset.inspection = await checkImage(gif, 240, 240, { gif: true })
      asset.frames = actualFrames
      asset.bakedCaption = false
      if (sourcePng.fixedCaption)
        asset.fixedCaption = parameters.gifMode === 'motion' ? sourcePng.fixedCaption : 'unknown'
      asset.sourcePngId = sourcePng.id
      if (parameters.gifMode !== 'motion') asset.animationSignature = animationSignature(animation)
      if (storyboard) {
        asset.storyboard = await context.writer.asset(
          project.id,
          `sticker-${item.id}-storyboard.png`,
          storyboard,
        )
      }
      signal.throwIfAborted()
      if (
        (designsAction || item.phase === 'gif') &&
        animationSignature(project.plan.stickers.find(({ id }) => id === item.id).animation) !==
          animationSignature(animation)
      ) {
        project.plan.stickers.find(({ id }) => id === item.id).animation = animation
        project.planRevision++
        delete project.animationDrafts[item.id]
      }
      project.stickers[item.id].gif = asset
      project.stickers[item.id].gifStale = false
      project.stickers[item.id].versions.push({ ...asset, type: 'gif' })
    }
  }

  async runMaterial(context, item) {
    const { project, plan, settings, job, portrait, controller } = context
    const { spec, wechat, textOnly, compact, callsModel, stickerReference, textSticker } =
      materialInputs(project, plan, job.parameters, item)
    if (textOnly && !textSticker) throw new Error('请先生成至少一张有效的纯文字表情。')
    const stickerSource =
      stickerReference &&
      (!callsModel || acceptsReferenceImages(settings.image)) &&
      (await readStickerArtwork(this.store, project, stickerReference.asset))
    const palette = wechat ? wechatPalette(project.id) : undefined
    const prompt = !callsModel
      ? ''
      : wechat
        ? wechatMaterialPrompt(plan, spec, job.parameters.note, stickerReference?.item)
        : `Create an expressive illustration of this exact reference character for sticker-pack ${spec.name}. ${plan.character}. ${plan.style}. ${job.parameters.note}. Friendly welcoming gesture, centered character, transparent background or pure white. No text or lettering.`

    let png
    if (callsModel) {
      const references = await this.references(context)
      if (wechat && spec.wechat.transparent) references.splice(1)
      if (stickerSource) {
        const bytes = compact ? await wechatIconReference(stickerSource) : stickerSource
        references.splice(1, 0, { bytes })
      }
      if (
        wechat &&
        spec.id === 'icon' &&
        (settings.image.protocol === 'chat-completions' || settings.image.supportsEdits)
      )
        references[0].bytes = await wechatIconReference(references[0].bytes)
      const source = await this.image(context, prompt, spec.name, references, {
        opaque: wechat && !spec.wechat.transparent,
      })
      png = wechat
        ? await normalizeWechatMaterial(source, spec, palette[0])
        : await composeMaterial(await normalizePortrait(source), spec)
    } else {
      const source =
        stickerSource || (await this.store.readAsset(project.id, textSticker ?? portrait))
      png = wechat
        ? await composeLocalWechatMaterial(source, spec, { textOnly, palette })
        : await composeMaterial(source, spec, { textOnly })
    }
    if (wechat) png = await fitWechatMaterialSize(png, spec)
    const inspection = await checkImage(png, spec.width, spec.height)
    if (wechat && inspection.transparent !== spec.wechat.transparent)
      throw new Error(`${spec.name}需要${spec.wechat.transparent ? '透明' : '不透明的彩色'}背景。`)
    let contentHash
    let fingerprint
    if (wechat && callsModel && spec.id !== 'banner') {
      contentHash = createHash('sha256').update(png).digest('hex')
      if (compact) fingerprint = await artworkFingerprint(png)
      for (const other of this.store.listProjects()) {
        if (other.id === project.id) continue
        const previous = other.materials[spec.id]
        const matchesHash =
          previous?.contentHash === contentHash ||
          other.materialVersions[spec.id]?.some((version) => version.contentHash === contentHash)
        const matchesArtwork = artworkLooksDuplicated(
          fingerprint,
          previous?.artworkInfo?.fingerprint,
        )
        if (matchesHash || matchesArtwork)
          throw new Error(`${spec.name}与「${other.plan.name}」高度重复，请调整主题特征后重绘。`)
      }
    }
    controller.signal.throwIfAborted()
    const asset = await context.writer.asset(project.id, spec.filename, png, {
      model: callsModel ? settings.image.model : '本地排版',
      prompt,
    })
    asset.inspection = inspection
    asset.materialSource = wechat ? 'wechat' : 'general'
    if (wechat) asset.wechat = true
    if (contentHash) asset.contentHash = contentHash
    if (fingerprint) asset.artworkInfo = { opaque: !inspection.transparent, fingerprint }
    if (textSticker) asset.sourcePngId = (stickerReference?.asset || textSticker).id
    else {
      asset.sourcePortraitId = portrait.id
      asset.signature = materialSignature(plan, spec.id, wechat)
    }
    controller.signal.throwIfAborted()
    rememberMaterial(project, spec.id, asset)
  }

  async saveGridCell(context, item, artwork, asset, cell) {
    try {
      const bytes = await cropArtwork(artwork.bytes, cell.crop)
      await this.saveSticker(context, item, bytes, { asset, ...cell })
    } catch (error) {
      if (!context.drawing) throw error
      await context.drawing.retry([item], error, () => this.runItem(context, item))
    }
  }

  async runGrids(context, items) {
    const { job, plan, project, controller, drawing } = context
    const references = await this.references(context)
    for (let offset = 0; offset < items.length; offset += 8) {
      controller.signal.throwIfAborted()
      const group = items.slice(offset, offset + 8)
      if (group.length === 1) {
        await this.runItems(context, group)
        continue
      }
      group.forEach((item) => {
        item.status = 'running'
      })
      this.touch(project)
      let sheet, asset
      try {
        const columns = Math.ceil(group.length / 2)
        const rows = Math.ceil(group.length / columns)
        const directions = group
          .map((item, index) => {
            const sticker = plan.stickers.find((candidate) => candidate.id === item.id)
            return `Cell ${index + 1} (row ${Math.floor(index / columns) + 1}, column ${(index % columns) + 1}): ${sticker.label}, ${sticker.prompt}`
          })
          .join('\n')
        const prompt = `Draw one landscape sprite sheet with exactly ${columns} equal columns and ${rows} equal rows, ${group.length} characters in row-major order. Character: ${plan.character}. Style: ${plan.style}. Keep each individual pose centered and small enough to leave at least 15% whitespace on all 4 sides of its cell. Keep the rows and columns aligned over the entire canvas, including the canvas borders. Pure white background, no backdrop, shadows, visible grid lines, letters, numbers or watermark. Leave unused cells blank.\n${directions}\n${job.parameters.note}`
        const requestSheet = async () => {
          const source = await this.image(
            context,
            prompt,
            `静态宫格 ${offset + 1}–${offset + group.length}`,
            references,
          )
          const artwork = await prepareArtwork(source)
          return { artwork, cells: gridCells(artwork, group.length, columns) }
        }
        sheet = drawing ? await drawing.run(group, requestSheet) : await requestSheet()
        asset = await saveArtworkSource(
          context.writer,
          project.id,
          'sticker-sheet.png',
          sheet.artwork,
        )
      } catch (error) {
        if (controller.signal.aborted) throw error
        for (const item of group) {
          item.status = 'failed'
          item.error = safeProviderError(error, context.settings)
          job.progress++
        }
        await this.saveProgress(project)
        continue
      }
      for (const [index, item] of group.entries()) {
        controller.signal.throwIfAborted()
        try {
          await this.saveGridCell(context, item, sheet.artwork, asset, sheet.cells[index])
          item.status = 'completed'
          job.succeeded++
        } catch (error) {
          if (controller.signal.aborted) throw error
          item.status = 'failed'
          item.error = safeProviderError(error, context.settings)
        }
        job.progress++
        await this.saveProgress(project)
      }
    }
  }
}
