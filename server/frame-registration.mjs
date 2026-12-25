import sharp from 'sharp'

const SIZE = 240
const RAW = { width: SIZE, height: SIZE, channels: 4 }
const MAX_SHIFT = 8
const MAX_RESIZE = 28
const NOISE = 32

function visible(pixels, offset) {
  return pixels[offset + 3] >= 128
}

// Compare the pixels the way the GIF will display them. Ignore palette noise
// and the RGB values hidden behind transparent pixels.
function difference(a, i, b, j) {
  const foreground = visible(a, i)
  if (foreground !== visible(b, j)) return 255
  if (!foreground) return 0
  return Math.max(
    Math.abs(a[i] - b[j]),
    Math.abs(a[i + 1] - b[j + 1]),
    Math.abs(a[i + 2] - b[j + 2]),
  )
}

function quadrant(x, y) {
  return (y >= SIZE / 2 ? 2 : 0) + (x >= SIZE / 2 ? 1 : 0)
}

function stationaryPixels(data, before, after = before) {
  const stable = new Uint8Array(SIZE * SIZE)
  const displacement = [0, 0, 0, 0]
  let area = 0
  let transparent = 0
  let moving = 0
  for (let i = 0; i < before.length; i += 4) {
    if (!visible(data, i)) transparent++
    if (difference(before, i, after, i) > NOISE) {
      moving++
      if (visible(before, i) !== visible(after, i))
        displacement[quadrant((i / 4) % SIZE, i / 4 / SIZE)]++
    } else {
      stable[i / 4] = 1
      if (visible(before, i)) area++
    }
  }
  if (!transparent || area < 600 || area > SIZE * SIZE * 0.95 || moving > area * 0.3) return
  // Local motion is expected. When the silhouette moves on most sides,
  // neither neighbor gives us a stationary position for the middle pose.
  if (displacement.filter((pixels) => pixels > area * 0.01).length >= 3) return
  return { stable, before, area }
}

function compare({ stable, before }, { data, side, left, top }, stride) {
  const regions = [0, 0, 0, 0]
  for (let y = 0; y < SIZE; y += stride) {
    for (let x = 0; x < SIZE; x += stride) {
      const pixel = y * SIZE + x
      if (!stable[pixel]) continue
      const sx = x - left
      const sy = y - top
      const inside = sx >= 0 && sx < side && sy >= 0 && sy < side
      let error = 0
      if (inside) error = difference(before, pixel * 4, data, (sy * side + sx) * 4)
      else if (visible(before, pixel * 4)) error = 255
      regions[quadrant(x, y)] += Math.max(0, error - NOISE)
    }
  }
  return { regions, total: regions.reduce((sum, error) => sum + error, 0) }
}

function bestOffset(target, data, side, { dx, dy }, step) {
  const radius = step === 2 ? MAX_SHIFT : 1
  const margin = (SIZE - side) / 2
  let best
  for (let y = dy - radius; y <= dy + radius; y += step) {
    for (let x = dx - radius; x <= dx + radius; x += step) {
      const candidate = { data, side, left: margin + x, top: margin + y, dx: x, dy: y }
      const error = compare(target, candidate, step === 2 ? 4 : 1)
      if (!best || error.total < best.total) best = { ...candidate, ...error }
    }
  }
  return best
}

async function search(target, original, signal) {
  // Refine the unscaled solution independently. Prefer it when resampling
  // would give only a marginal improvement over copying exact pixels.
  const translated = bestOffset(target, original.data, SIZE, original, 2)
  const unscaled = bestOffset(target, original.data, SIZE, translated, 1)
  if (unscaled.total === 0) return unscaled
  let center = original
  for (const step of [2, 1]) {
    let best = step === 2 ? translated : undefined
    const range = step === 2 ? MAX_RESIZE : 2
    for (let side = center.side - range; side <= center.side + range; side += step * 2) {
      if (step === 2 && side === SIZE) continue
      const scaled =
        side === SIZE
          ? original.data
          : await sharp(original.data, { raw: RAW }).resize(side).raw().toBuffer()
      signal?.throwIfAborted()
      const candidate = bestOffset(target, scaled, side, center, step)
      if (!best || candidate.total < best.total) best = candidate
    }
    center = best
  }
  return unscaled.total <= center.total * 1.05 ? unscaled : center
}

function place({ data, side, left, top }) {
  const output = Buffer.alloc(SIZE * SIZE * 4)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const src = (y * side + x) * 4
      if (!data[src + 3]) continue
      const dx = x + left
      const dy = y + top
      if (dx < 0 || dx >= SIZE || dy < 0 || dy >= SIZE) return
      output.writeUInt32LE(data.readUInt32LE(src), (dy * SIZE + dx) * 4)
    }
  }
  return output
}

export async function alignRedrawnFrame(bytes, neighbors, { signal } = {}) {
  signal?.throwIfAborted()
  if (!neighbors.length) return bytes
  const [data, before, after] = await Promise.all(
    [bytes, ...neighbors].map((input) =>
      sharp(input).toColourspace('srgb').ensureAlpha().raw().toBuffer(),
    ),
  )
  signal?.throwIfAborted()
  const target = stationaryPixels(data, before, after)
  if (!target) return bytes
  const original = { data, side: SIZE, left: 0, top: 0, dx: 0, dy: 0 }
  const baseline = compare(target, original, 1)
  const fullError = target.area * (255 - NOISE)
  if (baseline.total < 0.04 * fullError) return bytes

  // The fine search samples one step beyond the limits so we can reject
  // larger moves instead of dragging them partway toward the neighbors.
  const best = await search(target, original, signal)
  if (
    Math.abs(best.dx) > MAX_SHIFT ||
    Math.abs(best.dy) > MAX_SHIFT ||
    Math.abs(best.side - SIZE) > MAX_RESIZE
  )
    return bytes
  // A local expression or limb change should not move the entire drawing.
  const improved = best.regions.filter(
    (error, i) => baseline.regions[i] - error > fullError * 0.004,
  )
  if (improved.length < 3 || best.total > baseline.total * 0.68 || best.total > fullError * 0.2)
    return bytes
  const output = place(best)
  if (!output) return bytes
  const png = await sharp(output, { raw: RAW }).png().toBuffer()
  signal?.throwIfAborted()
  return png
}
