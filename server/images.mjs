import sharp from 'sharp'
import { retimeGif } from './gif-timing.mjs'
import gifenc from 'gifenc'
import { escapeXml } from '../shared/sticker-illustration.mjs'

const { GIFEncoder, quantize, applyPalette } = gifenc
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }
const SHARP_OPTIONS = { limitInputPixels: 30_000_000, failOn: 'error' }
// The documented GIF contract is 2–60 frames; decoding more would block the event loop.
const MAX_GIF_FRAMES = 60

export async function removeEdgeBackground(buffer) {
  const { data, info } = await sharp(buffer, SHARP_OPTIONS)
    .rotate()
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const { width, height } = info
  // 已有透明通道的图保留原有白描边，不继续侵蚀角色边缘。
  let alreadyTransparent = false
  for (let position = 3; position < data.length; position += 4)
    if (data[position] < 245) {
      alreadyTransparent = true
      break
    }
  if (!alreadyTransparent) {
    const seen = new Uint8Array(width * height)
    const queue = new Uint32Array(width * height)
    let head = 0,
      tail = 0
    const enqueue = (pixel) => {
      if (seen[pixel]) return
      seen[pixel] = 1
      const offset = pixel * 4
      if (
        Math.min(data[offset], data[offset + 1], data[offset + 2]) < 238 ||
        Math.max(data[offset], data[offset + 1], data[offset + 2]) -
          Math.min(data[offset], data[offset + 1], data[offset + 2]) >
          20
      )
        return
      queue[tail++] = pixel
    }
    for (let x = 0; x < width; x++) {
      enqueue(x)
      enqueue((height - 1) * width + x)
    }
    for (let y = 1; y < height - 1; y++) {
      enqueue(y * width)
      enqueue(y * width + width - 1)
    }
    while (head < tail) {
      const pixel = queue[head++]
      data[pixel * 4 + 3] = 0
      const x = pixel % width,
        y = Math.floor(pixel / width)
      if (x > 0) enqueue(pixel - 1)
      if (x < width - 1) enqueue(pixel + 1)
      if (y > 0) enqueue(pixel - width)
      if (y < height - 1) enqueue(pixel + width)
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()
}

export async function normalizePortrait(buffer) {
  const clean = await removeEdgeBackground(buffer)
  await inspectSubject(clean)
  return sharp(clean)
    .trim({ threshold: 5 })
    .resize(768, 768, { fit: 'contain', background: TRANSPARENT })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

async function captionLayer(caption, textOnly) {
  const fontSize = textOnly ? 42 : [...caption].length > 5 ? 23 : 29
  const input = {
    text: {
      text: `<span foreground="#493f35">${escapeXml(caption)}</span>`,
      font: `sans-serif Bold ${fontSize}`,
      rgba: true,
      ...(textOnly ? { width: 208, align: 'centre', wrap: 'word-char' } : {}),
    },
  }
  const padding = 3
  const { data: letters, info } = await sharp(input)
    .resize(222, textOnly ? 194 : 26, { fit: 'inside', withoutEnlargement: true })
    .extend({
      top: padding,
      bottom: padding,
      left: padding,
      right: padding,
      background: TRANSPARENT,
    })
    .png()
    .toBuffer({ resolveWithObject: true })
  const { width, height } = info
  const outline = await sharp(letters)
    .extractChannel('alpha')
    .dilate(2)
    .toColourspace('b-w')
    .raw()
    .toBuffer()
  const white = await sharp({ create: { width, height, channels: 3, background: 'white' } })
    .joinChannel(outline, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer()
  return {
    input: await sharp(white)
      .composite([{ input: letters, left: 0, top: 0 }])
      .png()
      .toBuffer(),
    left: Math.floor((240 - width) / 2),
    top: textOnly ? Math.floor((240 - height) / 2) : Math.floor(204 + (32 - height) / 2),
  }
}

export async function normalizeSticker(
  buffer,
  caption = '',
  textMode = 'caption',
  { trim = true, clipEdges = [], onArtwork } = {},
) {
  const layers = []
  if (textMode !== 'text-only') {
    const clean = await removeEdgeBackground(buffer)
    const { opaque } = await inspectSubject(clean, clipEdges)
    let image = sharp(clean)
    if (trim) image = image.trim({ threshold: 5 })
    const art = await image
      .resize(222, textMode === 'caption' && caption ? 194 : 222, {
        fit: 'contain',
        background: TRANSPARENT,
      })
      .png()
      .toBuffer()
    if (onArtwork) onArtwork({ opaque, fingerprint: await artworkFingerprint(art) })
    layers.push({ input: art, left: 9, top: textMode === 'caption' && caption ? 4 : 9 })
  }
  if (textMode !== 'none' && caption.trim())
    layers.push(await captionLayer(caption.trim(), textMode === 'text-only'))
  return sharp({ create: { width: 240, height: 240, channels: 4, background: TRANSPARENT } })
    .composite(layers)
    .png({ compressionLevel: 9 })
    .toBuffer()
}

async function inspectSubject(buffer, clipEdges = []) {
  const {
    data,
    info: { width, height },
  } = await sharp(buffer, SHARP_OPTIONS)
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  let foreground = 0
  let minimum = 255
  let maximum = 0
  for (let offset = 0; offset < data.length; offset += 4) {
    if (data[offset + 3] < 128) continue
    foreground++
    const luminance = (data[offset] * 3 + data[offset + 1] * 6 + data[offset + 2]) / 10
    minimum = Math.min(minimum, luminance)
    maximum = Math.max(maximum, luminance)
  }
  const coverage = foreground / (width * height)
  if (coverage < 0.004 || (coverage > 0.99 && maximum - minimum < 8))
    throw new Error('画面是空白的，或没有可识别的主体。')
  for (const edge of clipEdges) {
    const horizontal = edge === 'top' || edge === 'bottom'
    const length = horizontal ? width : height
    const limit = Math.max(4, Math.ceil(length * 0.07))
    let consecutive = 0
    for (let position = 0; position < length; position++) {
      const x = horizontal ? position : edge === 'left' ? 0 : width - 1
      const y = !horizontal ? position : edge === 'top' ? 0 : height - 1
      consecutive = data[(y * width + x) * 4 + 3] >= 128 ? consecutive + 1 : 0
      if (consecutive >= limit) throw new Error('主体疑似被宫格边界裁断，可从原图重新裁切。')
    }
  }
  return { opaque: coverage > 0.97 }
}

export async function artworkFingerprint(buffer) {
  const pixels = await sharp(buffer)
    .trim({ threshold: 5 })
    .resize(16, 16, { fit: 'contain', background: TRANSPARENT })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer()
  const fingerprint = Buffer.alloc(256)
  for (let i = 0; i < fingerprint.length; i++) {
    const offset = i * 4
    if (pixels[offset + 3] < 128) continue
    fingerprint[i] =
      64 |
      ((pixels[offset] >> 6) << 4) |
      ((pixels[offset + 1] >> 6) << 2) |
      (pixels[offset + 2] >> 6)
  }
  return fingerprint.toString('base64')
}

export function artworkLooksDuplicated(left, right) {
  if (!left || !right) return false
  const first = Buffer.from(left, 'base64')
  const second = Buffer.from(right, 'base64')
  if (first.length !== 256 || second.length !== 256) return false
  let foreground = 0
  let changed = 0
  for (let i = 0; i < first.length; i++) {
    if (!first[i] && !second[i]) continue
    foreground++
    if (first[i] !== second[i]) changed++
  }
  return foreground > 0 && changed <= Math.max(1, Math.floor(foreground * 0.025))
}

export async function prepareArtwork(buffer) {
  const {
    data: bytes,
    info: { width, height },
  } = await sharp(buffer, SHARP_OPTIONS).rotate().png().toBuffer({ resolveWithObject: true })
  return { bytes, width, height }
}

export async function cropArtwork(buffer, { left, top, width, height }) {
  const image = sharp(buffer, SHARP_OPTIONS)
  const metadata = await image.metadata()
  const x = Math.min(metadata.width - 1, Math.round(left * metadata.width))
  const y = Math.min(metadata.height - 1, Math.round(top * metadata.height))
  const right = Math.min(metadata.width, Math.round((left + width) * metadata.width))
  const bottom = Math.min(metadata.height, Math.round((top + height) * metadata.height))
  if (right - x < 16 || bottom - y < 16) throw new Error('裁切区域太小，至少保留 16 × 16 像素。')
  return image
    .extract({ left: x, top: y, width: right - x, height: bottom - y })
    .png()
    .toBuffer()
}

export function gridCells({ width, height }, count, columns) {
  const rows = Math.ceil(count / columns)
  if (width < columns * 80 || height < rows * 80)
    throw new Error('宫格图片过小，无法可靠切图。可在模型连接中改用单张生成。')
  return Array.from({ length: count }, (_, index) => {
    const column = index % columns,
      row = Math.floor(index / columns)
    const crop = { left: column / columns, top: row / rows, width: 1 / columns, height: 1 / rows }
    const clipEdges = []
    if (column > 0) clipEdges.push('left')
    if (column < columns - 1) clipEdges.push('right')
    if (row > 0) clipEdges.push('top')
    if (row < rows - 1) clipEdges.push('bottom')
    return { crop, clipEdges }
  })
}

// Match against representative poses so a gradual, continuous movement is not
// collapsed into one hold just because each frame is close to its neighbour.
export function checkMotionPoses(fingerprints) {
  const count = fingerprints.length
  const poses = []
  const sequence = fingerprints.map((fingerprint) => {
    const index = poses.findIndex((sample) => artworkLooksDuplicated(sample, fingerprint))
    return index >= 0 ? index : poses.push(fingerprint) - 1
  })
  let run = 0,
    longest = 0,
    previous = -1
  // GIFs loop: a hold split between the first and final frames is a single hold.
  for (const pose of [...sequence, ...sequence]) {
    run = pose === previous ? Math.min(count, run + 1) : 1
    longest = Math.max(longest, run)
    previous = pose
  }
  if (
    poses.length === 1 ||
    (count >= 8 && (poses.length < Math.ceil(count / 4) + 1 || longest > Math.ceil(count / 2)))
  )
    throw new Error(
      `分镜画面高度重复：${count} 格中约有 ${poses.length} 种姿势，最长连续 ${longest} 格近似相同。请为这张表情补充动作过渡后重绘；有意停顿可调整帧时长。`,
    )
}

export async function normalizeStoryboard(
  buffer,
  caption,
  textMode,
  { count = 4, columns = 2 } = {},
) {
  const sheet = await prepareArtwork(buffer)
  const frames = []
  for (const { crop } of gridCells(sheet, count, columns)) {
    const clean = await removeEdgeBackground(await cropArtwork(sheet.bytes, crop))
    const { opaque } = await inspectSubject(clean, ['top', 'right', 'bottom', 'left'])
    if (opaque) throw new Error('分镜背景未清理干净，请尝试重新生成。')
    const canvas = await sharp(clean).metadata()
    const { data, info } = await sharp(clean)
      .trim({ threshold: 12 })
      .png()
      .toBuffer({ resolveWithObject: true })
    frames.push({
      clean,
      canvas,
      left: -info.trimOffsetLeft,
      top: -info.trimOffsetTop,
      width: info.width,
      height: info.height,
      fingerprint: await artworkFingerprint(data),
    })
  }
  checkMotionPoses(frames.map(({ fingerprint }) => fingerprint))
  const margin = Math.round(Math.min(...frames.map(({ canvas }) => canvas.width)) * 0.025)
  const left = Math.max(0, Math.min(...frames.map((frame) => frame.left)) - margin)
  const top = Math.max(0, Math.min(...frames.map((frame) => frame.top)) - margin)
  const right = Math.min(
    Math.min(...frames.map(({ canvas }) => canvas.width)),
    Math.max(...frames.map((frame) => frame.left + frame.width)) + margin,
  )
  const bottom = Math.min(
    Math.min(...frames.map(({ canvas }) => canvas.height)),
    Math.max(...frames.map((frame) => frame.top + frame.height)) + margin,
  )
  const area = { left, top, width: right - left, height: bottom - top }
  const normalized = await Promise.all(
    frames.map(async ({ clean }) => {
      const artwork = await sharp(clean).extract(area).png().toBuffer()
      return normalizeSticker(artwork, caption, textMode, { trim: false })
    }),
  )
  return { frames: normalized, sheet: sheet.bytes }
}

async function indexGifCaption({ input, left, top, outline }) {
  const {
    data,
    info: { width, height },
  } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true })

  // GIF uses one transparent index. Keep fine strokes and encode the retained edge coverage as color.
  const cutoff = outline ? 122 : 92
  const matte = outline ? 216 : 152
  for (let offset = 0; offset < data.length; offset += 4) {
    const alpha = data[offset + 3]
    if (alpha < cutoff) {
      data.fill(0, offset, offset + 4)
      continue
    }
    const coverage = alpha / 255
    for (let channel = 0; channel < 3; channel++)
      data[offset + channel] = Math.round(
        data[offset + channel] * coverage + matte * (1 - coverage),
      )
  }

  const palette = quantize(data, 40, { format: 'rgb565' })
  const pixels = applyPalette(data, palette, 'rgb565')
  for (let index = 0; index < pixels.length; index++)
    if (data[index * 4 + 3] === 0) pixels[index] = 255
  return { pixels, palette, width, height, left, top }
}

// A decoded GIF usually fits in a single palette. Re-quantizing it can merge
// distinct colors. A frame assembled from multiple partial updates may exceed 256.
function indexOriginalFrame(data) {
  const palette = []
  const indexed = new Uint8Array(data.length / 4)
  const colors = new Map()
  for (let pixel = 0; pixel < indexed.length; pixel++) {
    const offset = pixel * 4
    const color = data.readUInt32BE(offset)
    let index = colors.get(color)
    if (index === undefined) {
      if (palette.length === 256) return null
      index = palette.length
      colors.set(color, index)
      palette.push(Array.from(data.subarray(offset, offset + 4)))
    }
    indexed[pixel] = index
  }
  return { palette, indexed }
}

const MAX_FRAME_SHIFT = 24
const shiftError = (frame, reason) =>
  Object.assign(new Error(`第 ${frame} 帧${reason}`), { status: 400 })

function frameShifts(offsets, pages, replacementFrame) {
  if (offsets === undefined) return
  if (!offsets.length || offsets.length > 60)
    throw Object.assign(new Error('一次可平移 1 至 60 帧。'), { status: 400 })
  const shifts = new Map()
  for (const offset of offsets) {
    const { frame, x, y } = offset
    if (!Number.isInteger(frame) || frame < 1 || frame > pages)
      throw shiftError(frame, '超出当前动图的帧数，请重新打开后再编辑。')
    if (frame === replacementFrame) throw shiftError(frame, '不能同时替换和平移。')
    if (shifts.has(frame)) throw shiftError(frame, '的平移量重复，请只设置一次。')
    if (![x, y].every((value) => Number.isInteger(value) && Math.abs(value) <= MAX_FRAME_SHIFT))
      throw shiftError(
        frame,
        `的平移量必须是 -${MAX_FRAME_SHIFT} 至 ${MAX_FRAME_SHIFT} 之间的整数。`,
      )
    if (!x && !y) throw shiftError(frame, '的横向和纵向平移量不能同时为零。')
    shifts.set(frame, offset)
  }
  return shifts
}

function frameOffsetLimits(data, width, height) {
  const limits = {
    left: MAX_FRAME_SHIFT,
    right: MAX_FRAME_SHIFT,
    up: MAX_FRAME_SHIFT,
    down: MAX_FRAME_SHIFT,
  }
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue
    const column = (i / 4) % width
    const row = Math.floor(i / 4 / width)
    limits.left = Math.min(limits.left, column)
    limits.right = Math.min(limits.right, width - 1 - column)
    limits.up = Math.min(limits.up, row)
    limits.down = Math.min(limits.down, height - 1 - row)
  }
  return limits
}

function shiftFrame(data, { width, height }, { frame, x, y }) {
  const { left, right, up, down } = frameOffsetLimits(data, width, height)
  if (x < -left || x > right || y < -up || y > down)
    throw shiftError(frame, '平移后会裁掉画面，请减小偏移量。')

  const shifted = Buffer.alloc(data.length)
  const rowBytes = (width - Math.abs(x)) * 4
  const displacement = (y * width + x) * 4
  for (let row = Math.max(0, -y); row < height - Math.max(0, y); row++) {
    const start = (row * width + Math.max(0, -x)) * 4
    data.copy(shifted, start + displacement, start, start + rowBytes)
  }
  return shifted
}

export async function encodeGif(
  frames,
  delay = 150,
  {
    loop = 0,
    caption,
    preserveColors = false,
    requireExact = false,
    shifts,
    replacementFrame,
  } = {},
) {
  if (frames.length < 2) throw new Error('GIF 至少需要 2 帧')
  const gif = GIFEncoder()
  const text = caption && (await indexGifCaption(caption))
  const artworkColors = 255 - (text?.palette.length ?? 0)
  for (const [index, frame] of frames.entries()) {
    const { data: source, info } = await sharp(frame)
      .resize(240, 240, { fit: 'contain', background: TRANSPARENT })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const shift = shifts?.get(index + 1)
    const data = shift ? shiftFrame(source, info, shift) : source
    for (let offset = 0; offset < data.length; offset += 4) {
      if (data[offset + 3] <= 127) {
        data[offset] = 0
        data[offset + 1] = 0
        data[offset + 2] = 0
        data[offset + 3] = 0
      } else data[offset + 3] = 255
    }
    const exact = preserveColors && !text ? indexOriginalFrame(data) : null
    // A newly uploaded replacement may need quantization. Every original frame must stay exact.
    const keepOriginal = shifts && index + 1 !== replacementFrame
    if (!exact && (requireExact || keepOriginal))
      throw Object.assign(new Error(`第 ${index + 1} 帧色彩超过 GIF 单帧上限，无法无损保存。`), {
        status: 422,
      })
    const palette =
      exact?.palette ??
      quantize(data, artworkColors, {
        format: 'rgba4444',
        oneBitAlpha: true,
        clearAlphaThreshold: 127,
      })
    let transparentIndex = palette.findIndex((color) => color[3] === 0)
    if (transparentIndex < 0 && palette.length < 256) {
      transparentIndex = palette.length
      palette.push([0, 0, 0, 0])
    }
    const indexed = exact?.indexed ?? applyPalette(data, palette, 'rgba4444')
    if (text) {
      const start = palette.length
      palette.push(...text.palette)
      for (let row = 0; row < text.height; row++) {
        const target = (text.top + row) * info.width + text.left
        for (let column = 0; column < text.width; column++) {
          const pixel = text.pixels[row * text.width + column]
          if (pixel !== 255) indexed[target + column] = start + pixel
        }
      }
    }
    gif.writeFrame(indexed, info.width, info.height, {
      palette,
      transparent: transparentIndex >= 0,
      transparentIndex,
      delay: Array.isArray(delay) ? (delay[index] ?? 150) : delay,
      // Sharp uses total plays, gifenc uses extra repetitions (-1 omits the loop extension).
      repeat: loop === 0 ? 0 : loop > 1 ? loop - 1 : -1,
      // A fully opaque 256-color palette has no spare transparent index. Restore
      // the prior canvas so it cannot paint a background under the next frame.
      dispose: transparentIndex >= 0 ? 2 : 3,
    })
  }
  gif.finish()
  return Buffer.from(gif.bytes())
}

export async function motionFrames(buffer, count, motion = 'bounce') {
  const base = await sharp(buffer)
    .resize(208, 208, { fit: 'contain', background: TRANSPARENT })
    .png()
    .toBuffer()
  const frames = []
  for (let index = 0; index < count; index++) {
    const phase = (index / count) * Math.PI * 2
    let sprite = base,
      left = 16,
      top = 16
    if (motion === 'bounce') top -= Math.round(((1 - Math.cos(phase)) / 2) * 13)
    if (motion === 'shake') left += Math.round(Math.sin(phase) * 7)
    if (motion === 'sway') {
      sprite = await sharp(base)
        .rotate(Math.sin(phase) * 5, { background: TRANSPARENT })
        .png()
        .toBuffer()
      const metadata = await sharp(sprite).metadata()
      left = Math.floor((240 - metadata.width) / 2)
      top = Math.floor((240 - metadata.height) / 2)
    }
    frames.push(
      await sharp({ create: { width: 240, height: 240, channels: 4, background: TRANSPARENT } })
        .composite([{ input: sprite, left, top }])
        .png()
        .toBuffer(),
    )
  }
  return frames
}

export async function normalizeNativeGif(buffer, caption, textMode) {
  const metadata = await sharp(buffer, { ...SHARP_OPTIONS, animated: true }).metadata()
  if (metadata.format !== 'gif' || !metadata.pages || metadata.pages < 2 || metadata.pages > 60)
    throw new Error('GIF 接口必须返回 2–60 帧的真实 GIF 文件。静态图片不能作为 GIF 结果。')
  const frames = []
  const delays = []
  const count = Math.min(metadata.pages, 16)
  for (let index = 0; index < count; index++) {
    const page = Math.floor((index * metadata.pages) / count)
    const end = Math.floor(((index + 1) * metadata.pages) / count)
    const png = await sharp(buffer, { ...SHARP_OPTIONS, page })
      .png()
      .toBuffer()
    frames.push(await normalizeSticker(png, caption, textMode, { trim: false }))
    for (let current = page; current < end; current++)
      delays[index] = (delays[index] ?? 0) + (metadata.delay?.[current] || 150)
  }
  return { buffer: await encodeGif(frames, delays), frames: count }
}

export async function composeMaterial(
  source,
  spec,
  { textOnly = false, palette, artOnly = false } = {},
) {
  const { width, height } = spec
  if (spec.id === 'icon' || spec.id === 'cover') {
    const margin = Math.round(Math.min(width, height) * 0.05)
    return sharp(source)
      .trim({ threshold: 5 })
      .resize(width - margin * 2, height - margin * 2, { fit: 'contain', background: TRANSPARENT })
      .extend({ top: margin, bottom: margin, left: margin, right: margin, background: TRANSPARENT })
      .png({ compressionLevel: 9 })
      .toBuffer()
  }
  const banner = spec.id === 'banner'
  const thanks = spec.id === 'thanks'
  const title = thanks ? '谢谢你的喜欢' : '请我喝杯咖啡'
  const subtitle = thanks ? '你的支持，是下一份可爱的灵感' : '为每一个认真可爱的日常充电'
  const text =
    banner || artOnly
      ? ''
      : `<g font-family="Microsoft YaHei, sans-serif" text-anchor="middle" fill="#344d3d"><text x="375" y="83" font-size="43" font-weight="800">${title}</text><text x="375" y="123" font-size="21">${subtitle}</text></g>`
  const [base, accent, highlight] = palette ?? ['#eef5e9', '#dcebd8', '#f4dfac']
  const background = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${base}"/><circle cx="${width - 45}" cy="90" r="130" fill="${accent}"/><circle cx="80" cy="${height - 15}" r="95" fill="${highlight}"/><path d="M610 80v24m-12-12h24M90 86v16m-8-8h16" stroke="#88aa87" stroke-width="4" stroke-linecap="round"/>${text}</svg>`,
  )
  if (banner && textOnly) {
    const bubbles = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="750" height="400"><path d="M205 197a99 75 0 1 1 198 0c0 42-44 76-99 76-13 0-25-2-36-5l-38 24 7-41c-20-14-32-33-32-54Z" fill="#8bab80"/><path d="M372 160a83 62 0 1 1 166 0c0 17-9 33-24 44l7 29-31-15c-10 3-22 4-35 4-46 0-83-28-83-62Z" fill="#efc475"/><circle cx="270" cy="196" r="7" fill="white"/><circle cx="304" cy="196" r="7" fill="white"/><circle cx="338" cy="196" r="7" fill="white"/></svg>`,
    )
    return sharp(background)
      .composite([{ input: bubbles }])
      .png({ compressionLevel: 9 })
      .toBuffer()
  }
  const artSize = banner ? 330 : Math.min(width - 160, height - (artOnly ? 80 : 180))
  const art = await sharp(source)
    .trim({ threshold: 5 })
    .resize(artSize, artSize, { fit: 'contain', background: TRANSPARENT })
    .png()
    .toBuffer()
  return sharp(background)
    .composite([
      {
        input: art,
        left: Math.floor((width - artSize) / 2),
        top: banner || artOnly ? Math.floor((height - artSize) / 2) : 155,
      },
    ])
    .png({ compressionLevel: 9 })
    .toBuffer()
}

// 模型有时会把透明底画成一整片淡灰色。只处理已排版的小图，外圈留白保证左上角透明。
async function clearWechatHaze(png) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const { width, height } = info
  const size = width * height
  const seen = new Uint8Array(size)
  const queue = new Uint32Array(size)
  const haze = []
  let tail = 0
  const alpha = (pixel) => data[pixel * 4 + 3]
  const visit = (pixel) => {
    if (seen[pixel] || alpha(pixel) > 32) return
    seen[pixel] = 1
    queue[tail++] = pixel
  }
  // 从外侧进入，保留封闭区域和轮廓附近两像素的细线、抗锯齿与半透明过渡。
  const nearSubject = (x, y) => {
    for (let row = Math.max(0, y - 2); row <= Math.min(height - 1, y + 2); row++)
      for (let col = Math.max(0, x - 2); col <= Math.min(width - 1, x + 2); col++)
        if (alpha(row * width + col) > 32) return true
    return false
  }
  visit(0)
  for (let head = 0; head < tail; head++) {
    const pixel = queue[head]
    const x = pixel % width
    const y = Math.floor(pixel / width)
    if (alpha(pixel) && !nearSubject(x, y)) haze.push(pixel)
    if (x > 0) visit(pixel - 1)
    if (x < width - 1) visit(pixel + 1)
    if (y > 0) visit(pixel - width)
    if (y < height - 1) visit(pixel + width)
  }
  if (haze.length <= size * 0.05) return png
  for (const pixel of haze) data.fill(0, pixel * 4, pixel * 4 + 4)
  return sharp(data, { raw: info }).png({ compressionLevel: 9 }).toBuffer()
}

export async function normalizeWechatMaterial(source, spec, background) {
  if (spec.wechat.transparent) {
    const clean = await removeEdgeBackground(source)
    const { opaque } = await inspectSubject(clean)
    if (opaque) throw new Error('图片背景未能分离，请重试生成透明底素材。')
    return clearWechatHaze(await composeMaterial(clean, spec))
  }
  const png = await sharp(source, SHARP_OPTIONS)
    .rotate()
    .resize(spec.width, spec.height, { fit: 'cover', position: 'centre' })
    .flatten({ background })
    .png({ compressionLevel: 9 })
    .toBuffer()
  await inspectSubject(png)
  if (spec.id !== 'banner') return png
  const sample = await sharp(png)
    .resize(32, 32, { fit: 'fill' })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer()
  let white = 0
  let whiteEdges = 0
  for (let pixel = 0; pixel < 32 * 32; pixel++) {
    const offset = pixel * 3
    if (Math.min(sample[offset], sample[offset + 1], sample[offset + 2]) < 240) continue
    white++
    const x = pixel % 32
    if (x === 0 || x === 31 || pixel < 32 || pixel >= 31 * 32) whiteEdges++
  }
  if (white > 32 * 32 * 0.6 && whiteEdges > 124 * 0.8)
    throw new Error('横幅保留了大面积白底，请重试绘制彩色场景。')
  return png
}

export async function compactImage(buffer, { gif, maxBytes }) {
  if (buffer.length <= maxBytes) return buffer
  for (const colours of [256, 128, 64, 32, 16]) {
    const image = sharp(buffer, { animated: gif })
    const compressed = gif
      ? await image.gif({ colours, dither: 0, keepDuplicateFrames: true }).toBuffer()
      : await image.png({ palette: true, colours, dither: 0, compressionLevel: 9 }).toBuffer()
    if (compressed.length <= maxBytes) return compressed
  }
  return buffer
}

export async function fitWechatMaterialSize(png, spec) {
  const limit = spec.wechat.limit * 1024
  const compact = await compactImage(png, { maxBytes: limit })
  if (compact.length > limit)
    throw new Error(`${spec.name}压缩后仍超过 ${spec.wechat.limit} KB，请重试。`)
  return compact
}

export async function checkImage(buffer, width, height, { gif = false } = {}) {
  const metadata = await sharp(buffer, { ...SHARP_OPTIONS, animated: gif }).metadata()
  const actualHeight = metadata.pageHeight || metadata.height
  if (
    metadata.width !== width ||
    actualHeight !== height ||
    metadata.format !== (gif ? 'gif' : 'png')
  )
    throw new Error(`素材格式或尺寸不符：需要 ${width}×${height} ${gif ? 'GIF' : 'PNG'}`)
  const { data } = await sharp(buffer, SHARP_OPTIONS)
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  let transparent = false
  let visible = false
  for (let position = 3; position < data.length; position += 4) {
    if (data[position] < 128) transparent = true
    else visible = true
    if (transparent && visible) break
  }
  if (!visible) throw new Error('素材为空白图。')
  if (gif && (metadata.pages || 1) < 2) throw new Error('动图至少需要 2 帧。')
  if (gif && (metadata.pages || 1) > MAX_GIF_FRAMES)
    throw new Error(`动图最多支持 ${MAX_GIF_FRAMES} 帧。`)
  return {
    width,
    height,
    format: metadata.format,
    transparent,
    frames: metadata.pages || 1,
    ...(gif ? { loop: metadata.loop, delays: metadata.delay } : {}),
    bytes: buffer.length,
  }
}

async function openStickerGif(buffer) {
  const gif = sharp(buffer, { ...SHARP_OPTIONS, animated: true })
  const metadata = await gif.metadata()
  const { format, pages, width, pageHeight } = metadata
  if (format !== 'gif' || !pages || width !== 240 || pageHeight !== 240)
    throw Object.assign(new Error('需要 240×240 的 GIF 动图。'), { status: 400 })
  if (pages > MAX_GIF_FRAMES)
    throw Object.assign(new Error(`动图最多支持 ${MAX_GIF_FRAMES} 帧。`), { status: 400 })
  return { gif, metadata }
}

function readGifFrame(buffer, frame) {
  return sharp(buffer, { ...SHARP_OPTIONS, page: frame - 1 })
    .png()
    .toBuffer()
}

export async function editStickerGif(
  buffer,
  { delays, offsets, replacement, requireExact = false },
) {
  const { metadata } = await openStickerGif(buffer)
  const { pages, delay, loop } = metadata
  if (pages < 2 || pages > 60 || (delays && delays.length !== pages) || replacement?.frame > pages)
    throw Object.assign(new Error('帧数或帧编号与当前动图不符，请重新打开后再编辑。'), {
      status: 400,
    })
  const shifts = frameShifts(offsets, pages, replacement?.frame)
  if (!replacement && !shifts && delays) return retimeGif(buffer, delays)
  const frames = []
  for (let frame = 1; frame <= pages; frame++) {
    frames.push(
      frame === replacement?.frame
        ? await sharp(replacement.bytes, SHARP_OPTIONS)
            .resize(240, 240, { fit: 'contain', background: TRANSPARENT })
            .png()
            .toBuffer()
        : await readGifFrame(buffer, frame),
    )
  }
  const timing = delays ?? Array.from({ length: pages }, (_, index) => delay?.[index] ?? 150)
  return encodeGif(frames, timing, {
    loop: loop ?? -1,
    preserveColors: true,
    requireExact,
    shifts,
    replacementFrame: replacement?.frame,
  })
}

export async function reviewGif(buffer, frame) {
  const { gif, metadata } = await openStickerGif(buffer)
  const { pages, delay, width, pageHeight } = metadata
  if (frame !== undefined) {
    if (frame > pages) throw Object.assign(new Error('找不到这一帧。'), { status: 404 })
    return readGifFrame(buffer, frame)
  }

  const data = await gif.toColourspace('srgb').ensureAlpha().raw().toBuffer()
  const frameSize = width * pageHeight * 4
  function difference(a, b) {
    let visible = 0
    let changed = 0
    for (let index = 0; index < frameSize; index += 4) {
      const first = a * frameSize + index
      const second = b * frameSize + index
      const opaqueA = data[first + 3] > 127
      const opaqueB = data[second + 3] > 127
      if (!opaqueA && !opaqueB) continue
      visible++
      if (
        opaqueA !== opaqueB ||
        Math.abs(data[first] - data[second]) > 16 ||
        Math.abs(data[first + 1] - data[second + 1]) > 16 ||
        Math.abs(data[first + 2] - data[second + 2]) > 16
      )
        changed++
    }
    return changed / (visible || 1)
  }
  const repeated = []
  for (let index = 1; index < pages; index++)
    if (difference(index - 1, index) < 0.015) repeated.push(index + 1)
  const review = { frames: pages, delays: delay ?? [], repeated }
  if (pages <= 60)
    review.offsetLimits = Array.from({ length: pages }, (_, index) => {
      const start = index * frameSize
      return frameOffsetLimits(data.subarray(start, start + frameSize), width, pageHeight)
    })
  return review
}
