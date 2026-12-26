import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Store } from '../server/store.mjs'
import { createExport, validateExport } from '../server/export.mjs'
import { targetsFor } from '../server/jobs.mjs'
import {
  confirmImportedMaterial,
  legacyMaterialSignature,
  materialSignature,
} from '../server/versions.mjs'
import { WECHAT_APPRECIATION_IDS, WECHAT_MATERIALS, defaultPlan } from '../server/specs.mjs'
import JSZip from 'jszip'
import sharp from 'sharp'
import { composeMaterial, normalizeWechatMaterial } from '../server/images.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { confirmedJob, connectMockImage, fixture, json, listen, readBody } from './helpers.mjs'
import { characterPlan } from './sticker-fixtures.mjs'

test('横幅保留延伸到边缘的积雪，同时识别大面积纯白底', async () => {
  const banner = WECHAT_MATERIALS.find(({ id }) => id === 'banner')
  const rectangle = (width, height, x, y, fill) =>
    `<rect width="${width}" height="${height}" x="${x}" y="${y}" fill="${fill}"/>`
  const scene = (background, foreground) =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="750" height="400">${background}${foreground}</svg>`,
    )
  const subject = rectangle(100, 100, 325, 140, '#efaa64')
  const snow = scene(
    rectangle(750, 400, 0, 0, '#91b8ed') + rectangle(750, 135, 0, 265, 'white'),
    subject,
  )
  const rendered = await normalizeWechatMaterial(snow, banner, '#8cde74')
  const sample = await sharp(rendered)
    .extract({ left: 100, top: 380, width: 1, height: 1 })
    .raw()
    .toBuffer()
  assert.deepEqual([...sample], [255, 255, 255])
  const blank = scene(rectangle(750, 400, 0, 0, 'white'), subject)
  await assert.rejects(normalizeWechatMaterial(blank, banner, '#8cde74'), /大面积白底/)
})

test('微信封面和图标清除主体外的大块灰雾，保留轮廓过渡与轮廓内的半透明细节', async () => {
  for (const spec of WECHAT_MATERIALS.filter((item) => item.wechat.transparent)) {
    const size = spec.width
    const margin = Math.round(size * 0.05)
    const left = Math.floor(size / 4)
    const center = size / 2
    const data = Buffer.alloc(size * size * 4)
    const index = (x, y) => (y * size + x) * 4 + 3
    // 模拟半透明方形底、中间角色及被其轮廓包围的半透明区域。
    const square = (offset, rgba) => {
      for (let y = offset; y < size - offset; y++)
        data.fill(Buffer.from(rgba), index(offset, y) - 3, index(size - offset, y) - 3)
    }
    square(margin, [136, 136, 136, 18])
    square(left, [255, 120, 60, 255])
    square(center - 4, [240, 240, 240, 21])
    const input = await sharp(data, { raw: { width: size, height: size, channels: 4 } })
      .png()
      .toBuffer()
    const output = await sharp(await normalizeWechatMaterial(input, spec))
      .raw()
      .toBuffer()
    assert.equal(output[index(margin + 3, center)], 0, spec.id)
    assert.equal(output[index(left - 2, center)], 18)
    assert.equal(output[index(left, center)], 255)
    assert.equal(output[index(center, center)], 21)
  }
})

test('干净透明底上的小面积浅色细节不触发微信背景清理', async () => {
  const cover = WECHAT_MATERIALS.find(({ id }) => id === 'cover')
  const source = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><circle cx="120" cy="120" r="90" fill="#c60"/><circle cx="30" cy="30" r="8" fill="#eee" opacity="0.1"/></svg>',
  )
  const png = await sharp(source).png().toBuffer()
  const normal = await sharp(await composeMaterial(png, cover))
    .raw()
    .toBuffer()
  const wechat = await sharp(await normalizeWechatMaterial(png, cover))
    .raw()
    .toBuffer()
  assert.ok(wechat.equals(normal))
})

test('微信模式将宫格与三项物料排在同一任务中，失败后可只重试物料', async (t) => {
  const { request, waitJob, base, store } = await fixture(t)
  const project = await request('/projects', 'POST', { name: '西瓜喵寒假', count: 8 }, 201)
  const route = '/projects/' + project.id
  await request(route + '/plan', 'PUT', { ...characterPlan(), name: '西瓜喵寒假' })
  await connectMockImage(t, request)
  const portrait = await confirmedJob(request, project.id, { kind: 'portrait' })
  await waitJob(project.id, portrait.job.id)
  await request(route + '/lock', 'POST', { locked: true })

  const panels = await Promise.all(
    [0, 4, 5, 6, 7, 8, 10, 13].map(async (pose, index) => ({
      input: await sharp(Buffer.from(dogSvg(pose)))
        .png()
        .toBuffer(),
      left: (index % 4) * 240,
      top: Math.floor(index / 4) * 240,
    })),
  )
  const grid = await sharp({
    create: { width: 960, height: 480, channels: 4, background: 'white' },
  })
    .composite(panels)
    .png()
    .toBuffer()
  // A high-entropy source makes the PNG normalization exercise the byte limit.
  const pixels = Buffer.alloc(750 * 400 * 3)
  let seed = 32
  for (let index = 0; index < pixels.length; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    pixels[index] = seed >>> 24
  }
  const banner = await sharp(pixels, { raw: { width: 750, height: 400, channels: 3 } })
    .png()
    .toBuffer()
  assert.ok(banner.length > 500 * 1024)
  const cover = await sharp(Buffer.from(dogSvg(2)))
    .flatten({ background: 'white' })
    .png()
    .toBuffer()
  const icon = await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><circle cx="100" cy="100" r="78" fill="#ec8c4e"/><circle cx="78" cy="100" r="7" fill="#544337"/><circle cx="122" cy="100" r="7" fill="#544337"/></svg>',
    ),
  )
    .png()
    .toBuffer()
  const calls = []
  let coverFailed = false
  const gateway = await listen(t, async (incoming, response) => {
    const body = await readBody(incoming)
    const kind = body.includes('album detail banner')
      ? 'banner'
      : body.includes('appreciation guide illustration')
        ? 'thanks-guide'
        : body.includes('appreciation thank-you illustration')
          ? 'thanks'
          : body.includes('centered front-facing half-body portrait')
            ? 'cover'
            : body.includes('front-facing character head')
              ? 'icon'
              : 'grid'
    calls.push({ kind, path: incoming.url, body })
    if (kind === 'cover' && !coverFailed) {
      coverFailed = true
      return json(response, { error: { message: '模拟封面生成失败' } }, 503)
    }
    const png = { grid, banner, cover, icon, 'thanks-guide': banner, thanks: banner }[kind]
    json(response, { data: [{ b64_json: png.toString('base64') }] })
  })
  await request('/settings', 'PUT', {
    image: {
      baseUrl: gateway,
      batchMode: 'grid',
      supportsEdits: true,
      transparentBackground: true,
    },
  })
  const parameters = { kind: 'stickers' }
  const estimate = (body) => request(route + '/estimate', 'POST', body)
  assert.equal((await estimate(parameters)).outputs, 8)
  await request(route + '/wechat-mode', 'PUT', { enabled: true })
  const planned = await estimate(parameters)
  assert.equal(planned.outputs, 11)
  assert.equal(planned.calls, 4)
  assert.equal(planned.materialCalls, 3)
  assert.deepEqual(
    planned.targets.filter(({ kind }) => kind === 'materials').map(({ id }) => id),
    ['banner', 'cover', 'icon'],
  )
  assert.equal((await estimate({ ...parameters, ids: ['01'] })).outputs, 1)
  assert.equal((await estimate({ ...parameters, wechatMaterialIds: [] })).outputs, 8)
  const run = await request(
    route + '/jobs',
    'POST',
    { ...parameters, estimateId: planned.estimateId },
    202,
  )
  const partial = await waitJob(project.id, run.job.id)
  assert.equal(partial.job.status, 'partial', JSON.stringify(partial.job.items))
  assert.equal(partial.job.succeeded, 10)
  assert.deepEqual(
    partial.job.items.filter(({ status }) => status === 'failed').map(({ id }) => id),
    ['cover'],
  )
  assert.deepEqual(Object.keys(partial.project.materials), ['banner', 'icon'])
  assert.deepEqual(
    calls.map(({ kind }) => kind),
    ['grid', 'banner', 'cover', 'icon'],
  )
  assert.ok(calls.every(({ path }) => path === '/images/edits'))
  assert.match(calls[1].body, /西瓜喵寒假/)
  assert.match(calls[1].body, /Do not render any text/)
  assert.doesNotMatch(calls[1].body, /name="background"/)
  assert.match(calls[2].body, /half-body portrait/)
  assert.match(calls[3].body, /front-facing character head/)
  for (const { body } of calls.slice(2, 4)) {
    assert.match(body, /Album theme to show visually: 西瓜喵寒假/u)
    assert.match(body, /Album sticker labels for theme and expression/u)
    assert.match(body, /the palette and drawing texture/u)
    assert.match(body, /filename="reference-2.png"/u)
    assert.match(body, /one feature worn by the character/u)
  }

  const retryEstimate = await estimate(parameters)
  assert.deepEqual(
    retryEstimate.targets.map(({ id }) => id),
    ['cover'],
  )
  const retry = await confirmedJob(request, project.id, {
    kind: 'materials',
    materialMode: 'wechat',
    ids: ['cover'],
  })
  const completed = await waitJob(project.id, retry.job.id)
  assert.equal(completed.job.status, 'completed', JSON.stringify(completed.job.items))
  assert.equal(completed.project.materials.banner.id, partial.project.materials.banner.id)
  assert.equal(completed.project.materials.icon.id, partial.project.materials.icon.id)
  assert.equal(completed.project.stickers['01'].png.id, partial.project.stickers['01'].png.id)
  assert.deepEqual(
    calls.map(({ kind }) => kind),
    ['grid', 'banner', 'cover', 'icon', 'cover'],
  )
  assert.equal((await estimate(parameters)).outputs, 0)

  const checking = await request(route + '/export-check?profile=wechat-static')
  assert.equal(checking.ready, true, JSON.stringify(checking.issues))
  const response = await fetch(base + '/api' + route + '/export?profile=wechat-static')
  assert.equal(response.status, 200)
  const zip = await JSZip.loadAsync(await response.arrayBuffer())
  for (const { id, filename, width, height, wechat } of WECHAT_MATERIALS) {
    const asset = completed.project.materials[id]
    assert.equal(asset.wechat, true)
    assert.equal(asset.inspection.transparent, wechat.transparent)
    assert.ok(asset.inspection.bytes <= wechat.limit * 1024)
    const data = await zip.file(filename).async('nodebuffer')
    const metadata = await sharp(data).metadata()
    assert.deepEqual([metadata.format, metadata.width, metadata.height], ['png', width, height])
  }
  assert.equal(zip.file('thanks.png'), null)
  assert.equal(zip.file('thanks-guide.png'), null)

  const duplicate = await request(route + '/copy', 'POST', { name: '第二套西瓜喵' }, 201)
  assert.equal(duplicate.wechatMode, true)
  const duplicateJob = await confirmedJob(request, duplicate.id, {
    kind: 'materials',
    materialMode: 'wechat',
    ids: ['cover'],
  })
  const duplicateResult = await waitJob(duplicate.id, duplicateJob.job.id)
  assert.equal(duplicateResult.job.status, 'failed')
  assert.match(duplicateResult.job.items[0].error, /与「西瓜喵寒假」高度重复/)

  const options = { kind: 'materials', materialMode: 'wechat' }
  assert.deepEqual(completed.project.wechatAppreciationIds, [])
  await request(route + '/wechat-mode', 'PUT', {
    enabled: true,
    appreciationIds: ['thanks-guide', 'thanks'],
  })
  const estimateThanks = await estimate(options)
  assert.equal(estimateThanks.calls, 2)
  assert.deepEqual(
    estimateThanks.targets.map(({ id }) => id),
    ['thanks-guide', 'thanks'],
  )
  const beforeThanks = await request(route + '/export-check?profile=wechat-static')
  assert.equal(beforeThanks.ready, true)
  assert.ok(beforeThanks.issues.some(({ path, blocking }) => path === 'thanks.png' && !blocking))
  const thanks = await request(
    route + '/jobs',
    'POST',
    { ...options, estimateId: estimateThanks.estimateId },
    202,
  )
  const finished = await waitJob(project.id, thanks.job.id)
  assert.equal(finished.job.status, 'completed', JSON.stringify(finished.job.items))
  assert.equal(finished.project.materials.banner.id, completed.project.materials.banner.id)
  assert.equal(finished.project.materials.cover.id, completed.project.materials.cover.id)
  const recent = calls.slice(-2)
  assert.deepEqual(
    recent.map(({ kind }) => kind),
    ['thanks-guide', 'thanks'],
  )
  for (const { body, path } of recent) {
    assert.equal(path, '/images/edits')
    assert.match(body, /Album sticker actions and visual cues/u)
    assert.doesNotMatch(body, /name="background"/u)
    assert.match(body, /filename="reference-2.png"/u)
  }
  const exportThanks = await fetch(base + '/api' + route + '/export?profile=wechat-static')
  assert.equal(exportThanks.status, 200)
  const withThanks = await JSZip.loadAsync(await exportThanks.arrayBuffer())
  for (const [id, height] of [
    ['thanks-guide', 560],
    ['thanks', 750],
  ]) {
    const saved = finished.project.materials[id]
    assert.equal(saved.wechat, true)
    assert.equal(saved.inspection.transparent, false)
    const file = await withThanks.file(id + '.png').async('nodebuffer')
    const { format, width, height: actualHeight } = await sharp(file).metadata()
    assert.deepEqual([format, width, actualHeight], ['png', 750, height])
  }
  const deselected = await request(route + '/wechat-mode', 'PUT', {
    enabled: true,
    appreciationIds: ['thanks'],
  })
  assert.equal(
    deselected.materials['thanks-guide'].id,
    finished.project.materials['thanks-guide'].id,
  )
  const checkDeselected = await request(route + '/export-check?profile=wechat-static')
  assert.ok(checkDeselected.files.some(({ path }) => path === 'thanks.png'))
  assert.ok(!checkDeselected.files.some(({ path }) => path === 'thanks-guide.png'))

  // Simulate a pre-upgrade album: its weak signature marked the summer banner current
  // even after the theme changed. Only the saved prompt identifies the original theme.
  const stored = store.getProject(project.id)
  const oldPlan = structuredClone(stored.plan)
  const originalBanner = stored.materials.banner.id
  const legacyHash = createHash('sha256')
    .update(JSON.stringify([oldPlan.character, oldPlan.style, oldPlan.textMode]))
    .digest('hex')
    .slice(0, 20)
  for (const asset of [stored.materials.banner, ...stored.materialVersions.banner])
    asset.signature = legacyHash
  stored.plan = { ...oldPlan, introduction: '雪夜滑冰' }
  await store.saveProject(stored)
  const cold = await new Store(store.directory, { env: {} }).initialize()
  const reopened = cold.getProject(project.id)
  assert.equal(reopened.materials.banner.stale, true)
  assert.ok(targetsFor(reopened, options).some(({ id }) => id === 'banner'))
  const staleCheck = await validateExport(cold, reopened, { profile: 'wechat-static' })
  assert.ok(staleCheck.issues.some((issue) => issue.path === 'banner.png' && issue.blocking))
  await assert.rejects(createExport(cold, reopened, { profile: 'wechat-static' }), { status: 400 })
  await cold.applyPlan(reopened, oldPlan)
  assert.equal(reopened.materials.banner.id, originalBanner)
  assert.equal(reopened.materials.banner.stale, false)
  const keywordsOnly = structuredClone(oldPlan)
  keywordsOnly.stickers[0].wechatKeyword = '好天气'
  await cold.applyPlan(reopened, keywordsOnly)
  assert.ok(!targetsFor(reopened, options).some(({ id }) => id === 'banner'))
  const restoredZip = await JSZip.loadAsync(
    (await createExport(cold, reopened, { profile: 'wechat-static' })).buffer,
  )
  assert.deepEqual(
    await restoredZip.file('banner.png').async('nodebuffer'),
    await zip.file('banner.png').async('nodebuffer'),
  )
})

test('新建的纯文字微信专辑随整套表情生成必备物料，无须定妆或模型', async (t) => {
  const { request, waitJob } = await fixture(t)
  const project = await request('/projects', 'POST', { count: 8, wechatMode: true }, 201)
  const route = '/projects/' + project.id
  await request(route + '/plan', 'PUT', { ...project.plan, textMode: 'text-only' })
  const { job } = await request(route + '/jobs', 'POST', { kind: 'stickers' }, 202)
  const done = await waitJob(project.id, job.id)
  assert.equal(done.job.status, 'completed', JSON.stringify(done.job.items))
  assert.equal(done.job.estimatedCalls, 0)
  assert.equal(done.job.succeeded, 11)
  assert.equal(done.project.characterLocked, false)
  assert.deepEqual(Object.keys(done.project.materials), ['banner', 'cover', 'icon'])
  assert.equal(done.project.materials.icon.inspection.transparent, true)
  assert.equal(done.project.materials.banner.inspection.transparent, false)

  const selected = await request(
    '/projects',
    'POST',
    {
      count: 8,
      wechatMode: true,
      wechatAppreciationIds: ['thanks-guide'],
    },
    201,
  )
  const selectedRoute = '/projects/' + selected.id
  await request(selectedRoute + '/plan', 'PUT', { ...selected.plan, textMode: 'text-only' })
  const { job: withGuide } = await request(
    selectedRoute + '/jobs',
    'POST',
    { kind: 'stickers' },
    202,
  )
  const result = await waitJob(selected.id, withGuide.id)
  assert.equal(result.job.status, 'completed', JSON.stringify(result.job.items))
  assert.equal(result.job.succeeded, 12)
  assert.deepEqual(Object.keys(result.project.materials), [
    'banner',
    'cover',
    'icon',
    'thanks-guide',
  ])
  const guide = result.project.materials['thanks-guide']
  assert.deepEqual(
    [guide.inspection.width, guide.inspection.height, guide.inspection.transparent],
    [750, 560, false],
  )
  assert.ok(guide.sourcePngId)
})

test('微信物料签名不再绑定专辑名与介绍，角色、画风、文字模式和前六项清单仍会触发重绘', () => {
  const illustrated = ['banner', 'cover', 'icon']
  const ids = [...illustrated, ...WECHAT_APPRECIATION_IDS]
  const plan = defaultPlan(8)
  const sign = (target = plan) => ids.map((id) => materialSignature(target, id, true))
  const legacy = (target = plan) => ids.map((id) => legacyMaterialSignature(target, id, true))
  const baseline = sign()
  const legacyBaseline = legacy()
  // 横幅与封面、图标共用同一份输入集合。
  assert.equal(materialSignature(plan, 'banner', true), materialSignature(plan, 'cover', true))
  assert.equal(materialSignature(plan, 'cover', true), materialSignature(plan, 'icon', true))

  // 改名、改介绍、改含义词都不再使微信物料过期。
  plan.name = '换了个名字'
  plan.introduction = '雪夜滑冰'
  plan.stickers[0].wechatKeyword = '你好'
  assert.deepEqual(sign(), baseline)
  // 旧公式仍然绑定主题，用于识别升级前生成的素材。
  assert.notDeepEqual(legacy(), legacyBaseline)

  const changed = (mutate) => {
    const next = structuredClone(plan)
    mutate(next)
    return next
  }
  const invalidates = (mutate) => {
    const next = changed(mutate)
    return illustrated.some((id, index) => materialSignature(next, id, true) !== baseline[index])
  }
  assert.ok(invalidates((next) => (next.character = '一只戴围巾的橘猫')))
  assert.ok(invalidates((next) => (next.style = '水彩淡彩，柔和笔触')))
  assert.ok(invalidates((next) => (next.textMode = 'text-only')))
  assert.ok(invalidates((next) => (next.stickers[0].label = '收到啦')))
  assert.ok(invalidates((next) => (next.stickers[1].prompt = '围巾随风飘起')))
  assert.ok(!invalidates((next) => (next.stickers[7].prompt = '第七张不在前六项之内')))
  // 赞赏图只跟随角色、画风和文字模式。
  const thanks = WECHAT_APPRECIATION_IDS.map((id) => materialSignature(plan, id, true))
  const relabelled = changed((next) => (next.stickers[0].label = '收到啦'))
  assert.deepEqual(
    WECHAT_APPRECIATION_IDS.map((id) => materialSignature(relabelled, id, true)),
    thanks,
  )
  const restyled = changed((next) => (next.style = '水彩淡彩，柔和笔触'))
  assert.notDeepEqual(
    WECHAT_APPRECIATION_IDS.map((id) => materialSignature(restyled, id, true)),
    thanks,
  )
})

test('改名改介绍后微信物料保持有效；清单或定妆变化后过期物料可确认沿用并通过预检', async (t) => {
  const { store, request } = await fixture(t, { seed: 'wechat' })
  const project = store.listProjects()[0]
  const route = '/projects/' + project.id
  await request(route + '/wechat-mode', 'PUT', {
    enabled: true,
    appreciationIds: ['thanks-guide', 'thanks'],
  })
  const pending = async () =>
    (
      await request(route + '/estimate', 'POST', { kind: 'materials', materialMode: 'wechat' })
    ).targets.map((item) => item.id)
  const check = () => request(route + '/export-check?profile=wechat-static')
  const ready = await check()
  assert.equal(ready.ready, true, JSON.stringify(ready.issues))
  assert.deepEqual(await pending(), [])

  // 改名与改介绍不再作废任何微信物料。
  const renamed = await request(route + '/plan', 'PUT', {
    ...project.plan,
    name: '西瓜喵寒假',
    introduction: '雪夜滑冰',
  })
  assert.deepEqual(await pending(), [])
  assert.equal((await check()).ready, true)
  for (const id of ['banner', 'cover', 'icon', 'thanks-guide', 'thanks'])
    assert.equal(renamed.materials[id].stale, false)

  // 角色变化仍然使全部微信物料过期，预检文案区分缺失与过期。
  await request(route + '/plan', 'PUT', { ...renamed.plan, character: '一只戴围巾的橘猫' })
  assert.deepEqual(await pending(), ['banner', 'cover', 'icon', 'thanks-guide', 'thanks'])
  const stale = await check()
  assert.equal(stale.ready, false)
  for (const id of ['banner', 'cover', 'icon'])
    assert.ok(
      stale.issues.some(
        (issue) => issue.path === id + '.png' && issue.blocking && issue.message.includes('已过期'),
      ),
      JSON.stringify(stale.issues),
    )
  const missing = structuredClone(store.getProject(project.id))
  delete missing.materials.icon
  const missingCheck = await validateExport(store, missing, { profile: 'wechat-static' })
  assert.ok(
    missingCheck.issues.some(
      (issue) => issue.path === 'icon.png' && issue.message.startsWith('请准备聊天页图标'),
    ),
  )
  const unknown = structuredClone(store.getProject(project.id))
  unknown.materials.icon = { ...unknown.materials.icon, stale: false, materialSource: 'unknown' }
  const unknownCheck = await validateExport(store, unknown, { profile: 'wechat-static' })
  assert.ok(
    unknownCheck.issues.some(
      (issue) => issue.path === 'icon.png' && issue.message.startsWith('请核对导入的聊天页图标'),
    ),
  )

  // 过期物料可以在上架物料里确认沿用，确认后重新参与导出预检。
  const before = structuredClone(store.getProject(project.id).materialVersions)
  const confirmed = await request(route + '/materials/cover/confirm', 'POST', {
    assetId: store.getProject(project.id).materials.cover.id,
    revision: store.getProject(project.id).revision,
  })
  assert.equal(confirmed.materials.cover.stale, false)
  assert.equal(
    confirmed.materials.cover.signature,
    materialSignature(confirmed.plan, 'cover', true),
  )
  assert.deepEqual(confirmed.materialVersions.cover.length, before.cover.length)
  assert.deepEqual(
    confirmed.materialVersions.cover.find(({ id }) => id === confirmed.materials.cover.id),
    confirmed.materials.cover,
  )
  const kept = await check()
  assert.ok(!kept.issues.some((issue) => issue.path === 'cover.png'))
  assert.ok(kept.issues.some((issue) => issue.path === 'banner.png' && issue.blocking))
  // 定妆不同的旧物料不能被确认沿用。
  const other = structuredClone(store.getProject(project.id))
  other.materials.cover.sourcePortraitId = 'other-portrait'
  assert.equal(confirmImportedMaterial(other, 'cover'), false)
})
