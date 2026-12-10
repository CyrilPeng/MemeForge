export type MaterialSource = 'wechat' | 'general' | 'unknown'
type Material = {
  id: string
  filename: string
  model: string
  materialSource?: MaterialSource
  wechat?: boolean
  stale?: boolean
}
export function materialSource(asset?: Material): MaterialSource
export function materialReady(asset: Material | undefined, forWechat: boolean): boolean
