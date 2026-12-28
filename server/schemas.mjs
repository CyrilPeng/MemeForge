import { z } from 'zod'
import { isLoopbackUrl, sameServiceOrigin } from '../shared/loopback.mjs'
import { MATERIAL_SPECS, WECHAT_APPRECIATION_IDS } from './specs.mjs'

// 表情数量是专辑级别的设置，与 GIF 帧数、质检批次分开校验。
export const MIN_STICKER_COUNT = 4
export const MAX_STICKER_COUNT = 48
export const STICKER_COUNT_PRESETS = Object.freeze([8, 9, 12, 16, 24])
export const stickerCountSchema = z.number().int().min(MIN_STICKER_COUNT).max(MAX_STICKER_COUNT)

const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => {
    try {
      return ['http:', 'https:'].includes(new URL(value).protocol)
    } catch {
      return false
    }
  }, '请填写有效的 http 或 https 地址')
const extraBody = z
  .string()
  .max(12000)
  .default('{}')
  .refine((value) => {
    try {
      const parsed = JSON.parse(value || '{}')
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    } catch {
      return false
    }
  }, '附加参数必须是 JSON 对象')

const chatProvider = z.object({
  baseUrl: z.union([z.literal(''), httpUrl]),
  apiKey: z.string().max(4000).default(''),
  model: z.string().trim().max(200),
  protocol: z.enum(['chat-completions', 'responses', 'anthropic']).default('chat-completions'),
  anthropicVersion: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .default('2026-10-21'),
  structuredOutput: z.boolean().default(true),
  maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).default('max_completion_tokens'),
  extraBody,
})

const unitPrice = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((value) => value === Number(value.toFixed(6)), '单价最多保留 6 位小数。')
  .nullable()
  .default(null)
const modelProfile = z.object({
  profileId: z.union([z.literal('default'), z.uuid()]).default('default'),
  profileName: z.string().trim().min(1, '请填写配置名称。').max(40).default('默认配置'),
  pricing: z
    .object({
      currency: z.enum(['CNY', 'USD']).default('CNY'),
      chat: unitPrice,
      image: unitPrice,
      vision: unitPrice,
    })
    .prefault({}),
  chat: chatProvider,
  vision: chatProvider.prefault({ baseUrl: '', model: '' }),
  image: z.object({
    baseUrl: httpUrl,
    apiKey: z.string().max(4000).default(''),
    model: z.string().trim().min(1).max(200),
    protocol: z.enum(['images', 'chat-completions']).default('images'),
    supportsEdits: z.boolean().default(true),
    transparentBackground: z.boolean().default(true),
    size: z.string().trim().max(50).default('1024x1024'),
    quality: z.string().trim().max(50).default('auto'),
    batchMode: z.enum(['single', 'grid']).default('single'),
    extraBody,
  }),
  gif: z
    .object({ endpoint: z.union([z.literal(''), httpUrl]).default('') })
    .default({ endpoint: '' }),
})

// Keep the active profile at the original paths for existing installations and callers.
export const settingsSchema = modelProfile
  .extend({
    proxyUrl: z.union([z.literal(''), httpUrl]).default(''),
    timeoutSeconds: z.number().int().min(15).max(600).default(240),
    profiles: z.array(modelProfile).default([]),
  })
  .refine(
    ({ profileName, profiles }) => !profiles.some((entry) => entry.profileName === profileName),
    '已有同名配置，请换一个名称。',
  )

export function initialSettings(env = process.env) {
  const chatProtocol = env.CHAT_PROTOCOL || 'chat-completions'
  return settingsSchema.parse({
    proxyUrl: env.OUTBOUND_PROXY || '',
    chat: {
      baseUrl:
        env.CHAT_BASE_URL ||
        (chatProtocol === 'anthropic'
          ? 'https://api.anthropic.com/v1'
          : 'https://api.openai.com/v1'),
      apiKey: env.CHAT_API_KEY || '',
      model: env.CHAT_MODEL || 'gpt-4.1',
      protocol: chatProtocol,
      anthropicVersion: env.CHAT_ANTHROPIC_VERSION,
    },
    image: {
      baseUrl: env.IMAGE_BASE_URL || 'https://api.openai.com/v1',
      apiKey: env.IMAGE_API_KEY || '',
      model: env.IMAGE_MODEL || 'gpt-image-1',
      protocol: env.IMAGE_PROTOCOL || 'images',
    },
  })
}

const labelSchema = z.string().trim().min(1, '表情标签不能为空').max(16)
export const captionSettingsSchema = z.object({
  enabled: z.boolean(),
  position: z.enum(['top', 'bottom']),
  font: z.string().regex(/^(?:system|sans|serif|local-[a-f0-9]{20})$/u, '请选择本机字体。'),
  size: z.number().int().min(16).max(40),
  outline: z.number().int().min(0).max(4),
})
export const captionQuery = z
  .object({
    captions: z.enum(['on', 'off']).optional(),
    position: captionSettingsSchema.shape.position.optional(),
    font: captionSettingsSchema.shape.font.optional(),
    size: z.coerce.number().pipe(captionSettingsSchema.shape.size).optional(),
    outline: z.coerce.number().pipe(captionSettingsSchema.shape.outline).optional(),
  })
  .transform(({ captions, ...style }) => ({
    ...Object.fromEntries(Object.entries(style).filter(([, value]) => value !== undefined)),
    ...(captions && { enabled: captions === 'on' }),
  }))
export const captionSchema = z
  .string()
  .max(24)
  .refine(
    (value) => !/\p{Script=Han}/u.test(value) || [...value].length <= 8,
    '中文文案最多 8 个字',
  )
const animationBeat = z.string().trim().min(2).max(300)
export const animationSchema = z
  .object({
    start: animationBeat,
    action: animationBeat,
    peak: animationBeat,
    loop: animationBeat,
    pace: z.enum(['brisk', 'normal', 'gentle', 'slow']).optional().catch(undefined),
  })
  .refine(
    ({ start, action, peak, loop }) => new Set([start, action, peak, loop]).size === 4,
    '四格分镜应描述不同动作。',
  )
const stickerPlanSchema = z.object({
  id: z.string().regex(/^\d{2}$/),
  label: labelSchema,
  wechatKeyword: z.string().trim().max(32).optional(),
  caption: captionSchema.default(''),
  prompt: z.string().max(2000).default(''),
  animation: animationSchema.optional(),
})

const planFields = z.object({
  name: z.string().trim().min(1).max(20, '名称最多 20 个字'),
  wechatName: z.string().trim().max(20).optional(),
  character: z.string().max(3000),
  style: z.string().max(1000),
  count: stickerCountSchema,
  textMode: z.enum(['none', 'caption', 'text-only']).default('caption'),
  introduction: z.string().max(80, '介绍最多 80 个字').default(''),
  stickers: z.array(stickerPlanSchema).min(MIN_STICKER_COUNT).max(MAX_STICKER_COUNT),
})

export const planSchema = planFields.superRefine((plan, context) => {
  if (plan.stickers.length !== plan.count)
    context.addIssue({
      code: 'custom',
      message: `需要 ${plan.count} 个表情标签`,
      path: ['stickers'],
    })
  if (new Set(plan.stickers.map((item) => item.label)).size !== plan.stickers.length)
    context.addIssue({ code: 'custom', message: '表情标签不能重复', path: ['stickers'] })
  if (new Set(plan.stickers.map((item) => item.id)).size !== plan.stickers.length)
    context.addIssue({ code: 'custom', message: '表情编号不能重复', path: ['stickers'] })
})

export const planDraftSchema = z.object({
  id: z.uuid(),
  revision: z.number().int().nonnegative(),
  plan: planFields.extend({
    name: z.string().max(20),
    wechatName: z.string().max(20).optional(),
    stickers: z
      .array(
        stickerPlanSchema.extend({
          label: z.string().max(16),
          wechatKeyword: z.string().max(32).optional(),
          caption: z.string().max(24),
        }),
      )
      .min(MIN_STICKER_COUNT)
      .max(MAX_STICKER_COUNT),
  }),
})

const gifOptionsSchema = z.object({
  gifMode: z.enum(['motion', 'storyboard', 'ai', 'native']).default('motion'),
  motion: z.enum(['bounce', 'sway', 'shake']).default('bounce'),
  frames: z.number().int().min(4).max(16).default(8),
  delay: z.number().int().min(50).max(500).default(150),
  duration: z.number().int().min(600).max(5000).optional(),
  autoPlan: z.boolean().default(false),
})

function supportsFrameCount(options) {
  return options.gifMode !== 'storyboard' || options.frames % 4 === 0
}

const storyboardFrameError = { path: ['frames'], message: '动作分镜支持 4、8、12 或 16 帧。' }

export const wechatAppreciationIdsSchema = z
  .array(z.enum(WECHAT_APPRECIATION_IDS))
  .max(WECHAT_APPRECIATION_IDS.length)
  .refine((ids) => new Set(ids).size === ids.length, '赞赏物料不能重复选择。')

export const jobSchema = gifOptionsSchema
  .extend({
    kind: z.enum(['portrait', 'stickers', 'gif', 'materials']),
    ids: z.array(z.string().max(40)).max(MAX_STICKER_COUNT).optional(),
    trialIds: z
      .array(z.string().regex(/^\d{2}$/))
      .min(2)
      .max(3)
      .optional(),
    wechatMaterialIds: z
      .array(z.enum(MATERIAL_SPECS.map(({ id }) => id)))
      .max(MATERIAL_SPECS.length)
      .optional(),
    note: z.string().max(2000).default(''),
    action: z.string().trim().max(1200).default(''),
    materialMode: z.enum(['compose', 'ai', 'wechat']).default('compose'),
  })
  .refine(supportsFrameCount, storyboardFrameError)
  .refine(
    ({ kind, ids, trialIds }) =>
      !trialIds ||
      (kind === 'gif' &&
        new Set(trialIds).size === trialIds.length &&
        Boolean(ids?.length && ids.every((id) => trialIds.includes(id)))),
    { path: ['trialIds'], message: '动图试跑可选 2–3 张表情。' },
  )

export const imageUploadSchema = z.string().max(12_000_000)
const unit = z.number().min(0).max(1)
export const stickerRepairSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('upload'), dataUrl: imageUploadSchema }),
  z.object({
    type: z.literal('crop'),
    sourceId: z.string(),
    crop: z
      .object({ left: unit, top: unit, width: unit, height: unit })
      .refine(
        (crop) =>
          crop.width > 0 &&
          crop.height > 0 &&
          crop.left + crop.width <= 1.000001 &&
          crop.top + crop.height <= 1.000001,
        '裁切范围超出了原图。',
      ),
  }),
])

export const quickGifSchema = gifOptionsSchema
  .extend({
    prompt: z.string().trim().max(1200).default(''),
    dataUrl: imageUploadSchema.optional(),
    animation: animationSchema.optional(),
  })
  .refine(supportsFrameCount, storyboardFrameError)
  .refine((value) => value.prompt || value.dataUrl, '请输入画面描述或上传一张图片。')

export function validationMessage(error) {
  return error.issues?.map((issue) => issue.message).join('；') || error.message || '参数无效'
}

export function publicSettings(settings) {
  const { profiles, proxyUrl, ...active } = settings
  const result = {
    ...structuredClone(active),
    profiles: [active, ...profiles].map(({ profileId, profileName }) => ({
      profileId,
      profileName,
    })),
    proxyUrl: '',
    hasProxyUrl: Boolean(proxyUrl),
    canPlan: supportsPlanning(settings),
    canDraw: supportsDrawing(settings),
    canReview: supportsVision(settings),
  }
  for (const kind of ['chat', 'image', 'vision']) {
    result[kind].hasApiKey = Boolean(result[kind].apiKey)
    delete result[kind].apiKey
  }
  return result
}

export function supportsPlanning(settings) {
  return supportsChatProvider(settings.chat)
}

export function supportsVision(settings) {
  return supportsChatProvider(settings.vision)
}

function supportsChatProvider({ baseUrl, model, apiKey }) {
  return Boolean(baseUrl && model && (apiKey.trim() || isLoopbackUrl(baseUrl)))
}

export function supportsDrawing(settings, endpoint = settings.image.baseUrl) {
  return Boolean(
    endpoint &&
      ((sameServiceOrigin(endpoint, settings.image.baseUrl) && settings.image.apiKey.trim()) ||
        isLoopbackUrl(endpoint)),
  )
}
