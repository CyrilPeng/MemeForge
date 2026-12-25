import assert from 'node:assert/strict'
import test from 'node:test'
import gifenc from 'gifenc'
import sharp from 'sharp'
import { renderGifArtwork, renderStickerDownload } from '../server/captions.mjs'
import { editStickerGif, encodeGif, reviewGif } from '../server/images.mjs'
import { animationSignature } from '../server/versions.mjs'
import { fixture, json, listen } from './helpers.mjs'

const pixels = (buffer, page) => sharp(buffer, { page }).ensureAlpha().raw().toBuffer()

test('替换导入 GIF 中间帧时保留相邻帧的 256 级灰度和透明像素', async () => {
  const gif = gifenc.GIFEncoder()
  const palette = Array.from({ length: 256 }, (_, shade) => [shade, shade, shade])
  const indices = Uint8Array.from({ length: 240 * 240 }, (_, i) => i % 256)
  for (const [index, delay] of [100, 0, 160].entries()) {
    gif.writeFrame(indices, 240, 240, {
      palette,
      delay,
      repeat: 2,
      transparent: index === 2,
      transparentIndex: 0,
      dispose: 3,
    })
  }
  gif.finish()
  const source = Buffer.from(gif.bytes())
  const replacement = await sharp({
    create: { width: 240, height: 240, channels: 4, background: 'transparent' },
  })
    .composite([{ input: { create: { width: 40, height: 40, channels: 3, background: 'red' } } }])
    .png()
    .toBuffer()
  const edited = await editStickerGif(source, { replacement: { frame: 2, bytes: replacement } })
  const info = await sharp(edited, { animated: true }).metadata()
  assert.deepEqual(info.delay, [100, 0, 160])
  assert.equal(info.loop, 3)
  assert.deepEqual(await pixels(edited, 0), await pixels(source, 0))
  assert.deepEqual(await pixels(edited, 1), await pixels(replacement, 0))
  assert.deepEqual(await pixels(edited, 2), await pixels(source, 2))
})

async function redrawFixture(t) {
  const { request, store } = await fixture(t, { seed: true })
  const project = store.listProjects()[0]
  const sticker = project.stickers['03']
  const route = '/projects/' + project.id + '/stickers/03'
  const edit = route + '/gif-frames'
  const redraw = edit + '/redraw'
  const calls = []
  const model = { status: 200 }
  const output = await store.readAsset(project.id, project.stickers['01'].png)
  const baseUrl = await listen(t, async (incoming, response) => {
    const chunks = []
    for await (const chunk of incoming) chunks.push(chunk)
    const form = await new Response(Buffer.concat(chunks), {
      headers: { 'Content-Type': incoming.headers['content-type'] },
    }).formData()
    calls.push({ path: incoming.url, form })
    await model.gate?.()
    if (model.status !== 200)
      return json(response, { error: { message: 'fixture-key' } }, model.status)
    json(response, { data: [{ b64_json: output.toString('base64') }] })
  })
  await request('/settings', 'PUT', {
    image: { baseUrl, model: 'redraw-fixture', supportsEdits: true, apiKey: 'fixture-key' },
    pricing: { image: 0.15, currency: 'CNY' },
  })
  const options = { assetId: sticker.gif.id, frame: 1, note: '右手放低一点' }
  return { project, sticker, store, request, route, edit, redraw, options, calls, model }
}

test('单帧重绘只在确认报价后出站，首尾相接，采用后保留时长、字幕、底图和版本历史', async (t) => {
  const { project, sticker, store, request, route, edit, redraw, options, calls } =
    await redrawFixture(t)
  const gif = sticker.gif
  const item = project.plan.stickers.find(({ id }) => id === '03')
  item.animation = { start: '收手', action: '抬手', peak: '挥手', loop: '放下' }
  gif.animationSignature = animationSignature(item.animation)
  gif.captionEditable = true
  gif.storyboard = sticker.png
  const source = await renderGifArtwork(store, project, item.id, gif)
  const frames = await Promise.all([1, 2, 3].map((frame) => reviewGif(source, frame)))
  const original = await encodeGif(frames, [0, 130, 210], { loop: 3 })
  await store.restoreAsset(project.id, gif.filename, original)
  await store.saveProject(project)
  const count = sticker.versions.length
  const quote = await request(redraw + '/estimate', 'POST', options)
  assert.equal(quote.calls, 1)
  assert.equal(quote.model, 'redraw-fixture')
  assert.equal(quote.cost.total, 0.15)
  assert.deepEqual(quote.frames, [1, 3, 2])
  assert.doesNotMatch(JSON.stringify(quote), /fixture-key/)
  assert.equal((await request(redraw, 'POST', options, 409)).code, 'estimate_required')
  const confirmed = { ...options, estimateId: quote.estimateId }
  await request(redraw, 'POST', { ...confirmed, frame: 2 }, 409)
  await request(redraw, 'POST', { ...confirmed, note: '抬手' }, 409)
  await request(redraw, 'POST', { ...confirmed, frame: 4 }, 400)
  await request('/settings', 'PUT', { image: { model: 'redraw-current' } })
  const changed = await request(redraw, 'POST', confirmed, 409)
  assert.equal(changed.code, 'estimate_changed')
  assert.equal(changed.estimate.model, 'redraw-current')
  assert.equal(calls.length, 0)

  const accepted = { ...options, estimateId: changed.estimate.estimateId }
  const { replacement, project: preview } = await request(redraw, 'POST', accepted)
  assert.equal(preview.stickers['03'].gif.id, gif.id)
  assert.equal(preview.stickers['03'].versions.length, count)
  assert.equal(preview.usage[0].model, 'redraw-current')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/images/edits')
  const form = calls[0].form
  assert.match(form.get('prompt'), /右手放低一点/)
  const references = await Promise.all(
    form.getAll('image[]').map(async (file) => Buffer.from(await file.arrayBuffer())),
  )
  assert.deepEqual(references, [
    await reviewGif(original, 1),
    await reviewGif(original, 3),
    await reviewGif(original, 2),
    await store.readAsset(project.id, sticker.png),
    await store.readAsset(project.id, store.activePortrait(project)),
  ])
  await request(redraw, 'POST', accepted, 409)
  const body = { assetId: gif.id, replacement }
  await request(edit, 'PUT', { ...body, replacement: { ...replacement, frame: 2 } }, 409)
  const updated = await request(edit, 'PUT', body)
  const saved = updated.stickers['03'].gif
  assert.notEqual(saved.id, gif.id)
  assert.equal(saved.model, 'redraw-current')
  assert.equal(saved.sourcePngId, gif.sourcePngId)
  assert.equal(saved.animationSignature, gif.animationSignature)
  assert.equal(saved.storyboard.id, gif.storyboard.id)
  assert.equal(saved.captionEditable, true)
  assert.equal(saved.bakedCaption, false)
  assert.equal(saved.inspection.loop, 3)
  assert.deepEqual(saved.inspection.delays, [0, 130, 210])
  assert.equal(updated.stickers['03'].versions.length, count + 1)
  const bytes = await store.readAsset(project.id, saved)
  assert.notDeepEqual(await pixels(bytes, 0), await pixels(original, 0))
  for (const page of [1, 2])
    assert.deepEqual(await pixels(bytes, page), await pixels(original, page))
  const captioned = (asset) =>
    renderStickerDownload(store, updated, item, asset, 'gif', { enabled: true, position: 'top' })
  const before = await captioned(gif)
  const after = await captioned(saved)
  assert.notDeepEqual(await pixels(after, 0), await pixels(bytes, 0))
  for (const page of [1, 2]) assert.deepEqual(await pixels(after, page), await pixels(before, page))
  await request(edit, 'PUT', body, 409)
  const restored = await request(route + '/versions/' + gif.id, 'POST')
  assert.equal(restored.stickers['03'].gif.id, gif.id)
  assert.deepEqual(await store.readAsset(project.id, gif), original)
  assert.equal(calls.length, 1)
})

test('模型已调用但用量保存失败时，重放原确认不会重复调用', async (t) => {
  const { request, store, project, options, redraw, calls } = await redrawFixture(t)
  const estimate = await request(redraw + '/estimate', 'POST', options)
  const confirmed = { ...options, estimateId: estimate.estimateId }
  const revision = project.revision
  const write = t.mock.method(store, 'saveProject', async () => {
    throw new Error('模拟用量写入失败')
  })
  await request(redraw, 'POST', confirmed, 422)
  write.mock.restore()
  assert.equal(project.revision, revision)
  assert.equal(calls.length, 1)
  const conflict = await request(redraw, 'POST', confirmed, 409)
  assert.equal(conflict.code, 'estimate_changed')
  assert.notEqual(conflict.estimate.estimateId, confirmed.estimateId)
  assert.equal(calls.length, 1)
  await request(redraw, 'POST', { ...options, estimateId: conflict.estimate.estimateId })
  assert.equal(calls.length, 2)
})

test('重绘失败释放作品锁，同一请求并发只调用一次，预览保存失败可以原样重试', async (t) => {
  const { project, store, sticker, request, edit, redraw, options, calls, model } =
    await redrawFixture(t)
  const quote = () => request(redraw + '/estimate', 'POST', options)
  await request('/settings', 'PUT', { image: { supportsEdits: false } })
  await request(redraw + '/estimate', 'POST', options, 400)
  await request('/settings', 'PUT', { image: { supportsEdits: true } })
  sticker.gifStale = true
  await request(redraw + '/estimate', 'POST', options, 409)
  sticker.gifStale = false
  sticker.gif.fixedCaption = 'fixed'
  assert.equal(calls.length, 0)

  const versions = sticker.versions.length
  const estimate = await quote()
  model.status = 503
  const failure = await request(
    redraw,
    'POST',
    { ...options, estimateId: estimate.estimateId },
    422,
  )
  assert.doesNotMatch(failure.error, /fixture-key/)
  assert.equal(failure.project.usage[0].status, 503)
  assert.equal(project.stickers['03'].gif.id, options.assetId)
  assert.equal(project.stickers['03'].versions.length, versions)

  model.status = 200
  const entered = Promise.withResolvers()
  const pending = Promise.withResolvers()
  model.gate = () => {
    entered.resolve()
    return pending.promise
  }
  const retry = { ...options, estimateId: (await quote()).estimateId }
  const first = request(redraw, 'POST', retry)
  try {
    await Promise.race([entered.promise, first])
    const busy = await request(redraw, 'POST', retry, 409)
    assert.equal(busy.code, 'project_busy')
  } finally {
    pending.resolve()
  }
  const { replacement } = await first
  const body = { assetId: options.assetId, replacement }
  const write = t.mock.method(store, 'saveProject', async () => {
    throw new Error('模拟写入失败')
  })
  await request(edit, 'PUT', body, 500)
  write.mock.restore()
  assert.equal(project.stickers['03'].gif.id, options.assetId)
  assert.equal(project.stickers['03'].versions.length, versions)
  const saved = await request(edit, 'PUT', body)
  assert.equal(saved.stickers['03'].gif.fixedCaption, 'fixed')
  assert.equal(saved.stickers['03'].versions.length, versions + 1)
  assert.equal(calls.length, 2)
})
