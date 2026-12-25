import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import gifenc from 'gifenc'
import { frameRegion, mergeFrameRegion } from '../server/frame-region.mjs'

function saturated(reverse = false) {
  const gif = gifenc.GIFEncoder()
  const palette = Array.from({ length: 256 }, (_, i) => (reverse ? [255 - i, 20, 200] : [i, i, i]))
  const indices = Uint8Array.from({ length: 240 * 240 }, (_, i) => i % 256)
  for (const delay of [0, 130, 220])
    gif.writeFrame(indices, 240, 240, {
      palette,
      delay,
      repeat: 2,
      dispose: 2,
      transparent: true,
      transparentIndex: 0,
    })
  gif.finish()
  return Buffer.from(gif.bytes())
}
const raw = (bytes) => sharp(bytes, { animated: true }).ensureAlpha().raw().toBuffer()

test('多框只改目标帧内像素，两个调色板超限时保持框外 256 色和逐帧时长、有限循环', async () => {
  const a = saturated(),
    b = saturated(true)
  const region = [
    { left: 10, top: 21, width: 31, height: 12 },
    { left: 140, top: 98, width: 15, height: 14 },
  ]
  const { gif, frame } = await mergeFrameRegion(a, b, 2, region)
  const [before, after, pixels] = await Promise.all([raw(a), raw(gif), raw(frame)])
  const size = 240 * 240 * 4
  assert.deepEqual(after.subarray(0, size), before.subarray(0, size))
  assert.deepEqual(after.subarray(2 * size), before.subarray(2 * size))
  assert.deepEqual(after.subarray(size, 2 * size), pixels)
  const changed = [0, 0]
  for (let i = 0; i < size; i += 4) {
    const x = (i / 4) % 240,
      y = Math.floor(i / 4 / 240)
    if (before.readUInt32BE(size + i) === pixels.readUInt32BE(i)) continue
    const index = region.findIndex(
      (r) => x >= r.left && y >= r.top && x < r.left + r.width && y < r.top + r.height,
    )
    assert.notEqual(index, -1)
    changed[index]++
  }
  assert.ok(changed.every((count) => count > 100))
  const metadata = await sharp(gif, { animated: true }).metadata()
  assert.equal(metadata.loop, 3)
  assert.deepEqual(metadata.delay, [0, 130, 220])
})

test('局部合成拒绝空选区、过多选区、越界和无变化', async () => {
  const rect = { left: 230, top: 0, width: 10, height: 10 }
  for (const bad of [
    [],
    Array(5).fill(rect),
    { ...rect, left: 231 },
    { ...rect, top: -1 },
    { ...rect, height: 1 },
    { ...rect, width: 2.5 },
  ])
    assert.equal(frameRegion.safeParse(bad).success, false)
  const source = saturated()
  await assert.rejects(mergeFrameRegion(source, source, 2, rect), { status: 422 })
})
