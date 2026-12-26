import sharp from 'sharp'
import { z } from 'zod'
import { matchesSticker, selectStickerVersion } from '../versions.mjs'
import { checkImage, compactImage, cropArtwork, editStickerGif } from '../images.mjs'
import {
  findDuplicateArtwork,
  readImageUpload,
  saveArtworkSource,
  saveStaticSticker,
} from '../sticker-assets.mjs'
import { stickerDownloadName } from '../../shared/sticker-download.mjs'
import { captionQuery, imageUploadSchema, stickerRepairSchema } from '../schemas.mjs'
import { safeProviderError } from '../providers.mjs'
import { exportProject, WECHAT_STICKER_LIMIT } from '../export.mjs'
import { renderGifArtwork, renderStickerDownload } from '../captions.mjs'
import { currentGif, prepareRedraw, redrawFrame, verifyRedraw } from '../frame-redraw.mjs'

const downloadQuery = z.object({
  format: z.enum(['png', 'gif']),
  preview: z.enum(['true', 'false']).optional(),
  still: z.enum(['true', 'false']).optional(),
  compression: z.literal('wechat').optional(),
})
const frameNumber = z.number().int().min(1).max(60)
const correction = z.string().trim().min(1, '请填写这一帧的修正要求。').max(2000)
const redrawBody = z.object({
  assetId: z.uuid(),
  frame: frameNumber,
  note: correction,
  estimateId: z.string().optional(),
})
const gifEditBody = z
  .object({
    assetId: z.string().uuid(),
    delays: z.array(z.number().int().min(10).max(10000).multipleOf(10)).min(2).max(60).optional(),
    offsets: z
      .array(z.object({ frame: frameNumber, x: z.number(), y: z.number() }))
      .min(1, '请至少选择一帧进行平移。')
      .max(60, '一次最多可平移 60 帧。')
      .optional(),
    replacement: z
      .object({
        frame: frameNumber,
        dataUrl: imageUploadSchema,
        redraw: z.object({ model: z.string(), note: correction, signature: z.string() }).optional(),
      })
      .optional(),
  })
  .refine(
    ({ delays, offsets, replacement }) => delays || offsets || replacement,
    '请调整帧时长、位置或选择替换图片。',
  )

export function registerStickers(app, context) {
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
  app.post(
    '/api/projects/:id/stickers/:stickerId/versions/:versionId',
    async (request, response) => {
      const project = store.getProject(request.params.id)
      ensureIdle(project)
      const item = project.plan.stickers.find(
        (candidate) => candidate.id === request.params.stickerId,
      )
      const state = project.stickers[request.params.stickerId]
      const version = state?.versions.find((asset) => asset.id === request.params.versionId)
      if (!item || !version) return response.status(404).json({ error: '找不到这个历史版本。' })
      const duplicate =
        version.type === 'png' &&
        matchesSticker(project, item, version) &&
        findDuplicateArtwork(project, item, version)
      if (duplicate)
        return response
          .status(422)
          .json({ error: `历史画面与「${duplicate.label}」高度重复，请选择其他版本。` })
      await editProject(project, async () => {
        const updated = structuredClone(project)
        const restored = updated.stickers[item.id].versions.find((asset) => asset.id === version.id)
        selectStickerVersion(updated, item, restored)
        await store.saveProject(updated)
        Object.assign(project, updated)
        response.json(project)
      })
    },
  )
  app.post('/api/projects/:id/stickers/:stickerId/repair', async (request, response) => {
    const project = store.getProject(request.params.id)
    ensureIdle(project)
    const item = project.plan.stickers.find((sticker) => sticker.id === request.params.stickerId)
    if (!item) return response.status(404).json({ error: '找不到这张表情。' })
    if (project.plan.textMode === 'text-only' || !project.characterLocked)
      return response
        .status(400)
        .json({ error: '修图需要先采用角色定妆。纯文字表情可直接改文案后重绘。' })
    const repair = stickerRepairSchema.parse(request.body)
    editing.add(project.id)
    try {
      let source, bytes, crop
      if (repair.type === 'crop') {
        const saved = project.stickers[item.id]?.repairSource
        if (!saved || saved.asset.id !== repair.sourceId || !matchesSticker(project, item, saved))
          return response.status(409).json({ error: '原图已更新，请重新打开这张表情再裁切。' })
        const current = project.stickers[item.id]
        const applied = current.png?.repairSource
        if (
          !current.stale &&
          applied?.asset.id === saved.asset.id &&
          ['left', 'top', 'width', 'height'].every((key) => applied.crop[key] === repair.crop[key])
        )
          return response.json(project)
        source = saved.asset
        crop = repair.crop
        bytes = await cropArtwork(await store.readAsset(project.id, source), crop)
      } else {
        const artwork = await readImageUpload(repair.dataUrl)
        source = await saveArtworkSource(store, project.id, 'sticker-upload.png', artwork)
        bytes = artwork.bytes
      }
      await saveStaticSticker(store, project, item, bytes, {
        source,
        crop,
        model: repair.type === 'crop' ? '手动裁切' : '本地上传',
      })
      await store.saveProject(project)
      response.json(project)
    } catch (error) {
      // Keep the original selected version, and allow the rejected source to be trimmed again.
      await store.saveProject(project)
      response
        .status(error.status || 422)
        .json({ error: safeProviderError(error, store.settings), project })
    } finally {
      editing.delete(project.id)
    }
  })
  app.post(
    '/api/projects/:id/stickers/:stickerId/confirm-no-caption',
    async (request, response) => {
      const project = store.getProject(request.params.id)
      const { format, assetId } = z
        .object({ format: z.enum(['png', 'gif']), assetId: z.uuid() })
        .parse(request.body)
      await editProject(project, async () => {
        const updated = structuredClone(project)
        const state = updated.stickers[request.params.stickerId]
        const asset = state?.[format]
        if (
          !asset ||
          asset.id !== assetId ||
          asset.fixedCaption !== 'unknown' ||
          updated.plan.textMode === 'text-only'
        )
          return response
            .status(409)
            .json({ error: '成品或字幕状态已更新，请核对当前预览。', project })
        for (const version of [asset, ...state.versions.filter((v) => v.id === assetId)]) {
          delete version.fixedCaption
          version.captionEditable = true
        }
        await store.saveProject(updated)
        Object.assign(project, updated)
        response.json(project)
      })
    },
  )
  const gifFrames = '/api/projects/:id/stickers/:stickerId/gif-frames'
  app.post(gifFrames + '/redraw/estimate', async (request, response) => {
    const project = store.getProject(request.params.id)
    const options = redrawBody.parse(request.body)
    const { estimate } = await editProject(project, () =>
      prepareRedraw(store, project, request.params.stickerId, options),
    )
    response.json(estimate)
  })
  app.post(gifFrames + '/redraw', async (request, response) => {
    const project = store.getProject(request.params.id)
    const options = redrawBody.parse(request.body)
    const signal = abortOnClose(response)
    await editProject(project, async () => {
      const prepared = await prepareRedraw(store, project, request.params.stickerId, options)
      if (options.estimateId !== prepared.estimate.estimateId)
        return response.status(409).json({
          code: options.estimateId ? 'estimate_changed' : 'estimate_required',
          error: options.estimateId ? '估算已变化，请重新核对后确认。' : '请先确认本次生图估算。',
          estimate: prepared.estimate,
        })
      try {
        const replacement = await redrawFrame(store, project, prepared, options, signal)
        response.json({ replacement, project })
      } catch (error) {
        response.status(error.status || 422).json({
          error: safeProviderError(error, prepared.settings),
          project,
        })
      }
    })
  })
  app.put(gifFrames, async (request, response) => {
    const project = store.getProject(request.params.id)
    const stickerId = request.params.stickerId
    const { assetId, delays, offsets, replacement } = gifEditBody.parse(request.body)
    response.json(
      await editProject(project, async () => {
        const previous = currentGif(project, stickerId, assetId)
        const origin = replacement?.redraw
          ? verifyRedraw(project, stickerId, assetId, replacement)
          : { model: '本地动图编辑' }
        const source = await renderGifArtwork(store, project, stickerId, previous)
        const bytes = await editStickerGif(source, {
          delays,
          offsets,
          replacement: replacement && {
            frame: replacement.frame,
            bytes: (await readImageUpload(replacement.dataUrl)).bytes,
          },
        })
        const inspection = await checkImage(bytes, 240, 240, { gif: true })
        const writer = store.jobAssetWriter(project)
        const asset = {
          ...(await writer.asset(project.id, 'sticker-' + stickerId + '.gif', bytes, {
            ...origin,
            demo: previous.demo,
          })),
          inspection,
          frames: inspection.frames,
          bakedCaption: false,
          fixedCaption: previous.fixedCaption,
          captionEditable: previous.captionEditable,
          sourcePngId: previous.sourcePngId,
          animationSignature: previous.animationSignature,
          storyboard: previous.storyboard,
        }
        const updated = structuredClone(project)
        updated.stickers[stickerId].gif = asset
        updated.stickers[stickerId].versions.push({ ...asset, type: 'gif' })
        try {
          await store.saveProject(updated)
          return Object.assign(project, updated)
        } catch (error) {
          await writer.discardUnused()
          throw error
        }
      }),
    )
  })
  app.get('/api/projects/:id/stickers/:stickerId/download', async (request, response) => {
    const project = await exportProject(store, request.params.id, request.query.revision)
    const { format, preview, still, compression } = downloadQuery.parse(request.query)
    const item = project.plan.stickers.find(({ id }) => id === request.params.stickerId)
    const state = item && project.stickers[item.id]
    const asset = state?.[format]
    if (!asset || (format === 'gif' && state.gifStale))
      throw Object.assign(new Error('没有可下载的表情文件。'), { status: 404 })
    const filename = `${stickerDownloadName(item)}.${format}`
    let bytes = await renderStickerDownload(
      store,
      project,
      item,
      asset,
      format,
      captionQuery.parse(request.query),
    )
    if (format === 'gif' && preview === 'true' && compression === 'wechat')
      bytes = await compactImage(bytes, { gif: true, maxBytes: WECHAT_STICKER_LIMIT * 1024 })
    if (format === 'gif' && preview === 'true' && still === 'true') {
      response.type('image/png').send(await sharp(bytes).png().toBuffer())
      return
    }
    if (preview !== 'true') response.attachment(filename)
    response.type(`image/${format}`).send(bytes)
  })
}
