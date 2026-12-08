import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import sharp from 'sharp'
import { createApp } from '../server/index.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { fixture, listen, json, readBody } from './helpers.mjs'

async function waitForJob(request, status) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = await request('/quick-gif/jobs/latest')
    if (job.status === status) return job
    if (status === 'completed' && job.status === 'failed') assert.fail(job.error)
    await wait(30)
  }
  assert.fail('未等到单张动图达到 ' + status)
}

test('单张动图底图检查点跨服务重启保留，重试直接绘制分镜并能逐帧复核', async (t) => {
  const { base, request, dataDirectory, store } = await fixture(t)
  const bottom = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const poses = await Promise.all(
    [
      [63, 118],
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
        input: poses[Math.floor(index / 4)],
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
  const started = await request('/quick-gif/jobs', 'POST', input, 202)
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
  await restarted('/quick-gif/jobs/' + started.id + '/retry', 'POST', 202)
  const completed = await waitForJob(restarted, 'completed')
  assert.deepEqual([generations, edits], [1, 2])
  const gif = Buffer.from(await (await fetch(restartedBase + completed.resultUrl)).arrayBuffer())
  const meta = await sharp(gif, { animated: true }).metadata()
  assert.equal(meta.pages, 8)
  const review = await restarted(completed.resultUrl.slice(4) + '/frames')
  assert.deepEqual(review.repeated, [2, 3, 4, 6, 7, 8])
  const first = await fetch(restartedBase + completed.resultUrl + '/frames?frame=1')
  const last = await fetch(restartedBase + completed.resultUrl + '/frames?frame=8')
  assert.match(first.headers.get('content-type'), /image\/png/)
  assert.notDeepEqual(await first.arrayBuffer(), await last.arrayBuffer())
  assert.equal((await fetch(restartedBase + completed.resultUrl + '/frames?frame=9')).status, 404)
})
