import type { Job, JobParameters } from './types'

export const STICKER_COUNT_MIN = 4
export const STICKER_COUNT_MAX = 48
export const STICKER_COUNT_PRESETS = [8, 9, 12, 16, 24] as const

export const ANIMATION_BEATS = [
  ['start', '起手'],
  ['action', '动作'],
  ['peak', '强调'],
  ['loop', '回环'],
] as const

export const DEFAULT_LABELS = [
  '收到',
  '摸鱼',
  '好耶',
  '加班',
  '困了',
  '下班',
  '早安',
  '比心',
  '委屈',
  '无语',
  '冲鸭',
  '晚安',
  '震惊',
  '拜托',
  '干饭',
  '哈哈哈',
  '谢谢',
  '加油',
  '生气',
  '好的',
  '溜了',
  '抱抱',
  '在吗',
  '快乐',
]
export const STEPS = [
  { id: 'idea', label: '聊聊想法', short: '想法' },
  { id: 'portrait', label: '角色定妆', short: '定妆' },
  { id: 'stickers', label: '静态表情', short: '静态' },
  { id: 'gif', label: '让它动起来', short: '动图' },
  { id: 'materials', label: '上架物料', short: '物料' },
] as const
export type Step = (typeof STEPS)[number]['id']
export const JOB_NAMES: Record<string, string> = {
  portrait: '角色定妆',
  stickers: '静态表情',
  gif: 'GIF 动图',
  materials: '上架物料',
}
export function jobName(job: Job) {
  if (job.kind === 'suite') return job.estimatedMode || '整套创作'
  if (job.parameters.materialMode === 'wechat' && job.kind === 'materials') return '微信专辑物料'
  return job.items.some((item) => item.kind === 'materials')
    ? '静态表情与微信物料'
    : JOB_NAMES[job.kind]
}

export function retryJobParameters(
  job: Exclude<Job, { kind: 'suite' }>,
  items: Job['items'],
): JobParameters {
  if (job.kind === 'stickers') {
    const ids = items.filter((item) => item.kind !== 'materials').map(({ id }) => id)
    const wechatMaterialIds = items.filter((item) => item.kind === 'materials').map(({ id }) => id)
    if (!ids.length && wechatMaterialIds.length) {
      return {
        kind: 'materials',
        materialMode: 'wechat',
        ids: wechatMaterialIds,
        note: job.parameters.note,
      }
    }
    return { ...job.parameters, ids, wechatMaterialIds }
  }
  return {
    ...job.parameters,
    ids: job.kind === 'portrait' ? undefined : items.map(({ id }) => id),
  }
}
export const JOB_STATES: Record<string, string> = {
  queued: '排队中',
  running: '生成中',
  completed: '已完成',
  failed: '未完成',
  partial: '部分完成',
  cancelled: '已取消',
}
export const formatTime = (value: string) =>
  new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
