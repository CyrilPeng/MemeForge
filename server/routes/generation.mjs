import { estimateJob } from '../jobs.mjs'
import { jobSchema } from '../schemas.mjs'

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
    const job = await runner.create(project, jobSchema.parse(request.body))
    response.status(202).json({ job, project })
  })
  app.post('/api/projects/:id/jobs/:jobId/cancel', async (request, response) => {
    const project = store.getProject(request.params.id)
    await runner.cancel(project, request.params.jobId)
    response.json(project)
  })
  app.post('/api/projects/:id/jobs/:jobId/resume', async (request, response) => {
    const project = store.getProject(request.params.id)
    const job = await runner.resume(project, request.params.jobId, ensureIdle)
    response.status(202).json({ job, project })
  })
}
