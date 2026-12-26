import sharp from 'sharp'

const SIZE = 240
const FRAME_BYTES = SIZE * SIZE * 4

function describe(pixels) {
  let area = 0
  let x = 0
  let y = 0
  let minX = SIZE
  let maxX = -1
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue
    const column = (i / 4) % SIZE
    area++
    x += column
    y += Math.floor(i / 4 / SIZE)
    minX = Math.min(minX, column)
    maxX = Math.max(maxX, column)
  }
  return { pixels, area, x: x / (area || 1), y: y / (area || 1), minX, maxX }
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

// ---------------------------------------------------------------------------
// Connected-region criteria.
//
// The distance based checks above normalise by the whole artwork, so a small
// prop or a single limb never reaches their thresholds. The two checks below
// work on absolute changed area instead: they look for a compact region of
// pixels which appears or disappears, and they are deliberately conservative —
// every finding is reported with medium confidence so that it only ever shows
// up as a suggestion in the report.
// ---------------------------------------------------------------------------

const PIXELS = SIZE * SIZE
const SAME = 32 // palette and redraw noise: below this two pixels count as identical
const CLEAR = 60 // a real colour or silhouette change
const NOVEL_RADIUS = 3 // how far a shifted copy may hide and still be recognised
const PROP_MIN = 12 // the smallest prop worth reporting, in pixels
const PROP_MAX = 0.08 // ... and the largest, relative to the foreground
const PROP_FILL = 0.4 // compactness of the prop inside its bounding box
const PROP_NOVEL = 0.9 // share of the region whose content is genuinely new
const PROP_STABLE = 0.9 // share of the region that was quiet before and after
const PROP_SHARE = 0.6 // the prop must dominate the odd region of its frame
const LIMB_MIN = 0.01 // limb sized, relative to the foreground area
const LIMB_MAX = 0.1
const LIMB_FILL = 0.5
const LIMB_RADIUS = 20 // neighbourhood used for the counterpart and quiet tests
const LIMB_COUNTERPART = 0.2 // opposite silhouette change allowed nearby
const LIMB_QUIET = 0.3 // silhouette change allowed nearby in the adjacent step
const LIMB_ATTACHED = 2 // a limb hangs on to the body within this distance
const LIMB_BODY = 0.05 // ... and covers at least this share of the region
const LIMB_THICK = 6 // average thickness of a limb, in pixels

// Compact 8-connected regions of a boolean mask, largest first. The walk
// buffers are reused: a long GIF labels a mask per frame and per direction.
const seen = new Uint8Array(PIXELS)
const stack = new Int32Array(PIXELS)
function regions(mask, minArea) {
  seen.fill(0)
  const found = []
  for (let start = 0; start < PIXELS; start++) {
    if (!mask[start] || seen[start]) continue
    seen[start] = 1
    let top = 0
    stack[top++] = start
    const pixels = []
    let minX = SIZE
    let maxX = 0
    let minY = SIZE
    let maxY = 0
    while (top) {
      const p = stack[--top]
      pixels.push(p)
      const x = p % SIZE
      const y = (p - x) / SIZE
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= SIZE) continue
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx
          if (nx < 0 || nx >= SIZE) continue
          const q = ny * SIZE + nx
          if (mask[q] && !seen[q]) {
            seen[q] = 1
            stack[top++] = q
          }
        }
      }
    }
    if (pixels.length < minArea) continue
    const width = maxX - minX + 1
    const height = maxY - minY + 1
    found.push({
      area: pixels.length,
      pixels,
      minX,
      maxX,
      minY,
      maxY,
      width,
      height,
      fill: pixels.length / (width * height),
    })
  }
  return found.sort((a, b) => b.area - a.area)
}

function countNear(mask, blob, radius) {
  if (!mask) return 0
  let total = 0
  const top = Math.max(0, blob.minY - radius)
  const bottom = Math.min(SIZE - 1, blob.maxY + radius)
  const left = Math.max(0, blob.minX - radius)
  const right = Math.min(SIZE - 1, blob.maxX + radius)
  for (let y = top; y <= bottom; y++) {
    const row = y * SIZE
    for (let x = left; x <= right; x++) if (mask[row + x]) total++
  }
  return total
}

function countMask(mask) {
  let total = 0
  for (let p = 0; p < PIXELS; p++) total += mask[p]
  return total
}

// True when the pixel of `source` cannot be found anywhere near it in `other`,
// which rules out a detail that merely shifted or a surface that was revealed.
function unseen(source, other, p) {
  const x = p % SIZE
  const y = (p - x) / SIZE
  const i = p * 4
  for (let dy = -NOVEL_RADIUS; dy <= NOVEL_RADIUS; dy++) {
    const ny = y + dy
    if (ny < 0 || ny >= SIZE) continue
    for (let dx = -NOVEL_RADIUS; dx <= NOVEL_RADIUS; dx++) {
      const nx = x + dx
      if (nx < 0 || nx >= SIZE) continue
      if (contrast(source, other, i, (ny * SIZE + nx) * 4) <= SAME) return false
    }
  }
  return true
}

// Foreground pixels added and removed when moving into each frame. A GIF that
// does not loop has no transition into its first frame.
function silhouetteChanges(frames, repeat) {
  return frames.map((frame, i) => {
    if (!i && !repeat) return null
    const before = frames.at(i - 1).pixels
    const after = frame.pixels
    const gain = new Uint8Array(PIXELS)
    const loss = new Uint8Array(PIXELS)
    for (let p = 0; p < PIXELS; p++) {
      const alpha = p * 4 + 3
      const was = before[alpha] >= 128
      const now = after[alpha] >= 128
      if (was === now) continue
      if (now) gain[p] = 1
      else loss[p] = 1
    }
    return { gain, loss }
  })
}

// A prop which exists in exactly one frame: the region differs from both
// neighbours, the neighbours agree with each other, the content cannot be found
// anywhere near it in the frames that lack it, and the surface around it was
// quiet before and after. Blinks, shifted details and passing motion all fail
// one of those tests.
function propIssue(frames, index, area) {
  const count = frames.length
  const before = frames.at(index - 1).pixels
  const current = frames[index].pixels
  const after = frames[(index + 1) % count].pixels
  const prior = frames.at(index - 2).pixels
  const following = frames[(index + 2) % count].pixels
  const mask = new Uint8Array(PIXELS)
  let odd = 0
  for (let p = 0; p < PIXELS; p++) {
    const i = p * 4
    if (contrast(before, current, i) < CLEAR) continue
    if (contrast(current, after, i) < CLEAR) continue
    if (contrast(before, after, i) > SAME) continue
    mask[p] = 1
    odd++
  }
  for (const blob of regions(mask, PROP_MIN)) {
    if (blob.area > area * PROP_MAX || blob.fill < PROP_FILL) continue
    let drawn = 0
    for (const p of blob.pixels) if (current[p * 4 + 3] >= 128) drawn++
    // A region drawn over an opaque surface can only be reported as something
    // that appeared; a vanished detail is indistinguishable from a blink.
    const appeared = drawn >= blob.area / 2
    const source = appeared ? current : before
    const missing = appeared ? before : current
    let novel = 0
    let stable = 0
    for (const p of blob.pixels) {
      if (unseen(source, missing, p)) novel++
      const i = p * 4
      if (contrast(before, prior, i) <= SAME && contrast(after, following, i) <= SAME) stable++
    }
    if (novel < blob.area * PROP_NOVEL || stable < blob.area * PROP_STABLE) continue
    // A limb that merely moved leaves a comparable region behind in the same
    // frame, and redrawn frames change a few percent of the canvas every step,
    // which buries a prop sized region. Only report when the prop dominates.
    if (blob.area < odd * PROP_SHARE) continue
    return {
      code: 'object',
      confidence: 'medium',
      message: appeared
        ? '出现一块前一帧和后一帧都没有的紧凑区域，请核对道具是否凭空出现。'
        : '消失了一块前一帧和后一帧都有的紧凑区域，请核对道具是否漏画。',
    }
  }
}

// A limb sized chunk of the silhouette which appears or vanishes within a
// single step. A limb that merely moves keeps its area: it vacates as much
// foreground as it occupies nearby, and the same region keeps changing in the
// neighbouring step. A limb that swaps sides leaves no counterpart behind, and
// it stays attached to the body, which separates it from a loose prop.
function limbIssue(frames, maps, index, area) {
  const map = maps[index]
  if (!map) return
  const previous = maps.at(index - 1)
  const following = maps[(index + 1) % maps.length]
  let body
  for (const [appeared, mask, counterpart, adjacent] of [
    [true, map.gain, map.loss, previous],
    [false, map.loss, map.gain, following],
  ]) {
    // Without the neighbouring step there is no way to tell a pop from a move.
    if (!adjacent) continue
    for (const blob of regions(mask, PROP_MIN)) {
      if (blob.fill < LIMB_FILL || blob.area < area * LIMB_MIN || blob.area > area * LIMB_MAX)
        continue
      // A one or two pixel sliver is the edge of a shifted drawing, not a limb.
      if (blob.area < Math.max(blob.width, blob.height) * LIMB_THICK) continue
      if (countNear(counterpart, blob, LIMB_RADIUS) > blob.area * LIMB_COUNTERPART) continue
      const quiet =
        countNear(adjacent.gain, blob, LIMB_RADIUS) + countNear(adjacent.loss, blob, LIMB_RADIUS)
      if (quiet > blob.area * LIMB_QUIET) continue
      body ??= silhouette(frames.at(index - 1).pixels, frames[index].pixels)
      if (countNear(body, blob, LIMB_ATTACHED) < blob.area * LIMB_BODY) continue
      if (rigidMotion(frames.at(index - 1), frames[index])) continue
      const moved = countMask(counterpart) - countNear(counterpart, blob, LIMB_RADIUS)
      const relocated = moved >= blob.area / 2
      return {
        code: 'jump',
        confidence: 'medium',
        message: relocated
          ? '一块肢体大小的轮廓在同一帧内换了位置，其余画面基本稳定，请补充过渡。'
          : appeared
            ? '一块肢体大小的轮廓凭空出现，旧位置没有对应的消失，请检查肢体是否换位。'
            : '一块肢体大小的轮廓突然消失，新位置没有对应的出现，请检查肢体是否换位。',
      }
    }
  }
}

// With two frames, keep only the shared foreground a limb can hang on to.
function silhouette(before, after = before) {
  const shared = new Uint8Array(PIXELS)
  for (let p = 0; p < PIXELS; p++) {
    const alpha = p * 4 + 3
    if (before[alpha] >= 128 && after[alpha] >= 128) shared[p] = 1
  }
  return shared
}

// A misaligned four-column sheet shifts a fixed prop by the same small step
// in every row, then snaps it back together with the character at each wrap.
function storyboardDrift(frames, edge) {
  // Two to five pixels per column, allowing one pixel of rounding below.
  const reset = frames[0][edge] - frames[3][edge]
  if (Math.abs(reset) < 6 || Math.abs(reset) > 15) return false
  const relative = frames.map((frame) => frame.x - frame[edge])
  // A character travelling with a prop can move as a single unit.
  if (Math.max(...relative) - Math.min(...relative) < Math.abs(reset) / 2) return false
  for (const [i, frame] of frames.entries()) {
    const column = i % 4
    const expected = frames[0][edge] - (column * reset) / 3
    if (Math.abs(frame[edge] - expected) > 1) return false
    if (!column) {
      const shift = (frame.x - frames.at(i - 1).x) / reset
      if (shift < 0.65 || shift > 1.5) return false
    }
  }

  // Confirm that the tracked edge belongs to a substantial, separate prop of
  // stable size and height. Allow a hand to touch it in one of the frames.
  let anchor
  let missing = 0
  for (const frame of frames) {
    const prop = regions(silhouette(frame.pixels), frame.area * 0.05)
      .slice(1)
      .find((blob) => blob[edge] === frame[edge] && blob.minY > frame.y)
    if (!prop) {
      if (++missing > 1) return false
      continue
    }
    anchor ??= prop
    if (
      Math.abs(prop.area - anchor.area) > anchor.area * 0.05 ||
      Math.abs(prop.width - anchor.width) > 2 ||
      Math.abs(prop.height - anchor.height) > 2 ||
      Math.abs(prop.maxY - anchor.maxY) > 3
    )
      return false
  }
  return true
}

// A sustained press or reach can join the prop to the character for most of
// the loop. Require at least three matching rows before tracking its base alone.
function contactDrift(frames) {
  if (frames.length < 12) return false
  const shifts = frames.map((frame, i) => frame.x - frames.at(i - 1).x)
  const wraps = shifts.filter((_, i) => i % 4 === 0)
  const reset = wraps.reduce((sum, shift) => sum + shift, 0) / wraps.length
  if (Math.abs(reset) < 6 || Math.abs(reset) > 15) return false
  for (const [i, shift] of shifts.entries()) {
    const expected = i % 4 ? -reset / 3 : reset
    if (Math.abs(shift - expected) > 2) return false
  }

  const first = frames[0]
  const prop = regions(silhouette(first.pixels), first.area * 0.05)
    .slice(1)
    .find((blob) => blob.minY > first.y && (blob.maxX < first.x || blob.minX > first.x))
  if (!prop) return false

  // The sheet may also have a vertical offset between rows. Within each row
  // both ends of the foot must follow the same horizontal shift on level ground.
  const bandHeight = 16
  let rowBottom = prop.maxY
  const heights = []
  for (const [i, frame] of frames.entries()) {
    const mask = silhouette(frame.pixels)
    const bottom = Math.floor(mask.lastIndexOf(1) / SIZE)
    mask.fill(0, 0, Math.max(0, bottom + 1 - bandHeight) * SIZE)
    const shift = ((i % 4) * reset) / 3
    const base = regions(mask, frame.area * 0.03).find(
      (blob) =>
        Math.abs(blob.minX + shift - prop.minX) <= 2 &&
        Math.abs(blob.maxX + shift - prop.maxX) <= 2,
    )
    if (!base) return false
    if (i && i % 4 === 0) rowBottom = base.maxY
    if (Math.abs(base.maxY - rowBottom) > 2) return false
    heights.push(base.maxY - frame.y)
  }
  // A character travelling with its prop as a rigid unit keeps this distance.
  return Math.max(...heights) - Math.min(...heights) >= 6
}

// A frame which is the previous one moved or turned as a whole is not a limb
// change, however large the silhouette difference looks.
function rigidMotion(before, after) {
  if (translated(before, after)) return true
  let best = 0
  let error = rotationError(before, after, 0, 5)
  function consider(angle) {
    const score = rotationError(before, after, angle, 5)
    if (score < error) {
      best = angle
      error = score
    }
  }
  for (let angle = -10; angle <= 10; angle++) consider(angle)
  consider(best - 0.5)
  consider(best + 0.5)
  return rotationError(before, after, best, 1) <= before.area * 0.0015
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
  if (
    repeat &&
    [8, 12, 16].includes(pages) &&
    (storyboardDrift(frames, 'minX') || storyboardDrift(frames, 'maxX') || contactDrift(frames))
  ) {
    const wraps = Array.from({ length: pages / 4 }, (_, row) => {
      const end = (row + 1) * 4
      return `第 ${end} 帧到第 ${(end % pages) + 1} 帧`
    })
    findings.push({
      code: 'loop',
      frame: pages,
      confidence: 'medium',
      message: `${wraps.join('、')}，主体和道具同步横跳，请复核分镜各列的对齐和首尾衔接。`,
    })
  }
  const maps = silhouetteChanges(frames, repeat)
  const area = Math.max(...frames.map((frame) => frame.area))
  const motion = steps
    .slice(repeat ? 0 : 1)
    .filter((step) => step > 0.01)
    .sort((a, b) => b - a)
  let spike = -1
  if (motion.length >= 3 && motion[0] > Math.max(0.22, 2 * motion[1])) {
    spike = steps.indexOf(motion[0], repeat ? 0 : 1)
    findings.push({
      code: spike ? 'jump' : 'loop',
      frame: spike ? spike + 1 : pages,
      message: spike
        ? `第 ${spike} 帧到第 ${spike + 1} 帧的变化明显大于其他帧，请检查是否缺少过渡。`
        : `第 ${pages} 帧切回第 1 帧时画面跳变明显，请检查首尾姿势并补充过渡。`,
      confidence: 'high',
    })
  }
  // Frames already explained by an existing finding: the transition which
  // carries the spike, and the frames in which a reported interruption
  // recovers. The region criteria below only fill the remaining gaps.
  let covered = -1
  for (let i = 0; i < pages; i++) {
    if (!repeat && (i === 0 || i === pages - 1)) continue
    let issue
    let span = 0
    if (steps[i] >= 0.005) {
      issue = interruption(frames, steps, i) ?? patchIssue(frames, i, 1)
      if (issue) span = 1
      else if (pages >= 6 && (repeat || i + 2 < pages)) {
        issue = patchIssue(frames, i, 2)
        if (issue) span = 2
      }
    }
    if (issue) {
      findings.push({ ...issue, frame: i + 1, message: `第 ${i + 1} 帧${issue.message}` })
      covered = i + span
      continue
    }
    if (i === spike || i <= covered) continue
    const flanked = repeat || (i >= 2 && i + 2 < pages)
    const fresh =
      limbIssue(frames, maps, i, area) ?? (flanked ? propIssue(frames, i, area) : undefined)
    if (fresh) findings.push({ ...fresh, frame: i + 1, message: `第 ${i + 1} 帧${fresh.message}` })
  }
  return findings.sort((a, b) => a.confidence.localeCompare(b.confidence)).slice(0, 3)
}
