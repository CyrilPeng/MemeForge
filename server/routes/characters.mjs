import { z } from 'zod'
import {
  Characters,
  editCharacterSchema,
  saveCharacterSchema,
  seriesSchema,
} from '../characters.mjs'

export function registerCharacters(app, { store, editProject }) {
  const characters = new Characters(store)

  app.get('/api/characters', async (_request, response) => {
    response.json(await characters.list())
  })
  app.get('/api/characters/:id/images/:imageId', async (request, response) => {
    const bytes = await characters.image(request.params.id, request.params.imageId)
    response.type('image/png').send(bytes)
  })
  app.post('/api/characters', async (request, response) => {
    const input = saveCharacterSchema.parse(request.body)
    const project = store.getProject(input.projectId)
    const character = await editProject(project, () => characters.save(project, input))
    response.status(201).json(character)
  })
  app.put('/api/characters/:id', async (request, response) => {
    const input = editCharacterSchema.parse(request.body)
    response.json(await characters.edit(request.params.id, input))
  })
  app.delete('/api/characters/:id', async (request, response) => {
    const revision = z.number().int().nonnegative().parse(request.body?.revision)
    await characters.change(request.params.id, revision, null)
    response.json({ ok: true })
  })
  app.post('/api/characters/:id/projects', async (request, response) => {
    const input = seriesSchema.parse(request.body)
    response.status(201).json(await characters.createProject(request.params.id, input))
  })
}
