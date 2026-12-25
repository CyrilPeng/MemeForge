import { EstimateConflict, estimateJob } from '../jobs.mjs'
import { jobSchema } from '../schemas.mjs'
import { z } from 'zod'
import { estimateSuite, suiteSchema } from '../suite-plan.mjs'
import { decideRepair, previewRepair } from '../suite-repairs.mjs'
import { frameRegion } from '../frame-region.mjs'
import { findingKey, setFindingIgnored } from '../review-decisions.mjs'

async function sendJob(response, project, pending) {
  try {
    const job = await pending
    response.status(202).json({ job, project })
  } catch (error) {
    if (!(error instanceof EstimateConflict)) throw error
    response.status(error.status).json({
      code: error.code,
      error: error.message,
      estimate: error.estimate,
    })
  }
}

export function registerGeneration(app, context) {
  const {
    store,
    runner,
    quickGif,
    webdav,
    env,
    authentication,
    chatting,
    editing,
    ensureIdle,
    editProject,
    prepareArtworkPreview,
    abortOnClose,
    sendGifReview,
  } = context
  app.post('/api/projects/:id/suite/estimate', (request, response) => {
    const project = store.getProject(request.params.id)
    const revision = request.get('If-Match')
    if (revision !== undefined && revision !== '"' + project.revision + '"')
      return response.status(409).json({
        code: 'project_changed',
        error: '作品已更新，请核对最新素材后再确认。',
        project,
      })
    response.json(estimateSuite(project, suiteSchema.parse(request.body), store.settings))
  })
  app.post('/api/projects/:id/suite', async (request, response) => {
    const project = store.getProject(request.params.id)
    ensureIdle(project)
    const settings = structuredClone(store.settings)
    const options = suiteSchema.parse(request.body)
    const estimate = estimateSuite(project, options, settings)
    if (request.body.estimateId !== estimate.estimateId)
      return response
        .status(409)
        .json({ error: '作品、预算或模型配置已变更，请重新确认。', estimate, project })
    if (estimate.errors.length) return response.status(400).json({ error: estimate.errors[0] })
    const parameters = {
      ...options,
      gifMode: 'storyboard',
      materialMode: 'wechat',
      note: '',
      delay: 150,
    }
    const details = {
      ...estimate,
      outputs: estimate.targets.length,
      calls: estimate.maximum,
      planningCalls: 0,
      mode: {
        review: estimate.repairBudget ? '质检与返工' : '成品质检',
        trial: '引导试做',
        repair: options.custom ? '自定义对比稿' : '质检返工',
        full: '整套创作',
      }[options.mode],
      model:
        Object.values(estimate.models)
          .map(({ model }) => model)
          .join(' · ') || '本地处理',
    }
    await sendJob(
      response,
      project,
      runner.enqueue(project, parameters, settings, details, { estimateId: estimate.estimateId }),
    )
  })
  const repairRoute = '/api/projects/:id/repair-candidates/:candidateId'
  const repairOptions = z.object({
    originalId: z.string(),
    revision: z.number().int().nonnegative(),
  })
  app.post(repairRoute + '/preview', async (request, response) => {
    const project = store.getProject(request.params.id)
    const options = repairOptions.extend({ region: frameRegion }).parse(request.body)
    response.json(
      await editProject(project, () =>
        previewRepair(store, project, request.params.candidateId, options),
      ),
    )
  })
  app.put(repairRoute, async (request, response) => {
    const project = store.getProject(request.params.id)
    const options = repairOptions
      .extend({ action: z.enum(['accept', 'discard']), region: frameRegion.optional() })
      .refine(({ region, action }) => !region || action === 'accept', '保留原稿时不能提交选区。')
      .parse(request.body)
    const result = await editProject(project, () =>
      decideRepair(store, project, request.params.candidateId, options),
    )
    response.json(result)
  })
  app.put('/api/projects/:id/jobs/:jobId/findings/:index', async (request, response) => {
    const project = store.getProject(request.params.id)
    await editProject(project, async () => {
      const index = z.coerce.number().int().nonnegative().parse(request.params.index)
      const { assetId, ignored } = z
        .object({ assetId: z.string(), ignored: z.boolean() })
        .parse(request.body)
      const updated = structuredClone(project)
      const finding = updated.jobs.find((job) => job.id === request.params.jobId)?.findings?.[index]
      if (!finding || finding.assetId !== assetId)
        return response.status(409).json({ error: '质检结果已有变化。' })
      setFindingIgnored(updated, findingKey(finding), ignored)
      await store.saveProject(updated)
      Object.assign(project, updated)
      response.json(project)
    })
  })
  app.post('/api/projects/:id/estimate', (request, response) => {
    const project = store.getProject(request.params.id)
    response.json(estimateJob(project, jobSchema.parse(request.body), store.settings))
  })
  app.post('/api/projects/:id/jobs', async (request, response) => {
    const project = store.getProject(request.params.id)
    ensureIdle(project)
    await sendJob(
      response,
      project,
      runner.create(project, jobSchema.parse(request.body), {
        estimateId: request.body.estimateId,
      }),
    )
  })
  app.post('/api/projects/:id/jobs/:jobId/cancel', async (request, response) => {
    const project = store.getProject(request.params.id)
    await runner.cancel(project, request.params.jobId)
    response.json(project)
  })
  app.post('/api/projects/:id/jobs/:jobId/resume/estimate', (request, response) => {
    const project = store.getProject(request.params.id)
    response.json(runner.estimateResume(project, request.params.jobId))
  })
  app.post('/api/projects/:id/jobs/:jobId/resume', async (request, response) => {
    const project = store.getProject(request.params.id)
    await sendJob(
      response,
      project,
      runner.resume(project, request.params.jobId, ensureIdle, request.body?.estimateId),
    )
  })
}
