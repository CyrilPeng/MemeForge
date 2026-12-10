import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import sharp from 'sharp'
import { encodeGif, motionFrames, normalizeSticker } from '../server/images.mjs'
import { readStickerArtwork } from '../server/captions.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { fixture } from './helpers.mjs'
import { captionEditBase, captionSettings, rebaseCaptionEdit } from '../shared/sticker-download.mjs'

for (const stickerId of [undefined, '01']) {
  test(
    (stickerId ? '单张' : '整套') + '字幕合并跨页修改，同字段冲突不落盘，重试保留另一页的其他字段',
    async (t) => {
      const { store, request } = await fixture(t)
      const project = await store.createProject()
      const path = '/projects/' + project.id
      const save = (settings, base, status = 200) =>
        request(path + '/captions', 'PUT', { settings, base, stickerId }, status)
      const before = captionEditBase(project, stickerId)
      await save({ ...before.values, position: 'top' }, before)
      const merged = await save({ ...before.values, size: 32 }, before)
      assert.deepEqual(captionSettings(merged, stickerId), {
        ...before.values,
        position: 'top',
        size: 32,
      })
      const mine = { ...before.values, size: 38, enabled: true }
      const changed = await save(mine, before, 409)
      assert.deepEqual(changed.fields, ['size'])
      assert.equal(changed.code, 'caption_conflict')
      assert.equal((await request(path)).revision, merged.revision)
      const latest = captionEditBase(changed.project, stickerId)
      await save({ ...latest.values, size: 30, outline: 0 }, latest)
      const collision = await save(rebaseCaptionEdit(mine, before, latest), latest, 409)
      const next = captionEditBase(collision.project, stickerId)
      const accepted = await save(rebaseCaptionEdit(mine, before, next), next)
      assert.deepEqual(captionSettings(accepted, stickerId), {
        ...before.values,
        enabled: true,
        position: 'top',
        size: 38,
        outline: 0,
      })
      const reset = await save(null, captionEditBase(accepted, stickerId))
      assert.deepEqual(captionEditBase(reset, stickerId).overrides, {})
      if (stickerId) {
        const defaults = captionEditBase(reset)
        const inherited = await request(path + '/captions', 'PUT', {
          base: defaults,
          settings: { ...defaults.values, size: 20 },
        })
        assert.equal(captionSettings(inherited, stickerId).size, 20)
      }
    },
  )
}

test('单张与批量下载共享固定字幕排版，保留 GIF 时长并按标签命名', async (t) => {
  const { base, request, store } = await fixture(t, { seed: true })
  const [sample] = await request('/projects')
  const route = `/projects/${sample.id}`
  const project = await request(route)
  const original = await store.readAsset(sample.id, project.stickers['03'].gif)
  const downloadPath = `${base}/api${route}/stickers/03/download?format=gif`
  const settings = { enabled: true, position: 'top', font: 'serif', size: 30, outline: 1 }
  await request(route + '/captions', 'PUT', { settings })
  const response = await fetch(downloadPath)
  assert.equal(response.status, 200)
  const disposition = decodeURIComponent(response.headers.get('content-disposition'))
  assert.match(disposition, /03-好耶\.gif/)
  const captioned = Buffer.from(await response.arrayBuffer())
  assert.notDeepEqual(captioned, original)
  const before = await sharp(original, { animated: true }).metadata()
  const after = await sharp(captioned, { animated: true }).metadata()
  assert.equal(after.pages, before.pages)
  assert.equal(after.loop, before.loop)
  assert.deepEqual(after.delay, before.delay)
  const topStrip = async (page) =>
    sharp(captioned, { page })
      .extract({ left: 0, top: 0, width: 240, height: 39 })
      .ensureAlpha()
      .raw()
      .toBuffer()
  const first = await topStrip(0)
  const last = await topStrip(after.pages - 1)
  assert.deepEqual(first, last, '所有帧使用相同的字幕轮廓与颜色')
  assert.ok(first.some((value, index) => index % 4 === 3 && value > 0))
  assert.ok(
    first.some((value, index) => index % 4 === 0 && value > 245 && first[index + 3] === 255),
    '白描边在 GIF 中可见',
  )
  const withoutOutline = await fetch(downloadPath + '&outline=0')
  const flat = await sharp(Buffer.from(await withoutOutline.arrayBuffer()), { page: 0 })
    .extract({ left: 0, top: 0, width: 240, height: 30 })
    .ensureAlpha()
    .raw()
    .toBuffer()
  assert.ok(!flat.some((value, index) => index % 4 === 0 && value > 245 && flat[index + 3] === 255))
  const pngResponse = await fetch(downloadPath.replace('format=gif', 'format=png') + '&outline=0')
  const reference = await sharp(Buffer.from(await pngResponse.arrayBuffer()))
    .extract({ left: 0, top: 0, width: 240, height: 30 })
    .ensureAlpha()
    .raw()
    .toBuffer()
  let encodedError = 0
  let cutoffError = 0
  const shades = new Set()
  for (let offset = 0; offset < flat.length; offset += 4) {
    const alpha = reference[offset + 3]
    const expected = (reference[offset] * alpha + 250 * (255 - alpha)) / 255
    const simpleCutoff = alpha >= 128 ? reference[offset] : 250
    const encoded = flat[offset + 3] ? flat[offset] : 250
    if (flat[offset + 3]) shades.add(encoded)
    encodedError += (expected - encoded) ** 2
    cutoffError += (expected - simpleCutoff) ** 2
  }
  assert.ok(shades.size > 3, '细笔画保留多级过渡色')
  assert.ok(encodedError < cutoffError, '浅色背景上的字幕比直接裁掉半透明像素接近 PNG')
  const preview = await fetch(downloadPath + '&preview=true&still=true')
  assert.match(preview.headers.get('content-type'), /image\/png/)

  const captionedBatch = await fetch(`${base}/api${route}/export?ids=03`)
  const captionedZip = await JSZip.loadAsync(await captionedBatch.arrayBuffer())
  assert.deepEqual(await captionedZip.file('main/03-好耶.gif').async('nodebuffer'), captioned)

  const edited = await request(route + '/captions', 'PUT', {
    stickerId: '03',
    settings: { ...settings, enabled: false },
  })
  assert.equal(edited.stickers['03'].gif.id, project.stickers['03'].gif.id)
  assert.deepEqual(Buffer.from(await (await fetch(downloadPath)).arrayBuffer()), original)
  const batchResponse = await fetch(`${base}/api${route}/export?ids=03,08&captions=off`)
  const zip = await JSZip.loadAsync(await batchResponse.arrayBuffer())
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'))
  assert.deepEqual(
    manifest.stickers.map(({ name }) => name),
    ['03-好耶', '08-比心'],
  )
  assert.equal(manifest.expectedCount, 2)
  assert.equal(zip.file('banner.png'), null)
  assert.deepEqual(await zip.file('main/03-好耶.gif').async('nodebuffer'), original)
  assert.match(await zip.file('素材说明.txt').async('string'), /03-好耶.*main\/03-好耶.gif/)
})

test('微信含义词超限与重复会阻止导出，清单名称能定位数字文件', async (t) => {
  const { base, request } = await fixture(t, { seed: 'wechat' })
  const [sample] = await request('/projects')
  const route = `/projects/${sample.id}`
  const { plan } = await request(route)
  plan.stickers[0].wechatKeyword = '下班回家啦'
  plan.stickers[1].wechatKeyword = plan.stickers[2].label
  await request(route + '/plan', 'PUT', plan)
  const profile = '?profile=wechat-static'
  const check = await request(route + '/export-check' + profile)
  assert.equal(check.ready, false)
  assert.ok(
    check.issues.some(
      ({ path, blocking, message }) =>
        path === 'wechat-keywords/01' && blocking && message.includes('4 个字'),
    ),
  )
  assert.ok(
    check.issues.some(
      ({ path, message }) => path === 'wechat-keywords/03' && message.includes('重复'),
    ),
  )
  await request(route + '/export' + profile, 'GET', undefined, 400)

  plan.stickers[0].wechatKeyword = '回家啦'
  plan.stickers[1].wechatKeyword = '摸鱼'
  await request(route + '/plan', 'PUT', plan)
  const response = await fetch(`${base}/api${route}/export${profile}`)
  assert.equal(response.status, 200)
  const zip = await JSZip.loadAsync(await response.arrayBuffer())
  const { stickers, wechatName } = JSON.parse(await zip.file('manifest.json').async('string'))
  assert.equal(wechatName, '摸鱼小柴')
  assert.deepEqual(stickers[0], {
    id: '01',
    label: '收到',
    name: '01-收到',
    keyword: '回家啦',
    main: ['main/01.png'],
    thumbnail: 'thumb/01.png',
  })
  assert.ok(zip.file('main/01.png'))
  assert.equal(zip.file('main/01-收到.png'), null)
})

test('本机字体可用于保存与导出，已移除的字体使用系统默认', async (t) => {
  const { base, request } = await fixture(t, { seed: true })
  const fonts = await request('/fonts')
  assert.equal(new Set(fonts.map(({ id }) => id)).size, fonts.length)
  for (const item of fonts) {
    assert.deepEqual(Object.keys(item).sort(), ['family', 'id', 'label'])
    assert.match(item.id, /^local-[a-f0-9]{20}$/u)
    assert.ok(item.label && item.family)
  }
  const [sample] = await request('/projects')
  const route = `/projects/${sample.id}`
  const settings = {
    enabled: true,
    position: 'top',
    font: 'local-00000000000000000000',
    size: 28,
    outline: 2,
  }
  const updated = await request(route + '/captions', 'PUT', { settings })
  assert.equal(updated.captions.default.font, settings.font)
  const download = `${base}/api${route}/stickers/03/download?format=png`
  const getPng = async (params = '') => {
    const response = await fetch(download + params)
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  assert.deepEqual(await getPng(), await getPng('&font=system'))
  await request(route + '/captions', 'PUT', { settings: { ...settings, font: '../font.ttf' } }, 400)
  if (!fonts.length) return
  const chosen = { ...settings, font: fonts[0].id }
  await request(route + '/captions', 'PUT', { settings: chosen })
  const single = await getPng()
  const output = await fetch(`${base}/api${route}/export?ids=03`)
  assert.equal(output.status, 200)
  const zip = await JSZip.loadAsync(await output.arrayBuffer())
  assert.deepEqual(await zip.file('main/03-好耶.png').async('nodebuffer'), single)
})

test('工作台从旧静态图和对应历史底图恢复无字幕预览，逐帧检查使用同一动图', async (t) => {
  const { base, store } = await fixture(t, { seed: true })
  const [project] = store.listProjects()
  const state = project.stickers['03']
  const oldPng = await normalizeSticker(Buffer.from(dogSvg(5)), '旧版字幕', 'caption')
  const png = {
    ...(await store.asset(project.id, 'old.png', oldPng)),
    type: 'png',
    bakedCaption: true,
  }
  const delays = [100, 150, 210, 140]
  const oldGif = await encodeGif(await motionFrames(oldPng, delays.length), delays)
  const gif = {
    ...(await store.asset(project.id, 'old.gif', oldGif, { model: '演示轻动效', demo: true })),
    type: 'gif',
    bakedCaption: true,
    sourcePngId: png.id,
  }
  state.versions.push(png, gif)

  const get = async (url) => {
    const response = await fetch(base + url)
    assert.equal(response.status, 200)
    return response
  }
  const previewUrl = (asset) => asset.url.split('?')[0] + '/artwork'
  const plainPng = await readStickerArtwork(store, project, png)
  const previewedPng = await get(previewUrl(png))
  assert.match(previewedPng.headers.get('cache-control'), /immutable/u)
  assert.deepEqual(Buffer.from(await previewedPng.arrayBuffer()), plainPng)
  assert.notDeepEqual(plainPng, oldPng)

  const previewedGif = await get(previewUrl(gif))
  const plainGif = await encodeGif(await motionFrames(plainPng, delays.length), delays)
  assert.deepEqual(Buffer.from(await previewedGif.arrayBuffer()), plainGif)
  assert.notDeepEqual(plainGif, oldGif)
  const review = await (await get(previewUrl(gif) + '/frames')).json()
  assert.equal(review.frames, delays.length)
  assert.deepEqual(review.delays, delays)
  const first = await get(previewUrl(gif) + '/frames?frame=1')
  const expectedFirst = await sharp(plainGif).png().toBuffer()
  const receivedFirst = await sharp(Buffer.from(await first.arrayBuffer()))
    .png()
    .toBuffer()
  assert.deepEqual(receivedFirst, expectedFirst)
  assert.deepEqual(Buffer.from(await (await get(gif.url)).arrayBuffer()), oldGif)
})
