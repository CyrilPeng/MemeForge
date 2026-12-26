import assert from 'node:assert/strict'
import test from 'node:test'
import gifenc from 'gifenc'
import sharp from 'sharp'
import { checkImage, editStickerGif, reviewGif } from '../server/images.mjs'
import { fixture } from './helpers.mjs'

const pixels = (bytes, page) => sharp(bytes, { page }).ensureAlpha().raw().toBuffer()
const palette = Array.from({ length: 256 }, (_, i) => [i, i, i])

// Each block contains all 255 opaque colors. The center frame uses all 256.
function block(left, top) {
  const indices = new Uint8Array(240 * 240)
  for (let row = 0; row < 15; row++)
    for (let col = 0; col < 17; col++) indices[(top + row) * 240 + left + col] = row * 17 + col + 1
  return indices
}

function animation(first = [24, 24], last = [199, 201], repeat = 2) {
  const gif = gifenc.GIFEncoder()
  const transparent = { palette, transparent: true, transparentIndex: 0, dispose: 2 }
  gif.writeFrame(block(...first), 240, 240, { ...transparent, repeat, delay: 0 })
  const opaque = Uint8Array.from({ length: 240 * 240 }, (_, i) => i % 256)
  gif.writeFrame(opaque, 240, 240, { palette, delay: 130, dispose: 3 })
  gif.writeFrame(block(...last), 240, 240, { ...transparent, delay: 210 })
  gif.finish()
  return Buffer.from(gif.bytes())
}

async function setup(t, source) {
  const { store, request } = await fixture(t)
  const project = await store.createProject()
  const gif = await store.asset(project.id, 'sticker-01.gif', source)
  gif.inspection = await checkImage(source, 240, 240, { gif: true })
  gif.frames = gif.inspection.frames
  gif.captionEditable = true
  gif.bakedCaption = false
  project.stickers['01'] = { gif, versions: [{ ...gif, type: 'gif' }] }
  await store.saveProject(project)
  const route = '/projects/' + project.id + '/stickers/01'
  const edit = (body, status) =>
    request(route + '/gif-frames', 'PUT', { assetId: gif.id, ...body }, status)
  return { store, project, gif, edit, request, route }
}

test('逐帧预览按可见像素返回四方向平移上限，贴边后重新计算', async (t) => {
  const { request, project, gif, edit } = await setup(t, animation([2, 3], [218, 219]))
  const review = (asset) => request(`/assets/${project.id}/${asset.filename}/artwork/frames`)
  const original = await review(gif)
  assert.deepEqual(original.offsetLimits, [
    { left: 2, right: 24, up: 3, down: 24 },
    { left: 0, right: 0, up: 0, down: 0 },
    { left: 24, right: 5, up: 24, down: 6 },
  ])
  const saved = await edit({ offsets: [{ frame: 3, x: 5, y: 6 }] })
  const updated = await review(saved.stickers['01'].gif)
  assert.deepEqual(updated.offsetLimits[2], { left: 24, right: 0, up: 24, down: 0 })
})

test('多帧平移可恰好贴边，逐像素保留原色、透明、零延时和有限循环，可回退原版本', async (t) => {
  const source = animation()
  const { store, project, gif, edit, request, route } = await setup(t, source)
  const offsets = [
    { frame: 3, x: 24, y: 24 },
    { frame: 1, x: -24, y: -24 },
  ]
  const updated = await edit({ offsets })
  const state = updated.stickers['01']
  assert.notEqual(state.gif.id, gif.id)
  assert.equal(state.gif.captionEditable, true)
  assert.deepEqual(state.gif.inspection.delays, [0, 130, 210])
  assert.equal(state.gif.inspection.loop, 3)
  assert.deepEqual(
    state.versions.map(({ id }) => id),
    [gif.id, state.gif.id],
  )
  const bytes = await store.readAsset(project.id, state.gif)
  const expected = animation([0, 0], [223, 225])
  for (const page of [0, 1, 2])
    assert.ok((await pixels(bytes, page)).equals(await pixels(expected, page)), `第 ${page + 1} 帧`)
  await edit({ offsets }, 409)
  const restored = await request(route + '/versions/' + gif.id, 'POST')
  assert.equal(restored.stickers['01'].gif.id, gif.id)
  assert.deepEqual(await store.readAsset(project.id, gif), source)
})

test('同一次保存可平移、变速并替换其他帧，替换图片仍可正常减色，重绘验签有效', async (t) => {
  const source = animation([24, 24], [199, 201], -1)
  const { store, project, edit } = await setup(t, source)
  const rgb = Buffer.alloc(240 * 240 * 3)
  for (let i = 0; i < 240 * 240; i++) {
    rgb[i * 3] = i % 240
    rgb[i * 3 + 1] = Math.floor(i / 240)
  }
  const png = await sharp(rgb, { raw: { width: 240, height: 240, channels: 3 } })
    .png()
    .toBuffer()
  const replacement = { frame: 3, dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  const offsets = [{ frame: 1, x: 7, y: -3 }]
  const delays = [50, 60, 70]
  const redraw = { model: 'fixture', note: '改画面', signature: 'invalid' }
  await edit({ offsets, replacement: { ...replacement, redraw } }, 409)
  await edit({ offsets: [{ frame: 3, x: 1, y: 0 }], replacement }, 400)
  const updated = await edit({ offsets, replacement, delays })
  const saved = updated.stickers['01'].gif
  assert.deepEqual(saved.inspection.delays, delays)
  assert.equal(saved.inspection.loop, 1)
  const bytes = await store.readAsset(project.id, saved)
  assert.ok((await pixels(bytes, 0)).equals(await pixels(animation([31, 21]), 0)))
  assert.ok((await pixels(bytes, 1)).equals(await pixels(source, 1)))
  const replaced = await editStickerGif(source, { replacement: { frame: 3, bytes: png } })
  assert.ok((await pixels(bytes, 2)).equals(await pixels(replaced, 2)))
})

test('拒绝无效平移、重复帧和单个可见像素越界，整批不写入', async (t) => {
  const input = gifenc.GIFEncoder()
  const options = { palette, transparent: true, transparentIndex: 0, dispose: 2 }
  const indices = block(100, 100)
  input.writeFrame(indices, 240, 240, options)
  indices[238 * 240 + 238] = 1
  input.writeFrame(indices, 240, 240, options)
  input.finish()
  const { project, gif, edit } = await setup(t, Buffer.from(input.bytes()))
  const revision = project.revision
  const shift = { frame: 1, x: 1, y: 0 }
  for (const offsets of [
    [],
    Array(61).fill(shift),
    [shift, { ...shift, x: -1 }],
    [{ ...shift, x: 0 }],
    [{ ...shift, x: 25 }],
    [{ ...shift, y: -25 }],
    [{ ...shift, x: 0.5 }],
    [{ ...shift, frame: 0 }],
    [{ ...shift, frame: 3 }],
    [{ ...shift, frame: 61 }],
  ])
    await edit({ offsets }, 400)
  for (const direction of [
    { x: 2, y: 0 },
    { x: 0, y: 2 },
  ]) {
    const result = await edit({ offsets: [shift, { frame: 2, ...direction }] }, 400)
    assert.match(result.error, /第 2 帧.*裁掉/)
  }
  assert.equal(project.revision, revision)
  assert.equal(project.stickers['01'].gif.id, gif.id)
  assert.equal(project.stickers['01'].versions.length, 1)
})

test('一次可平移全部 60 帧，保留重复帧与无限循环', async (t) => {
  const input = gifenc.GIFEncoder()
  const indices = block(100, 100)
  const offsets = Array.from({ length: 60 }, (_, i) => ({ frame: i + 1, x: 1, y: 0 }))
  for (const { frame } of offsets)
    input.writeFrame(indices, 240, 240, {
      palette,
      transparent: true,
      transparentIndex: 0,
      dispose: 2,
      repeat: 0,
      delay: frame * 10,
    })
  input.finish()
  const { store, project, edit } = await setup(t, Buffer.from(input.bytes()))
  const saved = (await edit({ offsets })).stickers['01'].gif
  assert.equal(saved.frames, 60)
  assert.equal(saved.inspection.loop, 0)
  assert.deepEqual(
    saved.inspection.delays,
    offsets.map(({ frame }) => frame * 10),
  )
  const bytes = await store.readAsset(project.id, saved)
  assert.ok((await pixels(bytes, 59)).equals(await pixels(animation([101, 100]), 0)))
  const review = await reviewGif(bytes)
  assert.equal(review.offsetLimits.length, 60)
  assert.deepEqual(review.offsetLimits[59], { left: 24, right: 24, up: 24, down: 24 })
})

test('局部更新叠加后原帧超出 256 色时中止平移，避免降低未动帧的色彩', async () => {
  const gif = gifenc.GIFEncoder()
  const options = { palette, transparent: true, transparentIndex: 0, dispose: 1 }
  gif.writeFrame(block(20, 20), 240, 240, options)
  gif.writeFrame(block(80, 80), 240, 240, {
    ...options,
    palette: palette.map(([shade]) => [shade, 20, 200]),
  })
  gif.finish()
  const source = Buffer.from(gif.bytes())
  await assert.rejects(editStickerGif(source, { offsets: [{ frame: 1, x: 1, y: 0 }] }), {
    status: 422,
    message: /第 2 帧.*无损/,
  })
})
