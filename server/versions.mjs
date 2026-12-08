import { createHash } from 'node:crypto'
import { WECHAT_APPRECIATION_IDS } from './specs.mjs'

function signature(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20)
}

export function stickerArtMode(plan) {
  return plan.textMode === 'text-only' ? 'text-only' : 'none'
}

function legacyStickerSignature(plan, item, textMode) {
  return signature([plan.character, plan.style, textMode, item.label, item.caption, item.prompt])
}

export function stickerSignature(plan, item) {
  const mode = stickerArtMode(plan)
  return legacyStickerSignature(plan, mode === 'text-only' ? item : { ...item, caption: '' }, mode)
}

export function animationSignature(animation) {
  return animation && signature([animation.start, animation.action, animation.peak, animation.loop])
}

function matchesGif(state, item, asset) {
  return Boolean(
    asset &&
      !state.stale &&
      asset.sourcePngId === state.png?.id &&
      (!asset.animationSignature ||
        asset.animationSignature === animationSignature(item.animation)),
  )
}

function reconcileStickerGif(state, item) {
  if (!matchesGif(state, item, state.gif)) {
    state.gif =
      state.versions.findLast(
        (asset) =>
          asset.type === 'gif' &&
          matchesGif(state, item, asset) &&
          (!state.gif?.animationSignature ||
            asset.animationSignature ||
            asset.sourcePngId !== state.gif.sourcePngId),
      ) || state.gif
  }
  state.gifStale = Boolean(state.gif && !matchesGif(state, item, state.gif))
}

export function materialSignature(plan, id, wechat = false) {
  if (wechat && (id === 'cover' || id === 'icon'))
    return signature([
      plan.character,
      plan.style,
      plan.textMode,
      plan.name,
      plan.introduction,
      plan.stickers.slice(0, 6).map(({ label, prompt }) => [label, prompt]),
    ])
  if (wechat && WECHAT_APPRECIATION_IDS.includes(id))
    return signature([plan.character, plan.style, plan.textMode, plan.name, plan.introduction])
  if (wechat) return signature([plan.character, plan.style, plan.textMode])
  return signature(
    id === 'banner' ? [plan.character, plan.style, plan.name] : [plan.character, plan.style],
  )
}

export function matchesSticker(project, item, asset) {
  return Boolean(
    asset &&
      (project.plan.textMode === 'text-only' ||
        asset.sourcePortraitId === project.selectedPortraitId) &&
      asset.signature === stickerSignature(project.plan, item),
  )
}

export function selectStickerVersion(project, item, version) {
  const state = project.stickers[item.id]
  if (version.type === 'gif') state.gif = version
  else state.png = version
  state.stale = Boolean(state.png && !matchesSticker(project, item, state.png))
  if (version.type === 'gif') state.gifStale = !matchesGif(state, item, version)
  if (version.type === 'png') {
    reconcileStickerGif(state, item)
    state.repairSource = state.stale ? undefined : version.repairSource
    state.qualityIssue = version.artworkInfo?.opaque
      ? '原图背景未抠净，建议替换透明底图片。'
      : undefined
    if (project.plan.textMode === 'text-only') reconcileMaterials(project)
  }
}

export function rememberMaterial(project, id, asset) {
  const versions = (project.materialVersions[id] ??= [])
  versions.push(asset)
  project.materials[id] = { ...asset, stale: false }
}

function migrateStickerCaptions(project) {
  const plan = { ...project.plan, textMode: 'none' }
  for (const item of project.plan.stickers) {
    const state = project.stickers[item.id]
    if (!state) continue
    const current = stickerSignature(plan, item)
    const captioned = legacyStickerSignature(plan, item, 'caption')
    const uncaptioned = legacyStickerSignature(plan, item, 'none')
    const stills = [state.png, ...state.versions.filter(({ type }) => type === 'png')].filter(
      Boolean,
    )
    for (const asset of stills) {
      if (asset.bakedCaption !== undefined) continue
      if (![captioned, uncaptioned].includes(asset.signature)) continue
      asset.bakedCaption = asset.signature === captioned
      if (asset.repairSource?.signature === asset.signature) asset.repairSource.signature = current
      asset.signature = current
    }
    if ([captioned, uncaptioned].includes(state.repairSource?.signature))
      state.repairSource.signature = current
    for (const asset of [state.gif, ...state.versions.filter(({ type }) => type === 'gif')]) {
      if (!asset || asset.bakedCaption !== undefined) continue
      const still = stills.find(({ id }) => id === asset.sourcePngId)
      if (still?.bakedCaption !== undefined) asset.bakedCaption = still.bakedCaption
    }
  }
}

export function migrateVersions(project) {
  project.candidatePortraitId ??= null
  project.materialVersions ??= {}
  migrateStickerCaptions(project)
  for (const [id, asset] of Object.entries(project.materials)) {
    if (!asset.stale && project.selectedPortraitId) {
      asset.sourcePortraitId ??= project.selectedPortraitId
      asset.signature ??= materialSignature(project.plan, id, asset.wechat)
    }
    const versions = (project.materialVersions[id] ??= [])
    if (!versions.some((version) => version.id === asset.id)) versions.push(asset)
  }
}

export function reconcileVersions(project) {
  migrateStickerCaptions(project)
  for (const item of project.plan.stickers) {
    const state = project.stickers[item.id]
    if (!state) continue
    if (!matchesSticker(project, item, state.png)) {
      state.png =
        state.versions.findLast(
          (asset) => asset.type === 'png' && matchesSticker(project, item, asset),
        ) || state.png
    }
    state.stale = Boolean(state.png && !matchesSticker(project, item, state.png))
    reconcileStickerGif(state, item)
    if (!matchesSticker(project, item, state.repairSource)) {
      state.repairSource = state.stale ? undefined : state.png?.repairSource
      state.qualityIssue =
        !state.stale && state.png?.artworkInfo?.opaque
          ? '原图背景未抠净，建议替换透明底图片。'
          : undefined
    }
  }
  reconcileMaterials(project)
}

function validTextStickers(project) {
  return project.plan.stickers.flatMap(({ id }) => {
    const state = project.stickers[id]
    return state?.png && !state.stale ? [state.png] : []
  })
}

export function textMaterialSource(project) {
  return validTextStickers(project)[0]
}

export function reconcileMaterials(project) {
  const textSources = new Set(
    project.plan.textMode === 'text-only' ? validTextStickers(project).map(({ id }) => id) : [],
  )
  for (const [id, versions] of Object.entries(project.materialVersions)) {
    const matches = (asset) =>
      asset?.sourcePngId
        ? textSources.has(asset.sourcePngId)
        : asset?.sourcePortraitId === project.selectedPortraitId &&
          asset?.signature === materialSignature(project.plan, id, asset.wechat)
    const current = project.materials[id]
    const best = matches(current) ? current : versions.findLast(matches)
    if (best) project.materials[id] = { ...best, stale: false }
    else if (current) project.materials[id] = { ...current, stale: true }
  }
}
