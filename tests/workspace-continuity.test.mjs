import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import JSZip from 'jszip'
import sharp from 'sharp'
import { createApp } from '../server/index.mjs'
import { editStickerGif, encodeGif } from '../server/images.mjs'
import { jobSchema } from '../server/schemas.mjs'
import { projectAssets } from '../server/store.mjs'
import { fixture, listen } from './helpers.mjs'

test('未完成的需求清单随作品保存，重启后保留并校验清单与草稿版本', async (test) => {
  const { request, store } = await fixture(test)
  const project = await request('/projects', 'POST', { name: '我的清单', count: 8 }, 201)
  const route = '/projects/' + project.id
  const draft = {
    id: randomUUID(),
    plan: structuredClone(project.plan),
    revision: project.planRevision,
  }
  draft.plan.name = ''
  draft.plan.stickers[0].label = ''
  const edit = await request(route + '/plan-draft', 'PUT', { draft }, 200, { 'If-Match': '"none"' })
  assert.equal(edit.planRevision, project.planRevision)
  assert.deepEqual(edit.plan, project.plan)
  assert.deepEqual(edit.planDraft, draft)

  const another = { ...draft, id: randomUUID() }
  await request(route + '/plan-draft', 'PUT', { draft: another }, 409, { 'If-Match': '"none"' })
  const updated = await request(route + '/plan', 'PUT', { ...project.plan, name: '新清单' })
  assert.equal(updated.planRevision, project.planRevision + 1)
  assert.deepEqual(updated.planDraft, draft)
  const { store: restarted } = await createApp({ dataDirectory: store.directory, env: {} })
  assert.deepEqual(restarted.getProject(project.id).planDraft, draft)

  await request(route + '/plan', 'PUT', project.plan, 409, {
    'If-Match': `"${project.planRevision}"`,
    'X-Meme-Forge-Plan-Draft': draft.id,
  })
  await request(route + '/plan', 'PUT', draft.plan, 400, {
    'If-Match': `"${updated.planRevision}"`,
    'X-Meme-Forge-Plan-Draft': draft.id,
  })
  const published = await request(route + '/plan', 'PUT', project.plan, 200, {
    'If-Match': `"${updated.planRevision}"`,
    'X-Meme-Forge-Plan-Draft': draft.id,
  })
  assert.equal(published.planDraft, null)
  assert.equal(published.plan.name, project.plan.name)
})

test('重启后只续跑未完成项，并发提交只创建一个续跑任务', async (test) => {
  const { store } = await fixture(test, { seed: true })
  const original = store.listProjects()[0]
  const savedGif = original.stickers['03'].gif.id
  const jobId = randomUUID()
  original.jobs.push({
    id: jobId,
    projectId: original.id,
    planRevision: original.planRevision,
    portraitId: original.selectedPortraitId,
    kind: 'gif',
    parameters: jobSchema.parse({ kind: 'gif', ids: ['03', '04'] }),
    status: 'running',
    items: [
      { id: '03', label: '已完成', status: 'completed' },
      { id: '04', label: '剩余', status: 'running' },
    ],
    succeeded: 1,
    progress: 1,
    total: 2,
    createdAt: new Date().toISOString(),
  })
  await store.saveProject(original)
  const { app } = await createApp({ dataDirectory: store.directory, env: {} })
  const base = await listen(test, app)
  const route = base + '/api/projects/' + original.id
  const restored = await (await fetch(route)).json()
  assert.equal(restored.jobs[0].interrupted, true)
  const resumed = await Promise.all(
    [1, 2].map(async () => {
      const response = await fetch(route + '/jobs/' + jobId + '/resume', { method: 'POST' })
      assert.equal(response.status, 202)
      return (await response.json()).job
    }),
  )
  assert.equal(resumed[0].id, resumed[1].id)
  assert.deepEqual(
    resumed[0].items.map(({ id }) => id),
    ['04'],
  )
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const project = await (await fetch(route)).json()
    const job = project.jobs.find(({ id }) => id === resumed[0].id)
    if (['queued', 'running'].includes(job.status)) {
      await delay(50)
      continue
    }
    assert.equal(job.status, 'completed')
    assert.equal(project.stickers['03'].gif.id, savedGif)
    assert.ok(project.stickers['04'].gif)
    assert.equal(project.jobs.filter(({ resumeOf }) => resumeOf === jobId).length, 1)
    return
  }
  assert.fail('续跑任务超时')
})

test('试跑只生成选中 GIF，逐帧编辑保存新版本并保留原动图', async (test) => {
  const { base, request, waitJob, store } = await fixture(test, { seed: true })
  const { id, stickers } = store.listProjects()[0]
  const ignoredGifId = stickers['08'].gif.id
  const route = '/projects/' + id
  const started = await request(
    route + '/jobs',
    'POST',
    {
      kind: 'gif',
      ids: ['01', '02'],
      trialIds: ['01', '02'],
      frames: 8,
    },
    202,
  )
  const { project, job } = await waitJob(id, started.job.id)
  assert.equal(job.status, 'completed')
  assert.deepEqual(job.parameters.trialIds, ['01', '02'])
  assert.equal(project.stickers['08'].gif.id, ignoredGifId)
  const original = project.stickers['01'].gif
  const replacement = await sharp({
    create: { width: 240, height: 240, channels: 4, background: '#e62238' },
  })
    .png()
    .toBuffer()
  const edit = {
    assetId: original.id,
    delays: [200, 90, 120, 100, 160, 140, 150, 180],
    replacement: { frame: 2, dataUrl: 'data:image/png;base64,' + replacement.toString('base64') },
  }
  const editRoute = route + '/stickers/01/gif-frames'
  const updated = await request(editRoute, 'PUT', edit)
  const state = updated.stickers['01']
  assert.notEqual(state.gif.id, original.id)
  assert.deepEqual(state.gif.inspection.delays, edit.delays)
  assert.equal(state.gif.inspection.loop, 0)
  assert.equal(state.gif.bakedCaption, false)
  assert.ok(state.versions.some(({ id }) => id === original.id))
  const originalResponse = await fetch(base + original.url)
  assert.equal(originalResponse.status, 200)
  assert.deepEqual(
    await sharp(Buffer.from(await originalResponse.arrayBuffer()), { animated: true })
      .metadata()
      .then(({ delay }) => delay),
    original.inspection.delays,
  )
  const frameUrl = base + state.gif.url.split('?')[0] + '/frames?frame=2'
  const response = await fetch(frameUrl)
  assert.equal(response.status, 200)
  const sample = await sharp(Buffer.from(await response.arrayBuffer()))
    .extract({ left: 120, top: 120, width: 1, height: 1 })
    .ensureAlpha()
    .raw()
    .toBuffer()
  assert.equal(sample[3], 255)
  assert.ok(sample[0] > 200 && sample[1] < 60)
  await request(editRoute, 'PUT', edit, 409)
  await request(editRoute, 'PUT', { assetId: state.gif.id, delays: [150, 150] }, 400)
  const restored = await request(route + '/stickers/01/versions/' + original.id, 'POST')
  assert.equal(restored.stickers['01'].gif.id, original.id)
})

test('微信 GIF 压缩预览与压缩预检一致并保留各帧时长', async (test) => {
  const { base, request, store } = await fixture(test, { seed: true })
  const project = store.listProjects()[0]
  const frames = []
  let seed = 1
  for (let frame = 0; frame < 12; frame++) {
    const pixels = Buffer.alloc(240 * 240 * 4)
    for (let offset = 0; offset < pixels.length; offset += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      pixels[offset] = seed >>> 24
      pixels[offset + 1] = seed >>> 16
      pixels[offset + 2] = seed >>> 8
      pixels[offset + 3] = 255
    }
    frames.push(
      await sharp(pixels, { raw: { width: 240, height: 240, channels: 4 } })
        .png({ compressionLevel: 0 })
        .toBuffer(),
    )
  }
  const timing = frames.map((_, index) => 90 + 10 * index)
  const original = await encodeGif(frames, timing)
  assert.ok(original.length > 500 * 1024, '测试动图应超过微信体积限制')
  const state = project.stickers['01']
  state.gif = await store.asset(project.id, 'sticker-01.gif', original)
  const route = '/projects/' + project.id
  const check = await request(
    route + '/export-check?profile=wechat-animated&compress=true&captions=off',
  )
  const file = check.files.find(({ path }) => path === 'main/01.gif')
  assert.equal(file.originalBytes, original.length)
  const response = await fetch(
    base +
      '/api' +
      route +
      '/stickers/01/download?format=gif&captions=off&preview=true&compression=wechat',
  )
  assert.equal(response.status, 200)
  const compressed = Buffer.from(await response.arrayBuffer())
  assert.equal(compressed.length, file.bytes)
  assert.ok(compressed.length <= 500 * 1024)
  const metadata = await sharp(compressed, { animated: true }).metadata()
  assert.deepEqual(metadata.delay, timing)
  assert.equal(metadata.loop, 0)
})

test('工程包保留版本和原稿，导入前验证素材且排除本机配置', async (test) => {
  const { base, request, store } = await fixture(test, { seed: true })
  const source = store.listProjects()[0]
  const portrait = source.portraits[0]
  source.references.push(await store.copyAsset(source.id, source.id, 'reference.png', portrait))
  const gif = source.stickers['03'].gif
  gif.storyboard = await store.copyAsset(source.id, source.id, 'storyboard.png', portrait)
  source.stickers['03'].versions.find(({ id }) => id === gif.id).storyboard = gif.storyboard
  source.animationDrafts['03'] = {
    start: '抬起左手',
    action: '转过身来',
    peak: '挥手招呼',
    loop: '收回左手',
  }
  source.captions = {
    default: { enabled: true, position: 'top', font: 'sans', size: 24, outline: 1 },
  }
  await store.saveProject(source)
  const secret = 'local-settings-key-only'
  await store.saveSettings({
    ...store.settings,
    image: { ...store.settings.image, apiKey: secret },
  })
  const response = await fetch(base + '/api/projects/' + source.id + '/backup')
  assert.equal(response.status, 200)
  const body = Buffer.from(await response.arrayBuffer())
  const archive = await JSZip.loadAsync(body)
  const manifest = await archive.file('meme-forge-project.json').async('string')
  assert.ok(!manifest.includes(secret))
  assert.equal(archive.file('settings.json'), null)
  const upload = (bytes) =>
    fetch(base + '/api/project-backups', {
      method: 'POST',
      body: bytes,
      headers: { 'Content-Type': 'application/zip' },
    })
  const imported = await upload(body)
  assert.equal(imported.status, 201)
  const restored = await imported.json()
  assert.notEqual(restored.id, source.id)
  assert.equal(restored.stickers['03'].gif.id, gif.id)
  assert.deepEqual(restored.captions, source.captions)
  assert.deepEqual(restored.animationDrafts, source.animationDrafts)
  const assets = [...projectAssets(store.getProject(restored.id))]
  assert.deepEqual(
    assets.map(({ filename }) => filename),
    [...projectAssets(source)].map(({ filename }) => filename),
  )
  assert.ok(assets.every(({ url }) => url.startsWith('/api/assets/' + restored.id + '/')))
  const sourceFrame = await store.readAsset(source.id, gif.storyboard)
  const storyboard = await fetch(base + restored.stickers['03'].gif.storyboard.url)
  assert.equal(storyboard.status, 200)
  assert.deepEqual(Buffer.from(await storyboard.arrayBuffer()), sourceFrame)

  const before = await fs.readdir(path.join(store.directory, 'projects'))
  const last = JSON.parse(manifest).assets.at(-1).filename
  archive.file('assets/' + last, Buffer.alloc(70_000), { createFolders: false })
  const rejected = await upload(
    await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
  )
  assert.equal(rejected.status, 400)
  assert.equal((await request('/projects')).length, 2)
  assert.deepEqual(await fs.readdir(path.join(store.directory, 'projects')), before)
})

test('只改动图帧时长保留调色板、像素和有限／无限循环', async () => {
  const frames = await Promise.all(
    ['#212121', '#2e2e2e'].map((background) =>
      sharp({ create: { width: 240, height: 240, channels: 4, background } })
        .png()
        .toBuffer(),
    ),
  )
  for (const loop of [0, 1, 3]) {
    const original = await encodeGif(frames, [110, 130], { loop })
    const old = await sharp(original, { animated: true }).metadata()
    assert.equal(old.loop, loop)
    const updated = await editStickerGif(original, { delays: [230, 140] })
    const next = await sharp(updated, { animated: true }).metadata()
    assert.equal(next.loop, loop)
    assert.deepEqual(next.delay, [230, 140])
    assert.deepEqual(
      await sharp(updated, { animated: true }).raw().toBuffer(),
      await sharp(original, { animated: true }).raw().toBuffer(),
    )
    assert.deepEqual(await editStickerGif(updated, { delays: [110, 130] }), original)
  }
})

test('重复应用相同裁框或尝试恢复不配套的旧 GIF，不影响当前有效动图', async (t) => {
  const { base, request, store, waitJob } = await fixture(t, { seed: true })
  const project = store.listProjects()[0],
    id = '03',
    where = '/projects/' + project.id
  const route = where + '/stickers/' + id
  const original = project.stickers[id].gif.id
  const originalPng = project.stickers[id].png.id
  const downloaded = async () => {
    const res = await fetch(base + '/api' + route + '/download?format=gif&captions=off')
    assert.equal(res.status, 200)
    return Buffer.from(await res.arrayBuffer())
  }
  const before = await downloaded()
  const png = await store.readAsset(project.id, project.stickers[id].png)
  await request(route + '/repair', 'POST', {
    type: 'upload',
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
  })
  const { job } = await request(
    where + '/jobs',
    'POST',
    { kind: 'gif', gifMode: 'motion', frames: 4, ids: [id] },
    202,
  )
  const { project: ready } = await waitJob(project.id, job.id)
  const state = ready.stickers[id],
    saved = state.repairSource
  const same = await request(route + '/repair', 'POST', {
    type: 'crop',
    sourceId: saved.asset.id,
    crop: saved.crop,
  })
  assert.equal(same.revision, ready.revision)
  assert.equal(same.stickers[id].versions.length, state.versions.length)
  assert.equal(same.stickers[id].gif.id, state.gif.id)
  assert.equal(same.stickers[id].gifStale, false)
  assert.equal(same.stickers[id].png.id, state.png.id)
  const latest = await downloaded()
  await request(route + '/versions/' + original, 'POST', {}, 409)
  const kept = await request(where)
  assert.equal(kept.stickers[id].gif.id, state.gif.id)
  assert.equal(kept.stickers[id].gifStale, false)
  assert.deepEqual(await downloaded(), latest)
  await request(route + '/versions/' + originalPng, 'POST', {})
  await request(route + '/versions/' + original, 'POST', {})
  assert.deepEqual(await downloaded(), before)
})

test('聊天首条写盘失败不发送模型请求，消息与互斥锁可在不重启时恢复', async (t) => {
  const { store, request } = await fixture(t)
  const project = await store.createProject()
  const route = '/projects/' + project.id
  let calls = 0
  const gateway = await listen(t, (incoming, response) => {
    calls++
    incoming.resume()
    response.setHeader('Content-Type', 'application/json')
    response.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ reply: '收到', plan: null }) } }],
      }),
    )
  })
  await request('/settings', 'PUT', { chat: { baseUrl: gateway } })
  const replace = store.replaceJson.bind(store)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let fail = true
  store.replaceJson = async (target, bytes) => {
    if (fail && path.basename(target) === 'project.json') {
      fail = false
      entered.resolve()
      await release.promise
      throw new Error('模拟首写失败')
    }
    return replace(target, bytes)
  }
  const initial = await request(route)
  const attempt = request(route + '/chat', 'POST', { message: '请帮我规划' }, 500)
  try {
    await Promise.race([entered.promise, attempt.then(() => assert.fail('未进入预期的写故障点'))])
    assert.deepEqual(await request(route + '/progress'), {
      revision: initial.revision,
      chatting: true,
    })
  } finally {
    release.resolve()
    await attempt
  }
  assert.deepEqual(await request(route + '/progress'), {
    revision: initial.revision,
    chatting: false,
  })
  const after = await request(route)
  assert.equal(calls, 0)
  assert.equal(after.chatting, false)
  assert.equal(after.revision, initial.revision)
  assert.deepEqual(after.messages, initial.messages)
  const disk = () => store.readJson('projects/' + project.id + '/project.json')
  assert.deepEqual((await disk()).messages, initial.messages)
  await request(route + '/plan', 'PUT', { ...project.plan, name: '仍可编辑' })
  const retried = await request(route + '/chat', 'POST', { message: '请帮我规划' })
  assert.equal(calls, 1)
  assert.deepEqual(
    retried.messages.map(({ role, content }) => [role, content]),
    [
      ['user', '请帮我规划'],
      ['assistant', '收到'],
    ],
  )
  assert.deepEqual((await disk()).messages, retried.messages)
})
