import assert from 'node:assert/strict'
import test from 'node:test'
import gifenc from 'gifenc'
import sharp from 'sharp'
import { inspectGifContinuity } from '../server/gif-continuity.mjs'
import { encodeGif, motionFrames } from '../server/images.mjs'

const palette = [
  [0, 0, 0],
  [240, 156, 32],
  [8, 36, 189],
  [255, 255, 255],
]

// A stationary body with a separately animated arm, a badge and a loose prop.
function animation(poses, repeat = 0) {
  const gif = gifenc.GIFEncoder()
  for (const { x = 0, width = 100, arm = 75, badge = 3, body = 1, prop = true, blink } of poses) {
    const pixels = new Uint8Array(240 * 240)
    function rect(left, top, w, h, color) {
      for (let y = top; y < top + h; y++) {
        const offset = y * 240 + left + x
        pixels.fill(color, offset, offset + w)
      }
    }
    rect(65, 60, width, 110, body)
    rect(33, arm, 32, 30, 1)
    rect(85, 100, 30, 30, badge)
    if (!blink) {
      rect(82, 76, 10, 10, 2)
      rect(132, 76, 10, 10, 2)
    }
    if (prop) rect(174, 105, 25, 30, 2)
    gif.writeFrame(pixels, 240, 240, {
      palette,
      repeat,
      transparent: true,
      transparentIndex: 0,
      dispose: 2,
      delay: 130,
    })
  }
  gif.finish()
  return Buffer.from(gif.bytes())
}

async function inspect(poses, repeat) {
  const findings = await inspectGifContinuity(animation(poses, repeat))
  for (const item of findings) {
    assert.match(item.message, /[一-鿿]/)
    assert.ok(['high', 'medium'].includes(item.confidence))
  }
  return findings.map(({ code, frame }) => [code, frame])
}

test('停顿、静止、反复变色的双姿势和大幅挥手不构成单帧异常', async () => {
  assert.deepEqual(await inspect([{}, { body: 2 }]), [])
  assert.deepEqual(await inspect(Array(8).fill({})), [])
  assert.deepEqual(await inspect([{}, {}, { blink: true }, {}, {}, {}]), [])
  assert.deepEqual(await inspect([1, 2, 1, 2, 1, 2].map((body) => ({ body }))), [])
  const poses = [44, 76, 108, 140, 140, 140, 108, 76].map((arm) => ({ arm }))
  assert.deepEqual(await inspect(poses), [])
})

test('连续移动只在确实循环时提示末帧跳回起点，内部断点指向变化后的原帧', async () => {
  const poses = [-15, -10, -5, 0, 5, 10, 15, 20].map((x) => ({ x }))
  assert.deepEqual(await inspect(poses), [['loop', 8]])
  assert.deepEqual(await inspect(poses, -1), [])
  assert.deepEqual(await inspect([...poses.slice(4), ...poses.slice(0, 4)]), [['jump', 5]])
})

test('突然变形、整帧变色和局部闪变分别定位到异常帧，包括跨循环邻帧', async () => {
  assert.deepEqual(await inspect([{}, {}, { width: 58 }, {}, {}]), [['jump', 3]])
  assert.deepEqual(await inspect([{}, {}, {}, { body: 2 }, {}]), [['flash', 4]])
  assert.deepEqual(await inspect([{ badge: 2 }, {}, {}, {}, {}]), [['flash', 1]])
  assert.deepEqual(await inspect([{ badge: 2 }, {}, {}, {}, {}], -1), [])
})

test('道具消失一至两帧后恢复，只提示消失的起始帧', async () => {
  const missing = { prop: false }
  assert.deepEqual(await inspect([{}, missing, {}, {}, {}]), [['object', 2]])
  assert.deepEqual(await inspect([{}, {}, missing, missing, {}, {}, {}]), [['object', 3]])
  assert.deepEqual(await inspect([{}, {}, { badge: 1 }, { badge: 1 }, {}, {}]), [['object', 3]])
  assert.deepEqual(await inspect([{}, {}, {}, missing, missing, missing]), [])
})

test('完整平移和带有局部动作的往返运动可以区分', async () => {
  const poses = [0, 4, 7, 4, 0, -4, -7, -4].map((x) => ({ x }))
  assert.deepEqual(await inspect(poses), [['sway', 3]])
  assert.deepEqual(await inspect(poses.map(({ x }) => ({ x, arm: 95 + x * 3 }))), [])
})

test('整图旋转按像素识别，歪头和随摇摆独立运动的小道具保留为正常动作', async () => {
  const still = await sharp(animation([{}, {}]))
    .png()
    .toBuffer()
  const frames = await motionFrames(still, 8, 'sway')
  const findings = await inspectGifContinuity(await encodeGif(frames))
  assert.deepEqual(
    findings.map(({ code, frame }) => [code, frame]),
    [['sway', 3]],
  )
  assert.match(findings[0].message, /旋转/)

  const body = await sharp(frames[0])
    .extract({ left: 0, top: 110, width: 240, height: 130 })
    .png()
    .toBuffer()
  const tilt = []
  const prop = []
  for (const [i, frame] of frames.entries()) {
    const head = await sharp(frame)
      .extract({ left: 0, top: 0, width: 240, height: 110 })
      .png()
      .toBuffer()
    tilt.push(
      await sharp({ create: { width: 240, height: 240, channels: 4, background: 'transparent' } })
        .composite([
          { input: head, top: 0, left: 0 },
          { input: body, top: 110, left: 0 },
        ])
        .png()
        .toBuffer(),
    )
    const star = { create: { width: 9, height: 9, channels: 4, background: 'blue' } }
    prop.push(
      await sharp(frame)
        .composite([{ input: star, top: 38, left: 85 + Math.abs(i - 4) * 6 }])
        .png()
        .toBuffer(),
    )
  }
  assert.deepEqual(await inspectGifContinuity(await encodeGif(tilt)), [])
  assert.deepEqual(await inspectGifContinuity(await encodeGif(prop)), [])
})

test('长动图按真实帧号限制候选数量，支持在解码前取消', async () => {
  const poses = Array.from({ length: 60 }, (_, i) => ({ body: i % 10 === 4 ? 2 : 1 }))
  assert.deepEqual(await inspect(poses), [
    ['flash', 5],
    ['flash', 15],
    ['flash', 25],
  ])
  await assert.rejects(inspectGifContinuity(Buffer.alloc(0), { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  })
})
