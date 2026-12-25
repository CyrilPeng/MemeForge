import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { alignRedrawnFrame } from '../server/frame-registration.mjs'

function draw({ dx = 0, dy = 0, scale = 1, angle = 0, arm = 0, blink = false, prop = false } = {}) {
  return sharp(
    Buffer.from(`<svg width="240" height="240" xmlns="http://www.w3.org/2000/svg">
    <g transform="translate(${120 + dx} ${120 + dy}) scale(${scale}) translate(-120 -120)" fill="#ec9746" stroke="#562f22" stroke-width="4">
      <rect x="70" y="112" width="100" height="92" rx="32"/>
      <rect x="95" y="145" width="50" height="22" fill="#148a96"/>
      <ellipse cx="181" cy="${147 + arm}" rx="18" ry="24"/>
      <g transform="rotate(${angle} 120 130)">
        <ellipse cx="120" cy="79" rx="72" ry="55"/>
        <path d="M94 81 h10 M136 81 h10" stroke-width="${blink ? 3 : 13}"/>
        <path d="M109 92 Q120 106 131 92" fill="none"/>
      </g>
    </g>
    ${prop ? '<rect x="0" y="128" width="7" height="8"/>' : ''}
  </svg>`),
  )
    .png()
    .toBuffer()
}

function pixels(bytes) {
  return sharp(bytes).ensureAlpha().raw().toBuffer()
}

test('用前后帧的静止区域对齐，逐像素保留重绘帧的眨眼和手势', async () => {
  const neighbors = [await draw({ arm: -7 }), await draw({ arm: 7 })]
  const redrawn = await draw({ dx: 5, dy: -3, blink: true })
  const result = await alignRedrawnFrame(redrawn, neighbors)
  const expected = await draw({ blink: true })
  assert.ok((await pixels(result)).equals(await pixels(expected)))
})

test('仅有一张邻帧时也能校正放大和缩小，保留透明边距', async () => {
  const neighbor = await draw()
  const reference = await pixels(neighbor)
  for (const scale of [1.1, 0.92]) {
    const redrawn = await draw({ dx: 4, dy: -4, scale })
    const result = await alignRedrawnFrame(redrawn, [neighbor])
    const restored = await pixels(result)
    assert.equal(restored.length, reference.length)
    let mismatch = 0
    for (let i = 3; i < restored.length; i += 4) {
      const visible = restored[i] >= 128
      const expected = reference[i] >= 128
      if (visible !== expected) mismatch++
    }
    assert.ok(mismatch < 500, '校正后轮廓应与原主体重合')
  }
})

test('保留歪头、独立挥手和主体连续移动时的姿势', async () => {
  const still = await draw()
  for (const pose of [{ angle: 18 }, { arm: -31 }]) {
    const frame = await draw(pose)
    assert.equal(await alignRedrawnFrame(frame, [still, still]), frame)
  }
  const moving = await draw({ dx: 7 })
  assert.equal(await alignRedrawnFrame(moving, [still, await draw({ dx: 4 })]), moving)
})

test('校正会裁切边缘道具、超出搜索范围或缺少前景时返回原图', async () => {
  const still = await draw()
  for (const pose of [{ dx: 7, prop: true }, { dx: 12 }, { scale: 1.18 }]) {
    const frame = await draw(pose)
    assert.equal(await alignRedrawnFrame(frame, [still]), frame)
  }
  const blank = await sharp({
    create: { width: 240, height: 240, channels: 4, background: 'transparent' },
  })
    .png()
    .toBuffer()
  assert.equal(await alignRedrawnFrame(still, [blank]), still)
  assert.equal(await alignRedrawnFrame(still, []), still)
})

test('单帧配准可在解码之前取消', async () => {
  await assert.rejects(alignRedrawnFrame(Buffer.alloc(0), [], { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  })
})
