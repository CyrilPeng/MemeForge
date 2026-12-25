import sharp from 'sharp'
import { z } from 'zod'
import { editStickerGif, reviewGif } from './images.mjs'

const SIZE = 240
const rectangle = z
  .object({
    left: z
      .number()
      .int()
      .min(0)
      .max(SIZE - 2),
    top: z
      .number()
      .int()
      .min(0)
      .max(SIZE - 2),
    width: z.number().int().min(2).max(SIZE),
    height: z.number().int().min(2).max(SIZE),
  })
  .refine(
    ({ left, top, width, height }) => left + width <= SIZE && top + height <= SIZE,
    '请在目标帧内框选要保留的区域。',
  )
export const frameRegion = z.union([rectangle, z.array(rectangle).min(1).max(4)])

const problem = (message) => Object.assign(new Error(message), { status: 422 })
const colorsExceeded = () =>
  problem('原帧色彩超出 GIF 的单帧限制，无法保留选区外的原色。请改用完整候选。')

function closest(palette, color) {
  let best,
    distance = Infinity
  for (const key of palette) {
    if (!key) continue
    const difference =
      ((color >>> 24) - (key >>> 24)) ** 2 +
      (((color >>> 16) & 255) - ((key >>> 16) & 255)) ** 2 +
      (((color >>> 8) & 255) - ((key >>> 8) & 255)) ** 2
    if (difference < distance) {
      best = key
      distance = difference
    }
  }
  return best
}

// Reserve palette entries for everything outside the crop. If the two palettes
// do not fit, only the inserted pixels may take the nearest available color.
function isolate(original, candidate, region) {
  const locked = new Set()
  const needed = new Map()
  const selected = new Uint8Array(SIZE * SIZE)
  for (const { left, top, width, height } of Array.isArray(region) ? region : [region]) {
    for (let y = top; y < top + height; y++)
      selected.fill(1, y * SIZE + left, y * SIZE + left + width)
  }
  for (let i = 0; i < original.length; i += 4) {
    const source = selected[i / 4] ? candidate : original
    const color = source[i + 3] ? source.readUInt32BE(i) : 0
    if (!selected[i / 4] || !color) locked.add(color)
    else needed.set(color, (needed.get(color) ?? 0) + 1)
  }
  if (locked.size > 256) throw colorsExceeded()
  const colors = new Map()
  for (const [key] of [...needed].sort((a, b) => b[1] - a[1])) {
    if (locked.size < 256) locked.add(key)
    colors.set(key, locked.has(key) ? key : closest(locked, key))
  }
  const result = Buffer.from(original)
  for (let i = 0; i < result.length; i += 4) {
    if (selected[i / 4])
      result.writeUInt32BE(candidate[i + 3] ? colors.get(candidate.readUInt32BE(i)) : 0, i)
  }
  if (result.equals(original)) throw problem('框选范围内没有变化，请重新框选。')
  if (!result.some((value, i) => i % 4 === 3 && value))
    throw problem('局部合成后画面为空，请重新框选。')
  return result
}

const raw = (png) => sharp(png).toColourspace('srgb').ensureAlpha().raw().toBuffer()
export async function mergeFrameRegion(source, candidate, frame, region) {
  const [original, replacement] = await Promise.all(
    [source, candidate].map(async (bytes) => raw(await reviewGif(bytes, frame))),
  )
  const data = isolate(original, replacement, region)
  const png = await sharp(data, { raw: { width: SIZE, height: SIZE, channels: 4 } })
    .png()
    .toBuffer()
  const gif = await editStickerGif(source, {
    replacement: { frame, bytes: png },
    requireExact: true,
  })
  const finalFrame = await reviewGif(gif, frame)
  if (!(await raw(finalFrame)).equals(data)) throw colorsExceeded()
  return { gif, frame: finalFrame }
}
