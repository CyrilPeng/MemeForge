import { materialReady, materialSource } from '../shared/material-readiness.mjs'
import JSZip from 'jszip'
import sharp from 'sharp'
import {
  captionSettings,
  stickerDownloadName,
  wechatKeyword,
  wechatKeywordIssues,
  wechatNameError,
} from '../shared/sticker-download.mjs'
import { MATERIAL_SPECS, selectedAppreciationIds } from './specs.mjs'
import { checkImage, compactImage } from './images.mjs'
import { findDuplicateArtwork } from './sticker-assets.mjs'
import { renderStickerDownload } from './captions.mjs'

export const WECHAT_STICKER_LIMIT = 500

export async function exportProject(store, id, revision) {
  const current = store.getProject(id)
  if (revision === undefined) return structuredClone(current)
  // The in-memory project may already contain an edit whose atomic write is still pending.
  // Serve only the committed revision, whose asset filenames are immutable.
  const snapshot = await store.readJson('projects/' + current.id + '/project.json', null)
  if (!snapshot || snapshot.trashedAt || String(snapshot.revision) !== revision)
    throw Object.assign(new Error('作品已更新。请载入最新版本并重新检查预览，再确认下载。'), {
      status: 412,
    })
  return snapshot
}

async function prepareExport(
  store,
  project,
  { profile = 'archive', compress = false, ids, captions, signal, includeContent = false } = {},
) {
  const wechat = profile !== 'archive'
  const animated = profile === 'wechat-animated'
  const selected = ids && new Set(ids)
  const stickers = project.plan.stickers.filter(({ id }) => !selected || selected.has(id))
  if (selected && (wechat || !stickers.length || selected.size !== stickers.length))
    throw Object.assign(new Error('请选择当前专辑中的表情。选中表情可导出通用素材包。'), {
      status: 400,
    })
  const wechatName = wechat ? project.plan.wechatName || project.plan.name : undefined
  const files = []
  const content = new Map()
  const issues = []
  const missing = []
  const warnings = []
  const omittedGifs = []
  const index = []
  function issue(path, message, blocking = true) {
    issues.push({ path, message, blocking })
    if (!blocking) warnings.push((path ? path + ' · ' : '') + message)
  }
  if (wechat) {
    if (stickers.length < 8 || stickers.length > 24) issue('', '微信表情专辑需要 8–24 张主图。')
    const titleError = wechatNameError(wechatName)
    if (titleError) issue('introduction.txt', titleError)
    const keywords = wechatKeywordIssues(stickers)
    for (const item of stickers) {
      if (keywords[item.id])
        issue(`wechat-keywords/${item.id}`, `${stickerDownloadName(item)} · ${keywords[item.id]}`)
    }
  }
  async function append(
    path,
    input,
    width,
    height,
    { gif = false, limit, transparent, required = true, name } = {},
  ) {
    let buffer = input
    let inspection = await checkImage(buffer, width, height, { gif })
    const maxBytes = limit && limit * 1024
    if (maxBytes && buffer.length > maxBytes && compress) {
      buffer = await compactImage(buffer, { gif, maxBytes })
      if (buffer !== input) inspection = await checkImage(buffer, width, height, { gif })
    }
    if (maxBytes && buffer.length > maxBytes)
      issue(
        path,
        '文件为 ' + Math.ceil(buffer.length / 1024) + ' KB，超过 ' + limit + ' KB。',
        required,
      )
    if (transparent !== undefined && inspection.transparent !== transparent)
      issue(path, transparent ? '需要透明背景。' : '需要不透明的背景。', required)
    if (
      wechat &&
      gif &&
      (inspection.loop !== 0 ||
        inspection.delays?.length !== inspection.frames ||
        inspection.delays.some((delay) => delay < 10))
    )
      issue(path, 'GIF 需要永久循环，且每帧须有有效时长。')
    files.push({
      path,
      name,
      ...inspection,
      maxBytes,
      originalBytes: buffer !== input ? input.length : undefined,
    })
    if (includeContent) content.set(path, buffer)
  }

  for (const item of stickers) {
    signal?.throwIfAborted()
    const { id, label } = item
    const captionEnabled =
      project.plan.textMode !== 'text-only' &&
      (captions?.enabled ?? captionSettings(project, id).enabled)
    const name = stickerDownloadName(item)
    const stem = wechat ? id : name
    const state = project.stickers[id]
    const main = 'main/' + stem + (animated ? '.gif' : '.png')
    const thumb = 'thumb/' + stem + '.png'
    const gif = 'main/' + stem + '.gif'
    const entry = { id, label, name, keyword: wechat ? wechatKeyword(item) : undefined, main: [] }
    index.push(entry)
    const asset = animated ? state?.gif : state?.png
    if (state?.stale || !asset || (animated && state?.gifStale)) {
      const description = state?.stale ? '需要重绘' : animated ? '缺少最新 GIF' : '缺少静态主图'
      missing.push(id + ' ' + label + '（' + description + '）')
      issue(main, '「' + label + '」' + description + '。')
      if (!wechat && state?.gif)
        omittedGifs.push({ path: gif, message: `「${label}」缺少可配套导出的静态图。` })
      continue
    }
    try {
      const bytes = await renderStickerDownload(
        store,
        project,
        item,
        asset,
        animated ? 'gif' : 'png',
        captions,
      )
      await append(main, bytes, 240, 240, {
        gif: animated,
        limit: wechat ? WECHAT_STICKER_LIMIT : undefined,
        name,
      })
      files.at(-1).captionLayer = asset.fixedCaption ?? (captionEnabled ? 'fixed' : 'editable')
      entry.main.push(main)
      if (!files.at(-1).transparent || state.png?.artworkInfo?.opaque)
        issue(main, '建议使用干净的透明背景。', false)
      const usesCaption =
        project.plan.textMode !== 'text-only' &&
        (captions?.enabled ?? captionSettings(project, id).enabled)
      const restored = state.thumbnail
      const thumbnail =
        restored?.sourceAssetId === asset.id && !usesCaption
          ? await store.readAsset(project.id, restored.asset)
          : await sharp(bytes).resize(120, 120).png({ compressionLevel: 9 }).toBuffer()
      await append(thumb, thumbnail, 120, 120, { name })
      entry.thumbnail = thumb
      if (wechat && !animated) {
        const duplicate = findDuplicateArtwork(project, item, asset)
        if (duplicate) issue(main, `画面与「${duplicate.label}」高度重复。`)
      }
    } catch (error) {
      missing.push(id + ' ' + label + '（' + error.message + '）')
      issue(main, error.message)
      if (!wechat && state.gif)
        omittedGifs.push({ path: gif, message: `「${label}」的静态图未通过检查。` })
      continue
    }
    if (!wechat && state.gif) {
      if (state.gifStale) {
        omittedGifs.push({ path: gif, message: `「${label}」的动图与当前静态图或动作不匹配。` })
        continue
      }
      try {
        const bytes = await renderStickerDownload(store, project, item, state.gif, 'gif', captions)
        await append(gif, bytes, 240, 240, { gif: true, name })
        files.at(-1).captionLayer =
          state.gif.fixedCaption ?? (captionEnabled ? 'fixed' : 'editable')
        entry.main.push(gif)
      } catch (error) {
        omittedGifs.push({ path: gif, message: error.message })
      }
    }
  }
  const optional = new Set(selectedAppreciationIds(project))
  for (const spec of selected ? [] : MATERIAL_SPECS) {
    signal?.throwIfAborted()
    const asset = project.materials[spec.id]
    const rule = wechat ? spec.wechat : undefined
    const required = Boolean(rule?.required)
    if (wechat && !required && !optional.has(spec.id)) continue
    if (!materialReady(asset, wechat)) {
      const missingMessage = '请准备' + spec.name + '（' + spec.width + '×' + spec.height + '）。'
      // An asset that is neither missing nor stale can only be unready in a WeChat profile.
      const message = !asset
        ? missingMessage
        : asset.stale
          ? spec.name + '已过期，需要重新生成或在上架物料中确认沿用。'
          : materialSource(asset) === 'unknown'
            ? '请核对导入的' + spec.name + '是否适合当前微信专辑。'
            : '当前是通用' + spec.name + '，请生成该专辑的微信版。'
      issue(spec.filename, message, required)
      continue
    }
    try {
      await append(
        spec.filename,
        await store.readAsset(project.id, asset),
        spec.width,
        spec.height,
        { ...rule, required },
      )
      files.at(-1).materialSource = materialSource(asset)
    } catch (error) {
      issue(spec.filename, error.message, required)
    }
  }
  return {
    content,
    validation: {
      revision: project.revision,
      ready: !issues.some((item) => item.blocking),
      completed: files.filter(
        (file) => file.path.startsWith('main/') && file.format === (animated ? 'gif' : 'png'),
      ).length,
      expected: stickers.length,
      files,
      stickers: index,
      wechatName,
      missing,
      warnings,
      omittedGifs,
      issues,
      profile,
      compress,
    },
  }
}

export async function validateExport(store, project, options) {
  return (await prepareExport(store, structuredClone(project), options)).validation
}

export async function createExport(store, project, options = {}) {
  const snapshot = structuredClone(project)
  const { content, validation } = await prepareExport(store, snapshot, {
    ...options,
    includeContent: true,
  })
  if (!validation.ready && (validation.profile !== 'archive' || !options.partial))
    throw Object.assign(
      new Error(
        validation.issues.find((item) => item.blocking)?.message || '还有素材未达到导出条件。',
      ),
      { status: 400 },
    )
  if (!validation.completed) throw Object.assign(new Error('还没有可导出的主图。'), { status: 400 })
  const zip = new JSZip()
  for (const [name, bytes] of content) zip.file(name, bytes)
  const { plan, isDemo } = snapshot
  const subset = Boolean(options.ids)
  const selectedIds = new Set(options.ids)
  if (!subset) zip.file('introduction.txt', plan.introduction || '')
  zip.file(
    'manifest.json',
    JSON.stringify(
      {
        schemaVersion: subset ? 3 : 2,
        name: plan.name,
        exportedAt: new Date().toISOString(),
        demo: isDemo,
        ...(!subset && {
          wechatMode: snapshot.wechatMode,
          wechatAppreciationIds: selectedAppreciationIds(snapshot),
        }),
        expectedCount: validation.expected,
        exportedCount: validation.completed,
        partial: !validation.ready || validation.omittedGifs.length > 0,
        plan: subset
          ? {
              name: plan.name,
              textMode: plan.textMode,
              stickers: plan.stickers
                .filter(({ id }) => selectedIds.has(id))
                .map(({ id, label, caption }) => ({ id, label, caption })),
            }
          : plan,
        ...validation,
      },
      null,
      2,
    ),
  )
  zip.file(
    '素材说明.txt',
    [
      '作品 · ' + plan.name,
      '主表情 240×240，缩略图 120×120。',
      '本次导出 ' + validation.completed + '/' + validation.expected + ' 张主图。',
      ...(validation.wechatName ? ['微信专辑名称 · ' + validation.wechatName] : []),
      '',
      ...validation.stickers.map(({ name, keyword, main, thumbnail }) =>
        [name, keyword && `含义词 ${keyword}`, ...main, thumbnail].filter(Boolean).join(' · '),
      ),
      '',
      ...(isDemo ? ['包含演示素材。'] : []),
      ...validation.warnings,
      ...validation.omittedGifs.map(({ path, message }) => `未包含 ${path} · ${message}`),
    ].join('\n'),
  )
  return {
    buffer: await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    }),
    validation,
  }
}
