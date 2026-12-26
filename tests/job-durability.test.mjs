import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { JobRunner } from '../server/jobs.mjs'
import { Store } from '../server/store.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { confirmedJob, fixture, json, listen, readBody } from './helpers.mjs'
import { characterPlan } from './sticker-fixtures.mjs'

const parameters = { kind: 'stickers', ids: ['01'] }

function interceptWrites(t, store, project, intercept) {
  const save = store.replaceJson.bind(store)
  t.mock.method(store, 'replaceJson', async (target, content) => {
    if (target.endsWith('project.json')) {
      const snapshot = JSON.parse(content)
      if (snapshot.id === project.id) await intercept(snapshot.jobs[0], snapshot.revision)
    }
    return save(target, content)
  })
}

test(
  '入队写入期间两次取消共用一次终态保存，重试结束前保留原状态和版本',
  { timeout: 8000 },
  async (t) => {
    const { store, runner, request } = await fixture(t)
    const project = await store.createProject({ textMode: 'text-only' })
    const route = '/projects/' + project.id
    const retrying = Promise.withResolvers()
    const release = Promise.withResolvers()
    const attempts = []
    const run = t.mock.method(runner, 'runItem', async () => {})
    interceptWrites(t, store, project, async (job, revision) => {
      if (job.status !== 'cancelled') return
      attempts.push({ job, revision })
      if (attempts.length === 1) throw new Error('模拟暂时占用')
      retrying.resolve()
      await release.promise
    })
    const creating = runner.create(project, parameters)
    const job = project.jobs[0]
    const results = []
    const cancel = () => runner.cancel(project, job.id).then((value) => results.push(value))
    const pending = Promise.all([creating, cancel(), cancel()])
    try {
      await retrying.promise
      await nextTurn()
      assert.equal(results.length, 0)
      assert.equal(job.status, 'queued')
      assert.equal(job.items[0].status, 'queued')
      assert.equal(job.finishedAt, undefined)
      assert.deepEqual(await request(route + '/progress'), {
        revision: attempts[0].revision - 1,
        activeJobId: job.id,
        chatting: false,
      })
      await request(route + '/jobs', 'POST', parameters, 409)
    } finally {
      release.resolve()
      await pending
    }
    assert.equal(run.mock.callCount(), 0)
    assert.deepEqual(attempts, [attempts[0], attempts[0]])
    assert.deepEqual(results, [job, job])
    assert.equal(job.status, 'cancelled')
    assert.equal(job.items[0].status, 'cancelled')
    assert.equal(project.revision, attempts[0].revision)
    const saved = await store.readJson('projects/' + project.id + '/project.json')
    assert.deepEqual(saved.jobs, project.jobs)
    assert.equal(saved.revision, project.revision)
    assert.equal(runner.pendingWrites.size, 0)
  },
)

test('进度和终态分别遇到一次写入失败时，各重试保存一次且不重放模型', async (t) => {
  const { store, request, waitJob } = await fixture(t)
  const project = await store.createProject({ count: 8 })
  project.plan.character = '小狗'
  let calls = 0
  const baseUrl = await listen(t, async (incoming, response) => {
    await readBody(incoming)
    calls++
    json(response, { data: [{ b64_json: Buffer.from(dogSvg()).toString('base64') }] })
  })
  await request('/settings', 'PUT', { image: { baseUrl } })
  const attempts = []
  interceptWrites(t, store, project, (job, revision) => {
    if (job.progress !== 1) return
    attempts.push([job.status, revision])
    if (attempts.length === 1 || attempts.length === 3) throw new Error('暂时不可写')
  })
  const { job } = await confirmedJob(request, project.id, { kind: 'portrait' })
  const done = await waitJob(project.id, job.id)
  assert.equal(done.job.status, 'completed')
  assert.equal(done.job.calls, 1)
  assert.equal(calls, 1)
  assert.equal(done.project.usage.length, 1)
  assert.deepEqual(attempts, [
    ['running', project.revision - 1],
    ['running', project.revision - 1],
    ['completed', project.revision],
    ['completed', project.revision],
  ])
  const saved = await store.readJson('projects/' + project.id + '/project.json')
  assert.deepEqual(saved.jobs, done.project.jobs)
  assert.equal(saved.portraits.length, 1)
  assert.equal(saved.candidatePortraitId, saved.portraits[0].id)
  assert.ok((await store.readAsset(project.id, saved.portraits[0])).length)
})

test('整套试做保存定妆时遇到一次写盘失败，仅重复写入且仍显示完成', async (t) => {
  const { store, request, waitJob } = await fixture(t)
  const project = await store.createProject({ count: 8 })
  project.plan.character = '小狗'
  const route = '/projects/' + project.id
  let calls = 0
  const baseUrl = await listen(t, async (incoming, response) => {
    await readBody(incoming)
    calls++
    json(response, { data: [{ b64_json: Buffer.from(dogSvg()).toString('base64') }] })
  })
  await request('/settings', 'PUT', { image: { baseUrl } })
  let writes = 0
  interceptWrites(t, store, project, (job) => {
    if (job.status === 'running' && job.succeeded === 1 && ++writes === 1)
      throw new Error('暂时不可写')
  })
  const options = { mode: 'trial', limit: 1 }
  const { estimateId } = await request(route + '/suite/estimate', 'POST', options)
  const { job } = await request(route + '/suite', 'POST', { ...options, estimateId }, 202)
  const done = await waitJob(project.id, job.id)
  assert.equal(done.job.status, 'completed')
  assert.equal(writes, 2)
  assert.equal(calls, 1)
  assert.equal(done.project.usage.length, 1)
  assert.equal(done.project.candidatePortraitId, done.project.portraits[0].id)
})

test('整套分镜无法落盘时停止后续生图，终态写入恢复后保留已有草稿', async (t) => {
  const { store, request, waitJob } = await fixture(t, { seed: true })
  const [project] = store.listProjects()
  const route = '/projects/' + project.id
  const calls = []
  const baseUrl = await listen(t, async (req, res) => {
    const body = JSON.parse(await readBody(req))
    calls.push(body.model)
    if (body.model !== 'planner') return json(res, { error: { message: '不应发出生图请求' } }, 400)
    const { stickers } = JSON.parse(body.messages.at(-1).content)
    const designs = Object.fromEntries(
      stickers.map(({ id }) => [id, { start: '站好', action: '抬爪', peak: '挥手', loop: '放下' }]),
    )
    json(res, { choices: [{ message: { content: JSON.stringify(designs) } }] })
  })
  await request('/settings', 'PUT', {
    chat: { baseUrl, model: 'planner' },
    image: { baseUrl, model: 'draw', protocol: 'chat-completions' },
  })
  let attempts = 0
  interceptWrites(t, store, project, (job) => {
    if (
      job.status === 'running' &&
      job.items.some((item) => item.phase === 'design' && item.status === 'completed')
    ) {
      attempts++
      throw new Error('不可保存的内部路径')
    }
  })
  const options = { mode: 'trial', animated: true, retries: 1 }
  const { estimateId } = await request(route + '/suite/estimate', 'POST', options)
  const { job } = await request(route + '/suite', 'POST', { ...options, estimateId }, 202)
  const done = await waitJob(project.id, job.id)
  assert.equal(done.job.status, 'failed')
  assert.match(done.job.error, /未能保存/)
  assert.doesNotMatch(done.job.error, /内部路径/)
  assert.equal(attempts, 2)
  assert.deepEqual(calls, ['planner'])
  const disk = await store.readJson('projects/' + project.id + '/project.json')
  assert.equal(Object.keys(disk.animationDrafts).length, 3)
  assert.deepEqual(disk.jobs, done.project.jobs)
})

test('终态持续写入失败时保留上次版本和已完成项，下一份作品仍能执行', async (t) => {
  const { store, runner, request, waitJob } = await fixture(t)
  const project = await store.createProject({ textMode: 'text-only' })
  const next = await store.createProject({ textMode: 'text-only' })
  const visited = []
  t.mock.method(runner, 'runItem', async ({ job }) => {
    visited.push(job.projectId)
  })
  const log = t.mock.method(console, 'error', () => {})
  let attempts = 0
  interceptWrites(t, store, project, (job) => {
    if (job.status === 'queued' || job.status === 'running') return
    attempts++
    throw new Error('模拟本地路径泄露')
  })
  const failed = await runner.create(project, parameters)
  const succeeded = await runner.create(next, parameters)
  const done = await waitJob(next.id, succeeded.id)
  assert.equal(done.job.status, 'completed')
  assert.equal(attempts, 2)
  assert.deepEqual(visited, [project.id, next.id])
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /未能保存任务结果/)
  assert.doesNotMatch(failed.error, /模拟本地路径泄露/)
  assert.equal(failed.items[0].status, 'completed')
  assert.equal(failed.succeeded, 1)
  assert.ok(failed.finishedAt)
  assert.equal(log.mock.callCount(), 1)
  const saved = await store.readJson('projects/' + project.id + '/project.json')
  assert.equal(saved.jobs[0].status, 'running')
  assert.deepEqual(saved.jobs[0].items, failed.items)
  assert.equal(project.revision, saved.revision)
  const progress = await request('/projects/' + project.id + '/progress')
  assert.equal(progress.revision, saved.revision)
  assert.equal(progress.activeJobId, undefined)
  assert.equal(runner.controllers.size, 0)
  assert.equal(runner.pendingWrites.size, 0)
})

test('取消运行中任务后重试保存原终态，保留已完成项且不处理剩余项', { timeout: 8000 }, async (t) => {
  const { store, runner, request, waitJob } = await fixture(t)
  const project = await store.createProject({ textMode: 'text-only' })
  const started = Promise.withResolvers()
  const run = t.mock.method(runner, 'runItem', async ({ controller }, item) => {
    if (item.id !== '02') return
    started.resolve()
    await new Promise((resolve) =>
      controller.signal.addEventListener('abort', resolve, { once: true }),
    )
    controller.signal.throwIfAborted()
  })
  let attempts = 0
  interceptWrites(t, store, project, (job) => {
    if (job.status === 'cancelled' && ++attempts === 1) throw new Error('暂时不可写')
  })
  const job = await runner.create(project, { kind: 'stickers', ids: ['01', '02', '03'] })
  await started.promise
  await request('/projects/' + project.id + '/jobs/' + job.id + '/cancel', 'POST')
  const done = await waitJob(project.id, job.id)
  assert.equal(done.job.status, 'cancelled')
  assert.equal(done.job.progress, 1)
  assert.equal(done.job.succeeded, 1)
  assert.deepEqual(
    done.job.items.map((item) => item.status),
    ['completed', 'cancelled', 'cancelled'],
  )
  assert.equal(run.mock.callCount(), 2)
  assert.equal(attempts, 2)
  const saved = await store.readJson('projects/' + project.id + '/project.json')
  assert.deepEqual(saved.jobs, done.project.jobs)
  assert.equal(saved.revision, project.revision)
})

test('取消排队任务持续写入失败时接口报告错误，既不发布新版本也不再执行该任务', async (t) => {
  const { store, runner, request } = await fixture(t)
  const project = await store.createProject({ textMode: 'text-only' })
  const drain = t.mock.method(runner, 'drain', async () => {})
  const run = t.mock.method(runner, 'runItem', async () => {})
  const job = await runner.create(project, parameters)
  const revision = project.revision
  let attempts = 0
  interceptWrites(t, store, project, () => {
    attempts++
    throw new Error('模拟本地路径泄露')
  })
  const route = '/projects/' + project.id
  const result = await request(route + '/jobs/' + job.id + '/cancel', 'POST', {}, 500)
  assert.equal(attempts, 2)
  assert.match(result.error, /未能保存任务结果/)
  assert.doesNotMatch(result.error, /模拟本地路径泄露/)
  const current = await request(route)
  assert.equal(current.jobs[0].status, 'failed')
  assert.equal(current.jobs[0].error, result.error)
  assert.equal(current.revision, revision)
  assert.equal(runner.pendingWrites.size, 0)
  assert.equal(runner.controllers.size, 0)
  drain.mock.restore()
  await runner.drain('local')
  assert.equal(run.mock.callCount(), 0)
})

test('宫格单项进度连续保存失败时停止后续处理，保留已完成项和原错误', async (t) => {
  const { store, runner, request, waitJob } = await fixture(t)
  const project = await store.createProject({ count: 8 })
  project.portraits.push({ id: 'portrait' })
  project.selectedPortraitId = 'portrait'
  project.characterLocked = true
  await request('/settings', 'PUT', {
    image: { baseUrl: 'http://127.0.0.1:9999', batchMode: 'grid', supportsEdits: false },
  })
  const image = t.mock.method(runner, 'image', async () => Buffer.from(dogSvg()))
  const cells = t.mock.method(runner, 'saveGridCell', async (_context, item) => {
    if (item.id === '01') throw new Error('单格原始错误')
  })
  let attempts = 0
  interceptWrites(t, store, project, (job) => {
    if (job.status !== 'running' || job.progress < 2) return
    attempts++
    throw new Error('持续不可写')
  })
  const { job } = await confirmedJob(request, project.id, {
    kind: 'stickers',
    ids: ['01', '02', '03'],
  })
  const done = await waitJob(project.id, job.id)
  assert.equal(done.job.status, 'failed')
  assert.match(done.job.error, /未能保存任务结果/)
  assert.equal(done.job.progress, 2)
  assert.equal(done.job.succeeded, 1)
  assert.equal(done.job.items[0].error, '单格原始错误')
  assert.equal(done.job.items[1].status, 'completed')
  assert.equal(done.job.items[2].status, 'failed')
  assert.equal(attempts, 2)
  assert.equal(image.mock.callCount(), 1)
  assert.equal(cells.mock.callCount(), 2)
})

test('关服中止在途生图、保留排队任务，重启后可续跑剩余项', { timeout: 10000 }, async (t) => {
  const { runner, request, store, waitJob } = await fixture(t)
  const current = await store.createProject({ count: 8 })
  const queued = await store.createProject({ count: 8 })
  current.plan = characterPlan()
  queued.plan = characterPlan()
  const portrait = await store.asset(current.id, 'portrait.png', Buffer.from(dogSvg()))
  current.portraits.push(portrait)
  current.selectedPortraitId = portrait.id
  current.characterLocked = true
  const started = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let calls = 0
  const baseUrl = await listen(t, async (incoming, response) => {
    await readBody(incoming)
    if (++calls === 1)
      return json(response, { data: [{ b64_json: Buffer.from(dogSvg()).toString('base64') }] })
    response.once('close', closed.resolve)
    started.resolve()
  })
  await request('/settings', 'PUT', {
    image: { baseUrl, supportsEdits: false, batchMode: 'single' },
  })
  const { job } = await confirmedJob(request, current.id, {
    kind: 'stickers',
    ids: ['01', '02', '03'],
  })
  await started.promise
  const pending = await confirmedJob(request, queued.id, { kind: 'portrait' })
  assert.equal(pending.job.status, 'queued')
  runner.interrupt()
  runner.interrupt()
  assert.equal(runner.queue.length, 0)
  assert.ok(runner.controllers.get(job.id).signal.aborted)
  await closed.promise
  const done = await waitJob(current.id, job.id)
  assert.equal(done.job.status, 'failed')
  assert.equal(done.job.interrupted, true)
  assert.equal(done.job.calls, 2)
  assert.equal(done.job.succeeded, 1)
  assert.equal(done.job.items[0].status, 'completed')
  assert.equal(done.job.items[1].status, 'failed')
  assert.equal(done.job.items[2].status, 'failed')
  assert.equal(calls, 2)
  assert.equal(runner.running, false)
  assert.equal(runner.controllers.size, 0)
  const disk = await store.readJson('projects/' + queued.id + '/project.json')
  assert.equal(disk.jobs[0].status, 'queued')
  const restarted = await new Store(store.directory, { env: {} }).initialize()
  const restored = restarted.getProject(current.id)
  assert.equal(restored.jobs[0].interrupted, true)
  assert.equal(restored.stickers['01'].png.id, done.project.stickers['01'].png.id)
  assert.ok((await restarted.readAsset(current.id, restored.stickers['01'].png)).length)
  const next = new JobRunner(restarted)
  assert.deepEqual(next.resumePlan(restored, job.id).parameters.ids, ['02', '03'])
  const waiting = restarted.getProject(queued.id)
  assert.equal(waiting.jobs[0].interrupted, true)
  assert.equal(next.resumePlan(waiting, pending.job.id).parameters.kind, 'portrait')
})

test('关服拦截未启动及正在入队的任务，同时完成已请求的取消', async (t) => {
  const { runner, store } = await fixture(t)
  const [queued, writing, cancelling, fresh] = await Promise.all(
    Array.from({ length: 4 }, () => store.createProject({ textMode: 'text-only' })),
  )
  const run = t.mock.method(runner, 'runItem', async () => {})
  await runner.create(queued, parameters)
  const admission = runner.create(writing, parameters)
  const other = runner.create(cancelling, parameters)
  const cancel = runner.cancel(cancelling, cancelling.jobs[0].id)
  runner.interrupt()
  await assert.rejects(runner.create(fresh, parameters), { status: 503 })
  await Promise.all([admission, other, cancel])
  await nextTurn()
  assert.equal(run.mock.callCount(), 0)
  assert.equal(fresh.jobs.length, 0)
  assert.equal(runner.queue.length, 0)
  assert.equal(runner.controllers.size, 0)
  assert.equal(runner.pendingWrites.size, 0)
  const restarted = await new Store(store.directory, { env: {} }).initialize()
  for (const project of [queued, writing]) {
    const job = restarted.getProject(project.id).jobs[0]
    assert.equal(job.interrupted, true)
    assert.equal(job.startedAt, undefined)
  }
  const cancelled = restarted.getProject(cancelling.id).jobs[0]
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.interrupted, undefined)
})

test('关服保留已完成的最后一项和用户主动取消的结果', { timeout: 8000 }, async (t) => {
  const { runner, store, request, waitJob } = await fixture(t)
  const completed = await store.createProject({ textMode: 'text-only' })
  const cancelled = await store.createProject({ count: 8 })
  cancelled.plan = characterPlan()
  await request('/settings', 'PUT', { image: { baseUrl: 'http://127.0.0.1:9999' } })
  const committed = Promise.withResolvers()
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  interceptWrites(t, store, completed, async (job) => {
    if (job.status !== 'running' || job.progress !== job.total) return
    committed.resolve()
    await release.promise
  })
  t.mock.method(runner, 'runItem', async ({ project, controller }) => {
    if (project !== cancelled) return
    started.resolve()
    await release.promise
    controller.signal.throwIfAborted()
  })
  const local = await runner.create(completed, parameters)
  const { job } = await confirmedJob(request, cancelled.id, { kind: 'portrait' })
  try {
    await Promise.all([committed.promise, started.promise])
    await runner.cancel(cancelled, job.id)
    runner.interrupt()
    assert.equal(runner.controllers.get(local.id).signal.aborted, false)
  } finally {
    release.resolve()
  }
  const done = await waitJob(completed.id, local.id)
  const stopped = await waitJob(cancelled.id, job.id)
  assert.equal(done.job.status, 'completed')
  assert.equal(done.job.interrupted, undefined)
  assert.equal(stopped.job.status, 'cancelled')
  assert.equal(stopped.job.interrupted, undefined)
})

test('关服打断整套任务的限流等待，重启后保留中断标记且不追加调用', { timeout: 8000 }, async (t) => {
  const { runner, store, request, waitJob } = await fixture(t)
  const project = await store.createProject({ count: 8 })
  project.plan = characterPlan()
  const route = '/projects/' + project.id + '/suite'
  const waiting = Promise.withResolvers()
  const touch = runner.touch.bind(runner)
  t.mock.method(runner, 'touch', (state) => {
    touch(state)
    if (state.jobs[0].items[0].detail?.includes('429')) waiting.resolve()
  })
  const run = t.mock.method(runner, 'runItem', async () => {
    throw Object.assign(new Error('限流'), { providerStatus: 429, retryAfterMs: 120_000 })
  })
  await request('/settings', 'PUT', { image: { baseUrl: 'http://127.0.0.1:9999' } })
  const options = { mode: 'trial', retries: 1 }
  const { estimateId } = await request(route + '/estimate', 'POST', options)
  const { job } = await request(route, 'POST', { ...options, estimateId }, 202)
  await waiting.promise
  runner.interrupt()
  const done = await waitJob(project.id, job.id)
  assert.equal(run.mock.callCount(), 1)
  assert.equal(done.job.interrupted, true)
  assert.equal(done.job.status, 'failed')
  const restarted = await new Store(store.directory, { env: {} }).initialize()
  assert.deepEqual(restarted.getProject(project.id).jobs[0], done.job)
})
