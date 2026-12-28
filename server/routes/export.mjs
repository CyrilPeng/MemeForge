import { z } from 'zod'
import { MAX_STICKER_COUNT, captionQuery } from '../schemas.mjs'
import { exportProject, createExport, validateExport } from '../export.mjs'

const exportQuery = z.object({
  profile: z.enum(['archive', 'wechat-static', 'wechat-animated']).default('archive'),
  ids: z
    .string()
    .regex(/^\d{2}(,\d{2})*$/u)
    .transform((value) => value.split(','))
    .refine(
      (ids) => ids.length <= MAX_STICKER_COUNT,
      '选择的表情不能超过 ' + MAX_STICKER_COUNT + ' 张。',
    )
    .optional(),
  compress: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  partial: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
})

export function registerExport(app, context) {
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
  app.get('/api/projects/:id/export-check', async (request, response) =>
    response.json(
      await validateExport(
        store,
        await exportProject(store, request.params.id, request.query.revision),
        {
          ...exportQuery.parse(request.query),
          captions: captionQuery.parse(request.query),
          signal: abortOnClose(response),
        },
      ),
    ),
  )
  app.get('/api/projects/:id/export', async (request, response) => {
    const project = await exportProject(store, request.params.id, request.query.revision)
    const { buffer, validation } = await createExport(store, project, {
      ...exportQuery.parse(request.query),
      captions: captionQuery.parse(request.query),
      signal: abortOnClose(response),
    })
    response.attachment(`${validation.wechatName || project.plan.name}.zip`).send(buffer)
  })
}
