import { createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { acceptsReferenceImages } from '../shared/image-capabilities.mjs'
import { materialReady } from '../shared/material-readiness.mjs'
import { estimateCost } from '../shared/model-cost.mjs'
import { candidateCurrent, repairLabel, repairMethod } from '../shared/repair-targets.mjs'
import { supportsDrawing, supportsPlanning, supportsVision } from './schemas.mjs'
import { MATERIAL_SPECS, selectedAppreciationIds } from './specs.mjs'

export const suiteSchema = z.object({
  kind: z.literal('suite').default('suite'),
  mode: z.enum(['trial', 'full', 'review', 'repair']),
  brief: z.string().trim().max(1000).default(''),
  animated: z.boolean().default(true),
  frames: z.union([z.literal(4), z.literal(8), z.literal(12), z.literal(16)]).default(8),
  duration: z.number().int().min(600).max(5000).multipleOf(10).optional(),
  vision: z.boolean().default(false),
  retries: z.number().int().min(0).max(3).default(0),
  repairBudget: z.number().int().min(0).max(24).default(0),
  reportId: z.uuid().optional(),
  custom: z
    .object({
      id: z.string().regex(/^[0-9]{2}$/),
      format: z.enum(['png', 'gif']),
      assetId: z.uuid(),
      frame: z.number().int().min(1).max(60).optional(),
      message: z.string().trim().min(1).max(500),
    })
    .optional(),
  selections: z.array(z.number().int().min(0)).min(1).max(24).optional(),
  parallel: z.number().int().min(1).max(4).default(1),
  retryTrialId: z.uuid().optional(),
  limit: z.number().int().min(0).max(200).optional(),
})

const quoteKey = randomBytes(32)
const modelInfo = (provider) => ({
  model: provider.model,
  origin: URL.parse(provider.baseUrl)?.origin,
  protocol: provider.protocol,
})

function repairTarget(project, finding) {
  const method = repairMethod(project, finding)
  if (!method) return
  const { id, frame } = finding
  const name =
    method === 'material'
      ? MATERIAL_SPECS.find((spec) => spec.id === id)?.name
      : project.plan.stickers.find((sticker) => sticker.id === id)?.label
  if (name) return { phase: 'repair', id, method, label: name + ' · ' + repairLabel(method, frame) }
}

export function repairTargets(project, report, { selections, repairBudget }) {
  if (report?.kind !== 'suite' || !report.findings) return []
  const indexes = selections ?? report.findings.map((_, index) => index)
  const choices = []
  for (const index of indexes) {
    const finding = report.findings[index]
    if (!selections && finding.confidence !== 'high') continue
    const target = repairTarget(project, finding)
    if (target) choices.push({ ...target, findingIndex: index })
  }
  // Prefer a surgical repair over redrawing the entire motion or its base image.
  if (selections) return choices
  const rank = { frame: 0, storyboard: 1, still: 2, material: 3 }
  const seen = new Set()
  return choices
    .sort((a, b) => rank[a.method] - rank[b.method])
    .filter(({ id }) => !seen.has(id) && seen.add(id))
    .slice(0, repairBudget)
}

// Choose a mix of expressions, prop interactions and large gestures for the trial.
function samples(items) {
  const picked = new Set()
  for (const pattern of [
    /笑|哭|眼|脸|困|委屈|泪/,
    /抱|拿|递|吃|喝|礼物|手机|电脑/,
    /跳|跑|挥|冲|转|飞|蹦/,
  ]) {
    const match = items.find((item) => !picked.has(item) && pattern.test(item.label + item.prompt))
    if (match) picked.add(match)
  }
  for (const item of [items[0], items[Math.floor(items.length / 2)], items.at(-1), ...items]) {
    if (picked.size >= 3) break
    if (item) picked.add(item)
  }
  return items.filter((item) => picked.has(item))
}

export function estimateSuite(project, options, settings) {
  const { plan, stickers } = project
  const { mode, vision, brief } = options
  if (mode === 'repair') {
    const { custom } = options
    const targets = custom
      ? [repairTarget(project, custom)].filter(Boolean)
      : repairTargets(
          project,
          project.jobs.find((job) => job.id === options.reportId),
          options,
        )
    const errors = []
    if (custom) {
      if (options.reportId || options.selections)
        errors.push('自定义对比稿不能与质检返工同时提交。')
      if (!targets.length || (custom.frame && targets[0].method !== 'frame'))
        errors.push('当前素材、帧或候选已变化，请重新核对后生成对比稿。')
    } else if (!targets.length || targets.length !== options.selections?.length)
      errors.push('质检问题、候选或原稿已变化，请重新勾选。')
    if (new Set(targets.map(({ id }) => id)).size !== targets.length)
      errors.push('每张表情请只选择一项返工建议。')
    if (project.planDraft) errors.push('请先保存或放弃清单草稿。')
    return quoteSuite(project, options, settings, {
      targets,
      errors,
      calls: { chat: 0, image: targets.length, vision: 0 },
      grid: false,
      retries: 0,
      repairBudget: 0,
      scope: [],
      designs: [],
    })
  }
  const reviewing = mode === 'review'
  const textOnly = plan.textMode === 'text-only'
  const animated = !textOnly && options.animated
  const needsPortrait = !textOnly && !project.characterLocked && !reviewing
  const targets = []
  const add = (phase, id, label) => targets.push({ phase, id, label })
  const errors = []
  if (options.selections || options.reportId || options.custom)
    errors.push('请在质检报告中选择返工项目。')
  if (!reviewing && project.planDraft) errors.push('请先保存或放弃清单草稿。')
  if (
    brief &&
    (reviewing ||
      textOnly ||
      project.planRevision ||
      project.portraits.length ||
      Object.keys(stickers).length)
  )
    errors.push('主题起草仅适用于尚未编辑的新图像作品。')
  if (needsPortrait && project.portraits.length)
    errors.push('已有定妆候选，请先在角色定妆页选定一个版本。')
  if (
    needsPortrait &&
    !project.portraits.length &&
    (Object.values(stickers).some((s) => s.png || s.gif) || Object.keys(project.materials).length)
  )
    errors.push('已有成品。采用新定妆会影响这些素材，请先在角色定妆页手动确认。')
  if (needsPortrait && !brief && !plan.character.trim() && !project.references.length)
    errors.push('请先填写创作主题、角色描述或上传参考图。')
  if (brief) add('plan', 'plan', '起草整套清单')
  if (needsPortrait)
    add('portrait', 'portrait', mode === 'full' ? '生成并采用定妆' : '生成定妆候选')
  const portraitTrial = needsPortrait && mode === 'trial'
  const pendingPng = (item) => !stickers[item.id]?.png || stickers[item.id].stale
  const pendingGif = (item) =>
    animated && (pendingPng(item) || !stickers[item.id]?.gif || stickers[item.id].gifStale)
  let selected = plan.stickers.filter((item) => pendingPng(item) || pendingGif(item))
  if (reviewing || portraitTrial) selected = []
  else if (mode === 'trial') {
    if (options.retryTrialId) {
      const previous = project.jobs.find(
        (job) =>
          job.id === options.retryTrialId &&
          job.kind === 'suite' &&
          job.parameters.mode === 'trial',
      )
      const ids = new Set(
        previous?.items
          .filter((item) => ['stickers', 'gif'].includes(item.phase))
          .map((item) => item.id),
      )
      if (!ids.size || ids.size > 3) errors.push('找不到之前的试做目标，请重新选择试做。')
      selected = selected.filter((item) => ids.has(item.id))
    } else selected = samples(selected)
  }
  const png = selected.filter(pendingPng)
  const gif = selected.filter(pendingGif)
  const designs = brief
    ? gif
    : gif.filter((item) => !item.animation && !project.animationDrafts[item.id])
  for (const item of png) add('stickers', item.id, '静态 · ' + item.label)
  for (let i = 0; i < designs.length; i += 8)
    add(
      'design',
      'design-' + i,
      '设计动作 · ' +
        designs
          .slice(i, i + 8)
          .map((item) => item.id)
          .join('、'),
    )
  for (const item of gif) add('gif', item.id, '动图 · ' + item.label)
  const materials =
    project.wechatMode && mode === 'full'
      ? MATERIAL_SPECS.filter(
          (spec) =>
            (spec.wechat.required || selectedAppreciationIds(project).includes(spec.id)) &&
            !materialReady(project.materials[spec.id], true),
        )
      : []
  for (const material of materials) add('materials', material.id, material.name)
  const scope =
    mode === 'trial' ? selected : plan.stickers.filter((item) => !reviewing || !pendingPng(item))
  const includeMaterials =
    mode !== 'trial' &&
    (materials.length || Object.values(project.materials).some((asset) => !asset.stale))
  if (!portraitTrial && (targets.length || reviewing)) {
    for (let i = 0; i < scope.length; i += 6)
      add(
        'review',
        'review-' + i,
        '检查表情 · ' +
          scope
            .slice(i, i + 6)
            .map((item) => item.id)
            .join('、'),
      )
    if (includeMaterials) add('review', 'materials', '检查上架物料')
  }
  const grid = settings.image.batchMode === 'grid'
  const drawings = textOnly
    ? 0
    : Number(needsPortrait) +
      (grid ? Math.ceil(png.length / 8) : png.length) +
      gif.length +
      materials.length
  const retries = textOnly
    ? 0
    : Math.min(options.retries, Number(needsPortrait) + png.length + gif.length + materials.length)
  let repairBudget = 0
  if (!textOnly && options.repairBudget && targets.some((t) => t.phase === 'review')) {
    const eligible = new Set(
      scope
        .filter((item) => pendingPng(item) || !stickers[item.id]?.png?.fixedCaption)
        .map((item) => item.id),
    )
    if (project.wechatMode && includeMaterials) {
      for (const { id } of MATERIAL_SPECS) {
        if (materials.some((spec) => spec.id === id) || materialReady(project.materials[id], true))
          eligible.add(id)
      }
    }
    for (const candidate of project.repairCandidates ?? []) {
      if (candidateCurrent(project, candidate)) eligible.delete(candidate.id)
    }
    repairBudget = Math.min(options.repairBudget, eligible.size)
  }
  if (repairBudget) {
    if (!needsPortrait && !project.characterLocked) errors.push('自动返工前请先锁定定妆。')
    if (project.planDraft && reviewing) errors.push('自动返工前请先保存或放弃清单草稿。')
    add('repair', 'auto', '质检后生成候选 · 最多 ' + repairBudget + ' 次')
  }
  const calls = {
    chat: Number(Boolean(brief)) + Math.ceil(designs.length / 8),
    image: drawings + retries + repairBudget,
    vision: vision ? targets.filter((t) => t.phase === 'review').length : 0,
  }
  if (!targets.length)
    errors.push(reviewing ? '没有可检查的成品。' : '已补齐当前目标，可选择仅质检。')
  return quoteSuite(project, options, settings, {
    targets,
    calls,
    retries,
    repairBudget,
    errors,
    grid,
    scope: scope.map((item) => item.id),
    designs: designs.map((item) => item.id),
  })
}

function quoteSuite(project, options, settings, details) {
  const { calls, errors, targets, repairBudget } = details
  const maximum = calls.chat + calls.image + calls.vision
  if (calls.image && !supportsDrawing(settings)) errors.push('请先连接生图模型。')
  if (
    calls.image &&
    !acceptsReferenceImages(settings.image) &&
    (repairBudget ||
      options.mode === 'repair' ||
      targets.some((t) => t.phase === 'gif') ||
      (!project.plan.character.trim() && !options.brief && project.references.length))
  )
    errors.push('请为生图模型开启参考图编辑。')
  if (calls.chat && !supportsPlanning(settings))
    errors.push('请连接规划模型，或使用已保存的清单并手动补齐分镜。')
  if (calls.vision && !supportsVision(settings)) errors.push('请先连接视觉质检模型。')
  if (options.limit !== undefined && maximum > options.limit)
    errors.push('预计调用次数超过上限，请调整任务或预算。')
  const estimate = {
    ...details,
    maximum,
    references: acceptsReferenceImages(settings.image),
    cost: estimateCost(settings, calls),
    models: Object.fromEntries(
      Object.keys(calls)
        .filter((k) => calls[k])
        .map((k) => [k, modelInfo(settings[k])]),
    ),
  }
  const estimateId = createHmac('sha256', quoteKey)
    .update(
      JSON.stringify([
        project.id,
        project.revision,
        project.planRevision,
        options,
        estimate,
        settings.proxyUrl,
        calls.chat ? settings.chat : null,
        calls.image ? settings.image : null,
        calls.vision ? settings.vision : null,
        settings.pricing,
      ]),
    )
    .digest('base64url')
  return { ...estimate, estimateId }
}
