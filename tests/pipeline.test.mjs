import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import sharp from 'sharp'
import { defaultPlan, MATERIAL_SPECS } from '../server/specs.mjs'
import { Store } from '../server/store.mjs'
import { normalizeSticker, motionFrames, encodeGif } from '../server/images.mjs'
import { confirmedJob, fixture, listen, json, readBody } from './helpers.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { characterPlan } from './sticker-fixtures.mjs'
import { stickerDownloadName } from '../shared/sticker-download.mjs'

test('完整流程：规划、角色锁定、PNG、GIF、物料与 ZIP 均可导出和重新读取', async (t) => {
  const { base, request, waitJob, dataDirectory } = await fixture(t)
  assert.deepEqual(await request('/projects'), [])
  const proposal = characterPlan()
  const images = await Promise.all(
    [0, 0, 4, 5, 6, 7, 8, 10, 13].map((pose) =>
      sharp(Buffer.from(dogSvg(pose)))
        .png()
        .toBuffer(),
    ),
  )
  const calls = []
  let image = 0
  const provider = await listen(t, async (incoming, response) => {
    calls.push(incoming.url)
    await readBody(incoming)
    if (incoming.url.endsWith('/chat/completions'))
      return json(response, {
        choices: [{ message: { content: JSON.stringify({ reply: '方案就绪', plan: proposal }) } }],
      })
    json(response, { data: [{ b64_json: images[image++].toString('base64') }] })
  })
  let project = await request('/projects', 'POST', { count: 8 }, 201)
  const id = project.id
  await request(`/projects/${id}/chat`, 'POST', { message: '请规划' }, 400)
  await request('/settings', 'PUT', { chat: { baseUrl: provider }, image: { baseUrl: provider } })
  project = await request(`/projects/${id}/chat`, 'POST', { message: '一只爱摸鱼的柴犬，8 张表情' })
  assert.deepEqual(project.messages.at(-1).proposal, proposal)
  assert.equal(project.plan.character, '', 'AI 提案必须由用户应用后才改变清单')
  project = await request(`/projects/${id}/plan`, 'PUT', proposal)
  await request(`/projects/${id}/jobs`, 'POST', { kind: 'stickers' }, 400)
  const portraitJob = await confirmedJob(request, id, { kind: 'portrait' })
  project = (await waitJob(id, portraitJob.job.id)).project
  assert.equal(project.characterLocked, false)
  await request(`/projects/${id}/jobs`, 'POST', { kind: 'stickers' }, 400)
  project = await request(`/projects/${id}/lock`, 'POST', { locked: true })
  const staticJob = await confirmedJob(request, id, { kind: 'stickers' })
  const staticResult = await waitJob(id, staticJob.job.id)
  assert.equal(staticResult.job.status, 'completed', JSON.stringify(staticResult.job.items))
  assert.equal(staticResult.job.calls, 8)
  project = staticResult.project
  assert.equal(Object.keys(project.stickers).length, 8)
  // .data 目录下的文件也必须通过素材路由正常提供给浏览器。
  const pngResponse = await fetch(`${base}${project.stickers['01'].png.url}`)
  assert.equal(pngResponse.status, 200)
  assert.match(pngResponse.headers.get('content-type'), /image\/png/)
  const png = Buffer.from(await pngResponse.arrayBuffer())
  const metadata = await sharp(png).metadata()
  assert.equal(metadata.width, 240)
  assert.equal(metadata.height, 240)
  const gifJob = await request(
    `/projects/${id}/jobs`,
    'POST',
    { kind: 'gif', ids: ['01'], frames: 4, delay: 150 },
    202,
  )
  const gifResult = await waitJob(id, gifJob.job.id)
  assert.equal(gifResult.job.status, 'completed')
  assert.equal(gifResult.project.stickers['01'].gif.inspection.frames, 4)
  const materialJob = await request(`/projects/${id}/jobs`, 'POST', { kind: 'materials' }, 202)
  assert.equal((await waitJob(id, materialJob.job.id)).job.succeeded, 5)
  assert.deepEqual(calls, [
    '/chat/completions',
    '/images/generations',
    ...Array(8).fill('/images/edits'),
  ])
  const check = await request(`/projects/${id}/export-check`)
  assert.equal(check.ready, true)
  assert.equal(check.warnings.length, 0)
  const zipResponse = await fetch(`${base}/api/projects/${id}/export`)
  assert.equal(zipResponse.status, 200)
  const zip = await JSZip.loadAsync(await zipResponse.arrayBuffer())
  for (const item of project.plan.stickers) {
    const name = stickerDownloadName(item)
    assert.ok(zip.file(`main/${name}.png`))
    assert.ok(zip.file(`thumb/${name}.png`))
  }
  const thumbnail = await sharp(await zip.file('thumb/01-收到.png').async('nodebuffer')).metadata()
  assert.equal(thumbnail.width, 120)
  assert.equal(thumbnail.height, 120)
  const gif = await sharp(await zip.file('main/01-收到.gif').async('nodebuffer'), {
    animated: true,
  }).metadata()
  assert.equal(gif.format, 'gif')
  assert.equal(gif.pages, 4)
  assert.equal(gif.pageHeight, 240)
  assert.equal(gif.loop, 0)
  for (const spec of MATERIAL_SPECS) {
    const bytes = await zip.file(spec.filename).async('nodebuffer')
    const material = await sharp(bytes).metadata()
    assert.equal(material.width, spec.width)
    assert.equal(material.height, spec.height)
    if (spec.id === 'icon' || spec.id === 'cover') {
      const padded = await sharp(bytes).ensureAlpha().raw().toBuffer()
      for (let y = 0; y < spec.height; y++)
        for (let x = 0; x < spec.width; x++)
          if (x === 0 || y === 0 || x === spec.width - 1 || y === spec.height - 1)
            assert.equal(padded[(y * spec.width + x) * 4 + 3], 0)
    }
  }
  assert.ok(zip.file('introduction.txt'))
  assert.ok(zip.file('manifest.json'))
  const restored = await new Store(`${dataDirectory}/.data`, { env: {} }).initialize()
  assert.equal(restored.getProject(id).stickers['01'].gif.inspection.frames, 4)
  assert.equal(restored.getProject(id).characterLocked, true)
})

test('版本与状态：修改角色使旧图失效；部分导出显式选择；按版本恢复不绕过一致性检查', async (t) => {
  const { request, waitJob, base } = await fixture(t, { seed: true })
  const list = await request('/projects')
  let project = await request(`/projects/${list[0].id}`)
  const id = project.id
  const original = project.stickers['01'].png
  const png = await sharp(Buffer.from(dogSvg(2)))
    .png()
    .toBuffer()
  const gateway = await listen(t, async (incoming, response) => {
    await readBody(incoming)
    json(response, { data: [{ b64_json: png.toString('base64') }] })
  })
  await request('/settings', 'PUT', { image: { baseUrl: gateway } })
  const job = await confirmedJob(request, id, { kind: 'stickers', ids: ['01'] })
  project = (await waitJob(id, job.job.id)).project
  assert.equal(project.stickers['01'].versions.length, 2)
  project = await request(`/projects/${id}/stickers/01/versions/${original.id}`, 'POST')
  assert.equal(project.stickers['01'].png.id, original.id)
  assert.equal(project.stickers['01'].stale, false)
  const plan = structuredClone(project.plan)
  plan.stickers[0].caption = '收到啦'
  project = await request(`/projects/${id}/plan`, 'PUT', plan)
  assert.equal(project.stickers['01'].stale, false, '修改字幕沿用原画')
  plan.stickers[0].prompt += '挥手'
  project = await request(`/projects/${id}/plan`, 'PUT', plan)
  assert.equal(project.stickers['01'].stale, true)
  const check = await request(`/projects/${id}/export-check`)
  assert.equal(check.ready, false)
  assert.equal(check.missing.length, 1)
  await request(`/projects/${id}/export`, 'GET', undefined, 400)
  const partialResponse = await fetch(`${base}/api/projects/${id}/export?partial=true`)
  assert.equal(partialResponse.status, 200)
  const partialZip = await JSZip.loadAsync(await partialResponse.arrayBuffer())
  const partialManifest = JSON.parse(await partialZip.file('manifest.json').async('string'))
  assert.equal(partialManifest.partial, true)
  assert.equal(partialManifest.exportedCount, 15)
  project = await request(`/projects/${id}/stickers/01/versions/${original.id}`, 'POST')
  assert.equal(project.stickers['01'].stale, true)
  plan.character += '，戴红色帽子'
  project = await request(`/projects/${id}/plan`, 'PUT', plan)
  assert.equal(project.characterLocked, false)
  assert.ok(Object.values(project.stickers).every((state) => state.stale))
})

test('密钥不回传、保留空输入、清除密钥与跨站访问限制', async (t) => {
  const { request, base, store } = await fixture(t)
  const settings = await request('/settings')
  const result = await request('/settings', 'PUT', {
    ...settings,
    chat: { ...settings.chat, apiKey: 'test-secret-key' },
  })
  assert.equal(result.chat.apiKey, undefined)
  assert.equal(result.chat.hasApiKey, true)
  await request('/settings', 'PUT', { ...result, chat: { ...result.chat, apiKey: '' } })
  assert.equal(store.settings.chat.apiKey, 'test-secret-key')
  await request('/settings', 'PUT', { clearKeys: ['chat'] })
  assert.equal(store.settings.chat.apiKey, '')
  const foreign = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { Origin: 'https://foreign.example', 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(foreign.status, 403)
  const badPlan = defaultPlan(8)
  badPlan.stickers[1].label = badPlan.stickers[0].label
  const project = await request('/projects', 'POST', {}, 201)
  await request(`/projects/${project.id}/plan`, 'PUT', badPlan, 400)
})

test('本机网关允许空密钥并直连，远程生图仍需密钥', async (t) => {
  const { request, waitJob } = await fixture(t)
  const png = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const received = []
  const gateway = await listen(t, (_request, response) => {
    received.push({ path: _request.url, authorization: _request.headers.authorization })
    if (_request.url === '/v1/models') json(response, { data: [{ id: 'gpt-image-local' }] })
    else json(response, { data: [{ b64_json: png.toString('base64') }] })
  })
  const settings = await request('/settings', 'PUT', {
    proxyUrl: 'http://127.0.0.1:1',
    image: { baseUrl: gateway + '/v1', model: 'gpt-image-local', apiKey: 'saved-placeholder' },
  })
  assert.equal(settings.image.hasApiKey, true)
  const probe = await request('/settings/test/image', 'POST', { clearKeys: ['image'] })
  assert.equal(probe.selectedModelFound, true)
  await request('/settings', 'PUT', { clearKeys: ['image'] })
  const { id } = await request('/projects', 'POST', { count: 8 }, 201)
  await request('/projects/' + id + '/plan', 'PUT', characterPlan())
  const { job } = await confirmedJob(request, id, { kind: 'portrait' })
  const finished = await waitJob(id, job.id)
  assert.equal(finished.job.status, 'completed')
  assert.deepEqual(received, [
    { path: '/v1/models', authorization: undefined },
    { path: '/v1/images/generations', authorization: undefined },
  ])

  await request('/settings', 'PUT', { image: { baseUrl: 'https://provider.invalid/v1' } })
  await request('/projects/' + id + '/jobs', 'POST', { kind: 'portrait' }, 400)
})

test('批量失败保留成功项，错误不暴露密钥', async (t) => {
  const { request, waitJob, store } = await fixture(t, { seed: true })
  const image = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  let call = 0
  const providerUrl = await listen(t, async (_request, response) => {
    call++
    if (call === 2) return json(response, { error: { message: 'mock-secret 请求失败' } }, 500)
    json(response, { data: [{ b64_json: image.toString('base64') }] })
  })
  const settings = await request('/settings')
  await request('/settings', 'PUT', {
    ...settings,
    image: { ...settings.image, apiKey: 'mock-secret', baseUrl: providerUrl, supportsEdits: false },
  })
  const list = await request('/projects')
  const project = await request(`/projects/${list[0].id}`)
  const result = await confirmedJob(request, project.id, { kind: 'stickers', ids: ['01', '02'] })
  const done = await waitJob(project.id, result.job.id)
  assert.equal(done.job.status, 'partial')
  assert.equal(done.job.succeeded, 1)
  assert.equal(done.job.calls, 2)
  assert.equal(done.job.items[1].status, 'failed')
  assert.ok(!done.job.items[1].error.includes('mock-secret'))
  assert.ok(done.project.stickers['02'].png, '失败重绘必须保留原图')
  assert.equal(store.settings.image.apiKey, 'mock-secret')
})

test('取消正在请求模型的任务，停止后续调用并保留原素材', async (t) => {
  const { request, waitJob } = await fixture(t, { seed: true })
  let announceStarted
  const started = new Promise((resolve) => {
    announceStarted = resolve
  })
  let calls = 0
  const providerUrl = await listen(t, (_request, _response) => {
    calls++
    announceStarted()
  })
  const settings = await request('/settings')
  await request('/settings', 'PUT', {
    ...settings,
    image: {
      ...settings.image,
      apiKey: 'cancel-test-key',
      baseUrl: providerUrl,
      supportsEdits: false,
    },
  })
  const list = await request('/projects')
  const project = await request(`/projects/${list[0].id}`)
  const originalId = project.stickers['01'].png.id
  const result = await confirmedJob(request, project.id, { kind: 'stickers', ids: ['01', '02'] })
  await started
  await request(`/projects/${project.id}/jobs/${result.job.id}/cancel`, 'POST')
  const done = await waitJob(project.id, result.job.id)
  assert.equal(done.job.status, 'cancelled')
  assert.equal(calls, 1)
  assert.equal(done.project.stickers['01'].png.id, originalId)
})

test('取消最后一项写入会保留之前的成品；已提交的结果不被迟到的取消回滚', async (t) => {
  const { store, request, waitJob } = await fixture(t)
  const project = await store.createProject({ textMode: 'text-only' })
  const route = '/projects/' + project.id + '/jobs'
  const run = (ids) => request(route, 'POST', { kind: 'stickers', ids }, 202)
  const first = await run(['01', '02'])
  const existing = (await waitJob(project.id, first.job.id)).project.stickers
  const asset = store.asset.bind(store)
  let abandoned
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  store.asset = async (id, name, ...args) => {
    const result = await asset(id, name, ...args)
    if (name === 'sticker-02.png') {
      abandoned = result
      entered.resolve()
      await release.promise
    }
    return result
  }
  const rerun = await run(['01', '02'])
  try {
    await entered.promise
    const current = await request(route + '/' + rerun.job.id + '/cancel', 'POST')
    assert.equal(current.jobs[0].cancelling, true)
  } finally {
    release.resolve()
    store.asset = asset
  }
  const done = await waitJob(project.id, rerun.job.id)
  assert.equal(done.job.status, 'cancelled')
  assert.equal(done.job.succeeded, 1)
  assert.deepEqual(
    done.job.items.map((v) => v.status),
    ['completed', 'cancelled'],
  )
  assert.notEqual(done.project.stickers['01'].png.id, existing['01'].png.id)
  assert.equal(done.project.stickers['02'].png.id, existing['02'].png.id)
  await assert.rejects(store.readAsset(project.id, abandoned), { code: 'ENOENT' })
  assert.ok((await store.readAsset(project.id, done.project.stickers['01'].png)).length)
  const save = store.saveProject.bind(store)
  const committed = Promise.withResolvers(),
    finish = Promise.withResolvers()
  store.saveProject = async (state) => {
    if (state.jobs[0].status === 'running' && state.jobs[0].progress === state.jobs[0].total) {
      committed.resolve()
      await finish.promise
    }
    return save(state)
  }
  const final = await run(['02'])
  try {
    await committed.promise
    const current = await request(route + '/' + final.job.id + '/cancel', 'POST')
    assert.ok(!current.jobs[0].cancelling)
  } finally {
    finish.resolve()
    store.saveProject = save
  }
  assert.equal((await waitJob(project.id, final.job.id)).job.status, 'completed')
})

test('宫格模式一次调用可切出八张准确尺寸的独立表情', async (t) => {
  const { request, waitJob } = await fixture(t)
  const cells = []
  const poses = [0, 2, 4, 5, 6, 7, 8, 10]
  for (let index = 0; index < 8; index++)
    cells.push({
      input: await sharp(Buffer.from(dogSvg(poses[index])))
        .resize(240, 240)
        .png()
        .toBuffer(),
      left: (index % 4) * 240,
      top: Math.floor(index / 4) * 240,
    })
  const grid = await sharp({
    create: {
      width: 960,
      height: 480,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .composite(cells)
    .png()
    .toBuffer()
  let calls = 0
  const providerUrl = await listen(t, (_request, response) => {
    const source = calls++ === 0 ? Buffer.from(dogSvg()) : grid
    json(response, { data: [{ b64_json: source.toString('base64') }] })
  })
  let project = await request('/projects', 'POST', { count: 8 }, 201)
  project = await request(`/projects/${project.id}/plan`, 'PUT', characterPlan())
  const settings = await request('/settings')
  await request('/settings', 'PUT', {
    ...settings,
    image: {
      ...settings.image,
      apiKey: 'grid-test-key',
      baseUrl: providerUrl,
      supportsEdits: false,
      batchMode: 'grid',
    },
  })
  const portrait = await confirmedJob(request, project.id, { kind: 'portrait' })
  assert.equal((await waitJob(project.id, portrait.job.id)).job.status, 'completed')
  await request(`/projects/${project.id}/lock`, 'POST', { locked: true })
  const result = await confirmedJob(request, project.id, { kind: 'stickers' })
  const done = await waitJob(project.id, result.job.id)
  assert.equal(done.job.status, 'completed', JSON.stringify(done.job.items))
  assert.equal(calls, 2)
  assert.equal(done.job.succeeded, 8)
  for (const state of Object.values(done.project.stickers)) {
    assert.equal(state.png.inspection.width, 240)
    assert.equal(state.png.inspection.height, 240)
  }
})

test('透明 GIF 的每帧可解码，循环和时长正确', async () => {
  const png = await normalizeSticker(Buffer.from(dogSvg(7)), '比心')
  const bounce = await motionFrames(png, 8, 'bounce')
  assert.ok(
    bounce.slice(1).every((frame) => !frame.equals(bounce[0])),
    '弹跳一圈只落地一次',
  )
  const gif = await encodeGif(await motionFrames(png, 8, 'sway'), 100)
  const metadata = await sharp(gif, { animated: true }).metadata()
  assert.equal(metadata.pages, 8)
  assert.equal(metadata.loop, 0)
  assert.ok(metadata.delay.every((delay) => delay === 100))
  for (let page = 0; page < 8; page++) {
    const { data } = await sharp(gif, { page })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    assert.ok(data.some((value, index) => index % 4 === 3 && value === 0))
    assert.ok(data.some((value, index) => index % 4 === 3 && value === 255))
  }
})

test('AI GIF 按帧调用并合成；原生接口验证真实 GIF，失败不覆盖旧结果', async (t) => {
  const { request, waitJob } = await fixture(t, { seed: true })
  const png = await normalizeSticker(Buffer.from(dogSvg(0)), '收到')
  const nativeGif = await encodeGif(await motionFrames(png, 4), 150)
  const poses = await Promise.all(
    [0, 4, 8, 13].map((pose) => normalizeSticker(Buffer.from(dogSvg(pose)), '收到')),
  )
  let calls = 0,
    returnStaticForNative = false
  const providerUrl = await listen(t, (_request, response) => {
    calls++
    const bytes =
      _request.url === '/gifs'
        ? returnStaticForNative
          ? png
          : nativeGif
        : poses[(calls - 1) % poses.length]
    json(response, { data: [{ b64_json: bytes.toString('base64') }] })
  })
  const settings = await request('/settings')
  await request('/settings', 'PUT', {
    ...settings,
    image: { ...settings.image, apiKey: 'gif-test-key', baseUrl: providerUrl },
    gif: { endpoint: `${providerUrl}/gifs` },
  })
  const list = await request('/projects')
  const id = list[0].id
  const ai = await confirmedJob(request, id, { kind: 'gif', ids: ['01'], gifMode: 'ai', frames: 4 })
  const aiDone = await waitJob(id, ai.job.id)
  assert.equal(aiDone.job.status, 'completed')
  assert.equal(calls, 4)
  assert.equal(aiDone.project.stickers['01'].gif.inspection.frames, 4)
  const native = await confirmedJob(request, id, { kind: 'gif', ids: ['01'], gifMode: 'native' })
  const nativeDone = await waitJob(id, native.job.id)
  assert.equal(nativeDone.job.status, 'completed')
  assert.equal(calls, 5)
  assert.equal(nativeDone.project.stickers['01'].gif.inspection.frames, 4)
  const previous = nativeDone.project.stickers['01'].gif.id
  returnStaticForNative = true
  const invalid = await confirmedJob(request, id, { kind: 'gif', ids: ['01'], gifMode: 'native' })
  const invalidDone = await waitJob(id, invalid.job.id)
  assert.equal(invalidDone.job.status, 'failed')
  assert.match(invalidDone.job.error, /必须返回/)
  assert.equal(invalidDone.project.stickers['01'].gif.id, previous)
})
