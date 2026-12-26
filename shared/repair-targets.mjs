// Both the quote and the report use the same eligibility rules. Paid rework is
// tied to one exact asset, never to whichever version becomes current later.
export function repairMethod(project, finding) {
  if (!finding || finding.ignored || project.plan.textMode === 'text-only') return
  const { id, format, frame, assetId, code } = finding
  if (!project.characterLocked || !project.selectedPortraitId) return
  const state = project.stickers[id]
  const material = format === 'material'
  const source = material ? project.materials[id] : state?.[format]
  if (!source || source.id !== assetId || source.stale || source.fixedCaption) return
  if (project.repairCandidates?.some((item) => item.id === id && candidateCurrent(project, item)))
    return
  if (material) return project.wechatMode && source.wechat ? 'material' : undefined
  if (!state?.png || state.stale || !project.plan.stickers.some((item) => item.id === id)) return
  if (format === 'png') return 'still'
  if (state.gifStale || source.sourcePngId !== state.png.id || state.png.fixedCaption) return
  const count = source.frames ?? source.inspection?.frames
  // On a loop the reported frame locates the seam; it isn't an isolated bad pose.
  if (frame && frame <= count && count <= 60 && code !== 'sway' && code !== 'loop') return 'frame'
  if ([4, 8, 12, 16].includes(count)) return 'storyboard'
}

export function candidateCurrent(project, candidate) {
  const { id, format, originalId, portraitId } = candidate
  if (project.selectedPortraitId !== portraitId || !project.characterLocked) return false
  if (format === 'material') {
    const asset = project.materials[id]
    return Boolean(project.wechatMode && asset?.id === originalId && !asset.stale)
  }
  const state = project.stickers[id]
  const sticker = project.plan.stickers.find((item) => item.id === id)
  // A legacy motion preview may remain valid after a storyboard edit, but a
  // complete redrawing of that preview is bound to the four beats it used.
  if (
    candidate.method === 'storyboard' &&
    candidate.sourceAnimation !== undefined &&
    ['start', 'action', 'peak', 'loop'].some(
      (key) => candidate.sourceAnimation?.[key] !== sticker?.animation?.[key],
    )
  )
    return false
  return Boolean(
    state?.[format]?.id === originalId &&
      !state.stale &&
      (format === 'png' || (!state.gifStale && candidate.asset.sourcePngId === state.png?.id)) &&
      sticker,
  )
}

export function repairLabel(method, frame) {
  return {
    frame: '第 ' + frame + ' 帧',
    still: '静态图',
    storyboard: '整张动图',
    material: '微信物料',
  }[method]
}
