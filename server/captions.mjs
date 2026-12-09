import sharp from 'sharp'
import { escapeXml } from '../shared/sticker-illustration.mjs'
import { captionSettings } from '../shared/sticker-download.mjs'
import { captionTypeface } from './fonts.mjs'
import {
  cropArtwork,
  encodeGif,
  motionFrames,
  normalizeSticker,
  normalizeStoryboard,
} from './images.mjs'

const transparent = { r: 0, g: 0, b: 0, alpha: 0 }
async function captionLayer(caption, { font, size, outline }) {
  const typeface = await captionTypeface(font, size)
  const {
    data: letters,
    info: { width, height },
  } = await sharp({
    text: {
      text: `<span foreground="#493f35">${escapeXml(caption)}</span>`,
      ...typeface,
      width: 216,
      wrap: 'word-char',
      align: 'centre',
      rgba: true,
    },
  })
    .resize(224, 70, { fit: 'inside', withoutEnlargement: true })
    .extend({
      left: outline,
      right: outline,
      top: outline,
      bottom: outline,
      background: transparent,
    })
    .png()
    .toBuffer({ resolveWithObject: true })
  if (!outline) return { input: letters, width, height }
  // Sharp erodes the dark background of the alpha channel to expand the white glyph mask.
  const mask = await sharp(letters)
    .extractChannel('alpha')
    .erode(outline)
    .toColourspace('b-w')
    .raw()
    .toBuffer()
  const stroke = await sharp({ create: { width, height, channels: 3, background: 'white' } })
    .joinChannel(mask, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer()
  return {
    input: await sharp(stroke)
      .composite([{ input: letters, top: 0, left: 0 }])
      .png()
      .toBuffer(),
    width,
    height,
  }
}

function captionLayout(layer, { position, outline }) {
  const artHeight = 240 - layer.height - 10
  const captionOnTop = position === 'top'
  return {
    artHeight,
    artTop: captionOnTop ? 240 - artHeight : 0,
    caption: {
      input: layer.input,
      left: Math.floor((240 - layer.width) / 2),
      top: captionOnTop ? 5 : 235 - layer.height,
      outline,
    },
  }
}

async function layoutSticker(artwork, layout, compositeCaption = true) {
  const art = await sharp(artwork)
    .resize(240, layout.artHeight, { fit: 'contain', background: transparent })
    .png()
    .toBuffer()
  const layers = [{ input: art, left: 0, top: layout.artTop }]
  if (compositeCaption) {
    const { input, left, top } = layout.caption
    layers.push({ input, left, top })
  }
  return sharp({ create: { width: 240, height: 240, channels: 4, background: transparent } })
    .composite(layers)
    .png({ compressionLevel: 9 })
    .toBuffer()
}

async function removeLegacyCaption(frame, trim) {
  // Older illustrated exports used a dedicated caption strip below the art at y=198.
  const artwork = await sharp(frame)
    .extract({ left: 0, top: 0, width: 240, height: 198 })
    .png()
    .toBuffer()
  return normalizeSticker(artwork, '', 'none', { trim })
}

export async function readStickerArtwork(store, project, asset) {
  if (!asset.bakedCaption) return store.readAsset(project.id, asset)
  const original = asset.repairSource
  if (original) {
    try {
      const bytes = await store.readAsset(project.id, original.asset)
      return await normalizeSticker(await cropArtwork(bytes, original.crop), '', 'none')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return removeLegacyCaption(await store.readAsset(project.id, asset), true)
}

export function legacyGifMotion(project, stickerId, asset) {
  if (asset.legacyMotion) return asset.legacyMotion
  const job = project.jobs.find(
    ({ kind, createdAt, finishedAt, items }) =>
      kind === 'gif' &&
      createdAt <= asset.createdAt &&
      (!finishedAt || asset.createdAt <= finishedAt) &&
      items?.some(({ id, status }) => id === stickerId && status === 'completed'),
  )
  if (job) return job.parameters.motion ?? 'bounce'
  if (project.isSample && asset.demo) return stickerId === '08' ? 'sway' : 'bounce'
}

async function gifFrames(store, project, stickerId, asset, bytes, count) {
  if (asset.bakedCaption && asset.storyboard) {
    try {
      const original = await store.readAsset(project.id, asset.storyboard)
      return (
        await normalizeStoryboard(original, '', 'none', { count, columns: count === 4 ? 2 : 4 })
      ).frames
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  if (asset.bakedCaption && ['本地轻动效', '演示轻动效'].includes(asset.model)) {
    const motion = legacyGifMotion(project, stickerId, asset)
    const state = project.stickers[stickerId]
    const still = [state.png, ...state.versions].find(
      (version) => version?.id === asset.sourcePngId,
    )
    if (!motion || !still)
      throw Object.assign(new Error('这张旧动图缺少无字原稿，请重新生成动图后调整字幕。'), {
        status: 409,
      })
    return motionFrames(await readStickerArtwork(store, project, still), count, motion)
  }
  const frames = []
  for (let page = 0; page < count; page++) {
    const frame = await sharp(bytes, { page }).png().toBuffer()
    frames.push(asset.bakedCaption ? await removeLegacyCaption(frame, false) : frame)
  }
  return frames
}

export async function renderGifArtwork(store, project, stickerId, asset, layout) {
  const bytes = await store.readAsset(project.id, asset)
  if (!layout && !asset.bakedCaption) return bytes
  const info = await sharp(bytes, { animated: true }).metadata()
  const frames = await gifFrames(store, project, stickerId, asset, bytes, info.pages)
  if (layout) {
    for (const [index, frame] of frames.entries())
      frames[index] = await layoutSticker(frame, layout, false)
  }
  return encodeGif(frames, info.delay, { loop: info.loop ?? -1, caption: layout?.caption })
}

export async function renderStickerDownload(store, project, item, asset, format, overrides) {
  if (asset.fixedCaption || project.plan.textMode === 'text-only')
    return store.readAsset(project.id, asset)
  const settings = { ...captionSettings(project, item.id), ...overrides }
  const caption = settings.enabled && (item.caption.trim() || item.label)
  const layout = caption && captionLayout(await captionLayer(caption, settings), settings)
  if (format === 'gif') return renderGifArtwork(store, project, item.id, asset, layout)
  const artwork = await readStickerArtwork(store, project, asset)
  return layout ? layoutSticker(artwork, layout) : artwork
}
