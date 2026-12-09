import { sameServiceOrigin } from './loopback.mjs'

// This allowlist is also the vocabulary used in conflict responses. Never send field values
// (in particular, credentials) to describe which fields changed.
export const settingLabels = Object.freeze({
  'chat.baseUrl': 'LLM 基础地址',
  'chat.apiKey': 'LLM 密钥',
  'chat.model': 'LLM 模型名称',
  'chat.protocol': 'LLM 接口协议',
  'chat.anthropicVersion': 'Anthropic API 版本',
  'chat.structuredOutput': 'LLM 结构化输出',
  'chat.maxTokensField': 'Chat Completions Token 参数',
  'chat.extraBody': 'LLM 附加参数',
  'image.baseUrl': '生图基础地址',
  'image.apiKey': '生图密钥',
  'image.model': '生图模型名称',
  'image.protocol': '生图接口协议',
  'image.size': '生图尺寸',
  'image.quality': '画质',
  'image.batchMode': '静态生成方式',
  'image.supportsEdits': '参考图编辑',
  'image.transparentBackground': '透明背景',
  'image.extraBody': '生图附加参数',
  'gif.endpoint': '原生 GIF 接口',
  proxyUrl: '代理地址',
  timeoutSeconds: '响应超时',
})

export function settingValue(settings, path) {
  const [group, field] = path.split('.')
  return field ? settings[group][field] : settings[group]
}

// Only call with an allowlisted path and a private copy of the settings.
export function assignSetting(settings, path, value) {
  const [group, field] = path.split('.')
  if (field) settings[group][field] = value
  else settings[group] = value
}

export function serviceOrigin(value) {
  const url = URL.parse(value)
  return url && ['https:', 'http:'].includes(url.protocol) ? url.origin : ''
}

// A reverse proxy must not be able to redirect/replay a settings body containing a new secret.
export function settingsRequest(method, body, signal) {
  return { method, body: JSON.stringify(body), mode: 'same-origin', redirect: 'error', signal }
}

export function settingsUpdate(base, draft, clears, onlyKind) {
  const changes = {}
  const keyActions = {}
  for (const path of Object.keys(settingLabels)) {
    const [group, field] = path.split('.')
    if (onlyKind && field && group !== onlyKind) continue
    if (field === 'apiKey') {
      const origin = serviceOrigin(draft[group].baseUrl)
      if (clears.includes(group)) keyActions[group] = { action: 'clear', origin }
      else if (draft[group].apiKey?.trim())
        keyActions[group] = { action: 'replace', origin, value: draft[group].apiKey.trim() }
    } else if (path === 'proxyUrl') {
      if (clears.includes('proxy')) changes.proxyUrl = ''
      else if (draft.proxyUrl.trim()) changes.proxyUrl = draft.proxyUrl.trim()
    } else if (settingValue(base, path) !== settingValue(draft, path)) {
      changes[path] = settingValue(draft, path)
    }
  }
  return { baseVersion: base.version, changes, keyActions }
}

// A trial submits only its own provider. When recovering from a trial conflict, do not
// silently rebase pending edits to the other provider over concurrent writes to those fields.
export function draftConflict(base, draft, clears, { fields, changed, settings }) {
  const { changes, keyActions } = settingsUpdate(base, draft, clears)
  const guards = new Set(Object.keys(changes))
  for (const kind of ['chat', 'image']) {
    const url = kind + '.baseUrl'
    const key = kind + '.apiKey'
    if (keyActions[kind]) {
      if (keyActions[kind].origin !== serviceOrigin(settings[kind].baseUrl)) guards.add(url)
      guards.add(key)
    }
    if (Object.hasOwn(changes, url) && !sameServiceOrigin(changes[url], settings[kind].baseUrl))
      guards.add(key)
  }
  return {
    settings,
    fields: [...new Set([...fields, ...changed.filter((path) => guards.has(path))])],
  }
}

export function rebaseSettings(base, draft, clears, { fields, settings: latest }, keepMine) {
  const { changes, keyActions } = settingsUpdate(base, draft, clears)
  const next = structuredClone(latest)
  const nextClears = []
  let reenterKey = false
  if (!keepMine) {
    for (const path of fields) delete changes[path]
    // Keeping a newly rotated remote key also keeps its origin; moving that key would clear it.
    for (const kind of ['chat', 'image']) {
      if (
        fields.includes(kind + '.apiKey') &&
        !sameServiceOrigin(latest[kind].baseUrl, draft[kind].baseUrl)
      )
        delete changes[kind + '.baseUrl']
    }
  }
  for (const [path, value] of Object.entries(changes)) {
    assignSetting(next, path, value)
    if (path === 'proxyUrl' && !value) nextClears.push('proxy')
  }
  for (const [kind, intent] of Object.entries(keyActions)) {
    if (!keepMine && fields.includes(kind + '.apiKey')) continue
    if (serviceOrigin(next[kind].baseUrl) !== intent.origin) {
      reenterKey = true
      continue
    }
    if (intent.action === 'replace') next[kind].apiKey = intent.value
    else nextClears.push(kind)
  }
  return { draft: next, clears: nextClears, reenterKey }
}
