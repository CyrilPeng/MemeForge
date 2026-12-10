import sharp from 'sharp'
import { artworkLooksDuplicated, checkImage, normalizeSticker, prepareArtwork } from './images.mjs'
import { reconcileMaterials, stickerArtMode, stickerSignature } from './versions.mjs'

export const fullCrop = { left: 0, top: 0, width: 1, height: 1 }

export function findDuplicateArtwork(project, item, { demo, artworkInfo }) {
  if (demo || !artworkInfo?.fingerprint) return undefined
  return project.plan.stickers.find((other) => {
    const existing = project.stickers[other.id]
    return (
      other.id !== item.id &&
      existing?.png &&
      !existing.stale &&
      !existing.png.demo &&
      artworkLooksDuplicated(artworkInfo.fingerprint, existing.png.artworkInfo?.fingerprint)
    )
  })
}

export async function saveArtworkSource(store, projectId, name, artwork) {
  const asset = await store.asset(projectId, name, artwork.bytes)
  return { ...asset, width: artwork.width, height: artwork.height }
}

export async function saveStaticSticker(
  store,
  project,
  item,
  artwork,
  { model, demo = false, source, crop = fullCrop, clipEdges = [], signal },
) {
  const plan = project.plan
  const signature = stickerSignature(plan, item)
  const sourcePortraitId = plan.textMode === 'text-only' ? null : project.selectedPortraitId
  const state = project.stickers[item.id] ?? { versions: [] }
  const repairSource = source && { asset: source, crop, sourcePortraitId, signature }
  let artworkInfo
  try {
    const png = await normalizeSticker(
      artwork,
      item.caption.trim() || item.label,
      stickerArtMode(plan),
      {
        clipEdges,
        onArtwork: (result) => {
          artworkInfo = result
        },
      },
    )
    const duplicate = findDuplicateArtwork(project, item, { demo, artworkInfo })
    if (duplicate) throw new Error(`画面与「${duplicate.label}」高度重复，请重裁、替换或重绘。`)
    const inspection = await checkImage(png, 240, 240)
    const asset = await store.asset(project.id, `sticker-${item.id}.png`, png, { model, demo })
    Object.assign(asset, {
      inspection,
      artworkInfo,
      sourcePortraitId,
      signature,
      repairSource,
      bakedCaption: false,
    })
    signal?.throwIfAborted()
    state.png = asset
    state.versions.push({ ...asset, type: 'png' })
    state.stale = false
    state.gifStale = Boolean(state.gif)
    state.repairSource = repairSource
    state.qualityIssue = artworkInfo?.opaque ? '原图背景未抠净，建议替换透明底图片。' : undefined
    project.stickers[item.id] = state
    if (plan.textMode === 'text-only') reconcileMaterials(project)
    return asset
  } catch (error) {
    signal?.throwIfAborted()
    if (repairSource) {
      state.repairSource = repairSource
      state.qualityIssue = error.message
      project.stickers[item.id] = state
    }
    throw error
  }
}

export async function readImageUpload(dataUrl) {
  const prefix = /^data:image\/(png|jpeg|webp);base64,/i.exec(dataUrl)
  if (!prefix) throw Object.assign(new Error('图片支持 PNG、JPEG 或 WebP。'), { status: 400 })
  const bytes = Buffer.from(dataUrl.slice(prefix[0].length), 'base64')
  if (!bytes.length || bytes.length > 8 * 1024 * 1024)
    throw Object.assign(new Error('请选择一张不超过 8 MB 的图片。'), { status: 400 })
  try {
    const metadata = await sharp(bytes, { limitInputPixels: 30_000_000 }).metadata()
    if (!['png', 'jpeg', 'webp'].includes(metadata.format) || (metadata.pages || 1) > 1)
      throw new Error('Unsupported reference image')
    return await prepareArtwork(bytes)
  } catch {
    throw Object.assign(new Error('无法读取这张图片，请确认它是有效的静态 PNG、JPEG 或 WebP。'), {
      status: 400,
    })
  }
}
