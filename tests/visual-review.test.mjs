import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { encodeGif } from '../server/images.mjs'
import { findingSchema, identitySchema, reviewBatch } from '../server/visual-review.mjs'
import { json, listen, readBody } from './helpers.mjs'
import { characterPlan } from './sticker-fixtures.mjs'

const rating = { id: '01', format: 'png', score: 96, reason: '金黄毛色、三角耳和围巾与定妆相同' }
const issue = { id: '01', format: 'png', message: '右耳顶端被裁掉，请留出上边距。' }

async function batch(t) {
  const model = { calls: [], report: { issues: [] } }
  const baseUrl = await listen(t, async (request, response) => {
    model.calls.push(JSON.parse(await readBody(request)))
    json(response, { choices: [{ message: { content: JSON.stringify(model.report) } }] })
  })
  const bytes = await sharp({
    create: { width: 240, height: 240, channels: 3, background: 'gold' },
  })
    .png()
    .toBuffer()
  const sticker = { png: { id: 'still', bytes } }
  const store = { readAsset: async (projectId, asset) => asset.bytes }
  const job = { findings: [], parameters: { vision: true }, portraitId: null }
  const context = {
    job,
    controller: new AbortController(),
    portrait: { id: 'adopted', bytes },
    settings: {
      timeoutSeconds: 5,
      vision: {
        baseUrl,
        model: 'test-vision',
        apiKey: 'test-private-key',
        maxTokensField: 'max_tokens',
      },
    },
    project: { id: 'project', plan: characterPlan(), stickers: { '01': sticker } },
  }
  const review = (ids = ['01', '02']) => reviewBatch(store, context, ids)
  return { context, job, sticker, model, review }
}

test('一次视觉请求按实际送审的定妆及静、动图分别评分，去重并隐藏回显的密钥', async (t) => {
  const { job, sticker, model, review } = await batch(t)
  const still = sticker.png.bytes
  sticker.gif = { id: 'animation', bytes: await encodeGif([still, still]) }
  const low = {
    ...rating,
    format: 'gif',
    score: 42,
    reason: '毛色从金黄变黑，围巾变红 test-private-key',
  }
  const detail = {
    ...issue,
    format: 'gif',
    frame: 2,
    code: 'object',
    confidence: 'high',
    message: '杯子无故消失，补回杯子。',
  }
  model.report = {
    issues: [detail, detail],
    identities: [{ ...rating, assetId: 'wrong', portraitId: 'wrong' }, rating, low],
  }
  await review()
  assert.equal(model.calls.length, 1)
  const content = model.calls[0].messages.at(-1).content
  assert.equal(content.filter((part) => part.type === 'image_url').length, 3)
  assert.deepEqual(job.identities, [
    { ...rating, assetId: 'still', portraitId: 'adopted' },
    {
      ...low,
      assetId: 'animation',
      portraitId: 'adopted',
      reason: '毛色从金黄变黑，围巾变红 [已隐藏密钥]',
    },
  ])
  assert.deepEqual(
    job.findings.filter((f) => f.source === 'vision'),
    [
      { ...detail, assetId: 'animation', source: 'vision' },
      {
        id: '01',
        format: 'gif',
        assetId: 'animation',
        code: 'identity',
        confidence: 'medium',
        source: 'vision',
        message: job.identities[1].reason,
      },
    ],
  )
  assert.ok(
    job.findings.some(
      (f) => f.source === 'local' && f.code === 'repeat' && f.assetId === 'animation',
    ),
  )
  assert.ok(job.identities.every((score) => identitySchema.safeParse(score).success))
  assert.ok(job.findings.every((finding) => findingSchema.safeParse(finding).success))
})

test('评分提示词把 95–100 限定为完全一致，并禁止因观感良好默认高分', async (t) => {
  const { model, review } = await batch(t)
  model.report = { issues: [], identities: [rating] }
  await review()
  const instructions = model.calls[0].messages[0].content
  assert.match(instructions, /95–100 仅用于与定妆完全一致、无任何可见差异/)
  assert.match(instructions, /不得因为整体观感良好而默认给高分；只要发现可见差异就应低于 90/)
  // 其余指令与输出格式保持不变。
  assert.match(instructions, /只有提供角色定妆图时才评角色一致性/)
  assert.match(instructions, /低于 70 需指出具体走样部位/)
  assert.match(instructions, /仅输出 JSON/)
})

test('旧报告沿用已有字段，缺少定妆和纯文字作品不采用模型推测的评分', async (t) => {
  const { job, context, model, review } = await batch(t)
  model.report = { issues: [issue] }
  await review()
  assert.deepEqual(job.findings, [{ ...issue, source: 'vision', assetId: 'still' }])
  assert.deepEqual(job.identities, [])
  model.report = { issues: [], identities: [rating] }
  context.project.plan.textMode = 'text-only'
  await review()
  context.project.plan.textMode = 'none'
  delete context.portrait
  await review()
  assert.deepEqual(job.identities, [])
  for (const { messages } of model.calls.slice(1))
    assert.equal(messages.at(-1).content.filter((part) => part.type === 'image_url').length, 1)
})

test('单批次有越界、冲突、未送审评分或无效置信度时，问题和评分一起拒收', async (t) => {
  const { job, model, review } = await batch(t)
  const earlier = { ...rating, id: '03', assetId: 'previous', portraitId: 'adopted' }
  job.identities = [earlier]
  for (const invalid of [
    { ...rating, score: 101 },
    { ...rating, score: -1 },
    { ...rating, score: '96' },
    { ...rating, reason: ' ' },
    { ...rating, score: 30 },
    { ...rating, id: '02' },
    { ...rating, format: 'gif' },
    { ...rating, format: 'material' },
  ]) {
    model.report = { issues: [issue], identities: [rating, invalid] }
    await assert.rejects(review, /质检报告/)
  }
  for (const invalid of [{ frame: 1 }, { confidence: 'low' }, { code: 'unknown' }]) {
    model.report = { issues: [issue, { ...issue, ...invalid }], identities: [rating] }
    await assert.rejects(review, /质检报告/)
  }
  assert.deepEqual(job.identities, [earlier])
  assert.deepEqual(job.findings, [])
})

test('同一素材已有角色问题或理由笼统时，低分不追加提醒', async (t) => {
  const { job, model, review } = await batch(t)
  const detail = {
    ...issue,
    code: 'identity',
    confidence: 'high',
    message: '右耳变为长耳，请修正为三角耳。',
  }
  model.report = {
    issues: [detail],
    identities: [{ ...rating, score: 25, reason: '耳朵明显变长' }],
  }
  await review()
  assert.deepEqual(job.findings, [{ ...detail, source: 'vision', assetId: 'still' }])
  model.report = { issues: [], identities: [{ ...rating, score: 0, reason: '角色不符' }] }
  job.findings = []
  job.identities = []
  await review()
  assert.equal(job.identities[0].score, 0)
  assert.deepEqual(job.findings, [])
})

test('角色高分冲突、缺少具体差异或定妆时，模型的高置信度不能触发自动返工', async (t) => {
  const { context, model, job, review } = await batch(t)
  const identity = { ...issue, code: 'identity', confidence: 'high' }
  const detailed = { ...identity, message: '耳朵从三角耳变成长耳。' }
  const vague = { ...identity, message: '角色不符' }
  const consistent = { ...rating, reason: '五官和毛色高度一致' }
  for (const report of [
    { issues: [vague, detailed], identities: [consistent] },
    { issues: [detailed], identities: [{ ...consistent, score: 35 }] },
    { issues: [vague, { ...identity, message: '围巾和耳朵没有偏差。' }] },
    {
      issues: [
        { ...issue, confidence: 'high' },
        { ...identity, code: 'other', message: '有问题' },
      ],
    },
  ]) {
    model.report = report
    await review()
    assert.ok(job.findings.every((finding) => finding.confidence === 'medium'))
  }
  delete context.portrait
  model.report = { issues: [detailed] }
  await review()
  assert.ok(job.findings.every((finding) => finding.confidence === 'medium'))
})

test('低分理由只肯定角色一致时不误报，混合描述保留具体差异', async (t) => {
  const { model, job, review } = await batch(t)
  for (const reason of [
    '毛色没有变化，五官与定妆一致。',
    '毛色保持不变，耳朵无明显差异，未见围巾丢失。',
    '头身比例没有偏差，鼻子和嘴巴未发生明显变化。',
    '耳朵不存在明显差异，围巾看不出偏差。',
    '五官与定妆一致，姿势有变化。',
  ]) {
    model.report = { issues: [], identities: [{ ...rating, reason, score: 35 }] }
    await review()
    assert.equal(job.identities.at(-1).reason, reason)
    assert.deepEqual(job.findings, [], reason)
  }
  const reason = '毛色没有变化，但耳朵明显变长，围巾保持不变。'
  model.report = { issues: [], identities: [{ ...rating, reason, score: 35 }] }
  await review()
  assert.equal(job.findings.length, 1)
  assert.equal(job.findings[0].message, reason)
  assert.equal(job.findings[0].confidence, 'medium')
})

test('静态图、物料与只播放一次的 GIF 不会因循环断点自动返工', async (t) => {
  const { context, sticker, model, job, review } = await batch(t)
  const loop = { ...issue, code: 'loop', confidence: 'high', message: '尾帧接首帧时明显跳变。' }
  const still = sticker.png.bytes
  sticker.gif = { id: 'once', bytes: await encodeGif([still, still], 100, { loop: 1 }) }
  model.report.issues = [
    loop,
    { ...loop, format: 'gif' },
    { ...loop, code: 'sway', message: '整图左右摇摆' },
  ]
  await review()
  context.project.materials = { cover: { id: 'cover-asset', bytes: still } }
  model.report.issues = [{ ...loop, id: 'cover', format: 'material' }]
  await review(null)
  assert.ok(job.findings.every((finding) => finding.confidence !== 'high'))
  sticker.gif = { id: 'looping', bytes: await encodeGif([still, still]) }
  model.report.issues = [{ ...loop, format: 'gif' }]
  await review()
  assert.equal(job.findings.at(-1).assetId, 'looping')
  assert.equal(job.findings.at(-1).confidence, 'high')
})

test('抽帧缺少相邻画面时，模型推测的跳变和闪烁只能提示复核；保留真实首尾和本地逐帧证据', async (t) => {
  const { sticker, model, job, review } = await batch(t)
  const still = sticker.png.bytes
  const other = await sharp(still).negate().png().toBuffer()
  sticker.gif = {
    id: 'sampled',
    bytes: await encodeGif(Array.from({ length: 60 }, (_, i) => (i === 8 ? other : still))),
  }
  const base = { id: '01', format: 'gif', confidence: 'high' }
  model.report.issues = [
    { ...base, code: 'jump', frame: 5, message: '第 1 帧到第 5 帧手臂突然移动。' },
    { ...base, code: 'flash', frame: 13, message: '第 13 帧突然变暗。' },
    { ...base, code: 'object', frame: 5, message: '杯子无故消失。' },
    { ...base, code: 'flash', frame: 9, message: '第 9 帧闪烁。' },
    { ...base, code: 'loop', message: '尾帧切回首帧时出现断点。' },
  ]
  await review()
  const score = (code, frame) =>
    job.findings.find((f) => f.code === code && f.frame === frame)?.confidence
  assert.equal(score('jump', 5), 'medium')
  assert.equal(score('flash', 13), 'medium')
  assert.equal(score('object', 5), 'medium')
  assert.equal(score('flash', 9), 'high')
  assert.equal(score('loop', undefined), 'high')
  sticker.gif = { id: 'short', bytes: await encodeGif([still, still, still]) }
  model.report.issues = [
    { ...base, code: 'jump', frame: 2, message: '右爪并没有跳变，但建议避免跳帧。' },
  ]
  await review()
  assert.equal(score('jump', 2), 'medium')
})

test('同编号静图的高分不影响有证据的 GIF 问题，单帧和全局动作保留定位', async (t) => {
  const { sticker, model, job, review } = await batch(t)
  const still = sticker.png.bytes
  const flash = await sharp(still).negate().png().toBuffer()
  sticker.gif = { id: 'animation', bytes: await encodeGif([still, still, flash, still, still]) }
  const gif = { id: '01', format: 'gif', confidence: 'high' }
  model.report = {
    issues: [
      { ...gif, frame: 2, code: 'jump', message: '右爪突然跳到头顶' },
      { ...gif, frame: 3, code: 'flash', message: '没有闪烁。' },
      { ...gif, frame: 3, code: 'flash', message: '第三帧画面突然反色，下一帧恢复。' },
      { ...gif, code: 'sway', message: '整图只有左右摇摆' },
      { ...gif, code: 'identity', message: '三角耳变成长耳。' },
      { ...gif, frame: 4, code: 'jump', message: '可能有问题。' },
      { ...gif, frame: 5, code: 'flash', message: '没有闪烁。' },
    ],
    identities: [rating, { ...rating, format: 'gif', score: 30, reason: '耳朵明显变长' }],
  }
  await review()
  const high = job.findings.filter((finding) => finding.confidence === 'high')
  assert.deepEqual(high.map(({ code }) => code).sort(), ['flash', 'identity', 'jump', 'sway'])
  assert.equal(high.find((finding) => finding.code === 'jump').frame, 2)
  assert.equal(high.find((finding) => finding.code === 'sway').frame, undefined)
  const corroborated = high.find((finding) => finding.code === 'flash')
  assert.equal(corroborated.frame, 3)
  assert.equal(corroborated.corroborated, true)
  assert.equal(corroborated.message, model.report.issues[2].message)
})

test('抽帧空隙和跳过的超长 GIF 不能被模型点名或打分', async (t) => {
  const { sticker, job, model, review } = await batch(t)
  const gif = (frames) =>
    sharp({
      create: {
        width: 240,
        height: 240 * frames,
        pageHeight: 240,
        channels: 3,
        background: 'gold',
      },
    })
      .gif({ keepDuplicateFrames: true })
      .toBuffer()
  sticker.gif = { id: 'long', bytes: await gif(17) }
  model.report = { issues: [issue, { ...issue, format: 'gif', frame: 9 }], identities: [rating] }
  await assert.rejects(review, /不存在的素材或帧/)
  sticker.gif = { id: 'skipped', bytes: await gif(61) }
  model.report = { issues: [issue], identities: [{ ...rating, format: 'gif' }] }
  await assert.rejects(review, /不存在的素材或帧/)
  assert.deepEqual(job.identities, [])
  assert.ok(job.findings.every((finding) => finding.source === 'local'))
  assert.match(job.findings.find((finding) => finding.assetId === 'skipped').message, /超过 60 帧/)
})

test('关闭视觉模型后本地仍检测闪帧并定位到动图版本，忽略已过期的动画', async (t) => {
  const { sticker, job, model, review } = await batch(t)
  job.parameters.vision = false
  const still = sticker.png.bytes
  const flash = await sharp(still).negate().png().toBuffer()
  sticker.gif = { id: 'animation', bytes: await encodeGif([still, still, flash, still, still]) }
  await review()
  const finding = job.findings.find((finding) => finding.code === 'flash')
  assert.equal(finding?.source, 'local')
  assert.equal(finding.id, '01')
  assert.equal(finding.assetId, 'animation')
  assert.equal(finding.format, 'gif')
  assert.equal(finding.frame, 3)
  assert.equal(finding.confidence, 'high')
  sticker.gifStale = true
  job.findings = []
  await review()
  assert.deepEqual(job.findings, [])
  assert.deepEqual(job.identities, [])
  assert.equal(model.calls.length, 0)
})
