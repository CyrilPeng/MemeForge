import { z } from 'zod'
import { syncRequestSchema } from '../project-sync.mjs'

export function registerWebdav(app, context) {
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
  app.get('/api/webdav', (_request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.json({ settings: webdav.publicSettings(), progress: webdav.progress })
  })
  app.post('/api/webdav/test', async (request, response) => {
    await webdav.configure(request.body, abortOnClose(response), false)
    response.json({ ok: true })
  })
  app.put('/api/webdav/settings', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    const settings = await webdav.configure(request.body, abortOnClose(response), true)
    response.json({ settings })
  })
  app.delete('/api/webdav/settings', async (_request, response) => {
    await webdav.disconnect()
    response.json({ ok: true })
  })
  app.get('/api/webdav/catalog', async (_request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.json(await webdav.catalog(abortOnClose(response)))
  })
  app.post('/api/webdav/projects/:id/sync', async (request, response) => {
    const id = z.uuid().parse(request.params.id)
    const input = syncRequestSchema.parse(request.body)
    const result = await webdav.sync(id, input, abortOnClose(response), (projectId, operation) => {
      const project = store.projects.get(projectId)
      return project ? editProject(project, () => operation(project)) : operation()
    })
    response.json(result)
  })
}
