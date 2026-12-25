import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { animationSignature } from '../server/versions.mjs'
import { fixture, json, listen, readBody } from './helpers.mjs'
import { characterPlan, storyboardSheet } from './sticker-fixtures.mjs'

const plan = characterPlan(8)
const animation = { start: '收起爪子', action: '抬起右爪', peak: '高高挥爪', loop: '慢慢放下' }
const brief = '制作一套围着薄荷绿围巾的柴犬表情'

// Count requests at the provider, including failures, independently of the job ledger.
async function suiteFixture(t, { seed = false } = {}) {
  const { base, store, request, waitJob } = await fixture(t, { seed })
  const project = seed ? store.listProjects()[0] : await store.createProject({ count: 8 })
  const route = '/projects/' + project.id
  const calls = []
  const model = { failures: 0, issues: () => [] }
  const poses = [0, 4, 5, 6, 7, 8, 10, 13]
  let drawn = 0
  const baseUrl = await listen(t, async (incoming, response) => {
    const body = JSON.parse(await readBody(incoming))
    const content = body.messages.at(-1).content
    calls.push({ model: body.model, content })
    if (body.model === 'image-fixture') {
      const prompt = content[0].text
      if (model.gridTimeout && prompt.includes('sprite sheet'))
        return json(response, { error: { message: '模拟宫格超时' } }, 504)
      const storyboard = prompt.includes('keyframe sheet')
      if (storyboard && model.failures > 0) {
        model.failures--
        return json(response, { error: { message: '模拟分镜生成失败' } }, 503)
      }
      const portrait = content.length === 1
      const bytes = storyboard
        ? await storyboardSheet(8)
        : await sharp(Buffer.from(dogSvg(portrait ? 0 : poses[drawn++])))
            .png()
            .toBuffer()
      return json(response, { data: [{ b64_json: bytes.toString('base64') }] })
    }
    let result
    if (body.model === 'vision-fixture') result = { issues: model.issues(content) }
    else if (content.includes(brief)) result = { reply: '已起草清单', plan }
    else {
      const { stickers } = JSON.parse(content)
      result = Object.fromEntries(stickers.map(({ id }) => [id, model.designs?.[id] ?? animation]))
    }
    json(response, { choices: [{ message: { content: JSON.stringify(result) } }] })
  })
  await request('/settings', 'PUT', {
    chat: { baseUrl, model: 'chat-fixture' },
    image: { baseUrl, model: 'image-fixture', protocol: 'chat-completions' },
    vision: { baseUrl, model: 'vision-fixture' },
    pricing: { currency: 'CNY', chat: 0.1, image: 0.2, vision: 0.05 },
  })
  const estimate = (options) => request(route + '/suite/estimate', 'POST', options)
  const submit = (options, estimateId, status = 202) =>
    request(route + '/suite', 'POST', { ...options, estimateId }, status)
  async function run(options) {
    const quote = await estimate(options)
    assert.deepEqual(quote.errors, [])
    const start = calls.length
    const { job } = await submit(options, quote.estimateId)
    const done = await waitJob(project.id, job.id)
    assert.equal(done.job.estimatedCalls, quote.maximum)
    assert.equal(done.job.calls, calls.length - start)
    assert.ok(done.job.calls <= quote.maximum)
    return done
  }
  return { base, route, request, estimate, submit, run, calls, model }
}

test('整套报价按模型计价，超出预算、缺少确认、报价过期均不创建任务或调用模型', async (t) => {
  const { route, request, calls, estimate, submit } = await suiteFixture(t)
  const options = { mode: 'full', brief, retries: 2, vision: true, limit: 22 }
  const quote = await estimate(options)
  assert.deepEqual(quote.calls, { chat: 2, image: 19, vision: 2 })
  assert.equal(quote.maximum, 23)
  assert.equal(quote.cost.total, 4.1)
  assert.match(quote.errors.join(' '), /上限|预算/)
  await submit(options, quote.estimateId, 400)
  const allowed = { ...options, limit: 23 }
  await submit(allowed, undefined, 409)
  await submit(allowed, quote.estimateId, 409)
  const current = await estimate(allowed)
  assert.deepEqual(current.errors, [])
  await request('/settings', 'PUT', { pricing: { image: 0.3 } })
  const repriced = await submit(allowed, current.estimateId, 409)
  assert.equal(repriced.estimate.cost.total, 6)
  await request('/settings', 'PUT', { image: { model: 'image-updated' } })
  const changed = await submit(allowed, repriced.estimate.estimateId, 409)
  assert.equal(changed.estimate.models.image.model, 'image-updated')
  const project = await request(route)
  assert.deepEqual(project.jobs, [])
  assert.deepEqual(project.usage, [])
  assert.equal(calls.length, 0)
})

test('先试做定妆候选，采用后试做三张静态图，整套生成仅补齐其余五张', async (t) => {
  const { route, request, calls, estimate, run } = await suiteFixture(t)
  await request(route + '/plan', 'PUT', plan)
  const trial = { mode: 'trial', animated: false }
  const portrait = await run(trial)
  assert.equal(portrait.job.status, 'completed')
  assert.equal(portrait.project.characterLocked, false)
  assert.ok(portrait.project.candidatePortraitId)
  assert.deepEqual(portrait.project.stickers, {})
  assert.ok((await estimate(trial)).errors.length)
  await request(route + '/lock', 'POST', { portraitId: portrait.project.candidatePortraitId })
  const samples = await run(trial)
  assert.equal(samples.job.status, 'completed', JSON.stringify(samples.job.items))
  const selected = Object.keys(samples.project.stickers)
  assert.equal(selected.length, 3)
  const full = { mode: 'full', animated: false }
  const remaining = await estimate(full)
  assert.equal(remaining.calls.image, 5)
  assert.deepEqual(
    remaining.targets.filter(({ phase }) => phase === 'stickers').map(({ id }) => id),
    plan.stickers.map(({ id }) => id).filter((id) => !selected.includes(id)),
  )
  const finished = await run(full)
  assert.equal(finished.job.status, 'completed', JSON.stringify(finished.job.items))
  assert.equal(Object.keys(finished.project.stickers).length, 8)
  for (const id of selected)
    assert.equal(finished.project.stickers[id].png.id, samples.project.stickers[id].png.id)
  assert.ok(Object.values(finished.project.stickers).every((state) => !state.gif))
  assert.equal((await estimate(full)).maximum, 0)
  assert.equal(calls.length, 9)
})

test('主题自动起草后采用定妆，批量设计写回清单并生成八帧动图', async (t) => {
  const { run, calls, model } = await suiteFixture(t)
  model.designs = {
    '02': { ...animation, pace: 'gentle' },
    '03': { ...animation, pace: 'brisk' },
    '04': { ...animation, pace: 'slow' },
    '05': { ...animation, pace: 'fastest' },
  }
  const { project, job } = await run({ mode: 'full', brief, frames: 8 })
  assert.equal(job.status, 'completed', JSON.stringify(job.items))
  assert.equal(project.plan.name, plan.name)
  assert.equal(project.plan.character, plan.character)
  assert.equal(project.characterLocked, true)
  assert.equal(project.selectedPortraitId, project.portraits[0].id)
  assert.equal(project.candidatePortraitId, null)
  const chats = calls.filter((call) => call.model === 'chat-fixture')
  assert.equal(chats.length, 2)
  assert.ok(chats[0].content.includes(brief))
  assert.equal(JSON.parse(chats[1].content).stickers.length, 8)
  assert.equal(calls.length, 19)
  assert.deepEqual(project.animationDrafts, {})
  for (const item of project.plan.stickers) {
    const { gif, png } = project.stickers[item.id]
    const ms = { '02': 1400, '03': 800, '04': 1800 }[item.id] ?? 1000
    assert.equal(
      gif.inspection.delays.reduce((sum, value) => sum + value, 0),
      ms,
    )
    assert.deepEqual(item.animation, ms === 1000 ? animation : model.designs[item.id])
    assert.equal(gif.animationSignature, animationSignature(item.animation))
    assert.equal(gif.frames, 8)
    assert.equal(gif.sourcePngId, png.id)
    assert.equal(png.sourcePortraitId, project.selectedPortraitId)
  }
})

test('整套宫格请求超时只重发一次整组，不把八格拆成八个收费请求', async (t) => {
  const { run, route, request, calls, model } = await suiteFixture(t)
  await request(route + '/plan', 'PUT', plan)
  await request('/settings', 'PUT', { image: { batchMode: 'grid' } })
  model.gridTimeout = true
  const result = await run({ mode: 'full', animated: false, retries: 3 })
  assert.equal(result.job.status, 'partial')
  assert.equal(result.job.progress, result.job.total)
  const stickers = result.job.items.filter((item) => item.phase === 'stickers')
  assert.equal(stickers.length, 8)
  assert.ok(stickers.every((item) => item.status === 'failed' && item.error.includes('504')))
  assert.equal(calls.length, 3) // portrait and two attempts at the same sheet
  assert.equal(calls[1].content[0].text, calls[2].content[0].text)
  assert.equal(result.project.usage.filter((item) => item.status === 504).length, 2)
})

test('并发制作中两张动图失败时按预算重试一张，续跑只绘制未完成项并复用分镜', async (t) => {
  const { run, estimate, model, calls } = await suiteFixture(t)
  model.failures = 2
  const first = await run({ mode: 'full', brief, retries: 1, limit: 20, parallel: 3 })
  assert.equal(first.job.status, 'partial', JSON.stringify(first.job.items))
  assert.equal(first.job.calls, 20)
  assert.equal(first.job.progress, first.job.total)
  assert.equal(first.job.succeeded, first.job.total - 1)
  const failed = first.job.items.filter((item) => item.status === 'failed')
  assert.equal(failed.length, 1)
  assert.equal(failed[0].phase, 'gif')
  const id = failed[0].id
  assert.deepEqual(first.project.animationDrafts[id], animation)
  assert.equal(first.project.stickers[id].gif, undefined)
  assert.equal(first.project.usage.filter((item) => item.status === 503).length, 2)
  const retry = { mode: 'full', limit: 1, duration: 1600 }
  const remaining = await estimate(retry)
  assert.deepEqual(remaining.calls, { chat: 0, image: 1, vision: 0 })
  assert.deepEqual(
    remaining.targets.filter((item) => item.phase === 'gif').map((item) => item.id),
    [id],
  )
  const second = await run(retry)
  assert.equal(second.job.status, 'completed', JSON.stringify(second.job.items))
  assert.equal(
    second.project.stickers[id].gif.inspection.delays.reduce((a, b) => a + b, 0),
    1600,
  )
  assert.equal(calls.length, 21)
  assert.deepEqual(second.project.animationDrafts, {})
  for (const [key, before] of Object.entries(first.project.stickers)) {
    const after = second.project.stickers[key]
    assert.equal(after.png.id, before.png.id)
    if (key === id) assert.equal(after.gif.animationSignature, animationSignature(animation))
    else assert.equal(after.gif.id, before.gif.id)
  }
})

test('视觉质检发送多帧拼图，问题定位到原帧，忽略状态与版本关联随工程备份恢复', async (t) => {
  const { base, route, request, run, calls, model } = await suiteFixture(t, { seed: true })
  const issue = { id: '03', format: 'gif', frame: 3, message: '第三帧右手位置突变' }
  let sheet
  model.issues = (content) => {
    const index = content.findIndex(({ text }) => {
      const entry = text && JSON.parse(text)
      return entry?.id === issue.id && entry.format === issue.format
    })
    if (index === -1) return []
    sheet = { metadata: JSON.parse(content[index].text), url: content[index + 1].image_url.url }
    return [issue]
  }
  const { job, project } = await run({ mode: 'review', vision: true })
  assert.equal(job.status, 'completed', JSON.stringify(job.items))
  assert.equal(calls.length, 4)
  assert.ok(calls.every(({ model }) => model === 'vision-fixture'))
  assert.equal(project.usage.filter(({ kind }) => kind === 'vision').length, calls.length)
  assert.deepEqual(sheet.metadata.frameNumbers, [1, 2, 3, 4, 5, 6, 7, 8])
  assert.match(sheet.url, /^data:image\/png;base64,/)
  const png = sharp(Buffer.from(sheet.url.split(',')[1], 'base64'))
  const { width, height } = await png.metadata()
  const size = width / 4
  assert.equal(height, size * 2)
  const tile = (left) =>
    png.clone().extract({ left, top: 0, width: size, height: size }).raw().toBuffer()
  assert.notDeepEqual(await tile(0), await tile(2 * size))
  const index = job.findings.findIndex(({ source }) => source === 'vision')
  const { png: still, gif } = project.stickers[issue.id]
  const finding = { ...issue, source: 'vision', assetId: gif.id }
  assert.deepEqual(job.findings[index], finding)
  const path = '/jobs/' + job.id + '/findings/' + index
  await request(route + path, 'PUT', { assetId: still.id, ignored: true }, 409)
  await request(route + path, 'PUT', { assetId: gif.id, ignored: true })

  const backup = await fetch(base + '/api' + route + '/backup')
  assert.equal(backup.status, 200)
  const imported = await fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: await backup.arrayBuffer(),
  })
  assert.equal(imported.status, 201)
  const restored = await imported.json()
  assert.notEqual(restored.id, project.id)
  assert.equal(restored.stickers[issue.id].gif.id, gif.id)
  assert.deepEqual(restored.jobs[0].findings[index], { ...finding, ignored: true })
  assert.deepEqual(restored.jobs[0].items, job.items)
  const shown = await request('/projects/' + restored.id + path, 'PUT', {
    assetId: gif.id,
    ignored: false,
  })
  assert.equal(shown.jobs[0].findings[index].ignored, false)
  assert.equal((await request(route)).jobs[0].findings[index].ignored, true)
  assert.equal(calls.length, 4)
})

test('视觉模型报告不存在的帧时隔离该批次，其他批次仍能定位问题', async (t) => {
  const { run, model } = await suiteFixture(t, { seed: true })
  model.issues = (content) => {
    const gif = content
      .filter(({ text }) => text)
      .map(({ text }) => JSON.parse(text))
      .find(({ format }) => format === 'gif')
    if (!gif) return []
    return [{ id: gif.id, format: 'gif', frame: gif.id === '03' ? 9 : 7, message: '画面跳动' }]
  }
  const { job, project } = await run({ mode: 'review', vision: true })
  assert.equal(job.status, 'partial')
  const failed = job.items.filter(({ status }) => status === 'failed')
  assert.equal(failed.length, 1)
  assert.match(failed[0].error, /不存在的素材或帧/)
  const findings = job.findings.filter(({ source }) => source === 'vision')
  assert.equal(findings.length, 1)
  assert.equal(findings[0].assetId, project.stickers['08'].gif.id)
  assert.equal(findings[0].frame, 7)
})
