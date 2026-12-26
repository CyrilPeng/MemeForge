import assert from 'node:assert/strict'
import test from 'node:test'
import JSZip from 'jszip'
import sharp from 'sharp'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { fixture, json, listen, readBody } from './helpers.mjs'
import { storyboardSheet } from './sticker-fixtures.mjs'

const review = { mode: 'review', vision: true }
const frameIssue = {
  id: '03',
  format: 'gif',
  frame: 3,
  code: 'jump',
  confidence: 'high',
  message: '右爪突然跳到头顶',
}
const stillIssue = {
  id: '08',
  format: 'png',
  code: 'identity',
  confidence: 'medium',
  message: '围巾颜色偏红',
}

function select(report, ...messages) {
  const selections = messages.map((message) => {
    const index = report.findings.findIndex((finding) => finding.message === message)
    assert.notEqual(index, -1, message)
    return index
  })
  return { mode: 'repair', reportId: report.id, selections }
}

async function repairFixture(t, { seed = true } = {}) {
  const { base, store, request, waitJob } = await fixture(t, { seed })
  const { id } = store.listProjects()[0]
  const route = '/projects/' + id
  const provider = { issues: [], calls: [] }
  const png = await sharp(Buffer.from(dogSvg(4)))
    .png()
    .toBuffer()
  const sheet = await storyboardSheet(8)
  const baseUrl = await listen(t, async (incoming, response) => {
    const { model, messages } = JSON.parse(await readBody(incoming))
    const content = messages.at(-1).content
    const call = { model, status: 200 }
    provider.calls.push(call)
    if (model === 'vision') {
      const assets = content.filter(({ text }) => text).map(({ text }) => JSON.parse(text))
      const issues = provider.issues.filter(({ id, format }) =>
        assets.some((asset) => asset.id === id && asset.format === format),
      )
      return json(response, { choices: [{ message: { content: JSON.stringify({ issues }) } }] })
    }
    call.prompt = content[0].text
    call.references = content.filter(({ image_url }) => image_url).length
    if (provider.failOn && call.prompt.includes(provider.failOn)) {
      call.status = 503
      return json(response, { error: { message: '模拟返工失败' } }, call.status)
    }
    const bytes = call.prompt.includes('keyframe sheet') ? sheet : png
    json(response, { data: [{ b64_json: bytes.toString('base64') }] })
  })
  await request('/settings', 'PUT', {
    image: { baseUrl, model: 'image', protocol: 'chat-completions' },
    vision: { baseUrl, model: 'vision' },
    pricing: { currency: 'CNY', image: 0.2, vision: 0.05 },
  })
  const estimate = (options) => request(route + '/suite/estimate', 'POST', options)
  const submit = (options, quote, status = 202) =>
    request(route + '/suite', 'POST', { ...options, estimateId: quote.estimateId }, status)
  async function reject(options) {
    const quote = await estimate(options)
    assert.ok(quote.errors.length, JSON.stringify(options))
    await submit(options, quote, 400)
  }
  async function run(options, { concurrent = false } = {}) {
    const quote = await estimate(options)
    assert.deepEqual(quote.errors, [])
    const start = provider.calls.length
    let result
    if (concurrent) {
      const send = () =>
        fetch(base + '/api' + route + '/suite', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...options, estimateId: quote.estimateId }),
        })
      const replies = await Promise.all([send(), send()])
      assert.deepEqual(replies.map(({ status }) => status).sort(), [202, 409])
      result = await replies.find(({ status }) => status === 202).json()
    } else result = await submit(options, quote)
    const { project, job } = await waitJob(id, result.job.id)
    const calls = provider.calls.slice(start)
    const ledger = project.usage.filter((record) => record.jobId === job.id)
    assert.equal(job.estimatedCalls, quote.maximum)
    assert.equal(job.calls, calls.length)
    assert.ok(calls.length <= quote.maximum)
    assert.equal(job.progress, job.total)
    assert.deepEqual(
      ledger.map(({ model, status }) => [model, status]).reverse(),
      calls.map(({ model, status }) => [model, status]),
    )
    for (const model of ['vision', 'image'])
      assert.ok(calls.filter((call) => call.model === model).length <= quote.calls[model])
    return { project, job, quote, images: calls.filter((call) => call.model === 'image') }
  }
  const decide = async (candidate, action, status = 200, projectRoute = route) =>
    request(
      projectRoute + '/repair-candidates/' + candidate.asset.id,
      'PUT',
      {
        action,
        originalId: candidate.originalId,
        revision: (await request(projectRoute)).revision,
      },
      status,
    )
  return { base, route, request, provider, estimate, submit, run, reject, decide }
}

test('循环断点的帧号只定位接缝，返工重绘整段并保留时序与原稿', async (t) => {
  const { route, request, provider, run } = await repairFixture(t)
  const message = '末帧回到首帧时道具突然清空，首尾跳变，请保留原物件。'
  provider.issues = [{ ...frameIssue, frame: 1, code: 'loop', message }]
  const { job } = await run(review)
  const original = (await request(route)).stickers['03'].gif
  const { project, quote, images } = await run(select(job, message))
  assert.equal(quote.targets[0].method, 'storyboard')
  assert.equal(images.length, 1)
  assert.ok(images[0].prompt.includes(message))
  const [candidate] = project.repairCandidates
  assert.equal(candidate.method, 'storyboard')
  assert.equal(candidate.frame, undefined)
  assert.deepEqual(candidate.asset.inspection.delays, original.inspection.delays)
  assert.equal(project.stickers['03'].gif.id, original.id)
})

async function exportedImages(base, route) {
  const response = await fetch(base + '/api' + route + '/export?ids=03,08&captions=off')
  assert.equal(response.status, 200)
  const zip = await JSZip.loadAsync(await response.arrayBuffer())
  const files = new Map()
  for (const entry of zip.file(/\.(png|gif)$/))
    files.set(entry.name, await entry.async('nodebuffer'))
  return files
}

test('自动返工仅取本轮高置信度问题，同编号优先修一帧，预算内生成候选并保留原稿与导出', async (t) => {
  const { base, route, request, provider, run, reject, decide } = await repairFixture(t)
  const initial = await request(route)
  await request(route + '/stickers/08/gif-frames', 'PUT', {
    assetId: initial.stickers['08'].gif.id,
    delays: [100, 120, 140, 160, 180, 200, 220, 260],
  })
  provider.issues = [{ ...stillIssue, id: '01', confidence: 'high' }]
  const before = await run(review)
  assert.equal(before.images.length, 0)
  const original = await exportedImages(base, route)
  assert.equal([...original.keys()].filter((name) => name.endsWith('.gif')).length, 2)
  const sway = {
    id: '08',
    format: 'gif',
    code: 'sway',
    confidence: 'high',
    message: '只有左右摇摆',
  }
  const png = { ...stillIssue, id: '03', confidence: 'high', message: '底图耳朵比例错误' }
  provider.issues = [
    { ...stillIssue, id: '02' },
    png,
    frameIssue,
    frameIssue,
    { ...frameIssue, frame: 6, message: '第六帧手臂跳动' },
    { ...stillIssue, id: '04', confidence: 'high' },
    sway,
  ]
  const options = { ...review, repairBudget: 2, parallel: 4, limit: 6 }
  await reject({ ...options, limit: 5 })
  const { project, job, images, quote } = await run(options)
  assert.equal(job.status, 'completed', JSON.stringify(job.items))
  assert.deepEqual(quote.calls, { chat: 0, vision: 4, image: 2 })
  assert.equal(quote.cost.total, 0.6)
  assert.equal(job.calls, 6)
  assert.equal(job.findings.filter((f) => f.message === frameIssue.message).length, 1)
  assert.equal(images.length, 2)
  assert.ok(images[0].prompt.includes(frameIssue.message))
  assert.equal(images[0].references, 5)
  assert.ok(images[1].prompt.includes(sway.message))
  const swayReports = job.findings.filter((item) => item.id === '08' && item.code === 'sway')
  assert.equal(swayReports.length, 1)
  assert.equal(swayReports[0].corroborated, true)
  assert.deepEqual(project.stickers, before.project.stickers)
  assert.deepEqual(await exportedImages(base, route), original)
  assert.equal(project.repairCandidates.length, 2)
  const [frame, motion] = project.repairCandidates
  assert.equal(frame.method, 'frame')
  assert.equal(frame.frame, 3)
  assert.equal(motion.method, 'storyboard')
  for (const candidate of [frame, motion]) {
    const source = project.stickers[candidate.id].gif
    assert.equal(candidate.originalId, source.id)
    assert.equal(candidate.reportId, job.id)
    assert.equal(candidate.jobId, job.id)
    assert.notEqual(candidate.asset.id, source.id)
    assert.deepEqual(candidate.asset.inspection.delays, source.inspection.delays)
    assert.equal(candidate.asset.inspection.loop, source.inspection.loop)
  }
  await reject(select(job, png.message))
  await reject(select(job, frameIssue.message))
  provider.issues = [
    { ...stillIssue, id: '02' },
    { ...stillIssue, id: '05', confidence: undefined },
  ]
  const next = await run(options)
  assert.equal(next.images.length, 0)
  assert.equal(next.job.status, 'completed')
  assert.deepEqual(next.project.repairCandidates, project.repairCandidates)

  const retained = await decide(motion, 'discard')
  assert.deepEqual(retained.stickers, before.project.stickers)
  for (const asset of [motion.asset, motion.asset.storyboard])
    assert.equal((await fetch(base + asset.url)).status, 404)
  const accepted = await decide(frame, 'accept')
  const state = accepted.stickers['03']
  assert.equal(state.gif.id, frame.asset.id)
  assert.equal(state.gifStale, false)
  assert.ok(state.versions.some(({ id }) => id === frame.originalId))
  assert.deepEqual(accepted.repairCandidates, [])
  await decide(frame, 'accept', 409)
  await reject(select(job, frameIssue.message))
})

test('手动返工拒绝重复勾选，并发确认只计一次，工程备份恢复后可采用并回退', async (t) => {
  const { base, route, request, provider, run, reject, decide } = await repairFixture(t)
  const other = { ...frameIssue, id: '08' }
  provider.issues = [stillIssue, other]
  const { project: before, job } = await run(review)
  const options = select(job, stillIssue.message)
  await reject(select(job, stillIssue.message, other.message))
  await reject(select(job, stillIssue.message, stillIssue.message))
  await reject({ ...options, selections: [job.findings.length] })
  const { project, quote, images, job: repair } = await run(options, { concurrent: true })
  assert.equal(repair.status, 'completed', JSON.stringify(repair.items))
  assert.deepEqual(quote.calls, { chat: 0, image: 1, vision: 0 })
  assert.equal(quote.cost.total, 0.2)
  assert.equal(images.length, 1)
  assert.ok(images[0].prompt.includes(stillIssue.message))
  assert.equal(images[0].references, 2)
  assert.deepEqual(project.stickers, before.stickers)
  assert.equal(project.repairCandidates.length, 1)
  const [candidate] = project.repairCandidates
  assert.equal(candidate.method, 'still')
  assert.equal(candidate.jobId, repair.id)
  assert.equal(candidate.reportId, job.id)
  await reject(options)
  await reject(select(job, other.message))
  await decide({ ...candidate, originalId: before.stickers['03'].png.id }, 'accept', 409)

  const backup = await fetch(base + '/api' + route + '/backup')
  assert.equal(backup.status, 200)
  const imported = await fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: await backup.arrayBuffer(),
  })
  const restored = await imported.json()
  assert.equal(imported.status, 201, restored.error)
  assert.notEqual(restored.id, project.id)
  const [copy] = restored.repairCandidates
  assert.equal(copy.asset.id, candidate.asset.id)
  assert.deepEqual(restored.jobs[0].parameters.selections, options.selections)
  for (const asset of [copy.asset, copy.asset.repairSource.asset]) {
    assert.ok(asset.url.includes(restored.id))
    assert.equal((await fetch(base + asset.url)).status, 200)
  }
  const restoredRoute = '/projects/' + restored.id
  const accepted = await decide(copy, 'accept', 200, restoredRoute)
  const state = accepted.stickers['08']
  assert.equal(state.png.id, copy.asset.id)
  assert.equal(state.repairSource.asset.id, copy.asset.repairSource.asset.id)
  assert.equal(state.gif.id, before.stickers['08'].gif.id)
  assert.equal(state.gifStale, true)
  assert.deepEqual(accepted.repairCandidates, [])
  const rolledBack = await request(
    restoredRoute + '/stickers/08/versions/' + copy.originalId,
    'POST',
  )
  assert.equal(rolledBack.stickers['08'].gifStale, false)
  assert.equal(rolledBack.stickers['08'].png.id, copy.originalId)
  assert.deepEqual((await request(route)).repairCandidates, [candidate])
  assert.equal(provider.calls.length, 5)
})

test('单张对比稿无需质检报告，绑定原稿、说明和帧，放弃不会忽略未来的质检建议', async (t) => {
  const { route, request, provider, run, estimate, submit, reject, decide } = await repairFixture(t)
  const before = await request(route)
  const original = before.stickers['03'].gif
  const custom = {
    id: '03',
    format: 'gif',
    frame: 4,
    assetId: original.id,
    message: '把这帧的右眼也闭上',
  }
  const options = { mode: 'repair', custom, limit: 1 }
  const quote = await estimate(options)
  assert.equal(quote.maximum, 1)
  await reject({ ...options, limit: 0 })
  await reject({ ...options, custom: { ...custom, frame: 9 } })
  await reject({
    ...options,
    custom: { ...custom, format: 'png', assetId: before.stickers['03'].png.id },
  })
  await reject({ ...options, custom: { ...custom, id: '08' } })
  await reject({ ...options, selections: [0] })
  await submit({ ...options, custom: { ...custom, message: '两眼都睁开' } }, quote, 409)
  await submit({ ...options, custom: { ...custom, frame: 3 } }, quote, 409)
  assert.equal(provider.calls.length, 0)
  const { project, job, images } = await run(options)
  assert.equal(job.status, 'completed', JSON.stringify(job.items))
  assert.deepEqual(job.findings, [])
  assert.ok(images[0].prompt.includes(custom.message))
  const [candidate] = project.repairCandidates
  assert.equal(candidate.method, 'frame')
  assert.equal(candidate.frame, 4)
  assert.equal(candidate.custom, true)
  assert.equal(candidate.reportId, undefined)
  assert.equal(candidate.findingKey, undefined)
  assert.deepEqual(project.stickers, before.stickers)
  assert.equal(
    (await estimate({ mode: 'review', repairBudget: 24 })).repairBudget,
    before.plan.count - 1,
  )
  await reject(options)
  const retained = await decide(candidate, 'discard')
  assert.deepEqual(retained.ignoredFindings, before.ignoredFindings)
  assert.deepEqual(retained.stickers, before.stickers)
  const whole = await run({ ...options, custom: { ...custom, frame: undefined } })
  assert.equal(whole.project.repairCandidates[0].method, 'storyboard')
  assert.equal(whole.job.calls, 1)
  assert.deepEqual(whole.project.stickers, before.stickers)
  const animation = { start: '收手', action: '抬爪', peak: '握拳', loop: '放下' }
  const revised = await request(route + '/animation-designs', 'PUT', { '03': animation })
  assert.equal(revised.stickers['03'].gif.id, original.id)
  assert.ok(!revised.stickers['03'].gifStale)
  await decide(whole.project.repairCandidates[0], 'accept', 409)
  assert.deepEqual((await estimate(options)).errors, [])
  await decide(whole.project.repairCandidates[0], 'discard')
  assert.equal(provider.calls.length, 2)
})

test('跨报告继承同一原稿的忽略，支持撤回后手选，保留原稿后再次质检不自动付费', async (t) => {
  const { route, request, provider, run, estimate, submit, reject, decide } = await repairFixture(t)
  const issue = { ...frameIssue, id: '08' }
  provider.issues = [issue]
  const { job: first } = await run(review)
  const options = select(first, issue.message)
  const quote = await estimate(options)
  assert.deepEqual(quote.errors, [])
  const toggle = (report, index, ignored) =>
    request(route + '/jobs/' + report.id + '/findings/' + index, 'PUT', {
      assetId: report.findings[index].assetId,
      ignored,
    })
  // Ignore the unrelated local motion warning too, so any paid request is a regression.
  for (const index of first.findings.keys()) await toggle(first, index, true)
  await submit(options, quote, 409)
  await reject(options)
  const changed = { ...issue, message: '第三帧爪子移动过快' }
  provider.issues = [
    changed,
    { ...issue, code: 'object', confidence: 'medium' },
    { ...issue, frame: 5, confidence: 'medium' },
  ]
  const auto = { ...review, repairBudget: 2 }
  const second = await run(auto)
  assert.equal(second.images.length, 0)
  const findings = second.job.findings.filter(
    ({ id, source }) => id === issue.id && source === 'vision',
  )
  assert.deepEqual(
    findings.map(({ ignored }) => !!ignored),
    [true, false, false],
  )
  const manual = select(second.job, changed.message)
  await reject(manual)
  await toggle(second.job, manual.selections[0], false)
  assert.deepEqual((await estimate(options)).errors, [])
  const repair = await run(manual)
  assert.equal(repair.images.length, 1)
  const [candidate] = repair.project.repairCandidates
  const retained = await decide(candidate, 'discard')
  assert.deepEqual(retained.stickers, second.project.stickers)
  await reject(options)
  await reject(manual)
  provider.issues = [issue]
  const next = await run(auto)
  assert.equal(next.images.length, 0)
  assert.equal(next.job.findings.find(({ id }) => id === issue.id).ignored, true)
})

test('返工部分失败仍保留原稿和成功候选，微信物料单独采用，过期候选不能覆盖新底图', async (t) => {
  const { base, route, request, provider, run, estimate, reject, decide } = await repairFixture(t, {
    seed: 'wechat',
  })
  await request(route + '/wechat-mode', 'PUT', { enabled: true })
  const cover = { id: 'cover', format: 'material', confidence: 'high', message: '封面角色被裁断' }
  const failed = { ...stillIssue, id: '02', message: '耳朵颜色不符' }
  provider.issues = [stillIssue, cover, failed]
  provider.failOn = failed.message
  const { job: report, project: before } = await run(review)
  const options = select(report, stillIssue.message, cover.message, failed.message)
  const { project, job, images } = await run({ ...options, retries: 3, limit: 3 })
  assert.equal(job.status, 'partial', JSON.stringify(job.items))
  assert.equal(job.succeeded, 2)
  assert.equal(job.calls, 3)
  assert.deepEqual(
    images.map(({ status }) => status),
    [200, 200, 503],
  )
  assert.match(job.items.find(({ id }) => id === failed.id).error, /503/)
  assert.deepEqual(project.stickers, before.stickers)
  assert.deepEqual(project.materials, before.materials)
  assert.deepEqual(project.materialVersions, before.materialVersions)
  assert.equal(project.repairCandidates.length, 2)
  assert.deepEqual((await estimate(select(report, failed.message))).errors, [])
  const [candidate, material] = project.repairCandidates
  assert.equal(material.method, 'material')
  assert.equal(material.asset.wechat, true)
  const accepted = await decide(material, 'accept')
  assert.equal(accepted.materials.cover.id, material.asset.id)
  assert.equal(accepted.materialVersions.cover.length, before.materialVersions.cover.length + 1)
  assert.deepEqual(accepted.repairCandidates, [candidate])
  await request(
    route + '/repair-candidates/' + candidate.asset.id,
    'PUT',
    {
      action: 'accept',
      originalId: candidate.originalId,
      revision: project.revision,
    },
    409,
  )

  const upload = await sharp(Buffer.from(dogSvg(10)))
    .png()
    .toBuffer()
  const replaced = await request(route + '/stickers/08/repair', 'POST', {
    type: 'upload',
    dataUrl: 'data:image/png;base64,' + upload.toString('base64'),
  })
  assert.notEqual(replaced.stickers['08'].png.id, candidate.originalId)
  await decide(candidate, 'accept', 409)
  await reject(select(report, stillIssue.message))
  const current = await request(route)
  assert.deepEqual(current.stickers, replaced.stickers)
  assert.deepEqual(current.repairCandidates, [candidate])
  provider.issues = [stillIssue]
  const { job: latest } = await run(review)
  const fresh = select(latest, stillIssue.message)
  assert.deepEqual((await estimate(fresh)).errors, [])
  const discarded = await decide(candidate, 'discard')
  assert.ok(
    !discarded.jobs
      .find((entry) => entry.id === report.id)
      .findings.find((f) => f.assetId === candidate.originalId).ignored,
  )
  assert.deepEqual(discarded.stickers, replaced.stickers)
  assert.deepEqual((await estimate(fresh)).errors, [])
  for (const asset of [candidate.asset, candidate.asset.repairSource.asset])
    assert.equal((await fetch(base + asset.url)).status, 404)
})
