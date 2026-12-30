import express from 'express'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { z } from 'zod'
import { captionEditBase, mergeCaptionEdit } from '../../shared/sticker-download.mjs'
import { checkImage } from '../images.mjs'
import { MATERIAL_SPECS } from '../specs.mjs'
import {
  confirmImportedMaterial,
  materialVersionIssue,
  reconcileVersions,
  selectMaterialVersion,
} from '../versions.mjs'
import { readImageUpload } from '../sticker-assets.mjs'
import {
  animationSchema,
  captionSettingsSchema,
  imageUploadSchema,
  MAX_STICKER_COUNT,
  planDraftSchema,
  planSchema,
  stickerCountSchema,
  supportsPlanning,
  wechatAppreciationIdsSchema,
} from '../schemas.mjs'
import { designStickerAnimations, planWithProvider, safeProviderError } from '../providers.mjs'
import {
  createProjectBackup,
  importProjectBackup,
  projectAssetIdSchema,
  readProjectArchive,
  PROJECT_BACKUP_LIMIT,
  PROJECT_BACKUP_MANIFEST,
} from '../project-backup.mjs'
import { importStickerArchive } from '../project-import.mjs'
import { seriesPlan, seriesPrompt } from '../characters.mjs'
import {
  matchesSettingsVersion,
  settingsChanged,
  settingsVersionSchema,
} from '../settings-version.mjs'

const captionPreferencesBody = z.object({
  stickerId: z
    .string()
    .regex(/^\d{2}$/u)
    .optional(),
  settings: captionSettingsSchema.nullable(),
  base: z
    .object({ values: captionSettingsSchema, overrides: captionSettingsSchema.partial() })
    .optional(),
})

const materialEdit = z.object({
  assetId: projectAssetIdSchema,
  revision: z.number().int().nonnegative(),
})
const materialRestore = materialEdit.extend({ assetId: projectAssetIdSchema.nullable() })

async function materialImageIssue(store, project, spec, wechat) {
  let info
  try {
    const bytes = await store.readAsset(project.id, project.materials[spec.id])
    info = await checkImage(bytes, spec.width, spec.height)
  } catch {
    return spec.name + '须为可读取的 ' + spec.width + '×' + spec.height + ' PNG。'
  }
  if (wechat && info.transparent !== spec.wechat.transparent)
    return spec.name + '的透明背景不符合微信要求。'
}

// Decoding a whole archive holds hundreds of megabytes; a second concurrent
// import or backup would be enough to exhaust a small container.
let heavyOperations = 0
async function guardHeavy(operation) {
  if (heavyOperations >= 1)
    throw Object.assign(new Error('正在处理另一份备份或导入，请稍后重试。'), { status: 503 })
  heavyOperations++
  try {
    return await operation()
  } finally {
    heavyOperations--
  }
}

export function registerProjects(app, context) {
  const {
    store,
    checkProjectRevision,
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
  // Real artwork, never a stand-in: the list must show what each work actually contains.
  function projectPreviews(project) {
    const previews = []
    for (const item of project.plan.stickers) {
      const state = project.stickers[item.id]
      const asset = state?.thumbnail?.asset ?? state?.png
      if (asset) previews.push(asset.url)
      if (previews.length === 4) break
    }
    return previews
  }
  function projectSummaries({ trash = false } = {}) {
    return store.listProjects({ trash }).map((project) => ({
      id: project.id,
      name: project.plan.name,
      count: project.plan.count,
      completed: project.plan.stickers.filter(
        (item) => project.stickers[item.id]?.png && !project.stickers[item.id].stale,
      ).length,
      gifs: project.plan.stickers.filter(
        (item) => project.stickers[item.id]?.gif && !project.stickers[item.id].gifStale,
      ).length,
      textMode: project.plan.textMode,
      previews: projectPreviews(project),
      portrait: trash ? null : store.activePortrait(project)?.url || null,
      isDemo: project.isDemo,
      updatedAt: project.updatedAt,
      trashedAt: project.trashedAt,
      sync: webdav.projectStatus(project),
    }))
  }
  app.get('/api/projects', (_request, response) => response.json(projectSummaries()))
  app.get('/api/projects/unavailable', (_request, response) =>
    response.json([...store.unavailable]),
  )
  app.get('/api/projects/trash', (_request, response) =>
    response.json(projectSummaries({ trash: true })),
  )
  app.post('/api/projects', async (request, response) => {
    const input = z
      .object({
        name: z.string().trim().max(20).optional(),
        count: stickerCountSchema.default(16),
        textMode: z.enum(['none', 'text-only']).default('none'),
        wechatMode: z.boolean().default(false),
        wechatAppreciationIds: wechatAppreciationIdsSchema.optional(),
      })
      .parse(request.body || {})
    response.status(201).json(await store.createProject(input))
  })
  app.get('/api/projects/:id', (request, response) => {
    const project = store.getProject(request.params.id)
    response.json({ ...project, chatting: chatting.has(project.id) })
  })
  app.get('/api/projects/:id/progress', (request, response) => {
    const project = store.getProject(request.params.id)
    const activeJobId = project.jobs.find(
      (job) => job.status === 'running' || job.status === 'queued',
    )?.id
    response.json({ revision: project.revision, chatting: chatting.has(project.id), activeJobId })
  })
  app.post(
    '/api/project-backups',
    express.raw({ type: 'application/zip', limit: PROJECT_BACKUP_LIMIT }),
    async (request, response) => {
      const signal = abortOnClose(response)
      const project = await guardHeavy(async () => {
        const entries = await readProjectArchive(request.body)
        const restore = entries.has(PROJECT_BACKUP_MANIFEST)
          ? importProjectBackup
          : importStickerArchive
        return restore(store, entries, signal)
      })
      response.status(201).json(project)
    },
  )
  app.get('/api/projects/:id/backup', async (request, response) => {
    const project = store.getProject(request.params.id)
    await editProject(project, async () => {
      const buffer = await guardHeavy(() =>
        createProjectBackup(store, project, abortOnClose(response)),
      )
      response.attachment(project.plan.name + '.memeforge.zip').send(buffer)
    })
  })
  app.put('/api/projects/:id/wechat-mode', async (request, response) => {
    const project = store.getProject(request.params.id)
    const { enabled, appreciationIds } = z
      .object({
        enabled: z.boolean(),
        appreciationIds: wechatAppreciationIdsSchema.optional(),
      })
      .parse(request.body)
    await editProject(project, async () => {
      const updated = {
        ...project,
        wechatMode: enabled,
        wechatAppreciationIds: appreciationIds ?? project.wechatAppreciationIds,
      }
      await store.saveProject(updated)
      Object.assign(project, updated)
      response.json(project)
    })
  })
  app.post('/api/projects/:id/materials/:materialId/confirm', async (request, response) => {
    const spec = MATERIAL_SPECS.find((entry) => entry.id === request.params.materialId)
    if (!spec) return response.status(404).json({ error: '找不到这项物料。' })
    const project = store.getProject(request.params.id)
    const { assetId, revision } = materialEdit.parse(request.body)
    await editProject(project, async () => {
      const updated = structuredClone(project)
      if (
        revision !== project.revision ||
        assetId !== project.materials[spec.id]?.id ||
        !confirmImportedMaterial(updated, spec.id)
      )
        return response.status(409).json({ error: '物料或作品已更新，请核对当前预览。', project })
      const issue = await materialImageIssue(store, updated, spec, true)
      if (issue) return response.status(422).json({ error: issue })
      await store.saveProject(updated)
      Object.assign(project, updated)
      response.json(project)
    })
  })
  app.get('/api/projects/:id/materials/:materialId/versions', (request, response) => {
    const spec = MATERIAL_SPECS.find((entry) => entry.id === request.params.materialId)
    if (!spec) return response.status(404).json({ error: '找不到这项物料。' })
    const project = store.getProject(request.params.id)
    if (request.query.revision !== String(project.revision))
      return response.status(409).json({ error: '作品已更新，请核对当前预览。', project })
    // The client already has the history. Resolve eligibility against exactly its snapshot.
    const issues = {}
    for (const version of project.materialVersions[spec.id] ?? [])
      issues[version.id] = materialVersionIssue(project, spec.id, version)
    response.json({ issues })
  })
  app.post(
    '/api/projects/:id/materials/:materialId/versions/:versionId',
    async (request, response) => {
      const spec = MATERIAL_SPECS.find((entry) => entry.id === request.params.materialId)
      if (!spec) return response.status(404).json({ error: '找不到这项物料。' })
      const project = store.getProject(request.params.id)
      const { assetId, revision } = materialRestore.parse(request.body)
      await editProject(project, async () => {
        if (revision !== project.revision || assetId !== (project.materials[spec.id]?.id ?? null))
          return response.status(409).json({ error: '物料或作品已更新，请核对当前预览。', project })
        const updated = structuredClone(project)
        const version = updated.materialVersions[spec.id]?.find(
          ({ id }) => id === request.params.versionId,
        )
        if (!version) return response.status(404).json({ error: '找不到这项物料的历史版本。' })
        selectMaterialVersion(updated, spec.id, version)
        if (version.id === assetId) return response.json(project)
        const issue = await materialImageIssue(store, updated, spec, updated.wechatMode)
        if (issue) return response.status(422).json({ error: issue })
        await store.saveProject(updated)
        Object.assign(project, updated)
        response.json(project)
      })
    },
  )
  app.post('/api/projects/:id/copy', async (request, response) => {
    const project = store.getProject(request.params.id)
    const { name } = z.object({ name: z.string().trim().min(1).max(20) }).parse(request.body)
    response
      .status(201)
      .json(await editProject(project, () => store.createProject({ name, copyFrom: project })))
  })
  app.post('/api/projects/:id/trash', async (request, response) => {
    const project = store.getProject(request.params.id, { includeTrash: true })
    await editProject(project, () => store.setTrashed(project, true))
    response.json({ ok: true })
  })
  app.post('/api/projects/:id/restore', async (request, response) => {
    const project = store.getProject(request.params.id, { includeTrash: true })
    await editProject(project, () => store.setTrashed(project, false))
    response.json({ ok: true })
  })
  app.delete('/api/projects/:id', async (request, response) => {
    const project = store.getProject(request.params.id, { includeTrash: true })
    await editProject(project, () => store.purgeProject(project))
    response.json({ ok: true })
  })
  app.put('/api/projects/:id/plan-draft', async (request, response) => {
    const project = store.getProject(request.params.id)
    await editProject(project, async () => {
      const { draft } = z.object({ draft: planDraftSchema.nullable() }).parse(request.body)
      const currentId = project.planDraft?.id ?? 'none'
      if (JSON.stringify(draft) === JSON.stringify(project.planDraft ?? null))
        return response.json(project)
      if (request.get('if-match') !== `"${currentId}"`)
        return response.status(409).json({ error: '草稿已在另一页面更新。', project })
      if (draft && (draft.revision > project.planRevision || draft.id === currentId))
        return response.status(400).json({ error: '清单草稿的版本无效。' })
      response.json(await store.savePlanDraft(project, draft))
    })
  })
  app.put('/api/projects/:id/plan', async (request, response) => {
    const project = store.getProject(request.params.id)
    await editProject(project, async () => {
      const revision = request.get('if-match')
      // An unversioned write could silently replace a newer manifest and invalidate every asset.
      if (revision === undefined)
        return response.status(428).json({
          code: 'revision_required',
          error: '请带上清单版本（If-Match）后再保存。',
          project,
        })
      if (revision !== `"${project.planRevision}"`)
        return response.status(409).json({ error: '清单已有更新，请选择要保留的版本。', project })
      response.json(
        await store.applyPlan(project, planSchema.parse(request.body), {
          draftId: request.get('x-meme-forge-plan-draft'),
        }),
      )
    })
  })
  app.post(
    '/api/projects/:id/animation-designs',
    checkProjectRevision,
    async (request, response) => {
      const project = store.getProject(request.params.id)
      ensureIdle(project)
      const ids = new Set(
        z
          .array(z.string().regex(/^\d{2}$/))
          .min(1)
          .max(MAX_STICKER_COUNT)
          .parse(request.body?.ids),
      )
      const stickers = project.plan.stickers.filter(({ id }) => ids.has(id))
      if (stickers.length !== ids.size)
        return response.status(400).json({ error: '找不到要设计的表情。' })
      const version = settingsVersionSchema.parse(request.body.settingsVersion)
      if (version && !matchesSettingsVersion(version, store.settingsClock))
        return response.status(409).json({ error: settingsChanged })
      const settings = structuredClone(store.settings)
      if (!supportsPlanning(settings))
        return response.status(400).json({ error: '自动设计需要在「模型连接」配置 LLM。' })
      const signal = abortOnClose(response)
      chatting.add(project.id)
      try {
        const ready = Object.fromEntries(
          stickers.flatMap(({ id, animation }) => {
            const design = animation ?? project.animationDrafts[id]
            return design ? [[id, design]] : []
          }),
        )
        const pending = stickers.filter(({ id }) => !ready[id])
        const designs = await designStickerAnimations({
          settings,
          signal,
          plan: project.plan,
          stickers: pending,
          onDrafts: async (drafts) => {
            Object.assign(project.animationDrafts, drafts)
            await store.saveProject(project)
          },
          onUsage: async (record) => {
            project.usage.unshift({ ...record, id: randomUUID() })
            await store.saveProject(project)
          },
        })
        if (!signal.aborted) response.json({ ...ready, ...designs })
      } finally {
        chatting.delete(project.id)
      }
    },
  )
  app.put('/api/projects/:id/animation-designs', async (request, response) => {
    const project = store.getProject(request.params.id)
    await editProject(project, async () => {
      const revision = request.get('if-match')
      if (revision === undefined)
        return response.status(428).json({
          code: 'revision_required',
          error: '请带上清单版本（If-Match）后再保存分镜。',
          project,
        })
      if (revision !== `"${project.planRevision}"`)
        return response.status(409).json({
          code: 'plan_changed',
          error: '清单已在其他窗口更新，请核对分镜后重试。',
          project,
        })
      const designs = z.record(z.string().regex(/^\d{2}$/), animationSchema).parse(request.body)
      const ids = new Set(project.plan.stickers.map(({ id }) => id))
      if (Object.keys(designs).some((id) => !ids.has(id)))
        return response.status(400).json({ error: '找不到要设计的表情。' })
      const plan = {
        ...project.plan,
        stickers: project.plan.stickers.map((item) =>
          designs[item.id] ? { ...item, animation: designs[item.id] } : item,
        ),
      }
      response.json(await store.applyPlan(project, plan))
    })
  })
  app.post('/api/projects/:id/chat', async (request, response) => {
    const project = store.getProject(request.params.id)
    ensureIdle(project)
    const { message, seriesDraft, revision, settingsVersion } = z
      .object({
        message: z.string().trim().min(1).max(3000),
        seriesDraft: z.boolean().default(false),
        revision: z.number().int().nonnegative().optional(),
        settingsVersion: settingsVersionSchema,
      })
      .parse(request.body)
    const series =
      project.series && project.characterLocked && project.plan.textMode !== 'text-only'
    const portrait = store.activePortrait(project)
    if (!seriesDraft && revision !== undefined && project.revision !== revision)
      return response
        .status(409)
        .json({ error: '作品已更新，请核对最新方案和参考图后再发送。', project })
    if (seriesDraft && (!series || !portrait || project.planDraft || project.revision !== revision))
      return response.status(409).json({ error: '作品或定妆已更新，请核对当前清单。', project })
    if (
      (seriesDraft || settingsVersion) &&
      !matchesSettingsVersion(settingsVersion, store.settingsClock)
    )
      return response.status(409).json({ error: settingsChanged, project })
    const settings = structuredClone(store.settings)
    if (!supportsPlanning(settings))
      return response.status(400).json({ error: '请在「模型连接」配置 LLM 后开始规划。' })
    const history = [...project.messages]
    const userMessage = {
      id: randomUUID(),
      role: 'user',
      content: message,
      createdAt: new Date().toISOString(),
    }
    let userSaved = false
    const controller = new AbortController()
    const onClose = () => {
      if (!response.writableEnded) controller.abort()
    }
    response.on('close', onClose)
    chatting.add(project.id)
    try {
      // Publish the new message in memory only after its first write succeeds.
      const updated = { ...project, messages: [...history, userMessage] }
      await store.saveProject(updated)
      Object.assign(project, updated)
      userSaved = true
      const references = []
      if (seriesDraft) references.push({ bytes: await store.readAsset(project.id, portrait) })
      for (const asset of project.references)
        references.push({ bytes: await store.readAsset(project.id, asset) })
      const result = await planWithProvider({
        settings,
        project: { ...project, messages: history },
        message: series ? seriesPrompt(project, message) : message,
        references,
        signal: controller.signal,
        onUsage: async (record) => {
          project.usage.unshift({ ...record, id: randomUUID() })
          await store.saveProject(project)
        },
      })
      const proposal = series ? seriesPlan(project, result, seriesDraft) : result.plan
      const answer = {
        id: randomUUID(),
        role: 'assistant',
        content: result.reply,
        proposal: seriesDraft ? undefined : (proposal ?? undefined),
        warning: result.warning,
        createdAt: new Date().toISOString(),
      }
      const completed = { ...project, messages: [...project.messages, answer] }
      if (seriesDraft && proposal)
        completed.planDraft = { id: randomUUID(), revision: project.planRevision, plan: proposal }
      await store.saveProject(completed)
      Object.assign(project, completed)
      response.json(project)
    } catch (error) {
      if (!userSaved) throw error
      project.messages.push({
        id: randomUUID(),
        role: 'assistant',
        content: `规划未完成：${safeProviderError(error, settings)}`,
        error: true,
        createdAt: new Date().toISOString(),
      })
      await store.saveProject(project)
      if (!controller.signal.aborted)
        response.status(502).json({ error: safeProviderError(error, settings), project })
    } finally {
      chatting.delete(project.id)
      response.off('close', onClose)
    }
  })
  app.post('/api/projects/:id/lock', async (request, response) => {
    const project = store.getProject(request.params.id)
    ensureIdle(project)
    const { portraitId, locked } = z
      .object({ portraitId: z.string().optional(), locked: z.boolean().default(true) })
      .parse(request.body)
    const selected =
      portraitId || (locked && project.candidatePortraitId) || project.selectedPortraitId
    if (!project.portraits.some((asset) => asset.id === selected))
      return response.status(400).json({ error: '请先生成角色定妆图。' })
    if (!locked && selected !== project.selectedPortraitId) {
      return response.status(400).json({ error: '只能解除当前使用中的定妆。' })
    }
    await editProject(project, async () => {
      const updated = structuredClone(project)
      if (locked) {
        updated.selectedPortraitId = selected
        updated.candidatePortraitId = null
        reconcileVersions(updated)
      }
      updated.characterLocked = locked
      await store.saveProject(updated)
      Object.assign(project, updated)
      response.json(project)
    })
  })
  app.post('/api/projects/:id/references', async (request, response) => {
    const project = store.getProject(request.params.id)
    ensureIdle(project)
    const { dataUrl } = z.object({ dataUrl: imageUploadSchema }).parse(request.body)
    await editProject(project, async () => {
      if (project.references.length >= 3)
        throw Object.assign(new Error('最多上传 3 张参考图。'), { status: 400 })
      const { bytes } = await readImageUpload(dataUrl)
      const normalized = await sharp(bytes, { limitInputPixels: 30_000_000 })
        .rotate()
        .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer()
      const writer = store.jobAssetWriter(project)
      const reference = await writer.asset(project.id, 'reference.png', normalized)
      const updated = { ...project, references: [...project.references, reference] }
      try {
        await store.saveProject(updated)
        Object.assign(project, updated)
      } catch (error) {
        await writer.discardUnused()
        throw error
      }
      response.json(project)
    })
  })
  app.delete('/api/projects/:id/references/:assetId', async (request, response) => {
    const project = store.getProject(request.params.id)
    await editProject(project, async () => {
      const updated = {
        ...project,
        references: project.references.filter((asset) => asset.id !== request.params.assetId),
      }
      await store.saveProject(updated)
      Object.assign(project, updated)
      response.json(project)
    })
  })
  app.put('/api/projects/:id/captions', async (request, response) => {
    const project = store.getProject(request.params.id)
    const { stickerId, settings, base } = captionPreferencesBody.parse(request.body)
    await editProject(project, async () => {
      if (stickerId && !project.plan.stickers.some(({ id }) => id === stickerId))
        throw Object.assign(new Error('找不到这张表情。'), { status: 404 })
      const latest = captionEditBase(project, stickerId)
      // Older clients send a whole replacement; current clients send the edit's baseline.
      const { overrides, conflicts } = base
        ? mergeCaptionEdit(settings, base, latest)
        : { overrides: settings ?? {}, conflicts: [] }
      if (conflicts.length)
        return response.status(409).json({
          code: 'caption_conflict',
          fields: conflicts,
          project,
          error: '其他窗口修改了同一项字幕设置，请选择要保留的值。',
        })
      if (
        Object.keys({ ...overrides, ...latest.overrides }).every(
          (key) => overrides[key] === latest.overrides[key],
        )
      )
        return response.json(project)
      const captions = structuredClone(project.captions ?? {})
      const keep = Object.keys(overrides).length > 0
      if (stickerId) {
        captions.stickers ??= {}
        if (keep) captions.stickers[stickerId] = overrides
        else delete captions.stickers[stickerId]
      } else if (keep) captions.default = overrides
      else delete captions.default
      const updated = { ...project, captions }
      await store.saveProject(updated)
      Object.assign(project, updated)
      response.json(project)
    })
  })
}
