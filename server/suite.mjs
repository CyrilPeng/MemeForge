import { randomUUID } from 'node:crypto'
import { AdaptiveQueue } from './adaptive-queue.mjs'
import { designStickerAnimations, planWithProvider, safeProviderError } from './providers.mjs'
import { forEachConcurrently } from './store.mjs'
import { runSuiteRepairs } from './suite-repairs.mjs'
import { inheritIgnores } from './review-decisions.mjs'
import { reconcileVersions } from './versions.mjs'
import { reviewBatch } from './visual-review.mjs'

async function preparePlan(runner, context, onUsage) {
  const { project, job, settings, controller, plan } = context
  const references = await Promise.all(
    project.references.map(async (asset) => ({
      bytes: await runner.store.readAsset(project.id, asset),
    })),
  )
  const response = await planWithProvider({
    settings,
    signal: controller.signal,
    project: { plan, messages: [] },
    references,
    onUsage,
    message:
      job.parameters.brief +
      '。直接给出完整的 ' +
      plan.count +
      ' 张方案，编号从 01 连续递增。' +
      (project.wechatMode ? '按微信投稿要求提供关键词。' : ''),
  })
  controller.signal.throwIfAborted()
  const next = response.plan
  if (
    !next ||
    !next.character.trim() ||
    next.count !== plan.count ||
    next.stickers.some((sticker, index) => sticker.id !== plan.stickers[index].id)
  )
    throw new Error('规划模型返回的角色或表情清单不完整，请调整主题重试。')
  next.textMode = plan.textMode
  project.plan = next
  project.planRevision++
  project.animationDrafts = {}
  context.plan = structuredClone(next)
  for (const item of job.items) {
    const sticker = next.stickers.find((sticker) => sticker.id === item.id)
    if (sticker) item.label = (item.phase === 'gif' ? '动图 · ' : '静态 · ') + sticker.label
  }
}

async function runStep(runner, context, item, queue, operation) {
  const { job, project } = context
  context.controller.signal.throwIfAborted()
  item.status = 'running'
  runner.touch(project)
  try {
    await queue.run([item], operation)
    item.status = 'completed'
    job.succeeded++
  } catch (error) {
    if (context.controller.signal.aborted) throw error
    item.status = 'failed'
    item.error = safeProviderError(error, context.settings)
  }
  job.progress++
  await runner.saveProgress(project)
}

export async function runSuite(runner, context) {
  const { job, project, settings, suite, controller } = context
  const { signal } = controller
  const phase = (name) => job.items.filter((item) => item.phase === name)
  const onUsage = async (record) => {
    project.usage.unshift({ ...record, id: randomUUID(), jobId: job.id })
    job.calls++
    runner.touch(project)
  }
  job.findings = []
  job.identities = []
  const options = { signal, touch: () => runner.touch(project) }
  context.drawing = new AdaptiveQueue({
    ...options,
    parallel: job.parameters.parallel,
    retries: suite.retries,
  })
  context.compositionFixes = context.drawing.compositionFixes
  if (job.parameters.mode === 'repair') return runSuiteRepairs(runner, context, onUsage)
  const chat = new AdaptiveQueue(options)
  const vision = new AdaptiveQueue(options)
  const [planning] = phase('plan')
  if (planning)
    await runStep(runner, context, planning, chat, () => preparePlan(runner, context, onUsage))
  if (planning?.error) throw new Error(planning.error)
  const [portrait] = phase('portrait')
  if (portrait) {
    await runStep(runner, context, portrait, context.drawing, async () => {
      await runner.runItem(context, portrait)
      if (job.parameters.mode === 'full') {
        project.selectedPortraitId = project.candidatePortraitId
        job.portraitId = project.selectedPortraitId
        project.candidatePortraitId = null
        project.characterLocked = true
        context.portrait = runner.store.activePortrait(project)
        reconcileVersions(project)
      }
    })
    if (portrait.error) throw new Error(portrait.error)
  }
  const png = phase('stickers')
  if (suite.grid && png.length > 1 && context.plan.textMode !== 'text-only')
    await runner.runGrids(context, png)
  else await runner.runItems(context, png)
  function valid(id) {
    return project.stickers[id]?.png && !project.stickers[id].stale
  }
  for (const [i, item] of phase('design').entries()) {
    await runStep(runner, context, item, chat, async () => {
      const ids = suite.designs.slice(i * 8, i * 8 + 8)
      const stickers = context.plan.stickers.filter(
        (s) => ids.includes(s.id) && valid(s.id) && !s.animation,
      )
      const designs = await designStickerAnimations({
        stickers,
        settings,
        plan: context.plan,
        onUsage,
        signal,
        // Each design step is at most one batch. Commit its drafts together
        // with the step, outside the provider error/retry boundary.
        onDrafts: (drafts) => {
          signal.throwIfAborted()
          Object.assign(project.animationDrafts, drafts)
        },
      })
      signal.throwIfAborted()
      const missing = stickers.filter((sticker) => !designs[sticker.id])
      if (missing.length)
        throw new Error('已保留有效分镜，待补充：' + missing.map((s) => s.label).join('、'))
    })
  }
  const ready = []
  for (const item of phase('gif')) {
    const sticker = context.plan.stickers.find((s) => s.id === item.id)
    sticker.animation ??= project.animationDrafts[item.id]
    if (!valid(item.id) || !sticker.animation) {
      item.status = 'failed'
      item.error = valid(item.id) ? '动作分镜缺失。' : '静态表情尚未完成。'
      job.progress++
    } else {
      for (const previous of project.jobs.slice(1)) {
        const priorItem = previous.items.find(
          (candidate) => candidate.id === item.id && (candidate.phase || previous.kind) === 'gif',
        )
        if (!priorItem) continue
        if (priorItem.error?.includes('裁断')) context.compositionFixes.add(item.id)
        break
      }
      ready.push(item)
    }
  }
  // Only GIF items are independent. Join all workers before cancellation cleanup.
  await forEachConcurrently(ready, job.parameters.parallel, (item) =>
    runner.runItems(context, [item]),
  )
  await runner.runItems(context, phase('materials'))
  let offset = 0
  for (const item of phase('review')) {
    const ids = item.id === 'materials' ? undefined : suite.scope.slice(offset, offset + 6)
    offset += 6
    await runStep(runner, context, item, vision, async () => {
      const start = job.findings.length
      try {
        await reviewBatch(runner.store, context, ids, async (record) =>
          onUsage({ ...record, kind: 'vision' }),
        )
      } finally {
        inheritIgnores(project, job.findings.slice(start))
      }
    })
  }
  if (suite.repairBudget) await runSuiteRepairs(runner, context, onUsage)
}
