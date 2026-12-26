import { repairMethod, candidateCurrent } from '../shared/repair-targets.mjs'
import { readStickerArtwork, renderGifArtwork } from './captions.mjs'
import { mergeFrameRegion } from './frame-region.mjs'
import { checkImage, editStickerGif } from './images.mjs'
import { inspectGifContinuity } from './gif-continuity.mjs'
import { drawFrameBytes, prepareRedraw } from './frame-redraw.mjs'
import { renderStickerGif } from './animation.mjs'
import { safeProviderError } from './providers.mjs'
import { repairTargets } from './suite-plan.mjs'
import {
  animationSignature,
  materialSignature,
  matchesSticker,
  rememberMaterial,
  selectStickerVersion,
} from './versions.mjs'
import { findDuplicateArtwork } from './sticker-assets.mjs'
import { MATERIAL_SPECS } from './specs.mjs'
import { findingKey, setFindingIgnored } from './review-decisions.mjs'

const outdated = () =>
  Object.assign(new Error('原稿或候选已变化，请刷新后重新比较。'), { status: 409 })

function selectedCandidate(project, candidateId, { originalId, revision }) {
  if (revision !== project.revision) throw outdated()
  const candidate = project.repairCandidates?.find((entry) => entry.asset.id === candidateId)
  if (!candidate || originalId !== candidate.originalId) throw outdated()
  return candidate
}

async function spliceCandidate(store, project, candidate, region) {
  if (project.planDraft || !candidateCurrent(project, candidate)) throw outdated()
  const { frame, id, asset } = candidate
  if (candidate.method !== 'frame' || candidate.format !== 'gif' || !frame)
    throw Object.assign(new Error('仅单帧候选可以局部采用。'), { status: 400 })
  const [source, drawn] = await Promise.all([
    renderGifArtwork(store, project, id, project.stickers[id].gif),
    store.readAsset(project.id, asset),
  ])
  return mergeFrameRegion(source, drawn, frame, region)
}

export async function previewRepair(store, project, candidateId, options) {
  const candidate = selectedCandidate(project, candidateId, options)
  const { gif, frame } = await spliceCandidate(store, project, candidate, options.region)
  return {
    dataUrl: 'data:image/gif;base64,' + gif.toString('base64'),
    frameUrl: 'data:image/png;base64,' + frame.toString('base64'),
  }
}

export async function decideRepair(store, project, candidateId, options) {
  const { action, region } = options
  const updated = structuredClone(project)
  const candidate = selectedCandidate(updated, candidateId, options)
  const writer = store.jobAssetWriter(project)
  try {
    await applyDecision(store, updated, candidate, action, region, writer)
    await store.saveProject(updated)
    Object.assign(project, updated)
  } catch (error) {
    if (region) await writer.discardUnused()
    throw error
  }
  if (action === 'discard' || region) {
    const { asset } = candidate
    await store
      .discardUnreferenced(
        project,
        [asset, asset.storyboard, asset.repairSource?.asset].filter(Boolean).map((a) => a.filename),
      )
      .catch(() => console.error('未能清理未采用的候选文件。'))
  }
  return project
}

async function applyDecision(store, updated, candidate, action, region, writer) {
  const { id, format, asset } = candidate
  const active = candidateCurrent(updated, candidate)
  if (action === 'accept') {
    if (updated.planDraft || !active) throw outdated()
    const material = format === 'material'
    const spec = material && MATERIAL_SPECS.find((s) => s.id === id)
    if (
      material &&
      (!spec ||
        !asset.wechat ||
        asset.sourcePortraitId !== candidate.portraitId ||
        asset.signature !== materialSignature(updated.plan, id, true))
    )
      throw outdated()
    const bytes = region
      ? (await spliceCandidate(store, updated, candidate, region)).gif
      : await store.readAsset(updated.id, asset)
    const inspection = await checkImage(bytes, spec?.width ?? 240, spec?.height ?? 240, {
      gif: format === 'gif',
    })
    if (
      spec &&
      (inspection.transparent !== spec.wechat.transparent ||
        bytes.length > spec.wechat.limit * 1024)
    )
      throw outdated()
    if (material) rememberMaterial(updated, id, asset)
    else {
      const sticker = updated.plan.stickers.find((s) => s.id === id)
      if (format === 'png') {
        if (!matchesSticker(updated, sticker, asset)) throw outdated()
        const duplicate = findDuplicateArtwork(updated, sticker, asset)
        if (duplicate)
          throw Object.assign(new Error('与「' + duplicate.label + '」高度重复，请保留原稿。'), {
            status: 409,
          })
      }
      const version = { ...asset, type: format }
      if (region) {
        const saved = await writer.asset(updated.id, 'sticker-' + id + '.gif', bytes, {
          model: asset.model,
          prompt: '第 ' + candidate.frame + ' 帧局部采用：' + candidate.message,
        })
        Object.assign(version, saved, { inspection, frames: inspection.frames })
      }
      updated.stickers[id].versions.push(version)
      selectStickerVersion(updated, sticker, version)
    }
  }
  if (action === 'discard' && active && !candidate.custom && candidate.findingKey) {
    setFindingIgnored(updated, candidate.findingKey, true)
  }
  updated.repairCandidates = updated.repairCandidates.filter((entry) => entry !== candidate)
}

// Candidate generation shares the suite queue, but never selects a replacement for the user.
export async function runSuiteRepairs(runner, context, onUsage) {
  const { project, job, controller, suite } = context
  const manual = job.parameters.mode === 'repair'
  const custom = job.parameters.custom
  const report = manual ? project.jobs.find(({ id }) => id === job.parameters.reportId) : job
  if (!manual) {
    const targets = repairTargets(project, report, { repairBudget: suite.repairBudget })
    job.items = job.items.filter(({ phase }) => phase !== 'repair')
    job.items.push(...targets.map((target) => ({ ...target, status: 'queued' })))
    job.total = job.items.length
  }
  for (const item of job.items.filter(({ phase }) => phase === 'repair')) {
    controller.signal.throwIfAborted()
    item.status = 'running'
    runner.touch(project)
    const writer = runner.store.jobAssetWriter(project)
    try {
      const finding = custom ?? report.findings[item.findingIndex]
      if (item.method !== repairMethod(project, finding) || job.calls >= job.estimatedCalls)
        throw new Error('原稿已变化或达到本轮调用上限。')
      const asset = await context.drawing.attempt([item], () =>
        generateCandidate(runner, { ...context, writer, onUsage }, item, finding),
      )
      const warnings =
        finding.format === 'gif'
          ? await inspectGifContinuity(await runner.store.readAsset(project.id, asset), {
              signal: controller.signal,
            })
          : undefined
      controller.signal.throwIfAborted()
      project.repairCandidates ??= []
      project.repairCandidates.push({
        id: item.id,
        originalId: finding.assetId,
        portraitId: project.selectedPortraitId,
        jobId: job.id,
        ...(custom ? { custom: true } : { reportId: report.id, findingKey: findingKey(finding) }),
        format: finding.format,
        method: item.method,
        asset,
        frame: item.method === 'frame' ? finding.frame : undefined,
        ...(item.method === 'storyboard' && {
          sourceAnimation: project.plan.stickers.find((s) => s.id === item.id)?.animation ?? null,
        }),
        message: finding.message,
        warnings,
      })
      item.status = 'completed'
      job.succeeded++
    } catch (error) {
      await writer.discardUnused()
      controller.signal.throwIfAborted()
      item.status = 'failed'
      item.error = safeProviderError(error, context.settings)
    }
    job.progress++
    await runner.saveProgress(project)
  }
}

async function generateCandidate(runner, context, { id, method, label }, finding) {
  const {
    project,
    writer,
    plan,
    job,
    settings,
    controller: { signal },
    onUsage,
  } = context
  const { store } = runner
  const note =
    (job.parameters.custom
      ? 'Apply the requested change while preserving the original character, composition and theme. These edits take priority over the original pose details: '
      : 'Correct this visual defect while preserving the original subject, composition and theme: ') +
    finding.message
  if (method === 'material') {
    // Use the normal WeChat compositor and duplicate checks in a temporary selection.
    const draft = {
      ...project,
      materials: { ...project.materials },
      materialVersions: { ...project.materialVersions, [id]: [] },
    }
    await runner.runMaterial(
      { ...context, project: draft, job: { ...job, parameters: { note, materialMode: 'wechat' } } },
      { id },
    )
    return draft.materials[id]
  }
  const sticker = plan.stickers.find((s) => s.id === id)
  const state = project.stickers[id]
  const model = settings.image.model
  if (method === 'still') {
    const prompt = runner.artPrompt(plan, sticker, note)
    const stickerSource = await readStickerArtwork(store, project, state.png)
    const refs = await runner.references(context, { stickerSource })
    const bytes = await runner.image(context, prompt, '返工 · ' + label, refs)
    const draft = { ...project, stickers: { ...project.stickers, [id]: { versions: [] } } }
    return runner.saveSticker({ ...context, project: draft }, { id }, bytes)
  }
  const original = state.gif
  let buffer, storyboard
  if (method === 'frame') {
    const options = { assetId: original.id, frame: finding.frame, note }
    const prepared = await prepareRedraw(store, project, id, options, settings)
    const bytes = await drawFrameBytes(store, project, prepared, options, signal, onUsage)
    buffer = await editStickerGif(prepared.source, { replacement: { frame: finding.frame, bytes } })
    storyboard = original.storyboard
  } else {
    const source = await readStickerArtwork(store, project, state.png)
    const inspection = await checkImage(await store.readAsset(project.id, original), 240, 240, {
      gif: true,
    })
    if (![4, 8, 12, 16].includes(inspection.frames))
      throw new Error('当前动图的帧数不支持整张重绘。')
    const rendered = await renderStickerGif({
      settings,
      signal,
      onUsage,
      prompt: runner.artPrompt(plan, sticker, ''),
      correction: note,
      source,
      animation: sticker.animation,
      label: '返工 · ' + label,
      references: await runner.references(context, { stickerSource: source }),
      options: { gifMode: 'storyboard', frames: inspection.frames, delay: 150 },
      timing: { delays: inspection.delays, loop: inspection.loop ?? -1 },
    })
    buffer = rendered.buffer
    storyboard = await writer.asset(
      project.id,
      'sticker-' + id + '-storyboard.png',
      rendered.storyboard,
    )
  }
  signal.throwIfAborted()
  const inspection = await checkImage(buffer, 240, 240, { gif: true })
  return {
    ...(await writer.asset(project.id, 'sticker-' + id + '.gif', buffer, { model, prompt: note })),
    inspection,
    frames: inspection.frames,
    bakedCaption: false,
    sourcePngId: state.png.id,
    storyboard,
    animationSignature:
      method === 'frame' ? original.animationSignature : animationSignature(sticker.animation),
  }
}
