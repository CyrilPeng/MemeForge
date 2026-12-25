const labels = { chat: '对话规划', image: '生图', vision: '视觉质检' }

export function estimateCost({ pricing }, calls) {
  const missing = []
  let units = 0
  for (const kind of Object.keys(labels)) {
    const count = calls[kind] ?? 0
    if (!count) continue
    const price = pricing?.[kind]
    if (price == null) missing.push(kind)
    else units += Math.round(price * 1_000_000) * count
  }
  const subtotal = units / 1_000_000
  return {
    currency: pricing?.currency ?? 'CNY',
    total: missing.length ? null : subtotal,
    subtotal,
    missing,
  }
}

export function describeCost({ currency, total, subtotal, missing }) {
  const amount = new Intl.NumberFormat('zh-CN', {
    style: 'currency',
    currency,
    maximumFractionDigits: 6,
  }).format(subtotal)
  if (total !== null) return '预计费用 ' + amount
  const partial = subtotal ? '已计价部分 ' + amount + '，' : ''
  return partial + '未填写' + missing.map((kind) => labels[kind]).join('、') + '单价'
}
