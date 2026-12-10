// Older delivery imports copied the album's mode onto every file. That flag alone is not provenance.
export function materialSource(asset) {
  if (asset?.materialSource) return asset.materialSource
  if (asset?.model === '导入素材包' && asset.filename === asset.id + '.png') return 'unknown'
  return asset?.wechat ? 'wechat' : 'general'
}

export function materialReady(asset, forWechat) {
  return Boolean(asset && !asset.stale && (!forWechat || materialSource(asset) === 'wechat'))
}
