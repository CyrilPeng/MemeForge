export const MATERIAL_SPECS = [
  {
    id: 'banner',
    name: '详情页横幅',
    width: 750,
    height: 400,
    filename: 'banner.png',
    text: '',
    wechat: { limit: 500, transparent: false, required: true, framing: '彩色实底 · 无字场景' },
  },
  {
    id: 'cover',
    name: '表情包封面',
    width: 240,
    height: 240,
    filename: 'cover.png',
    text: '',
    wechat: {
      limit: 500,
      transparent: true,
      required: true,
      framing: '正面半身或全身 · 透明底 · 无白描边',
    },
  },
  {
    id: 'icon',
    name: '聊天页图标',
    width: 50,
    height: 50,
    filename: 'icon.png',
    text: '',
    wechat: {
      limit: 100,
      transparent: true,
      required: true,
      framing: '正面头像 · 透明底 · 无白描边',
    },
  },
  {
    id: 'thanks-guide',
    name: '赞赏引导图',
    width: 750,
    height: 560,
    filename: 'thanks-guide.png',
    text: '请小柴喝杯咖啡',
    wechat: { limit: 500, transparent: false, framing: '同角色同画风 · 邀请式场景' },
  },
  {
    id: 'thanks',
    name: '赞赏致谢图',
    width: 750,
    height: 750,
    filename: 'thanks.png',
    text: '谢谢你的喜欢',
    wechat: { limit: 500, transparent: false, framing: '同角色同画风 · 感谢动作' },
  },
]

export const WECHAT_MATERIALS = MATERIAL_SPECS.filter(({ wechat }) => wechat.required)
export const WECHAT_APPRECIATION_IDS = MATERIAL_SPECS.filter(({ wechat }) => !wechat.required).map(
  ({ id }) => id,
)

// These exact lines identify the theme used to draw a WeChat illustration.
export function wechatThemeLines(plan, compact = false) {
  const featured = plan.stickers.slice(0, 6)
  return [
    `Album theme to show visually: ${plan.name}. ${plan.introduction}`,
    `Character identity: ${plan.character}. Style: ${plan.style}. Keep the reference character recognizable and give this album its own composition and expression.`,
    compact
      ? 'Album sticker labels for theme and expression: ' +
        featured.map(({ label }) => label).join(' / ')
      : 'Album sticker actions and visual cues: ' +
        featured.map(({ label, prompt }) => label + ': ' + prompt.slice(0, 150)).join(' / '),
  ]
}

export function selectedAppreciationIds(project) {
  return (
    project.wechatAppreciationIds ?? WECHAT_APPRECIATION_IDS.filter((id) => project.materials[id])
  )
}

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

export function defaultPlan(count = 16) {
  return {
    name: '未命名表情包',
    character: '',
    style: '粗描边扁平插画，温暖的奶油配色，简洁圆润，透明背景',
    count,
    textMode: 'none',
    introduction: '',
    stickers: Array.from({ length: count }, (_, index) => {
      const label = DEFAULT_LABELS[index] ?? `表情${String(index + 1).padStart(2, '0')}`
      return {
        id: String(index + 1).padStart(2, '0'),
        label,
        caption: label,
        prompt: `表现「${label}」的情绪和动作，适合日常聊天。`,
      }
    }),
  }
}
