import { materialSource } from '../shared/material-readiness.mjs'
import { createHash } from 'node:crypto'
import { WECHAT_APPRECIATION_IDS, wechatThemeLines } from './specs.mjs'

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
  if (wechat && id === 'banner') return signature([plan.textMode, ...wechatThemeLines(plan)])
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
  if (version.type === 'gif' && !matchesGif(state, item, version))
    throw Object.assign(
      new Error('这版 GIF 与当前底图或分镜不配套。请先恢复配套底图和分镜；当前版本已保留。'),
      { status: 409 },
    )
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

export function migrateImportedCaptions(project) {
  if (project.plan.textMode === 'text-only') return false
  let changed = false
  for (const state of Object.values(project.stickers)) {
    const assets = [state.png, state.gif, ...state.versions].filter(Boolean)
    for (const asset of assets) {
      if (
        !asset.captionEditable &&
        asset.fixedCaption === undefined &&
        asset.model === '导入素材包' &&
        [asset.id + '.png', asset.id + '.gif'].includes(asset.filename)
      ) {
        asset.fixedCaption = 'unknown'
        changed = true
      }
    }
    const fixedSources = new Map(
      assets
        .filter((a) => a.fixedCaption && a.filename.endsWith('.png'))
        .map((a) => [a.id, a.fixedCaption]),
    )
    for (const asset of assets) {
      const source = fixedSources.get(asset.sourcePngId)
      if (source && !asset.captionEditable && asset.fixedCaption === undefined) {
        asset.fixedCaption = asset.model === '本地轻动效' ? source : 'unknown'
        changed = true
      }
    }
  }
  return changed
}

export function migrateVersions(project) {
  project.candidatePortraitId ??= null
  project.materialVersions ??= {}
  migrateStickerCaptions(project)
  for (const [id, asset] of Object.entries(project.materials)) {
    if (!asset.stale && project.selectedPortraitId && !importedMaterial(asset)) {
      asset.sourcePortraitId ??= project.selectedPortraitId
      if (!(id === 'banner' && asset.wechat && !asset.sourcePngId))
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

function importedMaterial(asset) {
  return asset?.wechat && asset.model === '导入素材包' && asset.filename === asset.id + '.png'
}

function legacyBannerHash(plan) {
  return signature([plan.character, plan.style, plan.textMode])
}

function reviewableBanner(project, asset) {
  return (
    importedMaterial(asset) &&
    !asset.prompt &&
    !asset.sourcePngId &&
    asset.sourcePortraitId === project.selectedPortraitId &&
    (!asset.signature || asset.signature === legacyBannerHash(project.plan))
  )
}

function applyBanner(project, next) {
  const current = project.materials.banner
  let changed =
    next.id !== current.id ||
    next.signature !== current.signature ||
    next.needsThemeConfirmation !== current.needsThemeConfirmation ||
    next.stale !== Boolean(current.stale)
  if (changed) project.materials.banner = next
  // Pin the same theme to the historical copy, including projects whose active copy
  // already has the stronger hash. Reopening or restoring it must not invent a new baseline.
  if (!next.stale) {
    for (const version of project.materialVersions.banner ?? []) {
      if (version.id === next.id && version.signature !== next.signature) {
        version.signature = next.signature
        changed = true
      }
    }
  }
  return changed
}

export function confirmImportedMaterial(project, id) {
  const asset = project.materials[id]
  if (!asset) return false
  if (materialSource(asset) !== 'unknown') return id === 'banner' && confirmImportedBanner(project)
  const confirmed = {
    ...asset,
    wechat: true,
    materialSource: 'wechat',
    stale: false,
    sourcePortraitId: project.selectedPortraitId,
    signature: materialSignature(project.plan, id, true),
  }
  delete confirmed.needsThemeConfirmation
  delete confirmed.sourcePngId
  project.materials[id] = confirmed
  const history = project.materialVersions[id] ?? []
  project.materialVersions[id] = history.map((v) => (v.id === asset.id ? { ...confirmed } : v))
  return true
}

export function confirmImportedBanner(project) {
  const banner = project.materials.banner
  if (!banner?.stale || !reviewableBanner(project, banner)) return false
  const confirmed = {
    ...banner,
    signature: materialSignature(project.plan, 'banner', true),
    stale: false,
  }
  delete confirmed.needsThemeConfirmation
  return applyBanner(project, confirmed)
}

// Old banner hashes covered only the character and style. An archive import shares one
// timestamp across its assets; its cover/icon hash also binds the original name and actions.
export function reconcileWechatBanner(project) {
  const current = project.materials.banner
  if (!current?.wechat || current.sourcePngId) return false
  const { plan } = project
  const expected = materialSignature(plan, 'banner', true)
  const legacy = legacyBannerHash(plan)
  const theme = wechatThemeLines(plan).join('\n') + '\n'
  const matches = (asset) => {
    if (!asset.wechat || asset.sourcePngId || asset.sourcePortraitId !== project.selectedPortraitId)
      return false
    if (asset.signature === expected) return true
    if (asset.signature && asset.signature !== legacy) return false
    if (reviewableBanner(project, asset))
      return ['cover', 'icon'].some((id) =>
        [project.materials[id], ...(project.materialVersions[id] ?? [])].some(
          (peer) =>
            importedMaterial(peer) &&
            asset.createdAt &&
            peer.createdAt === asset.createdAt &&
            peer.signature === materialSignature(plan, id, true),
        ),
      )
    const firstLine = asset.prompt?.indexOf('\n') ?? -1
    return firstLine >= 0 && asset.prompt.startsWith(theme, firstLine + 1)
  }
  const best = matches(current) ? current : project.materialVersions.banner?.findLast(matches)
  const next = best ? { ...best, signature: expected, stale: false } : { ...current, stale: true }
  if (!best && reviewableBanner(project, current)) next.needsThemeConfirmation = true
  else delete next.needsThemeConfirmation
  return applyBanner(project, next)
}

export function reconcileMaterials(project) {
  const textSources = new Set(
    project.plan.textMode === 'text-only' ? validTextStickers(project).map(({ id }) => id) : [],
  )
  for (const [id, versions] of Object.entries(project.materialVersions)) {
    if (
      id === 'banner' &&
      project.materials.banner?.wechat &&
      !project.materials.banner.sourcePngId
    ) {
      reconcileWechatBanner(project)
      continue
    }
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
