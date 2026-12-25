import sharp from 'sharp'

const SIZE = 240
const FRAME_BYTES = SIZE * SIZE * 4

function describe(pixels) {
  let area = 0
  let x = 0
  let y = 0
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue
    area++
    x += (i / 4) % SIZE
    y += Math.floor(i / 4 / SIZE)
  }
  return { pixels, area, x: x / (area || 1), y: y / (area || 1) }
}

function contrast(a, b, i, j = i) {
  if (a[i + 3] !== b[j + 3]) return 255
  if (!a[i + 3]) return 0
  return Math.max(
    Math.abs(a[i] - b[j]),
    Math.abs(a[i + 1] - b[j + 1]),
    Math.abs(a[i + 2] - b[j + 2]),
  )
}

// Ignore palette noise and normalise by the artwork, including transparent silhouettes.
function distance(a, b) {
  let total = 0
  for (let i = 0; i < FRAME_BYTES; i += 4)
    total += Math.max(0, contrast(a.pixels, b.pixels, i) - 30)
  return total / (225 * Math.max(a.area, b.area, 1))
}

// A moving centre alone is common during a jump. Require the original drawing
// to match at the inferred integer offset, right down to its internal details.
function translated(base, frame) {
  if (Math.abs(base.area - frame.area) > base.area * 0.003) return false
  const dx = Math.round(frame.x - base.x)
  const dy = Math.round(frame.y - base.y)
  let changed = 0
  for (let i = 0; i < FRAME_BYTES; i += 4) {
    if (!base.pixels[i + 3]) continue
    const x = ((i / 4) % SIZE) + dx
    const j = i + (dy * SIZE + dx) * 4
    if (
      x < 0 ||
      x >= SIZE ||
      j < 0 ||
      j >= FRAME_BYTES ||
      contrast(base.pixels, frame.pixels, i, j) > 36
    )
      changed++
    if (changed > base.area * 0.005) return false
  }
  return true
}

function translationFrame(frames) {
  if (frames.length < 4 || !frames[0].area) return 0
  const shifts = frames.map((frame, i) => {
    const prev = frames.at(i - 1)
    return Math.hypot(frame.x - prev.x, frame.y - prev.y)
  })
  const moving = shifts.filter((step) => step >= 1)
  if (moving.length < Math.max(3, frames.length / 2)) return 0
  if (Math.max(...moving) > 2.5 * moving.toSorted((a, b) => a - b)[Math.floor(moving.length / 2)])
    return 0
  const offsets = frames.map((frame) => Math.hypot(frame.x - frames[0].x, frame.y - frames[0].y))
  const peak = Math.max(...offsets)
  if (peak < 3 || !frames.every((frame) => translated(frames[0], frame))) return 0
  return offsets.indexOf(peak) + 1
}

// Search a sparse grid for the angle, then verify the entire raster. The two
// centroids absorb subpixel rounding when a rotated layer is placed on the GIF.
function rotationError(base, frame, degrees, stride) {
  const radians = (degrees * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  const center = (SIZE - 1) / 2
  const cx = center - base.x
  const cy = center - base.y
  const dx = frame.x + cos * cx - sin * cy - center
  const dy = frame.y + sin * cx + cos * cy - center
  if (Math.hypot(dx, dy) > 1.75) return Infinity
  let error = 0
  for (let y = 0; y < SIZE; y += stride) {
    const rowX = frame.x - cos * base.x - sin * (y - base.y)
    const rowY = frame.y - sin * base.x + cos * (y - base.y)
    for (let x = 0; x < SIZE; x += stride) {
      const i = (y * SIZE + x) * 4
      const tx = rowX + cos * x
      const ty = rowY + sin * x
      if (tx < 0 || ty < 0 || tx >= SIZE - 1 || ty >= SIZE - 1) {
        if (base.pixels[i + 3]) error++
        continue
      }
      if (stride > 1) {
        const j = (Math.round(ty) * SIZE + Math.round(tx)) * 4
        error += contrast(base.pixels, frame.pixels, i, j) / 255
        continue
      }
      // GIF palette quantisation and rotation interpolate edges differently.
      // Allow the pixel to match any of its four neighbours, but no farther.
      const j = (Math.floor(ty) * SIZE + Math.floor(tx)) * 4
      if (
        contrast(base.pixels, frame.pixels, i, j) > 75 &&
        contrast(base.pixels, frame.pixels, i, j + 4) > 75 &&
        contrast(base.pixels, frame.pixels, i, j + SIZE * 4) > 75 &&
        contrast(base.pixels, frame.pixels, i, j + SIZE * 4 + 4) > 75
      )
        error++
    }
  }
  return error
}

function rotationFrame(frames, steps) {
  const base = frames[0]
  if (frames.length < 4 || !base.area || Math.max(...steps) < 0.025) return 0
  if (frames.some((frame) => Math.abs(frame.area - base.area) > base.area * 0.008)) return 0
  const angles = [0]
  for (const frame of frames.slice(1)) {
    if (base.pixels.equals(frame.pixels)) {
      angles.push(0)
      continue
    }
    let best = 0
    let error = rotationError(base, frame, 0, 5)
    function consider(angle) {
      const score = rotationError(base, frame, angle, 5)
      if (score < error) {
        best = angle
        error = score
      }
    }
    // A ±5° swing can start at either extreme, spanning up to 10°.
    for (let angle = -10; angle <= 10; angle++) consider(angle)
    const coarse = best
    consider(coarse - 0.5)
    consider(coarse + 0.5)
    if (rotationError(base, frame, best, 1) > base.area * 0.0015) return 0
    angles.push(best)
  }
  const motion = angles.slice(1).map((angle, i) => angle - angles[i])
  if (Math.min(...motion) >= 0 || Math.max(...motion) <= 0) return 0
  if (motion.filter(Boolean).length < 3 || Math.max(...angles) - Math.min(...angles) < 5) return 0
  const offsets = angles.map(Math.abs)
  return offsets.indexOf(Math.max(...offsets)) + 1
}

// On an opaque surface a missing detail exposes the surrounding colour.
// Require it to match the same fixed background on several sides.
function exposesBackground(before, current, i, x, y) {
  const radius = 20
  if (x < radius || x >= SIZE - radius || y < radius || y >= SIZE - radius) return false
  let matches = 0
  for (const offset of [-radius, radius, -radius * SIZE, radius * SIZE]) {
    const j = i + offset * 4
    if (contrast(current, before, i, j) < 24 && contrast(current, current, i, j) < 24) matches++
  }
  return matches >= 3
}

// Look for a compact patch which was stable on both sides of a one- or
// two-frame interruption. Sampling every other pixel keeps the cost bounded.
function patchIssue(frames, index, span) {
  const count = frames.length
  const before = frames.at(index - 1).pixels
  const after = frames[(index + span) % count].pixels
  const first = frames[index].pixels
  const last = frames[(index + span - 1) % count].pixels
  const prior = frames.at(index - 2).pixels
  const next = frames[(index + span + 1) % count].pixels
  const tiles = new Uint16Array(24 * 24)
  let incoming = 0
  let changed = 0
  let lost = 0
  let exposed = 0
  let top = SIZE,
    bottom = 0
  let gained = 0
  let dense = 0
  for (let y = 0; y < SIZE; y += 2) {
    for (let x = 0; x < SIZE; x += 2) {
      const i = (y * SIZE + x) * 4
      if (contrast(before, first, i) < 88) continue
      incoming++
      if (contrast(after, last, i) < 88) continue
      if (contrast(before, after, i) > 32 || (span > 1 && contrast(first, last, i) > 32)) continue
      if (contrast(before, prior, i) > 32 || contrast(after, next, i) > 32) continue
      if (before[i + 3] > first[i + 3]) lost++
      if (before[i + 3] < first[i + 3]) gained++
      if (before[i + 3] && first[i + 3] && exposesBackground(before, first, i, x, y)) {
        exposed++
        top = Math.min(top, y)
        bottom = y
      }
      changed++
      const tile = Math.floor(y / 10) * 24 + Math.floor(x / 10)
      if (++tiles[tile] === 16) dense++
    }
  }
  // A few returning edges within a much larger motion (e.g. a figure ducking
  // behind a desk) are occlusion cues, not enough evidence for a missing prop.
  // Short horizontal bands include eye blinks even when both eyes change together.
  const missingDetail =
    bottom - top >= 14 && exposed >= 40 && exposed > 0.4 * changed && exposed > incoming * 0.15
  const concentrated = changed >= 90 && dense >= 2 && changed >= incoming * 0.5
  const missingShape =
    lost > 0.75 * changed && frames.at(index - 1).area - frames[index].area > lost * 2
  if (missingDetail || (concentrated && missingShape))
    return {
      code: 'object',
      confidence: 'medium',
      message: '局部轮廓短暂消失后又恢复，请核对道具是否漏画或被遮挡。',
    }
  if (span === 1 && concentrated && changed >= 125 && dense >= 3 && lost + gained < changed * 0.15)
    return {
      code: 'flash',
      confidence: 'medium',
      message: '局部颜色突然变化后立即恢复，请检查是否有闪烁。',
    }
}

function interruption(frames, steps, i) {
  const prev = frames.at(i - 1)
  const current = frames[i]
  const next = frames[(i + 1) % frames.length]
  const incoming = steps[i]
  const outgoing = steps[(i + 1) % steps.length]
  const peak = Math.min(incoming, outgoing)
  const flanks = Math.max(steps.at(i - 1), steps[(i + 2) % steps.length])
  if (peak < 0.18 || peak < 1.8 * flanks || peak < 2.5 * distance(prev, next)) return
  let silhouette = 0
  for (let j = 3; j < FRAME_BYTES; j += 4) if (prev.pixels[j] !== current.pixels[j]) silhouette++
  if (silhouette > 0.15 * Math.max(prev.area, current.area, next.area))
    return {
      code: 'jump',
      confidence: 'high',
      message: '主体轮廓或位置突然变化，下一帧又恢复，请对照前后帧调整造型。',
    }
  return {
    code: 'flash',
    confidence: 'high',
    message: '画面突然闪变后立即恢复，请检查这一帧的颜色和造型。',
  }
}

export async function inspectGifContinuity(bytes, { signal } = {}) {
  signal?.throwIfAborted()
  const gif = sharp(bytes, { animated: true, limitInputPixels: 30_000_000, failOn: 'error' })
  const { format, width, pageHeight, pages, loop } = await gif.metadata()
  signal?.throwIfAborted()
  if (format !== 'gif' || width !== SIZE || pageHeight !== SIZE || pages < 3 || pages > 60)
    return []

  const data = await gif.toColourspace('srgb').ensureAlpha().raw().toBuffer()
  signal?.throwIfAborted()
  const frames = Array.from({ length: pages }, (_, i) =>
    describe(data.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES)),
  )
  const steps = frames.map((frame, i) => distance(frames.at(i - 1), frame))
  const translation = translationFrame(frames)
  const sway = translation || rotationFrame(frames, steps)
  if (sway)
    return [
      {
        code: 'sway',
        frame: sway,
        message: translation
          ? '整张画面来回平移，角色姿势几乎一致，请补充表情或肢体动作。'
          : '整张画面绕中心来回旋转，角色姿势几乎一致，请补充表情或肢体动作。',
        confidence: 'high',
      },
    ]

  const findings = []
  const repeat = loop !== 1
  const motion = steps
    .slice(repeat ? 0 : 1)
    .filter((step) => step > 0.01)
    .sort((a, b) => b - a)
  if (motion.length >= 3 && motion[0] > Math.max(0.22, 2 * motion[1])) {
    const i = steps.indexOf(motion[0], repeat ? 0 : 1)
    findings.push({
      code: i ? 'jump' : 'loop',
      frame: i ? i + 1 : pages,
      message: i
        ? `第 ${i} 帧到第 ${i + 1} 帧的变化明显大于其他帧，请检查是否缺少过渡。`
        : `第 ${pages} 帧切回第 1 帧时画面跳变明显，请检查首尾姿势并补充过渡。`,
      confidence: 'high',
    })
  }
  for (let i = 0; i < pages; i++) {
    if (!repeat && (i === 0 || i === pages - 1)) continue
    if (steps[i] < 0.005) continue
    const single = interruption(frames, steps, i) ?? patchIssue(frames, i, 1)
    const issue = single ?? (pages >= 6 && (repeat || i + 2 < pages) && patchIssue(frames, i, 2))
    if (issue) findings.push({ ...issue, frame: i + 1, message: `第 ${i + 1} 帧${issue.message}` })
  }
  return findings.sort((a, b) => a.confidence.localeCompare(b.confidence)).slice(0, 3)
}
