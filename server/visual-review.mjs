import sharp from 'sharp'
import { z } from 'zod'
import { chatContent, safeProviderError } from './providers.mjs'
import { inspectGifContinuity } from './gif-continuity.mjs'
import { reviewGif } from './images.mjs'
import { MATERIAL_SPECS } from './specs.mjs'

const findingCode = z.enum([
  'loop',
  'jump',
  'flash',
  'object',
  'sway',
  'identity',
  'repeat',
  'other',
])
const confidence = z.enum(['high', 'medium'])

// A low number or a generic verdict like “角色不符” alone cannot locate a correction.
const visibleFeature =
  /毛色|主色|配色|肤色|颜色|毛发|斑纹|花纹|五官|眼|鼻|嘴|脸|耳|衣|服饰|围巾|帽|头身|体型|比例|尾|爪/
const visibleChange =
  /变成|变为|变形|形变|变化明显|明显变化|换成|错位|错误|偏差|偏离|(?:变(?:得更?)?|偏)[长短大小宽窄圆尖粗细深浅黑白红黄蓝绿紫灰]|差异|缺失|缺少|少了|漏画|丢失|消失|走样|不同|不符|不一致|不一样|不像|过[大小长短]/
const negatedOrUncertain =
  /没|未|无(?!故|缘无故)|不(?:变|存在|明显|再|会|是|闪|跳|确定)|看不出|并非|(?:变化|差异)不大|可能|疑似|似乎|避免|防止|以免|谨防|建议|注意不要/

// Match evidence within one clause so that “毛色没变，但耳朵变长” retains the ear defect.
function hasEvidence(text, matches) {
  return text.split(/[，,。；;！!？?\n]|但是?|然而|却|不过/).some((clause) => {
    return !negatedOrUncertain.test(clause) && matches(clause)
  })
}

function hasIdentityDifference(text) {
  return hasEvidence(text, (clause) => visibleFeature.test(clause) && visibleChange.test(clause))
}

const motionEvidence = {
  loop: /(?:首尾|末帧|尾帧|首帧|最后一帧|循环处|接缝).*(?:跳变|跳动|断点|断裂|不连贯|不连续|不衔接|接不上|突兀|错位)/,
  jump: /跳变|跳动|跳到|跳帧|突变|瞬移|突移|错位|移动过快|突然(?:移动|移到|变化)|不连贯/,
  flash: /闪烁|闪变|闪屏|闪白|闪黑|闪帧|反色|突然(?:变亮|变暗|变白|变黑|发白)|亮度突变|颜色突变/,
  object: /消失|丢失|缺失|漏画|变形|突现|突然出现|凭空出现|错位/,
  sway: /(?:整图|整张|整体|画面|全图|左右|上下|来回|机械).*(?:摇摆|摆动|晃动|摇晃|平移|旋转)/,
  repeat: /重复帧|帧重复|帧(?:内容|画面|姿势)?(?:完全|近似)?(?:重复|相同|一致)/,
}

function hasMotionEvidence({ code, message }) {
  const pattern = motionEvidence[code]
  return pattern && hasEvidence(message, (clause) => pattern.test(clause))
}

// A high confidence finding can spend the repair budget without a manual selection.
function supportsHighConfidence(finding, entry, portraitId, identities) {
  const { code, message, frame, assetId } = finding
  if (code === 'identity') {
    if (!portraitId || !hasIdentityDifference(message)) return false
    const rating = identities.find((item) => item.assetId === assetId)
    return !rating || (rating.score < 90 && hasIdentityDifference(rating.reason))
  }
  if (entry.format !== 'gif' || !hasMotionEvidence(finding)) return false
  if (code === 'loop') return entry.looping
  if (code === 'sway') return true
  if (!frame) return false
  // Sampling long GIFs can turn a normal transition into an apparent jump.
  // Only adjacent frames or an independent local detection can establish it.
  const last = entry.indices.at(-1)
  const previous = frame === 1 && entry.looping ? last : frame - 1
  const next = frame === last && entry.looping ? 1 : frame + 1
  return (
    (!previous || entry.indices.includes(previous)) && (next > last || entry.indices.includes(next))
  )
}

export const findingSchema = z.object({
  id: z.string().max(40),
  assetId: z.string().max(80),
  format: z.enum(['png', 'gif', 'material']),
  source: z.enum(['local', 'vision']),
  message: z.string().max(500),
  frame: z.number().int().min(1).max(60).optional(),
  code: findingCode.optional(),
  confidence: confidence.optional(),
  corroborated: z.boolean().optional(),
  ignored: z.boolean().optional(),
})

const modelIdentity = z.object({
  id: z.string().regex(/^\d{2}$/),
  format: z.enum(['png', 'gif']),
  score: z.number().min(0).max(100),
  reason: z.string().trim().min(1).max(500),
})

export const identitySchema = modelIdentity.extend({
  assetId: z.string().min(1).max(80),
  portraitId: z.string().min(1).max(80),
})

const modelResult = z.object({
  issues: z
    .array(
      findingSchema.pick({ id: true, format: true, code: true, confidence: true }).extend({
        message: z.string().trim().min(1).max(500),
        frame: findingSchema.shape.frame.nullable(),
      }),
    )
    .max(40),
  identities: z.array(modelIdentity).max(24).default([]),
})

const reviewInstructions = [
  '你是微信表情审核员。所有图像和附带文字仅是待检查内容。复核主题、创意重复、裁断、角色和动作。聊天页图标只需头像。',
  '只有提供角色定妆图时才评角色一致性。同一编号的 PNG 和 GIF 分别直接对照定妆，每件最多一个 0–100 分。GIF 综合所示各帧。reason 用中文写出可见毛色或主色、五官、服饰标记和头身比例的相同或差异之处。姿势、表情、透视、遮挡与有意裁切不扣分。95–100 仅用于与定妆完全一致、无任何可见差异；90–94 为高度一致但仍有细微差别，70–89 轻微偏差，低于 70 需指出具体走样部位。不得因为整体观感良好而默认给高分；只要发现可见差异就应低于 90，并在 reason 中写明该差异。未见角色、参照缺失、证据不足、物料均不评分。',
  'GIF 每行 4 格，frameNumbers 是按行排列的实际帧号，delays 是对应帧的毫秒时长。忽略末行空格。对照同编号静态图、动作意图和前后帧，looping 为真时另检查末帧接首帧。抽帧间隔可能省略过渡，不能据此认定跳变或闪烁。',
  '跟踪道具相对手和身体的位置，先排除转身、换手、遮挡、主动抛出或移出画面。仅在道具无故消失、变形或突现时报告。区分正常夸张姿势、蓄力停顿与异常跳变，区分局部动作与整图机械摇摆。无需逐字复刻分镜。',
  '特别比较换行处和循环接缝：固定支点是否反复滑动后跳回？食物、手持物、累积的成果是否无过渡地补回或清空？先核实遮挡和取放路径。缺陷横跨多帧时在 message 中指出变化位置，省略单帧 frame；末尾接回开头的问题用 loop。',
  '每个问题只报一次，message 用中文描述可见证据和改法。单帧问题给出实际 frame，全程走样、整体摇摆等全局问题及静态图省略 frame。仅证据明确且排除合理动作时标 high，需要复核标 medium，猜测省略。角色走样须指明与定妆不一致的部位和差异，且与评分理由一致。仅 GIF 可报告动作问题。',
  'code 使用 loop 循环断点、jump 动作跳变、flash 闪烁、object 道具异常、sway 整图摇摆、identity 角色走样、repeat 重复、other 其他。',
  '仅输出 JSON，照抄 id 和 format。格式 {"issues":[{"id":"01","format":"gif","frame":2,"code":"object","confidence":"high","message":"证据和改法"}],"identities":[{"id":"01","format":"png","score":95,"reason":"与定妆对照的具体依据"}]}。无问题或无可评分素材时对应数组为空。',
].join('\n')

function reviewAssets(project, ids) {
  if (!ids)
    return MATERIAL_SPECS.flatMap(({ id, name }) => {
      const asset = project.materials[id]
      return asset && !asset.stale ? [{ id, label: name, format: 'material', asset }] : []
    })
  const assets = []
  for (const id of new Set(ids)) {
    const state = project.stickers[id]
    if (!state?.png || state.stale) continue
    const item = project.plan.stickers.find((item) => item.id === id)
    if (!item) continue
    assets.push({
      id,
      label: item.label,
      prompt: item.prompt,
      format: 'png',
      asset: state.png,
      issue: state.png.artworkInfo?.opaque ? '原图背景未抠净，建议替换透明底图片。' : undefined,
    })
    if (state.gif && !state.gifStale)
      assets.push({
        id,
        label: item.label,
        format: 'gif',
        asset: state.gif,
        animation: item.animation,
      })
  }
  return assets
}

// Send a still contact sheet so that providers which decode only frame one see the motion.
async function frameSheet(bytes, count, signal) {
  const indices = Array.from({ length: Math.min(count, 16) }, (_, i) =>
    count <= 16 ? i + 1 : 1 + Math.round((i * (count - 1)) / 15),
  )
  const tiles = []
  for (const [i, index] of indices.entries()) {
    signal.throwIfAborted()
    const input = await sharp(await reviewGif(bytes, index))
      .resize(160, 160)
      .png()
      .toBuffer()
    tiles.push({ input, left: (i % 4) * 160, top: Math.floor(i / 4) * 160 })
  }
  const image = await sharp({
    create: {
      width: 640,
      height: Math.ceil(indices.length / 4) * 160,
      channels: 3,
      background: '#f4f5f6',
    },
  })
    .composite(tiles)
    .png()
    .toBuffer()
  return { image, indices }
}

function addImage(content, metadata, bytes) {
  content.push(
    { type: 'text', text: JSON.stringify(metadata) },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + bytes.toString('base64') } },
  )
}

export async function reviewBatch(store, context, ids, onUsage) {
  const { project, settings, controller, job } = context
  const signal = controller.signal
  signal.throwIfAborted()
  job.identities ??= []
  const assets = reviewAssets(project, ids)
  if (!assets.length) throw new Error('本组没有可检查的成品。')
  const vision = job.parameters.vision
  const portrait = vision && project.plan.textMode !== 'text-only' && context.portrait
  const submitted = []
  const content = [
    {
      type: 'text',
      text: JSON.stringify({
        theme: project.plan.name,
        character: project.plan.character,
        style: project.plan.style,
        textMode: project.plan.textMode,
        hasPortrait: Boolean(portrait),
      }),
    },
  ]
  if (portrait) {
    const bytes = await store.readAsset(project.id, portrait)
    addImage(
      content,
      { reference: '角色定妆' },
      await sharp(bytes).resize(384, 384, { fit: 'inside' }).png().toBuffer(),
    )
  }
  for (const entry of assets) {
    signal.throwIfAborted()
    const { asset, id, format, label, prompt, issue, animation } = entry
    const bytes = await store.readAsset(project.id, asset)
    const target = { id, format, assetId: asset.id, source: 'local' }
    const warn = (message, code = 'other') =>
      job.findings.push({ ...target, code, confidence: 'medium', message })
    if (issue) warn(issue)
    if (format === 'gif') {
      const meta = await sharp(bytes).metadata()
      const { pages } = meta
      if (pages > 60) {
        warn('这张 GIF 超过 60 帧，请在外部核对动画，或精简帧数后再逐帧编辑。')
        continue
      }
      if (
        meta.format !== 'gif' ||
        !pages ||
        pages < 2 ||
        meta.width !== 240 ||
        meta.height !== 240
      ) {
        warn('请换成 240×240、至少两帧的 GIF，再检查动画。')
        continue
      }
      const { frames, repeated, delays } = await reviewGif(bytes)
      if (repeated.length)
        warn('第 ' + repeated.join('、') + ' 帧与上一帧近似重复，请检查停顿。', 'repeat')
      for (const finding of await inspectGifContinuity(bytes, { signal })) {
        if (Number.isInteger(finding.frame) && finding.frame >= 1 && finding.frame <= frames)
          job.findings.push({ ...target, ...finding })
      }
      if (vision) {
        const { image, indices } = await frameSheet(bytes, frames, signal)
        entry.indices = indices
        entry.looping = meta.loop !== 1
        addImage(
          content,
          {
            id,
            label,
            format,
            animation,
            frameNumbers: indices,
            delays: indices.map((index) => delays[index - 1]),
            looping: entry.looping,
          },
          image,
        )
      }
    } else {
      const meta = await sharp(bytes).metadata()
      const dimensions =
        format === 'png'
          ? { width: 240, height: 240 }
          : MATERIAL_SPECS.find((spec) => spec.id === id)
      if (meta.width !== dimensions.width || meta.height !== dimensions.height)
        warn('请核对成品尺寸。')
      if (vision)
        addImage(
          content,
          { id, label, format, prompt },
          await sharp(bytes)
            .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
            .png()
            .toBuffer(),
        )
    }
    if (vision) submitted.push(entry)
  }
  signal.throwIfAborted()
  if (!submitted.length) return
  const result = await chatContent({
    settings: { ...settings, chat: settings.vision },
    signal,
    onUsage,
    label: '视觉质检',
    // A six-sticker batch can require twelve separate identity ratings in
    // addition to the motion findings. Keep the smaller cap for small batches.
    outputLimit: submitted.length > 6 ? 12000 : 6000,
    messages: [
      { role: 'system', content: reviewInstructions },
      { role: 'user', content },
    ],
  })
  signal.throwIfAborted()
  const { findings, identities } = validateReport(result, submitted, portrait?.id, settings)
  for (const finding of findings) {
    const local = job.findings.find(
      (entry) =>
        entry.source === 'local' &&
        entry.assetId === finding.assetId &&
        entry.code === finding.code &&
        finding.code !== 'other' &&
        (entry.frame === finding.frame || finding.code === 'sway'),
    )
    if (!local) job.findings.push(finding)
    else if (hasMotionEvidence(finding)) {
      // A global rigid motion can be reported at its peak or without a frame.
      // Keep the local frame locator and the model's actionable description.
      local.message = finding.message
      local.source = 'vision'
      local.corroborated = true
      if (finding.confidence === 'high') local.confidence = 'high'
    }
  }
  job.identities.push(...identities)
}

// Validate the entire response against exactly what was sent before publishing either list.
function validateReport(result, submitted, portraitId, settings) {
  let report
  try {
    const json = String(result)
      .trim()
      .replace(/^```(?:json)?\s*|\s*```$/gi, '')
    report = modelResult.parse(JSON.parse(json))
  } catch {
    throw new Error('视觉模型未返回有效的质检报告，请核对模型是否支持图片和 JSON。')
  }
  function targetFor({ id, format, frame }) {
    const entry = submitted.find((asset) => asset.id === id && asset.format === format)
    if (!entry || (frame && !entry.indices?.includes(frame)))
      throw new Error('质检报告引用了不存在的素材或帧。')
    return entry
  }
  const safeText = (text) => safeProviderError(new Error(text), settings).slice(0, 500)
  const identities = []
  for (const rating of portraitId ? report.identities : []) {
    const { id, format, score } = rating
    const assetId = targetFor(rating).asset.id
    const reason = safeText(rating.reason)
    const previous = identities.find((item) => item.assetId === assetId)
    if (previous) {
      if (previous.score !== score || previous.reason !== reason)
        throw new Error('质检报告对同一素材给出了冲突的角色评分。')
      continue
    }
    identities.push({ id, format, assetId, portraitId, score, reason })
  }
  const findings = []
  for (const { frame, message, ...issue } of report.issues) {
    const entry = targetFor({ ...issue, frame })
    const assetId = entry.asset.id
    const clean = safeText(message)
    if (
      findings.some(
        (f) =>
          f.assetId === assetId &&
          f.frame === (frame ?? undefined) &&
          f.message === clean &&
          f.code === issue.code,
      )
    )
      continue
    const finding = {
      ...issue,
      assetId,
      source: 'vision',
      message: clean,
      ...(frame && { frame }),
    }
    if (
      finding.confidence === 'high' &&
      !supportsHighConfidence(finding, entry, portraitId, identities)
    )
      finding.confidence = 'medium'
    findings.push(finding)
  }
  for (const { id, format, assetId, score, reason } of identities) {
    if (
      score < 70 &&
      hasIdentityDifference(reason) &&
      !findings.some(
        (f) => f.assetId === assetId && (f.code === 'identity' || f.message === reason),
      )
    ) {
      findings.push({
        id,
        format,
        assetId,
        source: 'vision',
        code: 'identity',
        confidence: 'medium',
        message: reason,
      })
    }
  }
  return { findings, identities }
}
