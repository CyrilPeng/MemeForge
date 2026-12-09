import { assignSetting, serviceOrigin, settingLabels } from '../shared/settings-edit.mjs'
import { sameServiceOrigin } from '../shared/loopback.mjs'
import { publicSettings, settingsSchema } from './schemas.mjs'

const kinds = ['chat', 'image']
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const badRequest = (message) => Object.assign(new Error(message), { status: 400 })

function decodePart(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value // An opaque proxy parameter can contain a literal percent sign.
  }
}

export function settingsSnapshot(store) {
  const { id, revision } = store.settingsClock
  return {
    ...publicSettings(store.settings),
    proxyUrl: '',
    hasProxyUrl: Boolean(store.settings.proxyUrl),
    version: { id, revision },
  }
}

// Upstreams can echo request headers or a proxy diagnostic in either success or error text.
// Apply only to trial feedback, not to typed configuration fields or generated image bytes.
export function feedbackRedactor(...snapshots) {
  const hidden = new Set()
  for (const settings of snapshots) {
    hidden.add(settings.chat.apiKey)
    hidden.add(settings.image.apiKey)
    hidden.add(settings.proxyUrl)
    const proxy = URL.parse(settings.proxyUrl)
    if (!proxy) continue
    hidden.add(proxy.host)
    hidden.add(proxy.hostname)
    for (const part of [
      proxy.username,
      proxy.password,
      proxy.search,
      proxy.hash,
      ...proxy.searchParams.values(),
    ]) {
      hidden.add(part)
      hidden.add(decodePart(part))
    }
    if (proxy.username || proxy.password) {
      hidden.add(Buffer.from(proxy.username + ':' + proxy.password).toString('base64'))
      hidden.add(
        Buffer.from(decodePart(proxy.username) + ':' + decodePart(proxy.password)).toString(
          'base64',
        ),
      )
    }
  }
  const secrets = [...hidden].filter(Boolean).sort((a, b) => b.length - a.length)
  function redact(value) {
    if (typeof value === 'string')
      return secrets.reduce((text, secret) => text.replaceAll(secret, '[已隐藏]'), value)
    if (Array.isArray(value)) return value.map(redact)
    if (record(value))
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]))
    return value
  }
  return redact
}

export class SettingsConflict extends Error {
  constructor(fields, changed, settings) {
    super('其他窗口已更新这些设置。请核对冲突字段后再继续。')
    this.fields = fields
    this.changed = changed
    this.settings = settings
  }
}

// Legacy nested partials: blank key means keep, clearKeys explicitly clears. A blank proxy
// from a redacted GET is a placeholder, whereas an explicit {proxyUrl: ''} still clears it.
function legacyUpdate(body, onlyKind) {
  // An open pre-upgrade UI sends a whole public snapshot with no baseline. Its untouched
  // fields are indistinguishable from edits; refreshing it is safer than reverting a new key.
  if (
    body.version === undefined &&
    Object.hasOwn(body, 'canPlan') &&
    Object.hasOwn(body, 'canDraw') &&
    record(body.chat) &&
    record(body.image)
  )
    throw Object.assign(new Error('设置窗口版本已过期，请刷新页面后重新打开模型连接。'), {
      status: 409,
    })
  const changes = {}
  const keyActions = {}
  const clearKeys = body.clearKeys ?? []
  if (!Array.isArray(clearKeys)) throw badRequest('密钥操作无效。')
  for (const path of Object.keys(settingLabels)) {
    const [group, field] = path.split('.')
    if (onlyKind && field && group !== onlyKind) continue
    const input = field ? body[group] : body
    if (field === 'apiKey') {
      if (clearKeys.includes(group)) keyActions[group] = { action: 'clear' }
      else if (input?.apiKey != null) {
        if (typeof input.apiKey !== 'string') throw badRequest('密钥格式无效。')
        if (input.apiKey.trim())
          keyActions[group] = { action: 'replace', value: input.apiKey.trim() }
      }
    } else if (record(input) && Object.hasOwn(input, field || group)) {
      if (path === 'proxyUrl' && !input.proxyUrl && Object.hasOwn(input, 'hasProxyUrl')) continue
      changes[path] = input[field || group]
    }
  }
  return { changes, keyActions, baseVersion: body.version }
}

export function mergeSettings(current, clock, body = {}, onlyKind) {
  if (!record(body)) throw badRequest('设置请求应为对象。')
  const modern = ['changes', 'baseVersion', 'keyActions'].some((key) => Object.hasOwn(body, key))
  const {
    changes = {},
    keyActions = {},
    baseVersion,
  } = modern ? body : legacyUpdate(body, onlyKind)
  if (!record(changes) || !record(keyActions)) throw badRequest('设置修改格式无效。')
  if (
    (modern || baseVersion !== undefined) &&
    (!record(baseVersion) ||
      typeof baseVersion.id !== 'string' ||
      !Number.isSafeInteger(baseVersion.revision) ||
      baseVersion.revision < 0)
  )
    throw badRequest('缺少有效的设置版本，请重新打开模型连接。')

  const next = structuredClone(current)
  const guards = new Set()
  for (const [path, value] of Object.entries(changes)) {
    if (
      !Object.hasOwn(settingLabels, path) ||
      path.endsWith('.apiKey') ||
      (onlyKind && path.includes('.') && !path.startsWith(onlyKind + '.'))
    )
      throw badRequest('设置中包含不适用的字段。')
    guards.add(path)
    assignSetting(next, path, value)
  }
  for (const kind of Object.keys(keyActions)) {
    if (!kinds.includes(kind) || (onlyKind && onlyKind !== kind)) throw badRequest('密钥类型无效。')
  }
  for (const kind of kinds) {
    const basePath = kind + '.baseUrl'
    const keyPath = kind + '.apiKey'
    if (Object.hasOwn(changes, basePath)) {
      if (typeof next[kind].baseUrl !== 'string') throw badRequest('基础地址格式无效。')
      if (!sameServiceOrigin(current[kind].baseUrl, next[kind].baseUrl)) {
        guards.add(keyPath) // An implicit clear must not discard another tab's new key.
        next[kind].apiKey = ''
      }
    }
    if (!Object.hasOwn(keyActions, kind)) continue
    const intent = keyActions[kind]
    if (!record(intent) || !['keep', 'replace', 'clear'].includes(intent.action))
      throw badRequest('请明确选择保留、替换或清除密钥。')
    if (intent.action === 'keep') continue
    guards.add(keyPath)
    // Keys are origin-bound, not path-bound. A path-only edit and a key rotation commute.
    // Legacy key-only calls have no explicit origin and keep the conservative address guard.
    if (!modern || intent.origin !== serviceOrigin(next[kind].baseUrl)) guards.add(basePath)
    if (intent.action === 'replace' && (typeof intent.value !== 'string' || !intent.value.trim()))
      throw badRequest('替换密钥时请填写新密钥。')
    next[kind].apiKey = intent.action === 'replace' ? intent.value.trim() : ''
  }
  // Preview exactly the provider the user saw, not a concurrently replaced destination or proxy.
  if (onlyKind) {
    for (const path of Object.keys(settingLabels))
      if (path.startsWith(onlyKind + '.') || !path.includes('.')) guards.add(path)
  }
  if (baseVersion) {
    const changed = Object.keys(settingLabels).filter(
      (path) =>
        baseVersion.id !== clock.id ||
        baseVersion.revision > clock.revision ||
        (clock.fields[path] ?? 0) > baseVersion.revision,
    )
    const conflicts = changed.filter((path) => guards.has(path))
    if (conflicts.length)
      throw new SettingsConflict(
        conflicts,
        changed,
        settingsSnapshot({ settings: current, settingsClock: clock }),
      )
  }
  if (modern) {
    for (const [kind, intent] of Object.entries(keyActions)) {
      if (intent.action === 'keep') continue
      const origin = serviceOrigin(next[kind].baseUrl)
      if (intent.origin !== origin || (intent.action === 'replace' && !origin))
        throw badRequest('密钥与服务地址不匹配，请核对地址并重新输入密钥。')
    }
  }
  return settingsSchema.parse(next)
}
