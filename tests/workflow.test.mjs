import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import JSZip from 'jszip'
import { defaultPlan } from '../server/specs.mjs'
import { normalizeSticker, normalizeStoryboard } from '../server/images.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { storyboardSheet } from './sticker-fixtures.mjs'
import {
  confirmedJob,
  connectMockImage,
  fixture,
  json,
  listen,
  putDesigns,
  putPlan,
  quotedQuickGifPreview,
  readBody,
} from './helpers.mjs'
import { characterPlan } from './sticker-fixtures.mjs'

const dataUrl = (png) => 'data:image/png;base64,' + png.toString('base64')
const projectPath = ({ id }) => '/projects/' + id

async function completeJob(request, waitJob, project, parameters) {
  const { job } = await confirmedJob(request, project.id, parameters)
  return waitJob(project.id, job.id)
}

test('批量动作保留已完成的草稿，重试只调用仍缺少的表情', async (t) => {
  const { request } = await fixture(t)
  const project = await request('/projects', 'POST', { count: 16 }, 201)
  const route = projectPath(project) + '/animation-designs'
  const ids = project.plan.stickers.map(({ id }) => id)
  const calls = []
  const gateway = await listen(t, async (incoming, response) => {
    const body = JSON.parse(await readBody(incoming))
    const { stickers } = JSON.parse(body.messages.at(-1).content)
    const batch = stickers.map(({ id }) => id)
    calls.push(batch)
    const content = Object.fromEntries(
      batch
        .filter((id) => calls.length !== 2 || id !== '09')
        .map((id) => [
          id,
          {
            start: '缩爪站稳',
            action: '抬爪敬礼',
            peak: '爪尖旁亮起勾',
            loop: '手放下，勾变淡',
          },
        ]),
    )
    json(response, { choices: [{ message: { content: JSON.stringify(content) } }] })
  })
  await request('/settings', 'PUT', { chat: { baseUrl: gateway } })
  const partial = await request(route, 'POST', { ids })
  assert.equal(Object.keys(partial).length, 15)
  const reopened = await request(projectPath(project))
  assert.deepEqual(reopened.animationDrafts, partial)
  assert.equal(reopened.plan.stickers[0].animation, undefined)
  const retried = await request(route, 'POST', { ids })
  assert.equal(Object.keys(retried).length, 16)
  assert.deepEqual(calls, [ids.slice(0, 8), ids.slice(8), ['09']])
  const committed = await putDesigns(request, projectPath(project), retried)
  assert.deepEqual(committed.animationDrafts, {})
  assert.ok(committed.plan.stickers.every(({ animation }) => animation))
})

test('历史静态图找回配套 GIF，拒绝重复画面，预检列出实际省略项', async (t) => {
  const { base, request, waitJob, store } = await fixture(t, { seed: true })
  const [sample] = await request('/projects')
  const where = projectPath(sample)
  const original = await request(where)
  const initialGif = original.stickers['03'].gif
  const savedBytes = await store.readAsset(sample.id, initialGif)
  const red = await sharp(
    Buffer.from(
      '<svg width="240" height="240"><circle cx="120" cy="120" r="63" fill="#e76039"/><circle cx="94" cy="98" r="12" fill="#ffc57d"/></svg>',
    ),
  )
    .png()
    .toBuffer()
  const green = await sharp(
    Buffer.from(
      '<svg width="240" height="240"><path d="M40 190l80-140 80 140Z" fill="#4f9373"/><circle cx="120" cy="140" r="12" fill="#e6bf6c"/></svg>',
    ),
  )
    .png()
    .toBuffer()
  const upload = (id, png) =>
    request(where + '/stickers/' + id + '/repair', 'POST', {
      type: 'upload',
      dataUrl: dataUrl(png),
    })
  const restore = (id, version, expected = 200) =>
    request(where + '/stickers/' + id + '/versions/' + version, 'POST', undefined, expected)
  const archive = async () =>
    JSZip.loadAsync(await (await fetch(base + '/api' + where + '/export')).arrayBuffer())

  await upload('03', red)
  const check = await request(where + '/export-check')
  assert.ok(check.omittedGifs.some(({ path }) => path === 'main/03-好耶.gif'))
  const omitted = await archive()
  assert.equal(omitted.file('main/03-好耶.gif'), null)
  assert.equal(JSON.parse(await omitted.file('manifest.json').async('string')).partial, true)

  await completeJob(request, waitJob, sample, { kind: 'gif', ids: ['03'] })
  const restored = await restore('03', original.stickers['03'].png.id)
  assert.equal(restored.stickers['03'].gif.id, initialGif.id)
  assert.equal(restored.stickers['03'].gifStale, false)
  assert.deepEqual(await (await archive()).file('main/03-好耶.gif').async('nodebuffer'), savedBytes)

  const firstRed = await upload('01', red)
  const alternative = await upload('01', green)
  await upload('02', red)
  const conflict = await restore('01', firstRed.stickers['01'].png.id, 422)
  assert.match(conflict.error, /高度重复/)
  assert.equal((await request(where)).stickers['01'].png.id, alternative.stickers['01'].png.id)
})

test('纯文字预览保留长文案末尾，并支持无定妆的微信动态物料导出', async (t) => {
  const { base, request, waitJob, store } = await fixture(t)
  const project = await request('/projects', 'POST', { name: '文字日常', count: 8 }, 201)
  const where = projectPath(project)
  const plan = { ...project.plan, textMode: 'text-only', character: '' }
  plan.stickers[0].caption = 'MEET ME AT PLATFORM 1234'
  plan.stickers[1].caption = 'MEET ME AT PLATFORM 5678'
  await putPlan(request, where, plan)
  const preview = await request('/text-sticker-preview', 'POST', {
    caption: plan.stickers[0].caption,
  })
  await request(where + '/jobs', 'POST', { kind: 'materials' }, 400)
  const finished = await completeJob(request, waitJob, project, { kind: 'stickers' })
  const first = await store.readAsset(project.id, finished.project.stickers['01'].png)
  const second = await store.readAsset(project.id, finished.project.stickers['02'].png)
  assert.deepEqual(first, Buffer.from(preview.preview.split(',')[1], 'base64'))
  assert.notDeepEqual(first, second)
  await completeJob(request, waitJob, project, { kind: 'gif', frames: 4 })
  const material = await completeJob(request, waitJob, project, {
    kind: 'materials',
    materialMode: 'wechat',
  })
  assert.equal(material.project.characterLocked, false)
  assert.equal(material.job.succeeded, 3)
  assert.equal(material.job.estimatedCalls, 0)
  const check = await request(where + '/export-check?profile=wechat-animated')
  assert.equal(check.ready, true, JSON.stringify(check.issues))
  const exported = await fetch(base + '/api' + where + '/export?profile=wechat-animated')
  const zip = await JSZip.loadAsync(await exported.arrayBuffer())
  for (const name of ['main/01.gif', 'main/08.gif', 'banner.png', 'cover.png', 'icon.png'])
    assert.ok(zip.file(name), name)
})

test('每张动作分镜可单独设计、保存、生成和更新', async (t) => {
  const { request, waitJob, store } = await fixture(t, { seed: true })
  const [sample] = await request('/projects')
  const route = projectPath(sample)
  const append = await Promise.all(
    [0, 3, 9, 13].map((index) =>
      sharp(Buffer.from(dogSvg(index)))
        .resize(150)
        .png()
        .toBuffer(),
    ),
  )
  const sheet = await sharp({
    create: { width: 400, height: 400, channels: 4, background: 'white' },
  })
    .composite(
      append.map((input, i) => ({
        input,
        left: (i % 2) * 200 + 25,
        top: Math.floor(i / 2) * 200 + 25,
      })),
    )
    .png()
    .toBuffer()
  const designs = {
    '01': { start: '缩爪站稳', action: '抬爪敬礼', peak: '爪尖旁亮起勾', loop: '手放下，勾变淡' },
    '02': {
      start: '双眼看鱼缸',
      action: '鱼游到水草旁',
      peak: '鱼从水草里钻出来',
      loop: '鱼游回原处',
    },
  }
  let imageCalls = 0
  const gateway = await listen(t, async (incoming, response) => {
    const body = await readBody(incoming)
    if (incoming.url.endsWith('/completions')) {
      const input = JSON.parse(JSON.parse(body).messages.at(-1).content)
      assert.deepEqual(
        input.stickers.map(({ id }) => id),
        ['01', '02'],
      )
      json(response, { choices: [{ message: { content: JSON.stringify(designs) } }] })
    } else {
      imageCalls++
      assert.ok(body.includes('Keyframe 1 (row 1, column 1):'))
      assert.ok(body.includes(imageCalls === 1 ? designs['01'].peak : designs['02'].peak))
      json(response, { data: [{ b64_json: sheet.toString('base64') }] })
    }
  })
  await request('/settings', 'PUT', {
    chat: { baseUrl: gateway },
    image: { baseUrl: gateway },
  })
  await request(
    route + '/jobs',
    'POST',
    { kind: 'gif', gifMode: 'storyboard', ids: ['01', '02'] },
    400,
  )
  let project = await request(route)
  const originalPng = project.stickers['01'].png.id
  const drafts = await request(route + '/animation-designs', 'POST', { ids: ['01', '02'] })
  assert.deepEqual(drafts, designs)
  assert.equal((await request(route)).plan.stickers[0].animation, undefined)
  project = await putDesigns(request, route, drafts)
  assert.deepEqual(project.plan.stickers[0].animation, designs['01'])
  assert.deepEqual(project.plan.stickers[1].animation, designs['02'])
  const rendered = await completeJob(request, waitJob, project, {
    kind: 'gif',
    gifMode: 'storyboard',
    ids: ['01', '02'],
    frames: 4,
    delay: 150,
  })
  assert.equal(rendered.job.status, 'completed', JSON.stringify(rendered.job.items))
  assert.equal(imageCalls, 2)
  const animated = rendered.project.stickers['01'].gif
  assert.ok(animated.storyboard)
  assert.deepEqual(
    (await sharp(await store.readAsset(project.id, animated), { animated: true }).metadata()).delay,
    [260, 150, 200, 150],
  )
  project = await putDesigns(request, route, {
    '01': { ...designs['01'], peak: '爪尖出现一颗星' },
  })
  assert.equal(project.stickers['01'].png.id, originalPng)
  assert.equal(project.stickers['01'].gifStale, true)
  assert.equal(project.stickers['02'].gifStale, false)
  assert.equal(project.stickers['01'].stale, false)
  const restored = await putDesigns(request, route, { '01': designs['01'] })
  assert.equal(restored.stickers['01'].gif.id, animated.id)
  assert.equal(restored.stickers['01'].gifStale, false)
})

test('只配生图可从一句动作生成默认 8 帧，16 帧保持同样的循环总时长', async (t) => {
  const { request, waitJob, store } = await fixture(t, { seed: true })
  const seen = []
  const sheets = { 8: await storyboardSheet(8), 16: await storyboardSheet(16) }
  const setupPose = await sharp(Buffer.from(dogSvg(0)))
    .png()
    .toBuffer()
  const gateway = await listen(t, async (incoming, response) => {
    const body = await readBody(incoming)
    const count = body.includes('exactly 16 panels') ? 16 : 8
    seen.push({ url: incoming.url, count, body })
    const image = incoming.url.endsWith('/generations') ? setupPose : sheets[count]
    json(response, { data: [{ b64_json: image.toString('base64') }] })
  })
  const settings = await request('/settings', 'PUT', {
    chat: { baseUrl: '', model: '' },
    image: { baseUrl: gateway },
  })
  assert.equal(settings.canPlan, false)
  const [sample] = await request('/projects')
  const route = projectPath(sample)
  const parameters = {
    kind: 'gif',
    gifMode: 'storyboard',
    ids: ['01'],
    action: '抬起左爪挥手再放下',
  }
  await request(route + '/jobs', 'POST', { ...parameters, frames: 17 }, 400)
  await request(route + '/jobs', 'POST', { ...parameters, autoPlan: true }, 400)
  const { project, job } = await completeJob(request, waitJob, sample, parameters)
  assert.equal(job.status, 'completed', JSON.stringify(job.items))
  const gif = project.stickers['01'].gif
  assert.ok(project.plan.stickers[0].animation.action.includes(parameters.action))
  const first = await sharp(await store.readAsset(project.id, gif), { animated: true }).metadata()
  assert.equal(first.pages, 8)
  const quick = await request(
    '/quick-gif',
    'POST',
    {
      gifMode: 'storyboard',
      frames: 16,
      prompt: parameters.action,
      dataUrl: dataUrl(await store.readAsset(project.id, project.stickers['01'].png)),
    },
    200,
    { Accept: 'application/json' },
  )
  assert.ok(quick.animation.action.includes(parameters.action))
  const last = await sharp(Buffer.from(quick.preview.split(',')[1], 'base64'), {
    animated: true,
  }).metadata()
  assert.equal(last.pages, 16)
  assert.deepEqual(
    [first, last].map(({ delay }) => delay.reduce((total, frame) => total + frame, 0)),
    [1000, 1000],
  )
  const fromText = await request(
    '/quick-gif',
    'POST',
    { gifMode: 'storyboard', prompt: parameters.action },
    200,
    { Accept: 'application/json' },
  )
  assert.ok(fromText.preview.startsWith('data:image/gif;base64,'))
  assert.deepEqual(
    seen.map(({ url, count }) => [url, count]),
    [
      ['/images/edits', 8],
      ['/images/edits', 16],
      ['/images/generations', 8],
      ['/images/edits', 8],
    ],
  )
  assert.match(seen[1].body, /Draw the intermediate pose/)
  assert.match(
    JSON.parse(seen[2].body).prompt,
    /setup pose just before the requested action begins/,
  )
  assert.ok(seen[3].body.includes(parameters.action))
})

test('四格分镜拒绝整图平移，并将动作帧的文案锁在原位', async () => {
  const piece = await sharp(Buffer.from(dogSvg(0)))
    .resize(140)
    .png()
    .toBuffer()
  const stage = await sharp(Buffer.from(dogSvg(8)))
    .resize(140)
    .png()
    .toBuffer()
  function sheet(frames) {
    return sharp({ create: { width: 400, height: 400, channels: 4, background: 'white' } })
      .composite(
        frames.map((input, i) => ({
          input,
          left: 20 + i * 3 + (i % 2) * 200,
          top: 25 + Math.floor(i / 2) * 200,
        })),
      )
      .png()
      .toBuffer()
  }
  await assert.rejects(
    normalizeStoryboard(await sheet([piece, piece, piece, piece]), '收到', 'caption'),
    /高度重复/,
  )
  const { frames } = await normalizeStoryboard(
    await sheet([piece, stage, piece, stage]),
    '收到',
    'caption',
  )
  assert.equal(frames.length, 4)
  const captionStrip = (png) =>
    sharp(png).extract({ left: 0, top: 201, width: 240, height: 39 }).raw().toBuffer()
  assert.deepEqual(await captionStrip(frames[0]), await captionStrip(frames[1]))
  assert.notDeepEqual(frames[0], frames[1])
})

test('八帧分镜拒绝七帧停格和跨循环的长停顿，接受细小的连续动作', async () => {
  const poses = await Promise.all(
    [0, 4, 8, 13].map((n) =>
      sharp(Buffer.from(dogSvg(n)))
        .resize(100)
        .png()
        .toBuffer(),
    ),
  )
  const sheet = (sequence) =>
    sharp({ create: { width: 480, height: 240, channels: 4, background: 'white' } })
      .composite(
        sequence.map((pose, i) => ({
          input: poses[pose],
          left: 10 + (i % 4) * 120,
          top: 10 + Math.floor(i / 4) * 120,
        })),
      )
      .png()
      .toBuffer()
  const normalize = (image) => normalizeStoryboard(image, '', 'none', { columns: 4, count: 8 })
  await assert.rejects(normalize(await sheet([0, 0, 0, 0, 0, 0, 0, 1])), /2 种姿势，最长连续 7 格/)
  await assert.rejects(normalize(await sheet([0, 0, 0, 1, 2, 3, 0, 0])), /最长连续 5 格/)
  assert.equal((await normalize(await storyboardSheet(8))).frames.length, 8)
})

test('试跑实际校验方案与参考图，不会把已保存的 Key 发送给新网关', async (t) => {
  const { request, store } = await fixture(t)
  const image = await sharp(Buffer.from(dogSvg(7)))
    .png()
    .toBuffer()
  const requests = []
  const gateway = await listen(t, async (incoming, response) => {
    requests.push({
      path: incoming.url,
      auth: incoming.headers.authorization,
      type: incoming.headers['content-type'],
    })
    await readBody(incoming)
    if (incoming.url.endsWith('/completions')) {
      json(response, {
        choices: [
          { message: { content: JSON.stringify({ reply: '方案就绪', plan: defaultPlan(8) }) } },
        ],
      })
    } else json(response, { data: [{ b64_json: image.toString('base64') }] })
  })
  await request('/settings', 'PUT', {
    chat: { apiKey: 'old-chat-key' },
    image: { apiKey: 'old-image-key' },
  })
  const chat = await request('/settings/smoke/chat', 'POST', { chat: { baseUrl: gateway + '/v1' } })
  const edited = await request('/settings/smoke/image', 'POST', {
    image: { baseUrl: gateway + '/v1' },
  })
  assert.equal(chat.plan.stickers.length, 8)
  assert.equal(edited.withReference, true)
  assert.equal(edited.inspection.width, 240)
  assert.match(edited.preview, /^data:image\/png;base64,/)
  assert.equal(requests[1].path, '/v1/images/edits')
  assert.match(requests[1].type, /multipart\/form-data/)
  assert.ok(requests.every(({ auth }) => auth === undefined))
  assert.equal(store.settings.image.apiKey, 'old-image-key')
})

test('定妆候选不替换当前素材，采用并切回时找回对应的 PNG、GIF 和物料', async (t) => {
  const { request, waitJob } = await fixture(t, { seed: true })
  await connectMockImage(t, request)
  const [summary] = await request('/projects')
  const upload = await sharp(Buffer.from(dogSvg(9)))
    .png()
    .toBuffer()
  let project = await request(projectPath(summary) + '/stickers/04/repair', 'POST', {
    type: 'upload',
    dataUrl: dataUrl(upload),
  })
  const original = project
  assert.ok(original.stickers['04'].repairSource)
  const candidate = await completeJob(request, waitJob, project, { kind: 'portrait' })
  assert.equal(candidate.project.selectedPortraitId, original.selectedPortraitId)
  assert.equal(candidate.project.characterLocked, true)
  assert.ok(candidate.project.candidatePortraitId)
  assert.equal(candidate.project.stickers['03'].stale, false)
  assert.equal(candidate.project.materials.cover.stale, false)
  project = await request(projectPath(project) + '/lock', 'POST', {})
  assert.equal(project.selectedPortraitId, candidate.project.candidatePortraitId)
  assert.equal(project.stickers['03'].stale, true)
  assert.equal(project.stickers['04'].repairSource, undefined)
  assert.equal(project.materials.cover.stale, true)
  const withSticker = await completeJob(request, waitJob, project, {
    kind: 'stickers',
    ids: ['03'],
  })
  const withMaterial = await completeJob(request, waitJob, withSticker.project, {
    kind: 'materials',
    ids: ['cover'],
  })
  project = await request(projectPath(project) + '/lock', 'POST', {
    portraitId: original.selectedPortraitId,
  })
  assert.equal(project.stickers['03'].png.id, original.stickers['03'].png.id)
  assert.equal(project.stickers['03'].gif.id, original.stickers['03'].gif.id)
  assert.equal(project.stickers['03'].gifStale, false)
  assert.deepEqual(project.stickers['04'].repairSource, original.stickers['04'].repairSource)
  assert.equal(project.materials.cover.id, original.materials.cover.id)
  project = await request(projectPath(project) + '/lock', 'POST', {
    portraitId: candidate.project.candidatePortraitId,
  })
  assert.equal(project.stickers['03'].png.id, withSticker.project.stickers['03'].png.id)
  assert.equal(project.materials.cover.id, withMaterial.project.materials.cover.id)
})

test('质检识别空白原图、宫格切边和重复，修图可以重新提交', async (t) => {
  const { request, waitJob } = await fixture(t)
  const first = await sharp(Buffer.from(dogSvg(2)))
    .resize(200)
    .png()
    .toBuffer()
  const two = await sharp(Buffer.from(dogSvg(8)))
    .resize(180)
    .png()
    .toBuffer()
  const four = await sharp(Buffer.from(dogSvg(11)))
    .resize(220)
    .png()
    .toBuffer()
  // Real artwork in cell 1, a duplicate in cell 2, a blank cell 3, and a crop that crosses cell 4's left edge.
  const sheet = await sharp({
    create: { width: 800, height: 400, channels: 4, background: 'white' },
  })
    .composite([
      { input: first, left: 0, top: 0 },
      { input: first, left: 200, top: 0 },
      { input: four, left: 534, top: 10 },
      { input: two, left: 10, top: 210 },
    ])
    .png()
    .toBuffer()
  const gateway = await listen(t, (_request, response) =>
    json(response, { data: [{ b64_json: sheet.toString('base64') }] }),
  )
  let project = await request('/projects', 'POST', { count: 8 }, 201)
  const where = projectPath(project)
  project = await putPlan(request, where, characterPlan())
  await connectMockImage(t, request)
  await completeJob(request, waitJob, project, { kind: 'portrait' })
  project = await request(where + '/lock', 'POST', {})
  await request('/settings', 'PUT', {
    image: { baseUrl: gateway, batchMode: 'grid' },
  })
  const { job, project: processed } = await completeJob(request, waitJob, project, {
    kind: 'stickers',
  })
  assert.equal(job.status, 'partial')
  assert.ok(processed.stickers['01'].png)
  assert.match(processed.stickers['02'].qualityIssue, /重复/)
  assert.match(processed.stickers['04'].qualityIssue, /裁断/)
  assert.match(processed.stickers['06'].qualityIssue, /空白/)
  const source = processed.stickers['06'].repairSource
  assert.ok(source.asset.width)
  const trimmed = await request(where + '/stickers/06/repair', 'POST', {
    type: 'crop',
    sourceId: source.asset.id,
    crop: { left: 0.65, top: 0, width: 0.35, height: 0.5 },
  })
  assert.ok(trimmed.stickers['06'].png)
  assert.equal(trimmed.stickers['06'].png.model, '手动裁切')
  const replacement = await sharp(Buffer.from(dogSvg(13)))
    .png()
    .toBuffer()
  const uploaded = await request(where + '/stickers/02/repair', 'POST', {
    type: 'upload',
    dataUrl: dataUrl(replacement),
  })
  assert.ok(uploaded.stickers['02'].png)
  assert.equal(uploaded.stickers['02'].qualityIssue, undefined)
  assert.equal(uploaded.stickers['02'].png.model, '本地上传')
})

test('单张 GIF 可直接使用图片，纯文字贴纸能跳过角色定妆', async (t) => {
  const { base, request, waitJob } = await fixture(t)
  const png = await normalizeSticker(Buffer.from(dogSvg()), '', 'none')
  const result = await fetch(base + '/api/quick-gif', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataUrl: dataUrl(png), frames: 4, delay: 100, motion: 'shake' }),
  })
  assert.equal(result.status, 200)
  assert.match(result.headers.get('content-type'), /^image\/gif/)
  const gif = Buffer.from(await result.arrayBuffer())
  const metadata = await sharp(gif, { animated: true }).metadata()
  assert.equal(metadata.pages, 4)
  assert.equal(metadata.loop, 0)
  assert.notDeepEqual(
    await sharp(gif, { page: 0 }).raw().toBuffer(),
    await sharp(gif, { page: 1 }).raw().toBuffer(),
  )
  assert.deepEqual(await request('/projects'), [])
  await request('/quick-gif/jobs', 'POST', { prompt: '画一只柴犬' }, 400)
  const project = await request('/projects', 'POST', { count: 8, textMode: 'text-only' }, 201)
  assert.equal(project.plan.textMode, 'text-only')
  await completeJob(request, waitJob, project, { kind: 'stickers', ids: ['01'] })
  const done = await completeJob(request, waitJob, project, { kind: 'gif', ids: ['01'], frames: 4 })
  assert.equal(done.project.characterLocked, false)
  assert.equal(done.job.status, 'completed')
  assert.equal(done.job.calls, 0)
  assert.ok(done.project.stickers['01'].gif)
})

test('微信预检提示缺失的 GIF，压缩超限文件并保留通用素材原图', async (t) => {
  const { request, base, store } = await fixture(t, { seed: 'wechat' })
  const [sample] = await request('/projects')
  const where = projectPath(sample)
  const project = store.getProject(sample.id)
  const pixels = Buffer.alloc(750 * 400 * 3)
  let sampleValue = 123456
  for (let offset = 0; offset < pixels.length; offset++) {
    sampleValue = (Math.imul(sampleValue, 1664525) + 1013904223) >>> 0
    pixels[offset] = sampleValue >>> 24
  }
  const oversize = await sharp(pixels, { raw: { width: 750, height: 400, channels: 3 } })
    .png()
    .toBuffer()
  assert.ok(oversize.length > 500 * 1024)
  project.materials.banner = await store.asset(project.id, 'oversize.png', oversize)
  project.materials.banner.wechat = true
  const uncompressed = await request(where + '/export-check?profile=wechat-static')
  assert.ok(uncompressed.issues.some((issue) => issue.path === 'banner.png' && issue.blocking))
  const compressed = await request(where + '/export-check?profile=wechat-static&compress=true')
  assert.equal(compressed.ready, true, JSON.stringify(compressed.issues))
  const banner = compressed.files.find((file) => file.path === 'banner.png')
  assert.equal(banner.originalBytes, oversize.length)
  assert.ok(banner.bytes <= 500 * 1024)
  const animated = await request(where + '/export-check?profile=wechat-animated')
  assert.ok(animated.issues.some((issue) => issue.path === 'main/01.gif' && issue.blocking))
  await request(where + '/export?profile=wechat-animated&partial=true', 'GET', undefined, 400)
  const response = await fetch(
    base + '/api' + where + '/export?profile=wechat-static&compress=true',
  )
  assert.equal(response.status, 200)
  const zip = await JSZip.loadAsync(await response.arrayBuffer())
  assert.ok(zip.file('main/01.png'))
  assert.equal(zip.file('main/03.gif'), null)
  assert.equal((await zip.file('banner.png').async('nodebuffer')).length, banner.bytes)
  assert.equal(
    (await store.readAsset(project.id, project.materials.banner)).length,
    oversize.length,
  )
})
