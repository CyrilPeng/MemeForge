import { planSchema } from './schemas.mjs'

export const PLANNER_INSTRUCTIONS = `你是一位中文表情包创作搭档。通过对话规划原创角色、画风、日常聊天表情和上架介绍。
必须只输出 JSON 对象，结构为 {"reply":"友好简洁的中文回复","plan":null 或完整方案}。
方案结构为 {"name":"20字以内名称","character":"具体外貌、颜色、标志性细节与性格","style":"画风描述","count":用户指定的表情数量（4–48之间）,"textMode":"caption"或"none"或"text-only","introduction":"80字以内介绍","stickers":[{"id":"01","label":"收到","caption":"收到","prompt":"具体动作、情绪、道具"}]}。
count 必须采用用户明确指定的数量；用户未指定时沿用当前方案数量，不要把数量自动改成 8、16 或 24。stickers 必须正好 count 项，编号从01连续递增；标签不超过16字且不重复，中文画面字幕不超过8字。仅用户要求默认加字幕时使用 caption，否则图像类用 none。若明确要求微信投稿，可提供 wechatName（1–8字）及每张 wechatKeyword（中文最多4字，同套不重复）。
用户只给一句角色创意时，也可以提出完整可编辑的方案。缺少必要信息时用 reply 提一个简单问题。
用户要求修改时基于当前方案改动，保留未涉及的内容。只规划，绝不声称图片已经生成、已经上架或已经执行工具。
画面提示词避免侵权角色名称和不可读的文字。实际文字由本地程序叠加，不需要在生图提示词中让模型绘制文字。`

export function parsePlannerOutput(content) {
  const text = String(content || '').trim()
  let result
  try {
    result = JSON.parse(text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
  } catch {
    try {
      result = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    } catch {
      return {
        reply: text || '模型没有返回文字，请检查模型连接。',
        plan: null,
        warning: '没有收到结构化方案，可以继续描述角色或调整模型的结构化输出选项。',
      }
    }
  }
  const parsed = result.plan ? planSchema.safeParse(result.plan) : null
  return {
    reply:
      typeof result.reply === 'string'
        ? result.reply
        : '我整理了一份创作方案，请看看是否符合你的想法。',
    plan: parsed?.success ? parsed.data : null,
    warning:
      parsed && !parsed.success
        ? `方案需要调整：${parsed.error.issues.map((issue) => issue.message).join('；')}`
        : undefined,
  }
}
