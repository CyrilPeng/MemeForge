export type ModelKind = 'chat' | 'image' | 'vision'
export type Pricing = { currency: 'CNY' | 'USD' } & Record<ModelKind, number | null>
export type CostEstimate = {
  currency: Pricing['currency']
  total: number | null
  subtotal: number
  missing: ModelKind[]
}
export function estimateCost(
  settings: { pricing: Pricing },
  calls: Partial<Record<ModelKind, number>>,
): CostEstimate
export function describeCost(cost: CostEstimate): string
