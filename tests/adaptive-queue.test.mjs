import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { AdaptiveQueue } from '../server/adaptive-queue.mjs'
import { chatContent, generateImage } from '../server/providers.mjs'
import { initialSettings } from '../server/schemas.mjs'
import { fixture, json, listen, readBody } from './helpers.mjs'
import { characterPlan } from './sticker-fixtures.mjs'

function queue(options) {
  return new AdaptiveQueue({ signal: new AbortController().signal, touch() {}, ...options })
}

test('同一批的限流和网关故障共享冷却，迟到的成功不提前解限，恢复后逐步增加并发', async () => {
  let now = 0
  const wake = Promise.withResolvers()
  const requests = []
  const drawing = queue({
    parallel: 3,
    retries: 1,
    now: () => now,
    wait(ms) {
      assert.equal(ms, 7000)
      return wake.promise
    },
  })
  const work = Array.from({ length: 9 }, (_, id) => {
    const item = { id, phase: 'gif', label: String(id) }
    return drawing.run([item], () => {
      const pending = Promise.withResolvers()
      requests.push({ ...pending, id })
      return pending.promise
    })
  })
  const done = Promise.allSettled(work)
  await nextTurn()
  assert.equal(requests.length, 3)
  requests[0].reject(Object.assign(new Error('限流'), { providerStatus: 429, retryAfterMs: 7000 }))
  requests[1].reject(Object.assign(new Error('网关超时'), { providerStatus: 504 }))
  requests[2].resolve()
  await nextTurn()
  assert.equal(requests.length, 3)
  now = 7000
  wake.resolve()
  await nextTurn()
  assert.equal(requests.length, 4)
  requests[3].resolve()
  await nextTurn()
  assert.equal(requests.length, 5)
  requests[4].resolve()
  await nextTurn()
  assert.equal(requests.length, 7)
  requests[5].resolve()
  requests[6].resolve()
  await nextTurn()
  assert.equal(requests.length, 10)
  for (const request of requests.slice(7)) request.resolve()
  const results = await done
  assert.equal(results.filter(({ status }) => status === 'rejected').length, 1)
  assert.equal(requests.filter(({ id }) => id === 0).length, 2)
  assert.equal(new Set(requests.map(({ id }) => id)).size, 9)
})

test('冷却刚到期时新任务不能抢占早已排队的重试，恢复后按入队顺序放行', async () => {
  const wake = Promise.withResolvers()
  let now = 0
  const drawing = queue({ retries: 1, now: () => now, wait: () => wake.promise })
  const order = []
  const retry = drawing.run([{ label: '甲' }], () => {
    order.push('甲')
    if (order.length === 1) throw Object.assign(new Error('限流'), { providerStatus: 429 })
  })
  await nextTurn()
  const waiting = drawing.run([{ label: '乙' }], () => order.push('乙'))
  now = 1000
  const latest = drawing.run([{ label: '丙' }], () => order.push('丙'))
  wake.resolve()
  await Promise.all([retry, waiting, latest])
  assert.deepEqual(order, ['甲', '甲', '乙', '丙'])
})

test('宫格已经整组重试过就不再按单格付费重试，动图切边可使用剩余额度收紧构图', async () => {
  const drawing = queue({ retries: 3 })
  const group = [
    { phase: 'stickers', id: '01' },
    { phase: 'stickers', id: '02' },
  ]
  const clipped = new Error('主体疑似被宫格边界裁断')
  let attempts = 0
  await drawing.run(group, () => {
    if (++attempts === 1) throw new Error('宫格图片过小')
  })
  await assert.rejects(
    drawing.retry([group[0]], clipped, () => attempts++),
    /裁断/,
  )
  assert.equal(attempts, 2)
  const gif = { phase: 'gif', id: '01' }
  const insets = []
  await drawing.run([gif], () => {
    insets.push(drawing.compositionFixes.has(gif.id))
    if (insets.length === 1) throw clipped
  })
  assert.deepEqual(insets, [false, true])
})

test('真实 HTTP 响应保留秒数和日期 Retry-After，HTML 网关错误触发下一项退避', async (t) => {
  let calls = 0
  const settings = initialSettings({})
  settings.image.baseUrl = await listen(t, async (request, response) => {
    await readBody(request)
    calls++
    if (calls === 2) {
      response.writeHead(504, { 'Content-Type': 'text/html' })
      return response.end('Gateway timeout')
    }
    if (calls === 4) return json(response, { data: [{ b64_json: 'b2s=' }] })
    response.setHeader(
      'Retry-After',
      calls === 1 ? '7' : new Date(Date.now() + 60_000).toUTCString(),
    )
    json(response, { error: { message: '过于频繁' } }, 429)
  })
  let now = 0
  const waits = []
  const drawing = queue({
    retries: 2,
    now: () => now,
    wait(ms) {
      waits.push(ms)
      now += ms
    },
  })
  const usage = []
  const draw = () =>
    generateImage({ settings, prompt: '测试', onUsage: (entry) => usage.push(entry.status) })
  await assert.rejects(drawing.run([{ label: '甲' }], draw), /504/)
  assert.equal(calls, 2)
  const result = await drawing.run([{ label: '乙' }], draw)
  assert.equal(result.toString(), 'ok')
  assert.deepEqual(usage, [429, 504, 429, 200])
  assert.deepEqual(waits.slice(0, 2), [7000, 2000])
  assert.ok(waits[2] > 50_000 && waits[2] <= 60_000)
})

test('鉴权、余额、参数及下载错误不重发收费请求，包括服务商文本中的裁断字样', async (t) => {
  let calls = 0
  const settings = initialSettings({})
  settings.image.baseUrl = await listen(t, async (request, response) => {
    await readBody(request)
    if (request.url === '/download') return json(response, {}, 504)
    calls++
    const status = [401, 403, 400, 422][calls - 1]
    if (status) return json(response, { error: { message: '参数裁断' } }, status)
    if (calls === 5) return json(response, { error: { code: 'insufficient_quota' } }, 429)
    return json(response, { data: [{ url: settings.image.baseUrl + '/download' }] })
  })
  const drawing = queue({ retries: 3 })
  for (const status of [401, 403, 400, 422, 429, 504]) {
    const operation = () => generateImage({ settings, prompt: '测试' })
    await assert.rejects(drawing.run([{ label: '测试' }], operation), new RegExp(String(status)))
  }
  assert.equal(calls, 6)
})

test('兼容接口同时提供错误码和类型时，余额与鉴权错误既不重试也不暂停下一项', async (t) => {
  const settings = initialSettings({})
  const failures = [
    { error: { code: 429, type: 'insufficient_quota' } },
    { error: { code: 'invalid_api_key', type: 'api_error' } },
    { code: 'billing_hard_limit_reached' },
  ]
  let calls = 0
  settings.chat.baseUrl = await listen(t, async (request, response) => {
    await readBody(request)
    json(response, failures[calls++], 429)
  })
  const drawing = queue({ retries: 3, wait: () => assert.fail('不可恢复的错误不应触发冷却') })
  const operation = () => chatContent({ settings, messages: [] })
  for (let i = 0; i < failures.length; i++)
    await assert.rejects(drawing.run([{ label: '测试' }], operation), /429/)
  assert.equal(calls, failures.length)
})

test('取消立即释放等待并发空位的任务，即使首项的本地写入仍在进行', async () => {
  const controller = new AbortController()
  const drawing = queue({ signal: controller.signal, retries: 2 })
  const write = Promise.withResolvers()
  const active = drawing.attempt([{ label: '写入' }], () => write.promise)
  await nextTurn()
  const waiting = drawing.run([{ label: '等待' }], () => assert.fail('已取消的请求不能发出'))
  controller.abort()
  try {
    await assert.rejects(waiting, { name: 'AbortError' })
  } finally {
    write.resolve()
    await active
  }
})

test('请求超时即使没有重试额度，也会延后下一项并保留尝试次数', async (t) => {
  const settings = initialSettings({})
  let calls = 0
  settings.image.baseUrl = await listen(t, async (request, response) => {
    await readBody(request)
    if (++calls > 1) json(response, { data: [{ b64_json: 'b2s=' }] })
  })
  let now = 0
  const drawing = queue({
    now: () => now,
    wait: (ms) => {
      now += ms
    },
  })
  const usage = []
  const draw = () =>
    generateImage({ settings, prompt: '超时测试', onUsage: (entry) => usage.push(entry.status) })
  settings.timeoutSeconds = 0.15
  await assert.rejects(drawing.run([{ label: '甲' }], draw), /响应超时/)
  settings.timeoutSeconds = 5
  await drawing.run([{ label: '乙' }], draw)
  assert.equal(now, 1000)
  assert.equal(calls, 2)
  assert.deepEqual(usage, [0, 200])
})

test('读取响应中途超时和连续限流共用退避，两次成功后下一次限流恢复初始等待', async (t) => {
  const settings = initialSettings({})
  let calls = 0
  settings.chat.baseUrl = await listen(t, async (request, response) => {
    await readBody(request)
    calls++
    if (calls === 1) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.write('{')
      return
    }
    if ([2, 3, 6].includes(calls)) return json(response, { error: { message: '限流' } }, 429)
    json(response, { choices: [{ message: { content: '完成' } }] })
  })
  let now = 0
  const waits = []
  const chat = queue({
    retries: 2,
    now: () => now,
    wait(ms) {
      waits.push(ms)
      now += ms
    },
  })
  const request = (label) =>
    chat.run([{ label }], () => {
      settings.timeoutSeconds = calls === 0 ? 0.25 : 5
      return chatContent({ settings, messages: [] })
    })
  await assert.rejects(request('甲'), /429/)
  assert.equal(await request('乙'), '完成')
  assert.equal(await request('丙'), '完成')
  await assert.rejects(request('丁'), /429/)
  assert.equal(await request('戊'), '完成')
  assert.deepEqual(waits, [1000, 2000, 4000, 1000])
  assert.equal(calls, 7)
})

test('整套定妆在 429 等待中可取消，不消耗已报价的重试', { timeout: 8000 }, async (t) => {
  const { store, request, runner, waitJob } = await fixture(t)
  const project = await store.createProject({ count: 8 })
  const route = '/projects/' + project.id
  await request(route + '/plan', 'PUT', characterPlan(8))
  let calls = 0
  const baseUrl = await listen(t, async (incoming, response) => {
    await readBody(incoming)
    calls++
    response.setHeader('Retry-After', '120')
    json(response, { error: { message: '服务繁忙' } }, 429)
  })
  await request('/settings', 'PUT', { image: { baseUrl } })
  const options = { mode: 'trial', retries: 3, limit: 2 }
  const quote = await request(route + '/suite/estimate', 'POST', options)
  assert.deepEqual(quote.errors, [])
  assert.equal(quote.maximum, 2)
  const waiting = Promise.withResolvers()
  const touch = runner.touch.bind(runner)
  t.mock.method(runner, 'touch', (state) => {
    touch(state)
    const current = state.jobs[0].items[0]
    if (current.detail?.includes('等待')) waiting.resolve(current.detail)
  })
  const { job } = await request(
    route + '/suite',
    'POST',
    { ...options, estimateId: quote.estimateId },
    202,
  )
  try {
    assert.match(await waiting.promise, /429.*120 秒/)
  } finally {
    await request(route + '/jobs/' + job.id + '/cancel', 'POST')
  }
  const done = await waitJob(project.id, job.id)
  assert.equal(done.job.status, 'cancelled')
  assert.equal(done.job.items[0].status, 'cancelled')
  assert.equal(done.job.progress, 0)
  assert.equal(done.job.calls, 1)
  assert.equal(calls, 1)
  assert.deepEqual(
    done.project.usage.map(({ status }) => status),
    [429],
  )
})

test(
  '模型限流时其他作品可串行处理本地任务，同作品仍互斥，队列取消和完成均落盘',
  { timeout: 8000 },
  async (t) => {
    const { store, runner, request, waitJob } = await fixture(t)
    const model = await store.createProject({ count: 8 })
    const local = await store.createProject({ count: 8, textMode: 'text-only' })
    const queued = await store.createProject({ count: 8, textMode: 'text-only' })
    const modelRoute = '/projects/' + model.id
    const localRoute = '/projects/' + local.id + '/jobs'
    const queuedRoute = '/projects/' + queued.id + '/jobs'
    await request(modelRoute + '/plan', 'PUT', characterPlan(8))
    await request('/settings', 'PUT', { image: { baseUrl: 'http://127.0.0.1:9999' } })
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const waiting = Promise.withResolvers()
    const visited = []
    const touch = runner.touch.bind(runner)
    t.mock.method(runner, 'touch', (project) => {
      touch(project)
      if (project === model && project.jobs[0].items[0].detail?.includes('429')) waiting.resolve()
    })
    t.mock.method(runner, 'runItem', async ({ project }) => {
      visited.push(project.id)
      if (project === model)
        throw Object.assign(new Error('限流'), { providerStatus: 429, retryAfterMs: 120_000 })
      started.resolve()
      await release.promise
    })
    const options = { mode: 'trial', retries: 1 }
    const quote = await request(modelRoute + '/suite/estimate', 'POST', options)
    const { job } = await request(
      modelRoute + '/suite',
      'POST',
      { ...options, estimateId: quote.estimateId },
      202,
    )
    const parameters = { kind: 'stickers', ids: ['01'] }
    try {
      await waiting.promise
      const active = await request(localRoute, 'POST', parameters, 202)
      await started.promise
      await request(localRoute, 'POST', parameters, 409)
      const pending = await request(queuedRoute, 'POST', parameters, 202)
      await nextTurn()
      const cancelled = await request(queuedRoute + '/' + pending.job.id + '/cancel', 'POST')
      assert.equal(cancelled.jobs[0].status, 'cancelled')
      release.resolve()
      const done = await waitJob(local.id, active.job.id)
      assert.equal(done.job.status, 'completed')
      assert.equal(done.job.calls, 0)
      assert.equal(model.jobs[0].status, 'running')
      assert.deepEqual(visited, [model.id, local.id])
    } finally {
      release.resolve()
      await request(modelRoute + '/jobs/' + job.id + '/cancel', 'POST')
      await waitJob(model.id, job.id)
    }
    for (const project of [local, queued]) {
      const saved = await store.readJson('projects/' + project.id + '/project.json')
      assert.deepEqual(saved.jobs, project.jobs)
    }
  },
)
