import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { inspectGifContinuity } from '../server/gif-continuity.mjs'
import { encodeGif } from '../server/images.mjs'

const palette = [
  [0, 0, 0],
  [240, 156, 32],
  [8, 36, 189],
  [255, 255, 255],
]

// The same stationary body as the other fixtures, plus a small loose token and
// a limb which hangs on to the right edge of the body.
function render(pose = {}) {
  const {
    x = 0,
    width = 100,
    arm = 75,
    badge = 3,
    body = 1,
    eye = 10,
    prop = true,
    blink = false,
    spark = true,
    token = false,
    reach = false,
    reachBig = false,
    desk = false,
    drop = 0,
  } = pose
  const pixels = new Uint8Array(240 * 240 * 4)
  function rect(left, top, w, h, index) {
    const [r, g, b] = palette[index]
    for (let y = top; y < top + h; y++) {
      for (let column = left; column < left + w; column++) {
        const i = (y * 240 + column) * 4
        pixels[i] = r
        pixels[i + 1] = g
        pixels[i + 2] = b
        pixels[i + 3] = 255
      }
    }
  }
  rect(65 + x, 60, width, 110, body)
  if (arm !== false) rect(33 + x, arm, 32, 30, 1)
  rect(85 + x, 100, 30, 30, badge)
  if (!blink) {
    rect(82 + x, 76, eye, eye, 2)
    rect(132 + x, 76, eye, eye, 2)
  }
  if (prop) rect(174 + x, 105 + drop, 25, 30, 2)
  if (desk) rect(150, 150, 90, 40, 3)
  if (spark) rect(174 + x, 60, 6, 6, 2)
  if (token) rect(174 + x, 105 + drop, 10, 10, 2)
  if (reach) rect(165 + x, 60, 20, 10, 1)
  if (reachBig) rect(165 + x, 75, 32, 30, 1)
  return pixels
}

async function frames(poses, turn) {
  const list = []
  for (const [index, pose] of poses.entries()) {
    let png = await sharp(Buffer.from(render(pose)), {
      raw: { width: 240, height: 240, channels: 4 },
    })
      .png()
      .toBuffer()
    if (turn?.at === index) {
      const rotated = await sharp(png)
        .rotate(turn.degrees, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer()
      const { width, height } = await sharp(rotated).metadata()
      png = await sharp(rotated)
        .extract({
          left: Math.floor((width - 240) / 2),
          top: Math.floor((height - 240) / 2),
          width: 240,
          height: 240,
        })
        .png()
        .toBuffer()
    }
    list.push(png)
  }
  return list
}

async function inspect(poses, turn) {
  const findings = await inspectGifContinuity(await encodeGif(await frames(poses, turn), 130))
  for (const item of findings) {
    assert.match(item.message, /[一-鿿]/)
    assert.ok(['high', 'medium'].includes(item.confidence))
  }
  return findings.map(({ code, frame, confidence }) => [code, frame, confidence])
}

test('只存在一帧的小道具按连通域检出，并保持中等置信度', async () => {
  const hidden = { spark: false }
  assert.deepEqual(await inspect([hidden, {}, hidden, hidden, hidden]), [['object', 2, 'medium']])
  assert.deepEqual(await inspect([{}, hidden, {}, {}, {}]), [['object', 2, 'medium']])
  // Two frames in a row are a pose, not a prop that pops in and out.
  assert.deepEqual(await inspect([hidden, {}, {}, hidden, hidden]), [])
})

test('肢体大小的轮廓凭空出现、消失或换位按连通域检出', async () => {
  const reach = { reach: true }
  const bare = { reach: false }
  assert.deepEqual(await inspect([bare, bare, reach, reach, reach, reach]), [
    ['jump', 1, 'medium'],
    ['jump', 3, 'medium'],
  ])
  assert.deepEqual(await inspect([reach, reach, reach, bare, bare, bare]), [
    ['jump', 1, 'medium'],
    ['jump', 4, 'medium'],
  ])
  const moved = { arm: false, reachBig: true }
  assert.deepEqual(await inspect([{}, {}, moved, moved]), [
    ['jump', 1, 'medium'],
    ['jump', 3, 'medium'],
  ])
})

test('眨眼、整帧抖动、整帧平移和整帧旋转不会被区域判据误报', async () => {
  assert.deepEqual(await inspect([{}, {}, { blink: true }, {}, {}, {}]), [])
  assert.deepEqual(await inspect([{}, {}, { blink: true, eye: 12 }, {}, {}, {}]), [])
  assert.deepEqual(await inspect([{}, {}, { x: 1 }, {}, {}, {}]), [])
  assert.deepEqual(await inspect([{}, {}, { x: 2 }, {}, {}, {}]), [])
  assert.deepEqual(await inspect([{}, {}, { x: 6 }, {}, {}, {}]), [])
  const still = [{}, {}, {}, {}, {}, {}]
  assert.deepEqual(await inspect(still, { at: 2, degrees: 4 }), [])
  assert.deepEqual(await inspect(still, { at: 2, degrees: 6 }), [])
})

test('蓄力停顿、连续挥动和有意遮挡不会被区域判据误报', async () => {
  // A held pose, a continuous raise and a continuous return.
  assert.deepEqual(await inspect([75, 75, 75, 90, 105, 120, 105, 90].map((arm) => ({ arm }))), [])
  assert.deepEqual(await inspect([44, 76, 108, 140, 140, 140, 108, 76].map((arm) => ({ arm }))), [])
  // A token which slides behind a desk and comes back out.
  const hidden = { desk: true, prop: false, token: true }
  assert.deepEqual(
    await inspect([
      hidden,
      { ...hidden, drop: 10 },
      { ...hidden, drop: 20 },
      { ...hidden, drop: 10 },
      hidden,
      hidden,
    ]),
    [],
  )
})
