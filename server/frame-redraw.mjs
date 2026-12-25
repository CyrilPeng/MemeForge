import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { acceptsReferenceImages } from '../shared/image-capabilities.mjs'
import { estimateCost } from '../shared/model-cost.mjs'
import { readStickerArtwork, renderGifArtwork } from './captions.mjs'
import { checkImage, removeEdgeBackground, reviewGif } from './images.mjs'
import { generateImage } from './providers.mjs'
import { supportsDrawing } from './schemas.mjs'
import { alignRedrawnFrame } from './frame-registration.mjs'

const signingKey = randomBytes(32)
const redrawNonces = new WeakMap()

function sign(parts) {
  return createHmac('sha256', signingKey).update(JSON.stringify(parts)).digest('base64url')
}

export function currentGif(project, stickerId, assetId) {
  const state = project.stickers[stickerId]
  if (!state?.gif || state.gif.id !== assetId || state.gifStale || state.stale)
    throw Object.assign(new Error('动图已更新或失效，请重新打开最新版本。'), { status: 409 })
  return state.gif
}

export async function prepareRedraw(
  store,
  project,
  stickerId,
  options,
  settings = structuredClone(store.settings),
) {
  const { assetId, frame, note } = options
  const gif = currentGif(project, stickerId, assetId)
  const sticker = project.plan.stickers.find((item) => item.id === stickerId)
  const still = project.stickers[stickerId].png
  if (!sticker || !still || gif.sourcePngId !== still.id)
    throw Object.assign(new Error('动图缺少配套底图，请先恢复底图。'), { status: 409 })
  if (!supportsDrawing(settings) || !acceptsReferenceImages(settings.image))
    throw Object.assign(new Error('单帧重绘需要在「模型连接」中配置生图服务和参考图编辑。'), {
      status: 400,
    })

  const source = await renderGifArtwork(store, project, stickerId, gif)
  const { pages } = await sharp(source, { animated: true }).metadata()
  if (!pages || pages < 2 || pages > 60 || frame > pages)
    throw Object.assign(new Error('帧编号与当前动图不符，请重新选择。'), { status: 400 })

  const previous = frame === 1 ? pages : frame - 1
  const next = frame === pages ? 1 : frame + 1
  const frames = [...new Set([frame, previous, next])]
  const portrait = project.plan.textMode === 'text-only' ? undefined : store.activePortrait(project)
  const estimate = {
    model: settings.image.model,
    calls: 1,
    connection: URL.parse(settings.image.baseUrl)?.origin,
    cost: estimateCost(settings, { image: 1 }),
    frames,
    portrait: Boolean(portrait),
  }
  if (!redrawNonces.has(project)) redrawNonces.set(project, randomUUID())
  estimate.estimateId = sign([
    project.id,
    project.revision,
    redrawNonces.get(project),
    stickerId,
    assetId,
    frame,
    note,
    estimate,
    still.id,
    portrait?.id,
    settings.image,
    settings.proxyUrl,
  ])
  return { source, pages, sticker, gif, still, portrait, settings, estimate }
}

function previewSignature(project, stickerId, assetId, frame, dataUrl, model, note) {
  return sign([project.id, stickerId, assetId, frame, dataUrl, model, note])
}

export function verifyRedraw(project, stickerId, assetId, { frame, dataUrl, redraw }) {
  const { model, note, signature } = redraw
  if (signature !== previewSignature(project, stickerId, assetId, frame, dataUrl, model, note))
    throw Object.assign(new Error('重绘预览已失效，请重新生成。'), { status: 409 })
  return { model, prompt: `第 ${frame} 帧重绘：${note}` }
}

export async function drawFrameBytes(store, project, prepared, { frame, note }, signal, onUsage) {
  const { source, pages, sticker, gif, still, portrait, settings, estimate } = prepared
  const { frames } = estimate
  const references = await Promise.all(frames.map((index) => reviewGif(source, index)))
  references.push(await readStickerArtwork(store, project, still))
  if (portrait) references.push(await store.readAsset(project.id, portrait))
  const prompt = [
    `Edit only the first reference, frame ${frame} of ${pages} in a looping sticker. Return one square frame.`,
    frames.length === 2
      ? 'The second image is both the previous and next frame.'
      : 'The second and third images are the previous and next frames, in order.',
    'Use the remaining references for the original character design and style.',
    'Keep the framing, camera, scale, colors and stationary parts fixed. The pose must connect smoothly to both neighbors. Transparent or pure white background. No grid or borders.',
    gif.fixedCaption || project.plan.textMode === 'text-only'
      ? 'Preserve all existing lettering in the first image exactly, including its position.'
      : 'No text or captions.',
    `Character: ${project.plan.character}. Style: ${project.plan.style}. Action: ${sticker.prompt}.`,
    `Correction for frame ${frame}: ${note}`,
  ].join('\n')
  signal.throwIfAborted()
  const image = await generateImage({
    settings,
    signal,
    prompt,
    references: references.map((bytes) => ({ bytes })),
    label: `GIF ${sticker.label} 第 ${frame} 帧重绘`,
    onUsage,
  })
  signal.throwIfAborted()
  // These references already include the sticker margins. Keep the full canvas for alignment.
  const bytes = await sharp(await removeEdgeBackground(image))
    .resize(240, 240, { fit: 'contain', background: 'transparent' })
    .png()
    .toBuffer()
  await checkImage(bytes, 240, 240)
  return alignRedrawnFrame(bytes, references.slice(1, frames.length), { signal })
}

export async function redrawFrame(store, project, prepared, { frame, note }, signal) {
  const {
    sticker,
    gif,
    estimate: { model },
  } = prepared
  // Consume this confirmation under the project lock, even if the usage write fails.
  redrawNonces.delete(project)
  const bytes = await drawFrameBytes(
    store,
    project,
    prepared,
    { frame, note },
    signal,
    async (record) => {
      const updated = { ...project, usage: [{ ...record, id: randomUUID() }, ...project.usage] }
      await store.saveProject(updated)
      Object.assign(project, updated)
    },
  )
  const dataUrl = 'data:image/png;base64,' + bytes.toString('base64')
  const signature = previewSignature(project, sticker.id, gif.id, frame, dataUrl, model, note)
  return { frame, dataUrl, redraw: { model, note, signature } }
}
