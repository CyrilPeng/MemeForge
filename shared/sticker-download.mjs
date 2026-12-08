export const DEFAULT_CAPTION = {
  enabled: false,
  position: 'bottom',
  font: 'system',
  size: 29,
  outline: 2,
}

export function captionSettings(project, stickerId) {
  return {
    ...DEFAULT_CAPTION,
    enabled: project.plan.textMode === 'caption',
    ...project.captions?.default,
    ...project.captions?.stickers?.[stickerId],
  }
}

export function stickerDownloadName({ id, label }) {
  const safe = label
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]+/gu, '-')
    .trim()
    .replace(/[. ]+$/u, '')
  return `${id}-${safe || '表情'}`
}

export function wechatKeyword(item) {
  return (item.wechatKeyword?.trim() || item.label.trim()).normalize('NFC')
}

export function wechatKeywordError(value) {
  if (!value) return '请填写表情含义词。'
  if (/\p{Script=Han}/u.test(value) && [...value].length > 4) return '含中文的含义词最多 4 个字。'
  if (/[\p{P}\p{S}]/u.test(value)) return '含义词请使用文字，去掉标点和符号。'
  return ''
}

export function wechatKeywordIssues(stickers) {
  const issues = {}
  const used = new Map()
  for (const item of stickers) {
    const keyword = wechatKeyword(item)
    const normalized = keyword.toLowerCase()
    const previous = used.get(normalized)
    const error =
      wechatKeywordError(keyword) || (previous && `含义词「${keyword}」与 ${previous} 重复。`)
    if (error) issues[item.id] = error
    else used.set(normalized, item.id)
  }
  return issues
}

export function wechatNameError(name) {
  if (!name || [...name].length > 8) return '微信专辑名称须填写 1–8 个字。'
  if (/[\p{P}\p{S}\s]/u.test(name)) return '微信专辑名称请去掉空格、标点和符号。'
  return ''
}
