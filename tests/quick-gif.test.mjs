import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import sharp from 'sharp'
import { createApp } from '../server/index.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import {
  fixture,
  listen,
  json,
  quotedQuickGif,
  quotedQuickGifPreview,
  quotedQuickGifRetry,
  readBody,
} from './helpers.mjs'

async function waitForJob(request, status) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = await request('/quick-gif/jobs/latest')
    if (job.status === status) return job
    if (status === 'completed' && job.status === 'failed') assert.fail(job.error)
    await wait(30)
  }
  assert.fail('未等到单张动图达到 ' + status)
}

test('单张动图按已核对的设置启动和重试，保留旧版无版本请求', async (t) => {
  const { request } = await fixture(t)
  const png = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const models = []
  const baseUrl = await listen(t, async (incoming, response) => {
    models.push(JSON.parse(await readBody(incoming)).model)
    if (models.length === 1) return json(response, { error: { message: '底图生成失败' } }, 503)
    json(response, { data: [{ b64_json: png.toString('base64') }] })
  })
  const first = await request('/settings', 'PUT', { image: { baseUrl, model: 'first' } })
  await request('/settings', 'PUT', {
    baseVersion: first.version,
    profileAction: { type: 'create', name: '备用' },
  })
  const current = await request('/settings', 'PUT', { image: { baseUrl, model: 'second' } })
  const input = { prompt: '摇晃的柴犬', gifMode: 'motion', frames: 4 }
  for (const route of ['/quick-gif', '/quick-gif/jobs']) {
    const conflict = await request(route, 'POST', { ...input, settingsVersion: first.version }, 409)
    assert.match(conflict.error, /模型配置已更新/)
  }
  assert.equal(await request('/quick-gif/jobs/latest'), null)
  assert.deepEqual(models, [])

  const job = await quotedQuickGif(request, { ...input, settingsVersion: current.version })
  const failed = await waitForJob(request, 'failed')
  assert.deepEqual(failed.retryEstimate, { imageCalls: 1, planningCalls: 0 })
  const repriced = await request('/settings', 'PUT', { pricing: { image: 0.3 } })
  const retry = '/quick-gif/jobs/' + job.id + '/retry'
  await request(retry, 'POST', { settingsVersion: current.version }, 409)
  assert.deepEqual(await request('/quick-gif/jobs/latest'), failed)
  assert.deepEqual(models, ['second'])
  await quotedQuickGifRetry(request, job.id, { settingsVersion: repriced.version })
  assert.equal((await waitForJob(request, 'completed')).id, job.id)

  const legacy = await quotedQuickGifPreview(request, input, { Accept: 'application/json' })
  assert.match(legacy.preview, /^data:image\/gif;base64,/)
  assert.deepEqual(models, ['second', 'second', 'second'])
})

test('单张动图底图检查点跨服务重启保留，重试直接绘制分镜并能逐帧复核', async (t) => {
  const { base, request, dataDirectory, store } = await fixture(t)
  const bottom = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const poses = await Promise.all(
    [
      [63, 118],
      [78, 95],
      [124, 75],
      [151, 55],
    ].map(([x, y]) =>
      sharp(
        Buffer.from(
          `<svg width="200" height="200"><ellipse cx="100" cy="108" rx="38" ry="43" fill="#ffaa66"/><circle cx="${x}" cy="${y}" r="17" fill="#723312"/><circle cx="88" cy="100" r="3" fill="#222"/></svg>`,
        ),
      )
        .png()
        .toBuffer(),
    ),
  )
  const storyboard = await sharp({
    create: { width: 800, height: 400, channels: 4, background: 'white' },
  })
    .composite(
      Array.from({ length: 8 }, (_, index) => ({
        input: poses[Math.floor(index / 2)],
        left: 200 * (index % 4),
        top: 200 * Math.floor(index / 4),
      })),
    )
    .png()
    .toBuffer()
  let edits = 0
  let generations = 0
  let receivedEdit
  const firstEdit = new Promise((resolve) => {
    receivedEdit = resolve
  })
  let allowEdit
  const sendFailure = new Promise((resolve) => {
    allowEdit = resolve
  })
  const gateway = await listen(t, async (incoming, response) => {
    await readBody(incoming)
    if (incoming.url.endsWith('/generations')) {
      generations++
      json(response, { data: [{ b64_json: bottom.toString('base64') }] })
    } else if (++edits === 1) {
      receivedEdit()
      await sendFailure
      json(response, { error: { message: '模拟分镜失败' } }, 502)
    } else json(response, { data: [{ b64_json: storyboard.toString('base64') }] })
  })
  await request('/settings', 'PUT', { image: { baseUrl: gateway } })
  const input = { prompt: '抬爪再放下的柴犬', gifMode: 'storyboard', frames: 8 }
  assert.equal(await request('/quick-gif/jobs/latest'), null)
  const started = await quotedQuickGif(request, input)
  try {
    const reachedEdit = await Promise.race([firstEdit, wait(6000, false, { ref: false })])
    assert.notEqual(reachedEdit, false, '底图生成未进入分镜阶段')
    const current = await request('/quick-gif/jobs/latest')
    assert.equal(current.id, started.id)
    assert.equal(current.stage, 'drawing')
    await request('/quick-gif/jobs', 'POST', input, 409)
  } finally {
    allowEdit()
  }
  const failed = await waitForJob(request, 'failed')
  assert.match(failed.error, /模拟分镜失败/)
  const checkpoint = await store.readJson('quick-gif/job.json')
  assert.equal(checkpoint.hasSource, true)
  assert.ok(checkpoint.animation)
  assert.equal((await fetch(base + '/api/quick-gif/jobs/' + started.id + '/result')).status, 404)

  // Reload the service with the same isolated data to recover the previous task.
  const reloaded = await createApp({
    dataDirectory: path.join(dataDirectory, '.data'),
    env: {},
  })
  const restartedBase = await listen(t, reloaded.app)
  const restarted = async (url, method = 'GET', expected = 200) => {
    const response = await fetch(restartedBase + '/api' + url, { method })
    assert.equal(response.status, expected)
    return response.json()
  }
  assert.equal((await restarted('/quick-gif/jobs/latest')).id, started.id)
  const requote = await restarted('/quick-gif/jobs/' + started.id + '/retry/estimate', 'POST')
  const retried = await fetch(restartedBase + '/api/quick-gif/jobs/' + started.id + '/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ estimateId: requote.estimateId }),
  })
  assert.equal(retried.status, 202)
  const completed = await waitForJob(restarted, 'completed')
  assert.deepEqual([generations, edits], [1, 2])
  const gif = Buffer.from(await (await fetch(restartedBase + completed.resultUrl)).arrayBuffer())
  const meta = await sharp(gif, { animated: true }).metadata()
  assert.equal(meta.pages, 8)
  const review = await restarted(completed.resultUrl.slice(4) + '/frames')
  assert.deepEqual(review.repeated, [2, 4, 6, 8])
  const first = await fetch(restartedBase + completed.resultUrl + '/frames?frame=1')
  const last = await fetch(restartedBase + completed.resultUrl + '/frames?frame=8')
  assert.match(first.headers.get('content-type'), /image\/png/)
  assert.notDeepEqual(await first.arrayBuffer(), await last.arrayBuffer())
  assert.equal((await fetch(restartedBase + completed.resultUrl + '/frames?frame=9')).status, 404)
})

test('新任务失败或取消、窗口重开和进程重启均可取回上次 GIF', async (t) => {
  const { base, request, store } = await fixture(t)
  const png = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const options = {
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
    gifMode: 'motion',
    frames: 4,
  }
  await request('/quick-gif/jobs', 'POST', options, 202)
  const a = await waitForJob(request, 'completed')
  const original = Buffer.from(await (await fetch(base + a.resultUrl)).arrayBuffer())
  assert.ok(original.length > 0)
  const blank = await sharp({
    create: { width: 240, height: 240, channels: 4, background: 'white' },
  })
    .png()
    .toBuffer()
  await request(
    '/quick-gif/jobs',
    'POST',
    { ...options, dataUrl: 'data:image/png;base64,' + blank.toString('base64') },
    202,
  )
  const failed = await waitForJob(request, 'failed')
  assert.equal(failed.lastSuccessfulUrl, a.resultUrl)
  const restarted = await createApp({ dataDirectory: store.directory, env: {} })
  const restartedBase = await listen(t, restarted.app)
  assert.deepEqual(
    Buffer.from(await (await fetch(restartedBase + a.resultUrl)).arrayBuffer()),
    original,
  )
  const gate = Promise.withResolvers()
  t.after(() => gate.resolve())
  const mock = await listen(t, async (req, res) => {
    await readBody(req)
    await gate.promise
    json(res, { error: 'cancelled' }, 503)
  })
  await request('/settings', 'PUT', { image: { baseUrl: mock } })
  const running = await quotedQuickGif(request, { ...options, gifMode: 'ai', frames: 16 })
  try {
    await request('/quick-gif/jobs/' + running.id + '/cancel', 'POST')
    const cancelled = await waitForJob(request, 'cancelled')
    assert.deepEqual(cancelled.retryEstimate, { imageCalls: 16, planningCalls: 0 })
    assert.equal(cancelled.frames, 16)
    assert.equal(cancelled.lastSuccessfulUrl, a.resultUrl)
    assert.deepEqual(Buffer.from(await (await fetch(base + a.resultUrl)).arrayBuffer()), original)
  } finally {
    gate.resolve()
  }
  await request('/quick-gif/jobs', 'POST', options, 202)
  const replacement = await waitForJob(request, 'completed')
  assert.notEqual(replacement.id, a.id)
  assert.equal((await fetch(base + a.resultUrl)).status, 404)
})

test('独立逐帧末帧失败：重试显示原任务的十六次请求，并与真实请求数一致', async (t) => {
  const { request } = await fixture(t)
  const poses = await Promise.all(
    [0, 4, 5, 6, 7, 8, 10, 13].map((n) =>
      sharp(Buffer.from(dogSvg(n)))
        .png()
        .toBuffer(),
    ),
  )
  const png = poses[0]
  let edits = 0
  const gateway = await listen(t, async (req, res) => {
    await readBody(req)
    assert.equal(req.url, '/images/edits')
    if (++edits === 16) json(res, { error: { message: '最后一帧测试故障' } }, 503)
    else json(res, { data: [{ b64_json: poses[(edits - 1) % poses.length].toString('base64') }] })
  })
  await request('/settings', 'PUT', { image: { baseUrl: gateway, supportsEdits: true } })
  const started = await quotedQuickGif(request, {
    gifMode: 'ai',
    frames: 16,
    prompt: '抬起左爪',
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
  })
  const failed = await waitForJob(request, 'failed')
  assert.equal(edits, 16)
  assert.match(failed.error, /最后一帧测试故障/)
  assert.deepEqual(
    [failed.gifMode, failed.frames, failed.retryEstimate],
    ['ai', 16, { imageCalls: 16, planningCalls: 0 }],
  )
  await quotedQuickGifRetry(request, started.id)
  const recovered = await waitForJob(request, 'completed')
  assert.equal(recovered.id, started.id)
  assert.equal(edits - 16, failed.retryEstimate.imageCalls)
})
