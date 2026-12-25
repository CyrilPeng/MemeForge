import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import sharp from 'sharp'
import { jobSchema } from '../server/schemas.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { connectMockImage, fixture, json, listen, readBody } from './helpers.mjs'
import { characterPlan } from './sticker-fixtures.mjs'

test('写盘结束才公布完成状态，紧接着获取的作品版本可直接用于下一次确认', async (t) => {
  const { request, store, waitJob } = await fixture(t, { seed: true })
  const { id } = store.listProjects()[0]
  const route = '/projects/' + id
  const review = { mode: 'review' }
  const quote = await request(route + '/suite/estimate', 'POST', review)
  const writing = Promise.withResolvers(),
    release = Promise.withResolvers()
  const replace = store.replaceJson.bind(store)
  store.replaceJson = async (target, content) => {
    if (target.endsWith('project.json') && JSON.parse(content).jobs[0].status === 'completed') {
      writing.resolve()
      await release.promise
    }
    return replace(target, content)
  }
  const submit = (offer) =>
    request(route + '/suite', 'POST', { ...review, estimateId: offer.estimateId }, 202)
  const { job } = await submit(quote)
  let before
  try {
    await writing.promise
    before = await request(route)
    assert.equal(before.jobs[0].status, 'running')
    await request(route + '/wechat-mode', 'PUT', { enabled: true }, 409)
  } finally {
    release.resolve()
    store.replaceJson = replace
  }
  const { project } = await waitJob(id, job.id)
  assert.ok(project.revision > before.revision)
  const estimate = (revision, status) =>
    request(route + '/suite/estimate', 'POST', review, status, { 'If-Match': '"' + revision + '"' })
  const conflict = await estimate(before.revision, 409)
  assert.equal(conflict.project.revision, project.revision)
  assert.equal(conflict.estimateId, undefined)
  const next = await submit(await estimate(project.revision, 200))
  assert.equal((await waitJob(id, next.job.id)).job.status, 'completed')
})

test('导入已有成品的素材包后，整套补齐须先处理定妆，仍可独立质检', async (t) => {
  const { base, request, store } = await fixture(t, { seed: true })
  await connectMockImage(t, request)
  const source = store.listProjects()[0]
  const archive = await fetch(base + '/api/projects/' + source.id + '/export?profile=archive')
  assert.equal(archive.status, 200)
  const result = await fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: await archive.arrayBuffer(),
  })
  assert.equal(result.status, 201)
  const project = await result.json()
  assert.equal(project.portraits.length, 0)
  assert.ok(project.plan.character)
  assert.equal(Object.keys(project.stickers).length, project.plan.count)

  const route = '/projects/' + project.id
  const options = { mode: 'full', animated: false }
  const quote = await request(route + '/suite/estimate', 'POST', options)
  assert.match(quote.errors.join(' '), /定妆/)
  await request(route + '/suite', 'POST', { ...options, estimateId: quote.estimateId }, 400)
  const current = await request(route)
  assert.deepEqual(current.stickers, project.stickers)
  assert.deepEqual(current.materials, project.materials)
  assert.deepEqual(current.jobs, [])
  const review = await request(route + '/suite/estimate', 'POST', { mode: 'review' })
  assert.deepEqual(review.errors, [])
  assert.equal(review.maximum, 0)
})

test('续跑中断的普通静态任务时，扣除整套试做已经补齐的表情', async (t) => {
  const { request, store, waitJob } = await fixture(t)
  const project = await store.createProject({ count: 8, textMode: 'text-only' })
  const route = '/projects/' + project.id
  const interruptedId = randomUUID()
  project.jobs.push({
    id: interruptedId,
    kind: 'stickers',
    parameters: jobSchema.parse({ kind: 'stickers' }),
    planRevision: project.planRevision,
    portraitId: project.selectedPortraitId,
    status: 'failed',
    interrupted: true,
    items: project.plan.stickers.map(({ id, label }) => ({ id, label, status: 'failed' })),
  })
  await store.saveProject(project)
  const options = { mode: 'trial', animated: false }
  const quote = await request(route + '/suite/estimate', 'POST', options)
  const { job } = await request(
    route + '/suite',
    'POST',
    { ...options, estimateId: quote.estimateId },
    202,
  )
  const trial = await waitJob(project.id, job.id)
  assert.equal(trial.job.status, 'completed')
  const completed = Object.keys(trial.project.stickers)
  assert.equal(completed.length, 3)

  const resume = route + '/jobs/' + interruptedId + '/resume'
  const remaining = await request(resume + '/estimate', 'POST')
  assert.deepEqual(
    remaining.targets.map(({ id }) => id),
    project.plan.stickers.map(({ id }) => id).filter((id) => !completed.includes(id)),
  )
  const resumed = await request(resume, 'POST', { estimateId: remaining.estimateId }, 202)
  const done = await waitJob(project.id, resumed.job.id)
  assert.equal(done.job.status, 'completed')
  assert.equal(Object.keys(done.project.stickers).length, 8)
  for (const id of completed)
    assert.equal(done.project.stickers[id].png.id, trial.project.stickers[id].png.id)
})

test('三张样张中一张失败时，续试只估算和重绘原先失败的那一张', async (t) => {
  const { request, store, waitJob } = await fixture(t)
  const project = await store.createProject({ count: 8 })
  const route = '/projects/' + project.id
  const poses = [0, 4, 5]
  let calls = 0
  const baseUrl = await listen(t, async (incoming, response) => {
    await readBody(incoming)
    calls++
    if (calls === 3) return json(response, { error: { message: '模拟第三张失败' } }, 503)
    const image = await sharp(Buffer.from(dogSvg(poses.shift())))
      .png()
      .toBuffer()
    json(response, { data: [{ b64_json: image.toString('base64') }] })
  })
  await request('/settings', 'PUT', { image: { baseUrl } })
  const portrait = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  project.plan = characterPlan(8)
  project.portraits.push(await store.asset(project.id, 'portrait.png', portrait))
  await request(route + '/lock', 'POST', { portraitId: project.portraits[0].id })

  const options = { mode: 'trial', animated: false }
  const quote = await request(route + '/suite/estimate', 'POST', options)
  const start = await request(
    route + '/suite',
    'POST',
    { ...options, estimateId: quote.estimateId },
    202,
  )
  const trial = await waitJob(project.id, start.job.id)
  assert.equal(trial.job.status, 'partial')
  assert.equal(calls, 3)
  const failed = trial.job.items.filter(
    (item) => item.phase === 'stickers' && item.status === 'failed',
  )
  assert.equal(failed.length, 1)

  const retry = { ...options, retryTrialId: trial.job.id, limit: 1 }
  const remaining = await request(route + '/suite/estimate', 'POST', retry)
  assert.deepEqual(remaining.errors, [])
  assert.equal(remaining.maximum, 1)
  assert.deepEqual(
    remaining.targets.filter(({ phase }) => phase === 'stickers').map(({ id }) => id),
    [failed[0].id],
  )
  const resumed = await request(
    route + '/suite',
    'POST',
    { ...retry, estimateId: remaining.estimateId },
    202,
  )
  const done = await waitJob(project.id, resumed.job.id)
  assert.equal(done.job.status, 'completed')
  assert.equal(calls, 4)
  assert.ok(done.project.stickers[failed[0].id].png)
  assert.equal(Object.keys(done.project.stickers).length, 3)
  for (const [id, state] of Object.entries(trial.project.stickers))
    assert.equal(done.project.stickers[id].png.id, state.png.id)
})
