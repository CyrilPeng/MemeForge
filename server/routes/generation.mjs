import { EstimateConflict, estimateJob } from '../jobs.mjs'
import { jobSchema } from '../schemas.mjs'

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
