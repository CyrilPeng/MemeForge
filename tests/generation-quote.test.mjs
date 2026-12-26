import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import sharp from 'sharp'
import { jobSchema } from '../server/schemas.mjs'
import { animationSignature, rememberMaterial } from '../server/versions.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { fixture, json, listen } from './helpers.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

// Count incoming HTTP requests, independently of job status and usage accounting.
async function countingProvider(t) {
  const poses = [0, 4, 5, 6, 7, 8, 10, 13]
  const pngs = await Promise.all(
    poses.map((pose) =>
      sharp(Buffer.from(dogSvg(pose)))
        .png()
        .toBuffer(),
    ),
  )
  const calls = []
  const baseUrl = await listen(t, async (req, res) => {
    const call = { path: req.url, model: '', references: [] }
    calls.push(call)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (req.headers['content-type']?.startsWith('multipart/form-data')) {
      const form = await new Response(body, {
        headers: { 'Content-Type': req.headers['content-type'] },
      }).formData()
      call.model = form.get('model')
      for (const file of [...form.getAll('image'), ...form.getAll('image[]')])
        call.references.push(hash(Buffer.from(await file.arrayBuffer())))
    } else call.model = JSON.parse(body).model
    json(res, { data: [{ b64_json: pngs[(calls.length - 1) % poses.length].toString('base64') }] })
  })
  return { baseUrl, calls }
}

test('采用返工候选后，旧的单张重绘和引用该图的物料报价均在入队前失效', async (t) => {
  const { request, store } = await fixture(t, { seed: true })
  const { baseUrl, calls } = await countingProvider(t)
  await request('/settings', 'PUT', { image: { baseUrl, supportsEdits: true } })
  const project = store.listProjects()[0]
  const route = '/projects/' + project.id
  const original = project.stickers['01'].png
  const candidate = await store.copyAsset(project.id, project.id, 'candidate.png', original)
  project.repairCandidates = [
    {
      id: '01',
      format: 'png',
      originalId: original.id,
      portraitId: project.selectedPortraitId,
      asset: candidate,
    },
  ]
  await store.saveProject(project)
  const quote = (parameters) => request(route + '/estimate', 'POST', parameters)
  const other = { kind: 'stickers', ids: ['02'] }
  const unrelated = await quote(other)
  const affected = [
    { kind: 'stickers', ids: ['01'] },
    { kind: 'gif', ids: ['01'], gifMode: 'ai' },
    { kind: 'materials', ids: ['cover'], materialMode: 'wechat' },
    { ...other, wechatMaterialIds: ['icon'] },
  ]
  const before = await Promise.all(affected.map(quote))
  await request(route + '/repair-candidates/' + candidate.id, 'PUT', {
    action: 'accept',
    revision: project.revision,
    originalId: original.id,
  })
  for (const [index, parameters] of affected.entries()) {
    const previous = before[index]
    const conflict = await request(
      route + '/jobs',
      'POST',
      { ...parameters, estimateId: previous.estimateId },
      409,
    )
    assert.equal(conflict.code, 'estimate_changed')
    assert.equal(conflict.estimate.planRevision, previous.planRevision)
    assert.equal(conflict.estimate.calls, previous.calls)
    assert.notEqual(conflict.estimate.termsId, previous.termsId)
    assert.deepEqual(conflict.estimate, await quote(parameters))
  }
  assert.deepEqual(await quote(other), unrelated)
  assert.equal(project.stickers['01'].png.id, candidate.id)
  assert.equal(project.jobs.length, 0)
  assert.equal(project.usage.length, 0)
  assert.equal(calls.length, 0)
})

test('保存单张分镜只更新清单版本，更换当前动图、物料或候选定妆图则须重新确认', async (t) => {
  const { request, store } = await fixture(t, { seed: true })
  const project = store.listProjects()[0]
  const route = '/projects/' + project.id
  const id = '03'
  const animation = { start: '抬头', action: '抬爪', peak: '挥手', loop: '收回' }
  project.plan.stickers.find((item) => item.id === id).animation = animation
  project.stickers[id].gif.animationSignature = animationSignature(animation)
  await store.saveProject(project)
  const quote = (parameters) => request(route + '/estimate', 'POST', parameters)
  const gif = { kind: 'gif', ids: [id], gifMode: 'storyboard' }
  const initial = await quote(gif)
  await request(route + '/animation-designs', 'PUT', { [id]: { ...animation, action: '点头' } })
  const saved = await quote(gif)
  assert.equal(project.stickers[id].gifStale, true)
  assert.equal(saved.planRevision, initial.planRevision + 1)
  assert.equal(saved.termsId, initial.termsId)
  assert.notEqual(saved.estimateId, initial.estimateId)

  const affected = [
    gif,
    { kind: 'materials', materialMode: 'wechat', ids: ['banner'] },
    { kind: 'stickers', ids: ['02'], wechatMaterialIds: ['banner'] },
    { kind: 'portrait' },
  ]
  const before = await Promise.all(affected.map(quote))
  const copy = (name, asset) => store.copyAsset(project.id, project.id, name, asset)
  project.stickers[id].gif = await copy('new.gif', project.stickers[id].gif)
  rememberMaterial(project, 'banner', await copy('banner.png', project.materials.banner))
  const candidate = await copy('portrait.png', store.activePortrait(project))
  project.portraits.push(candidate)
  project.candidatePortraitId = candidate.id
  await store.saveProject(project)
  for (const [index, parameters] of affected.entries()) {
    const next = await quote(parameters)
    assert.equal(next.planRevision, before[index].planRevision)
    assert.notEqual(next.termsId, before[index].termsId)
    assert.notEqual(next.estimateId, before[index].estimateId)
  }
})

test('仅提供角色参考图时不允许无图定妆；有描述的降级调用须先看到估算', async (t) => {
  const { request, store, waitJob } = await fixture(t)
  const { baseUrl, calls } = await countingProvider(t)
  await request('/settings', 'PUT', { image: { baseUrl, supportsEdits: false } })
  const project = await store.createProject()
  const route = '/projects/' + project.id
  const source = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  project.plan.character = ''
  project.references.push(await store.asset(project.id, 'reference.png', source))
  await store.saveProject(project)
  const options = { kind: 'portrait' }
  const estimate = () => request(route + '/estimate', 'POST', options)
  const blocked = await estimate()
  assert.equal(blocked.referenceUnavailable, true)
  assert.match(blocked.referenceNotice, /不能读取上传的角色图/)
  await request(route + '/jobs', 'POST', { ...options, estimateId: blocked.estimateId }, 400)
  assert.equal(project.jobs.length, 0)
  assert.equal(calls.length, 0)
  await request(route + '/plan', 'PUT', { ...project.plan, character: '围着绿围巾的小狗' })
  const degraded = await estimate()
  assert.equal(degraded.referenceUnavailable, false)
  assert.match(degraded.referenceNotice, /只会发送文字描述/)
  const drawn = await request(
    route + '/jobs',
    'POST',
    { ...options, estimateId: degraded.estimateId },
    202,
  )
  assert.equal((await waitJob(project.id, drawn.job.id)).job.status, 'completed')
  await request('/settings', 'PUT', { image: { supportsEdits: true } })
  const enabled = await estimate()
  assert.match(enabled.referenceNotice, /作为参考/)
  const withImage = await request(
    route + '/jobs',
    'POST',
    { ...options, estimateId: enabled.estimateId },
    202,
  )
  assert.equal((await waitJob(project.id, withImage.job.id)).job.status, 'completed')
  assert.deepEqual(
    calls.map(({ path, references }) => [path, references]),
    [
      ['/images/generations', []],
      ['/images/edits', [hash(source)]],
    ],
  )
})

for (const resume of [false, true]) {
  const name = resume ? '中断续跑' : '普通生成'
  test(name + '：缺估算、同次数换模型、宫格 1→逐张 8 均零出站；重新确认才发 8 次', async (t) => {
    const { request, store, waitJob } = await fixture(t, { seed: true })
    const project = store.listProjects()[0]
    const route = '/projects/' + project.id
    const ids = project.plan.stickers.slice(0, 8).map(({ id }) => id)
    const parameters = { kind: 'stickers', ids }
    const { baseUrl, calls } = await countingProvider(t)
    const setImage = (image) => request('/settings', 'PUT', { image })
    const configure = { baseUrl, model: 'fixture-A', batchMode: 'grid' }
    await setImage(configure)
    let submitPath = route + '/jobs'
    let estimatePath = route + '/estimate'
    if (resume) {
      const originalId = randomUUID()
      const completed = project.plan.stickers[8]
      project.jobs.unshift({
        id: originalId,
        projectId: project.id,
        kind: 'stickers',
        interrupted: true,
        status: 'failed',
        parameters: jobSchema.parse({ ...parameters, ids: [...ids, completed.id] }),
        planRevision: project.planRevision,
        portraitId: project.selectedPortraitId,
        items: [
          ...ids.map((id) => ({ id, label: id, status: 'failed' })),
          { id: completed.id, label: completed.label, status: 'completed' },
        ],
        total: ids.length + 1,
        progress: 1,
        succeeded: 1,
        createdAt: new Date().toISOString(),
      })
      await store.saveProject(project)
      submitPath += '/' + originalId + '/resume'
      estimatePath = submitPath + '/estimate'
    }
    const jobCount = project.jobs.length
    const completedPng = project.stickers[project.plan.stickers[8].id].png.id
    // Raw POST by design: this client neither fetches a replacement nor retries on 409.
    const submit = (estimateId, status) =>
      request(submitPath, 'POST', { ...(resume ? {} : parameters), estimateId }, status)
    const untouched = async () => {
      const current = await request(route)
      assert.equal(current.jobs.length, jobCount)
      assert.equal(current.usage.length, 0)
      assert.equal(calls.length, 0)
    }
    const staleRevision = project.revision
    await request(route + '/wechat-mode', 'PUT', { enabled: !project.wechatMode })
    const stale = await request(estimatePath, 'POST', resume ? undefined : parameters, 409, {
      'If-Match': '"' + staleRevision + '"',
    })
    assert.equal(stale.code, 'project_changed')
    assert.equal(stale.project.planRevision, project.planRevision)
    assert.ok(stale.project.revision > staleRevision)
    assert.equal(stale.estimate, undefined)
    const missing = await submit(undefined, 409)
    assert.equal(missing.code, 'estimate_required')
    await untouched()
    const first = await request(estimatePath, 'POST', resume ? undefined : parameters)
    assert.equal(typeof first.estimateId, 'string')
    assert.ok(first.estimateId)
    assert.equal(first.calls, 1)
    assert.equal(first.model, 'fixture-A')
    assert.deepEqual(
      first.targets.map(({ id }) => id),
      ids,
    )
    if (resume) {
      const ordinary = await request(route + '/estimate', 'POST', parameters)
      const wrongScope = await submit(ordinary.estimateId, 409)
      assert.equal(wrongScope.code, 'estimate_changed')
      await untouched()
    } else {
      const changedIds = [...ids.slice(1), project.plan.stickers[8].id]
      const changedTargets = await request(
        submitPath,
        'POST',
        { ...parameters, ids: changedIds, estimateId: first.estimateId },
        409,
      )
      assert.equal(changedTargets.code, 'estimate_changed')
      assert.equal(changedTargets.estimate.calls, first.calls)
      assert.deepEqual(
        changedTargets.estimate.targets.map(({ id }) => id),
        changedIds,
      )
      await untouched()
    }
    await setImage({ model: 'fixture-B' })
    const changedModel = await submit(first.estimateId, 409)
    assert.equal(changedModel.code, 'estimate_changed')
    assert.equal(changedModel.estimate.calls, 1)
    assert.equal(changedModel.estimate.model, 'fixture-B')
    assert.notEqual(changedModel.estimate.estimateId, first.estimateId)
    await untouched()
    await setImage({ batchMode: 'single' })
    const changedCount = await submit(changedModel.estimate.estimateId, 409)
    assert.equal(changedCount.code, 'estimate_changed')
    assert.equal(changedCount.estimate.calls, 8)
    assert.equal(changedCount.estimate.model, 'fixture-B')
    assert.notEqual(changedCount.estimate.estimateId, changedModel.estimate.estimateId)
    await untouched()

    const accepted = changedCount.estimate.estimateId
    const [created, replay] = await Promise.all(
      resume ? [submit(accepted, 202), submit(accepted, 202)] : [submit(accepted, 202)],
    )
    if (resume) assert.equal(replay.job.id, created.job.id)
    const done = await waitJob(project.id, created.job.id)
    assert.equal(done.job.status, 'completed', JSON.stringify(done.job.items))
    assert.equal(done.job.estimateId, accepted)
    assert.equal(done.job.estimatedCalls, 8)
    assert.equal(done.job.calls, 8)
    assert.deepEqual(
      done.job.items.map(({ id }) => id),
      ids,
    )
    assert.equal(done.project.jobs.length, jobCount + 1)
    assert.equal(done.project.stickers[done.project.plan.stickers[8].id].png.id, completedPng)
    if (resume) assert.equal((await submit(first.estimateId, 202)).job.id, created.job.id)
    assert.deepEqual(
      calls.map(({ model }) => model),
      Array(8).fill('fixture-B'),
    )
  })
}

test('无参考图编辑的项目、独立逐帧及参考图试跑均零出站，开启后四帧均带源 PNG', async (t) => {
  const { base, request, store, waitJob } = await fixture(t, { seed: true })
  const project = store.listProjects()[0]
  const route = '/projects/' + project.id
  const { baseUrl, calls } = await countingProvider(t)
  const id = '01'
  const png = project.stickers[id].png
  png.fixedCaption = 'fixed'
  png.bakedCaption = false
  project.plan.stickers[0].animation = {
    start: '收起爪子',
    action: '慢慢招手',
    peak: '高高举起',
    loop: '放下爪子',
  }
  await store.saveProject(project)
  const source = await store.readAsset(project.id, png)
  const parameters = { kind: 'gif', gifMode: 'ai', ids: [id], frames: 4 }
  const estimate = () => request(route + '/estimate', 'POST', parameters)
  const jobCount = project.jobs.length
  await request('/settings', 'PUT', { image: { baseUrl, supportsEdits: false } })
  const blocked = await estimate()
  assert.equal(blocked.referenceUnavailable, true)
  const errors = [
    await request(route + '/jobs', 'POST', { ...parameters, estimateId: blocked.estimateId }, 400),
    await request('/quick-gif/jobs', 'POST', { gifMode: 'ai', frames: 4, prompt: '抬爪' }, 400),
    await request('/settings/smoke/image', 'POST', { withReference: true }, 400),
  ]
  for (const error of errors) assert.match(error.error, /参考图编辑/)
  assert.equal((await request(route)).jobs.length, jobCount)
  assert.equal(calls.length, 0)

  // Explicit local choice: no estimate is required; retain the fixed-caption pixels.
  const local = await request(route + '/jobs', 'POST', { ...parameters, gifMode: 'motion' }, 202)
  const localDone = await waitJob(project.id, local.job.id)
  assert.equal(localDone.job.status, 'completed')
  assert.equal(localDone.job.estimateId, undefined)
  assert.equal(localDone.job.estimatedCalls, 0)
  assert.equal(localDone.project.stickers[id].gif.fixedCaption, 'fixed')
  assert.equal(calls.length, 0)

  await request('/settings', 'PUT', { image: { supportsEdits: true } })
  const enabled = await estimate()
  assert.equal(enabled.referenceUnavailable, false)
  const drawn = await request(
    route + '/jobs',
    'POST',
    { ...parameters, estimateId: enabled.estimateId },
    202,
  )
  const done = await waitJob(project.id, drawn.job.id)
  const gif = done.project.stickers[id].gif
  assert.equal(done.job.status, 'completed')
  assert.equal(gif.inspection.frames, 4)
  assert.equal(gif.fixedCaption, 'unknown')
  assert.equal(gif.sourcePngId, png.id)
  assert.deepEqual(
    calls.map(({ path, references }) => [path, references[0]]),
    Array(4).fill(['/images/edits', hash(source)]),
  )
  for (const asset of [localDone.project.stickers[id].gif, gif]) {
    assert.equal(asset.bakedCaption, false)
  }
  // Ambiguous redrawn pixels are passed through at delivery rather than captioned a second time.
  const download = await fetch(
    base + '/api' + route + '/stickers/' + id + '/download?format=gif&captions=on&position=top',
  )
  assert.equal(download.status, 200)
  assert.deepEqual(
    Buffer.from(await download.arrayBuffer()),
    await store.readAsset(project.id, gif),
  )
})
