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
  for (const pose of poses) {
    const { x = 0, width = 100, arm = 75, badge = 3, body = 1, prop = true, blink, tray } = pose
    const pixels = new Uint8Array(240 * 240)
    function rect(left, top, w, h, color) {
      for (let y = top; y < top + h; y++) {
        const offset = y * 240 + left + x
        pixels.fill(color, offset, offset + w)
      }
    }
    rect(65, 60 + (pose.y ?? 0), width, 110, body)
    rect(33, arm, 32, 30, 1)
    rect(85, 100, 30, 30, badge)
    if (!blink) {
      rect(82, 76, 10, 10, 2)
      rect(132, 76, 10, 10, 2)
    }
    if (prop) rect(174, 105, 25, 30, 2)
    if (tray) rect(tray.x - x, tray.y ?? 184, tray.width ?? 60, 26, 2)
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

// The character leans sideways over a stationary tray. A sheet offset shifts
// both drawings, repeating from the first column on every new row.
function storyboard(count, step, left) {
  return Array.from({ length: count }, (_, i) => {
    const offset = (i % 4) * step
    const lean = Math.round(9 * Math.sin((Math.PI * i) / (count - 1)))
    return { x: lean + offset, tray: { x: left + offset } }
  })
}

test('多行分镜的主体和独立道具同步横跳只报告一条中等置信度的循环提示', async () => {
  for (const poses of [storyboard(8, -3, 18), storyboard(12, 2, 168), storyboard(16, -4, 18)]) {
    const findings = await inspectGifContinuity(animation(poses))
    assert.equal(findings.length, 1)
    const [{ code, frame, confidence, message }] = findings
    assert.deepEqual([code, frame, confidence], ['loop', poses.length, 'medium'])
    assert.match(message, /第 4 帧到第 5 帧/)
    assert.ok(message.includes('第 ' + poses.length + ' 帧到第 1 帧'))
  }
})

// The figure crouches onto the tray for several frames. A row offset affects
// both drawings, while the tray itself stays level within the row.
function contactSheet(count, step, left) {
  return Array.from({ length: count }, (_, i) => {
    const x = (i % 4) * step
    const rowY = Math.floor(i / 4) * 2
    const crouch = Math.round(16 * Math.sin((Math.PI * i) / (count - 1)))
    return { x, y: rowY + crouch, tray: { x: left + x, y: 178 + rowY } }
  })
}

test('主体连续多帧接触道具且各行高度有偏移时，按底座定位同步横跳', async () => {
  for (const poses of [contactSheet(16, -4, 18), contactSheet(12, 3, 152)]) {
    const issues = await inspectGifContinuity(animation(poses))
    assert.deepEqual(
      issues.map(({ code, frame, confidence }) => [code, frame, confidence]),
      [['loop', poses.length, 'medium']],
    )
    assert.match(issues[0].message, /第 8 帧到第 9 帧/)
    assert.ok(issues[0].message.includes('第 ' + poses.length + ' 帧到第 1 帧'))
  }
})

test('连续接触时排除单次播放、整图平移、底座独立移动和小装饰', async () => {
  const poses = contactSheet(16, -4, 18)
  assert.deepEqual(await inspect(poses, -1), [])
  assert.deepEqual(await inspect(poses.map(({ x, tray }) => ({ x, tray, y: tray.y - 178 }))), [])
  const fixed = poses.map((pose) => ({ ...pose, tray: { ...pose.tray, x: 18 } }))
  assert.deepEqual(await inspect(fixed), [['jump', 1]])
  const small = poses.map((pose) => ({ ...pose, tray: { ...pose.tray, width: 12 } }))
  assert.deepEqual(await inspect(small), [])
  const lift = poses.map((pose, i) => ({
    ...pose,
    tray: { ...pose.tray, y: pose.tray.y - (i % 4) * 2 },
  }))
  assert.deepEqual(await inspect(lift), [])
})

test('主动平移、道具独立移动、小装饰和单次播放不推断为换行漂移', async () => {
  const poses = storyboard(8, -3, 18)
  assert.deepEqual(await inspect(poses, -1), [])
  assert.deepEqual(await inspect(poses.map(({ tray }) => ({ x: tray.x - 18, tray }))), [])
  assert.deepEqual(await inspect(poses.map(({ tray }) => ({ tray }))), [])
  const fixedTray = poses.map(({ x }) => ({ x, tray: { x: 18 } }))
  assert.deepEqual(await inspect(fixedTray), [['jump', 1]])
  const walk = [0, 6, 8, 6, 0, -6, -8, -6].map((x) => ({ x, tray: { x: 18 } }))
  assert.deepEqual(await inspect(walk), [])
  assert.deepEqual(
    await inspect(poses.map(({ x, tray }) => ({ x, tray: { ...tray, width: 12 } }))),
    [],
  )
  const lift = poses.map(({ x, tray }, i) => ({
    x,
    tray: { ...tray, y: 184 + Math.round(8 * Math.sin((Math.PI * i) / 7)) },
  }))
  assert.deepEqual(await inspect(lift), [])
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
