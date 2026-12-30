import path from 'node:path'

export function registerAssets(app, context) {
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
  app.get('/api/assets/:projectId/:filename/artwork', async (request, response) => {
    const project = store.getProject(request.params.projectId, { includeTrash: true })
    const { bytes, format } = await prepareArtworkPreview(
      project,
      request.params.filename,
      response,
    )
    response.type(`image/${format}`).send(bytes)
  })
  app.get('/api/assets/:projectId/:filename/artwork/frames', async (request, response) => {
    const project = store.getProject(request.params.projectId, { includeTrash: true })
    if (!/\.gif$/i.test(request.params.filename))
      return response.status(400).json({ error: 'GIF 文件名无效。' })
    const { bytes } = await prepareArtworkPreview(project, request.params.filename, response)
    await sendGifReview(request, response, bytes)
  })
  app.get('/api/assets/:projectId/:filename/frames', async (request, response) => {
    const project = store.getProject(request.params.projectId, { includeTrash: true })
    const filename = request.params.filename
    if (!/^[a-z0-9][a-z0-9_.-]{0,175}\.gif$/i.test(filename))
      return response.status(400).json({ error: 'GIF 文件名无效。' })
    const bytes = await store.readAsset(project.id, { filename })
    await sendGifReview(request, response, bytes)
  })
  app.get('/api/assets/:projectId/:filename', (request, response, next) => {
    store.getProject(request.params.projectId, { includeTrash: true })
    const filename = request.params.filename
    if (!/^[a-z0-9][a-z0-9_.-]{0,179}$/i.test(filename))
      return response.status(400).json({ error: '素材文件名无效' })
    if (!authentication) response.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
    response.sendFile(
      filename,
      {
        root: path.join(store.projectDirectory(request.params.projectId), 'assets'),
        cacheControl: !authentication,
        dotfiles: 'allow',
      },
      (error) => {
        if (error) next(error)
      },
    )
  })
}
