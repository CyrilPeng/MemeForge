import { useEffect, useRef, useState } from 'react'
import {
  Cable,
  Check,
  ChevronDown,
  Coins,
  ImagePlus,
  LoaderCircle,
  MessageSquare,
  ScanEye,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-react'
import Modal from './Modal'
import ModelProfiles, { type ProfileEdit } from './ModelProfiles'
import type { ModelKind, Pricing } from '../../shared/model-cost.mjs'
import { api, ApiError } from '../api'
import type { Settings, SmokeResult } from '../types'
import { isLoopbackUrl, sameServiceOrigin } from '../../shared/loopback.mjs'
import {
  draftConflict,
  rebaseSettings,
  serviceOrigin,
  settingLabels,
  settingValue,
  settingsRequest,
  settingsUpdate,
  type SettingsConflict,
} from '../../shared/settings-edit.mjs'

function latestValue(settings: Settings, path: string) {
  if (path === 'proxyUrl') return settings.hasProxyUrl ? '已配置（地址隐藏）' : '未配置'
  if (path.endsWith('.apiKey'))
    return settings[path.split('.')[0] as ModelKind].hasApiKey ? '已保存（密钥隐藏）' : '未保存'
  const value = settingValue(settings, path)
  if (path.endsWith('.extraBody')) return '附加参数已更新'
  if (path.endsWith('.baseUrl') || path === 'gif.endpoint')
    return serviceOrigin(String(value)) || '未配置'
  if (typeof value === 'boolean') return value ? '已开启' : '已关闭'
  return value === 0 ? '0' : String(value || '未填写')
}

export default function SettingsModal({
  settings,
  onSaved,
  onLoaded,
  onClose,
}: {
  settings: Settings
  onSaved: (settings: Settings) => void
  onLoaded: (settings: Settings) => void
  onClose: () => void
}) {
  const [baseline, setBaseline] = useState(settings)
  const [draft, setDraft] = useState<Settings>(() => structuredClone(settings))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [conflict, setConflict] = useState<SettingsConflict | null>(null)
  const [profileEdit, setProfileEdit] = useState<ProfileEdit>()
  const switched = conflict?.fields.includes('profileId')
  const currencyConflict =
    conflict &&
    draft.pricing.currency !== conflict.settings.pricing.currency &&
    conflict.fields.some((path) => path.startsWith('pricing.'))
  const conflictBox = useRef<HTMLDivElement>(null)
  const saveButton = useRef<HTMLButtonElement>(null)
  const locked = Boolean(busy || conflict || profileEdit)
  const [testResults, setTestResults] = useState<Record<string, string>>({})
  const [clearKeys, setClearKeys] = useState<string[]>([])
  const [smokeResults, setSmokeResults] = useState<Partial<Record<ModelKind, SmokeResult>>>({})
  const [confirmingClose, setConfirmingClose] = useState(false)
  const pending = useRef<AbortController>(null)
  const closeReturnFocus = useRef<HTMLElement | null>(null)
  const keepEditingButton = useRef<HTMLButtonElement>(null)
  const changes = settingsUpdate(baseline, draft, clearKeys)
  const dirty = Boolean(
    Object.keys(changes.changes).length || Object.keys(changes.keyActions).length,
  )
  const unsaved = dirty || Boolean(profileEdit)
  const errorBox = useRef<HTMLParagraphElement>(null)
  const priceBox = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (error) errorBox.current?.focus()
  }, [error])
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    if (conflict) conflictBox.current?.focus()
  }, [conflict])
  useEffect(() => {
    if (confirmingClose) keepEditingButton.current?.focus()
  }, [confirmingClose])
  // Esc, the backdrop and the close button share one guarded entry point.
  function guardClose() {
    if (busy === 'save' || busy === 'profile') return false
    if (!unsaved) return true
    closeReturnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setConfirmingClose(true)
    return false
  }
  function keepEditing() {
    const target = closeReturnFocus.current
    setConfirmingClose(false)
    requestAnimationFrame(() => target?.focus())
  }
  function fieldProps(path: string) {
    const conflicted = conflict?.fields.includes(path)
    return {
      disabled: locked,
      'aria-invalid': conflicted || undefined,
      'aria-describedby': conflicted ? 'conflict-' + path : undefined,
    }
  }
  function resetResults() {
    setTestResults({})
    setSmokeResults({})
  }
  function handleConflict(failure: unknown) {
    if (!(failure instanceof ApiError) || failure.status !== 409) return false
    const { settings: latest, fields, changed } = failure.data
    if (!latest || !Array.isArray(fields) || !Array.isArray(changed)) return false
    const pendingDraft =
      profileEdit?.type === 'rename' ? { ...draft, profileName: profileEdit.name } : draft
    setDraft(pendingDraft)
    setProfileEdit(undefined)
    setConflict(
      draftConflict(baseline, pendingDraft, clearKeys, {
        settings: latest as Settings,
        fields,
        changed,
      }),
    )
    resetResults()
    setNotice('')
    return true
  }
  function resolveConflict(keepMine: boolean) {
    if (!conflict) return
    const next = rebaseSettings(baseline, draft, clearKeys, conflict, keepMine)
    onLoaded(conflict.settings)
    setBaseline(conflict.settings)
    setDraft(next.draft)
    setClearKeys(next.clears)
    setConflict(null)
    if (next.draft.profileName !== conflict.settings.profileName) {
      setProfileEdit({ type: 'rename', name: next.draft.profileName })
      setDraft({ ...next.draft, profileName: conflict.settings.profileName })
    }
    requestAnimationFrame(() => saveButton.current?.focus())
    setNotice(
      switched
        ? '已载入当前配置。'
        : next.reenterKey
          ? '服务地址已变化，原地址的密钥操作已撤销。请核对新地址并重新输入密钥，再保存或试跑。'
          : '已合并设置，其他未保存的修改已保留。请核对后再次保存或试跑。',
    )
  }
  const change = (kind: ModelKind, field: string, value: string | boolean) => {
    setTestResults((current) => ({ ...current, [kind]: '' }))
    setSmokeResults((current) => ({ ...current, [kind]: undefined }))
    const moved = field === 'baseUrl' && !sameServiceOrigin(draft[kind].baseUrl, String(value))
    if (moved || field === 'apiKey')
      setClearKeys((current) => current.filter((item) => item !== kind))
    if (moved && draft[kind].apiKey) setNotice('服务地址已变化，请为新地址重新输入密钥。')
    setDraft((current) => ({
      ...current,
      [kind]: { ...current[kind], ...(moved ? { apiKey: '' } : {}), [field]: value },
    }))
  }
  function toggleClear(target: ModelKind | 'proxy', checked: boolean) {
    if (target === 'proxy') setDraft((value) => ({ ...value, proxyUrl: '' }))
    else setDraft((value) => ({ ...value, [target]: { ...value[target], apiKey: '' } }))
    setClearKeys((value) => value.filter((item) => item !== target).concat(checked ? [target] : []))
    resetResults()
  }
  function changeProtocol(kind: ModelKind, protocol: string) {
    change(kind, 'protocol', protocol)
    if (kind === 'image') return
    const openai = 'https://api.openai.com/v1'
    const anthropic = 'https://api.anthropic.com/v1'
    if (protocol === 'anthropic' && draft[kind].baseUrl === openai) {
      change(kind, 'baseUrl', anthropic)
      if (draft[kind].model === 'gpt-4.1') change(kind, 'model', '')
    }
    if (protocol !== 'anthropic' && draft[kind].baseUrl === anthropic)
      change(kind, 'baseUrl', openai)
  }
  // A trial previews exactly one provider: the server rejects another provider's fields or key
  // actions and any profile action. A checked "clear the saved key" must always win over the
  // saved one, so the trial runs without a key instead of reusing what is stored.
  function trialBody(kind: ModelKind, withReference: boolean) {
    const update = settingsUpdate(baseline, draft, clearKeys, kind)
    const keyActions = clearKeys.includes(kind)
      ? { [kind]: { action: 'clear' as const, origin: serviceOrigin(draft[kind].baseUrl) } }
      : update.keyActions[kind]
        ? { [kind]: update.keyActions[kind] }
        : {}
    const allowed = Object.entries(update.changes).filter(
      ([path]) => path.startsWith(kind + '.') || path === 'proxyUrl' || path === 'timeoutSeconds',
    )
    return {
      baseVersion: update.baseVersion,
      changes: Object.fromEntries(allowed),
      keyActions,
      withReference,
    }
  }
  async function test(kind: ModelKind, mode: 'test' | 'smoke', withReference = false) {
    const controller = new AbortController()
    pending.current = controller
    setBusy(
      kind === 'image' && mode === 'smoke'
        ? `image-smoke-${withReference ? 'edit' : 'generate'}`
        : kind + '-' + mode,
    )
    setError('')
    setNotice('')
    setTestResults((current) => ({ ...current, [kind]: '' }))
    if (mode === 'smoke') setSmokeResults((current) => ({ ...current, [kind]: undefined }))
    try {
      const body = trialBody(kind, withReference)
      const result = await api<SmokeResult | { message: string }>(
        `/settings/${mode}/${kind}`,
        settingsRequest('POST', body, controller.signal),
      )
      if ('message' in result) setTestResults((current) => ({ ...current, [kind]: result.message }))
      else setSmokeResults((current) => ({ ...current, [kind]: result }))
    } catch (failure) {
      if (controller.signal.aborted) {
        setTestResults((current) => ({ ...current, [kind]: '已取消试跑。' }))
        return
      }
      if (handleConflict(failure)) return
      setTestResults((current) => ({
        ...current,
        [kind]: (failure as Error).message,
      }))
    } finally {
      setBusy('')
    }
  }
  function pricesValid() {
    const invalidPrice = priceBox.current?.querySelector<HTMLInputElement>('input:invalid')
    if (!invalidPrice || !priceBox.current) return true
    priceBox.current.open = true
    requestAnimationFrame(() => invalidPrice.reportValidity())
    return false
  }
  async function save(edit?: ProfileEdit) {
    if (!edit && !pricesValid()) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(edit ? 'profile' : 'save')
    setError('')
    setNotice('')
    try {
      const update = edit?.type === 'delete' ? { baseVersion: baseline.version } : changes
      const body =
        edit?.type === 'rename'
          ? { ...changes, changes: { ...changes.changes, profileName: edit.name } }
          : { ...update, profileAction: edit }
      const saved = await api<Settings>(
        '/settings',
        settingsRequest('PUT', body, controller.signal),
      )
      if (controller.signal.aborted) return
      onSaved(saved)
      if (!edit) return onClose()
      setBaseline(saved)
      setDraft(structuredClone(saved))
      setClearKeys([])
      setProfileEdit(undefined)
      resetResults()
    } catch (failure) {
      if (!controller.signal.aborted && !handleConflict(failure))
        setError((failure as Error).message)
    } finally {
      setBusy('')
    }
  }
  function protocolOptions(kind: 'chat' | 'vision') {
    return (
      <>
        {draft[kind].protocol === 'chat-completions' && (
          <label className="field">
            Chat Completions Token 参数
            <select
              {...fieldProps(kind + '.maxTokensField')}
              value={draft[kind].maxTokensField}
              onChange={(event) => change(kind, 'maxTokensField', event.target.value)}
            >
              <option value="max_completion_tokens">max_completion_tokens</option>
              <option value="max_tokens">max_tokens</option>
            </select>
          </label>
        )}
        {draft[kind].protocol === 'anthropic' && (
          <label className="field">
            Anthropic API 版本
            <input
              {...fieldProps(kind + '.anthropicVersion')}
              value={draft[kind].anthropicVersion}
              onChange={(event) => change(kind, 'anthropicVersion', event.target.value)}
              placeholder="2026-10-21"
            />
          </label>
        )}
      </>
    )
  }
  function structuredOutput(kind: 'chat' | 'vision') {
    return (
      <>
        {draft[kind].protocol !== 'anthropic' && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              {...fieldProps(kind + '.structuredOutput')}
              checked={draft[kind].structuredOutput}
              onChange={(event) => change(kind, 'structuredOutput', event.target.checked)}
            />
            {kind === 'chat' ? 'LLM' : '视觉质检模型'} 支持 JSON 结构化输出
          </label>
        )}
      </>
    )
  }
  function providerFields(kind: ModelKind) {
    const savedKey =
      baseline[kind].hasApiKey && sameServiceOrigin(draft[kind].baseUrl, baseline[kind].baseUrl)
    const result = smokeResults[kind]
    return (
      <>
        <label className="field">
          基础地址
          <input
            type="url"
            {...fieldProps(kind + '.baseUrl')}
            value={draft[kind].baseUrl}
            onChange={(event) => change(kind, 'baseUrl', event.target.value)}
            placeholder="https://你的服务/v1"
          />
        </label>
        <label className="field">
          API Key
          <div className="key-input">
            <input
              type="password"
              {...fieldProps(kind + '.apiKey')}
              autoComplete="off"
              value={draft[kind].apiKey || ''}
              onChange={(event) => change(kind, 'apiKey', event.target.value)}
              placeholder={
                savedKey && !clearKeys.includes(kind)
                  ? '已保存，留空保持原密钥'
                  : isLoopbackUrl(draft[kind].baseUrl)
                    ? '本地网关允许时可留空'
                    : '填写你的 API Key'
              }
            />
            {savedKey && !clearKeys.includes(kind) && !draft[kind].apiKey && (
              <span>
                <ShieldCheck aria-hidden="true" size={15} />
                已保存
              </span>
            )}
          </div>
        </label>
        {baseline[kind].hasApiKey && !savedKey && (
          <p className="field-note">已更换服务源，旧密钥不会带到新地址。</p>
        )}
        {savedKey && (
          <label className="checkbox-label mini">
            <input
              type="checkbox"
              {...fieldProps(kind + '.apiKey')}
              checked={clearKeys.includes(kind)}
              onChange={(event) => toggleClear(kind, event.target.checked)}
            />
            清除已保存的密钥
          </label>
        )}
        <label className="field">
          模型名称
          <input
            {...fieldProps(kind + '.model')}
            value={draft[kind].model}
            onChange={(event) => change(kind, 'model', event.target.value)}
            placeholder={
              kind === 'vision'
                ? '支持图片输入的模型名'
                : kind === 'chat'
                  ? 'gpt-4.1'
                  : 'gpt-image-1'
            }
          />
        </label>
        <label className="field">
          接口协议
          <select
            {...fieldProps(kind + '.protocol')}
            value={draft[kind].protocol}
            onChange={(event) => changeProtocol(kind, event.target.value)}
          >
            {kind !== 'image' ? (
              <>
                <option value="chat-completions">Chat Completions</option>
                <option value="responses">Responses</option>
                <option value="anthropic">Anthropic Messages</option>
              </>
            ) : (
              <>
                <option value="images">Images · 生成 / 编辑</option>
                <option value="chat-completions">多模态 Chat Completions</option>
              </>
            )}
          </select>
        </label>
        {kind === 'chat' && <p className="field-note">可选配置，用于创作规划和自动设计动作。</p>}
        <div className="provider-actions">
          <button
            className="button secondary"
            disabled={locked}
            onClick={() => void test(kind, 'test')}
          >
            {busy === kind + '-test' ? (
              <LoaderCircle aria-hidden="true" size={16} className="spin" />
            ) : (
              <Cable aria-hidden="true" size={16} />
            )}
            测试连接
          </button>
          {kind !== 'vision' && (
            <button
              className="button secondary"
              disabled={locked}
              onClick={() => void test(kind, 'smoke')}
            >
              {busy === (kind === 'chat' ? 'chat-smoke' : 'image-smoke-generate') ? (
                <LoaderCircle aria-hidden="true" size={16} className="spin" />
              ) : (
                <Sparkles aria-hidden="true" size={16} />
              )}
              {kind === 'chat' ? '试跑创作方案' : '试跑文生图'}
            </button>
          )}
          {kind === 'image' && (
            <button
              className="button secondary"
              disabled={locked || (draft.image.protocol === 'images' && !draft.image.supportsEdits)}
              onClick={() => void test('image', 'smoke', true)}
            >
              {busy === 'image-smoke-edit' ? (
                <LoaderCircle aria-hidden="true" size={16} className="spin" />
              ) : (
                <ImagePlus aria-hidden="true" size={16} />
              )}
              试跑参考图编辑
            </button>
          )}
        </div>
        {busy.startsWith(kind + '-smoke') && (
          <p className="field-note" role="status">
            模型正在处理。
            <button className="button small secondary" onClick={() => pending.current?.abort()}>
              取消请求
            </button>
          </p>
        )}
        {testResults[kind] && (
          <p className="field-note" role="status">
            {testResults[kind]}
          </p>
        )}
        {result?.kind === 'chat' && (
          <div className="smoke-result" role="status">
            <strong>
              {result.plan.name} · {result.plan.count} 张
            </strong>
            <span>{result.plan.stickers.map((item) => item.label).join('、')}</span>
          </div>
        )}
        {result?.kind === 'image' && (
          <div className="smoke-result" role="status">
            <img
              src={result.preview}
              width={120}
              height={120}
              alt="模型试跑返回的表情"
              className="checkerboard"
            />
            <span>{result.withReference ? '参考图生图' : '文生图'} · 240 × 240 PNG</span>
            <a className="button small secondary" href={result.preview} download="model-test.png">
              下载测试图
            </a>
          </div>
        )}
      </>
    )
  }
  return (
    <Modal
      title="连接你的 AI"
      eyebrow="MODEL CONNECTIONS"
      onClose={onClose}
      guardClose={guardClose}
      wide
    >
      <p className="modal-description">
        图像表情使用生图服务。需要对话规划或自动设计分镜时，再连接 LLM。
      </p>
      <ModelProfiles
        settings={baseline}
        disabled={Boolean(busy || conflict)}
        dirty={dirty}
        saving={busy === 'profile'}
        edit={profileEdit}
        setEdit={(edit) => {
          if (!edit || edit.type === 'delete' || pricesValid()) setProfileEdit(edit)
        }}
        onSave={(edit) => void save(edit)}
      />
      <div className="provider-grid">
        {(['chat', 'image'] as const).map((kind) => (
          <section className="provider-card" key={kind}>
            <header>
              <span className={`provider-icon ${kind}`}>
                {kind === 'chat' ? (
                  <MessageSquare aria-hidden="true" size={21} />
                ) : (
                  <ImagePlus aria-hidden="true" size={21} />
                )}
              </span>
              <div>
                <h3>{kind === 'chat' ? 'LLM · 可选' : '生图 · 角色与表情'}</h3>
                <small>
                  {kind === 'chat' ? '理解想法、规划文案与动作' : '定妆、静态表情与动画帧'}
                </small>
              </div>
            </header>
            {providerFields(kind)}
          </section>
        ))}
      </div>
      <details className="advanced-settings vision-settings">
        <summary>
          <ScanEye aria-hidden="true" size={17} />
          视觉质检模型 · 可选
          <ChevronDown aria-hidden="true" size={16} />
        </summary>
        <div className="advanced-content">
          <p className="field-note">
            请选择支持图片输入的多模态模型。质检时会把待检图片发送到这个地址。连接测试只检查模型列表。
          </p>
          <div className="provider-grid">
            <div>{providerFields('vision')}</div>
            <div>
              {protocolOptions('vision')}
              <div className="check-list">{structuredOutput('vision')}</div>
              <label className="field">
                视觉质检附加参数（JSON）
                <textarea
                  rows={3}
                  className="code-input"
                  {...fieldProps('vision.extraBody')}
                  value={draft.vision.extraBody}
                  onChange={(event) => change('vision', 'extraBody', event.target.value)}
                  spellCheck={false}
                />
              </label>
            </div>
          </div>
        </div>
      </details>
      <details className="advanced-settings model-pricing" ref={priceBox}>
        <summary>
          <Coins aria-hidden="true" size={17} />
          调用单价 · 可选
          <ChevronDown aria-hidden="true" size={16} />
        </summary>
        <div className="advanced-content">
          <p className="field-note">
            按每次调用的平均费用填写，最多 6 位小数。免费填
            0，留空表示单价未知。生图按请求次数计，含原生 GIF。
          </p>
          <div className="model-price-fields">
            <label className="field">
              计费币种
              <select
                {...fieldProps('pricing.currency')}
                value={draft.pricing.currency}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    pricing: {
                      ...draft.pricing,
                      currency: event.target.value as Pricing['currency'],
                    },
                  })
                }
              >
                <option value="CNY">人民币（¥）</option>
                <option value="USD">美元（$）</option>
              </select>
            </label>
            {(['chat', 'image', 'vision'] as const).map((kind) => (
              <label className="field" key={kind}>
                {settingLabels['pricing.' + kind]}
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={1000000}
                  step="0.000001"
                  placeholder="未填写"
                  {...fieldProps('pricing.' + kind)}
                  value={draft.pricing[kind] ?? ''}
                  onChange={({ target }) =>
                    setDraft({
                      ...draft,
                      pricing: {
                        ...draft.pricing,
                        [kind]: target.value === '' ? null : target.valueAsNumber,
                      },
                    })
                  }
                />
              </label>
            ))}
          </div>
        </div>
      </details>
      <details className="advanced-settings">
        <summary>
          <SlidersHorizontal aria-hidden="true" size={17} />
          高级设置
          <ChevronDown aria-hidden="true" size={16} />
        </summary>
        <div className="advanced-content">
          <div className="form-row">
            <label className="field">
              代理地址
              <input
                {...fieldProps('proxyUrl')}
                type="password"
                autoComplete="off"
                value={draft.proxyUrl}
                onChange={(event) => {
                  setDraft({ ...draft, proxyUrl: event.target.value })
                  setClearKeys((current) => current.filter((item) => item !== 'proxy'))
                  resetResults()
                }}
                placeholder={
                  baseline.hasProxyUrl ? '已配置，留空保持原代理' : 'http://127.0.0.1:7897'
                }
              />
              <small>
                {baseline.hasProxyUrl
                  ? '已配置代理。填写新地址可替换，已保存的地址不会回显。'
                  : '可用于访问模型服务；含凭证的代理地址也仅保存在服务端。'}
              </small>
            </label>
            <label className="field">
              响应超时（秒）
              <input
                {...fieldProps('timeoutSeconds')}
                type="number"
                min="15"
                max="600"
                value={draft.timeoutSeconds}
                onChange={(event) => {
                  setDraft({ ...draft, timeoutSeconds: Number(event.target.value) })
                  resetResults()
                }}
              />
            </label>
          </div>
          {baseline.hasProxyUrl && (
            <label className="checkbox-label mini">
              <input
                type="checkbox"
                {...fieldProps('proxyUrl')}
                checked={clearKeys.includes('proxy')}
                onChange={(event) => toggleClear('proxy', event.target.checked)}
              />
              清除已保存的代理地址
            </label>
          )}
          <div className="form-row">
            <label className="field">
              生图尺寸
              <input
                {...fieldProps('image.size')}
                value={draft.image.size}
                onChange={(event) => change('image', 'size', event.target.value)}
              />
              <small>留空表示不传 size，导出由本地调整尺寸</small>
            </label>
            <label className="field">
              画质
              <input
                {...fieldProps('image.quality')}
                value={draft.image.quality}
                onChange={(event) => change('image', 'quality', event.target.value)}
                placeholder="auto / medium / standard"
              />
              <small>按服务商的取值填写，不支持时留空</small>
            </label>
          </div>
          <div className="form-row">
            <label className="field">
              静态生成方式
              <select
                {...fieldProps('image.batchMode')}
                value={draft.image.batchMode}
                onChange={(event) => change('image', 'batchMode', event.target.value)}
              >
                <option value="single">逐张生成 · 更稳定</option>
                <option value="grid">8 张宫格 · 减少调用</option>
              </select>
            </label>
            {protocolOptions('chat')}
          </div>
          <div className="check-list">
            <label className="checkbox-label">
              <input
                type="checkbox"
                {...fieldProps('image.supportsEdits')}
                checked={draft.image.supportsEdits}
                onChange={(event) => change('image', 'supportsEdits', event.target.checked)}
              />
              生图服务支持参考图编辑（Images Edits）
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                {...fieldProps('image.transparentBackground')}
                checked={draft.image.transparentBackground}
                onChange={(event) => change('image', 'transparentBackground', event.target.checked)}
              />
              请求透明背景（background=transparent）
            </label>
            {structuredOutput('chat')}
          </div>
          <div className="form-row">
            <label className="field">
              LLM 附加参数（JSON）
              <textarea
                rows={3}
                className="code-input"
                {...fieldProps('chat.extraBody')}
                value={draft.chat.extraBody}
                onChange={(event) => change('chat', 'extraBody', event.target.value)}
                spellCheck={false}
              />
            </label>
            <label className="field">
              生图附加参数（JSON）
              <textarea
                rows={3}
                className="code-input"
                {...fieldProps('image.extraBody')}
                value={draft.image.extraBody}
                onChange={(event) => change('image', 'extraBody', event.target.value)}
                spellCheck={false}
              />
            </label>
          </div>
          <label className="field">
            自定义原生 GIF 接口（可选）
            <input
              type="url"
              {...fieldProps('gif.endpoint')}
              value={draft.gif.endpoint}
              onChange={(event) => setDraft({ ...draft, gif: { endpoint: event.target.value } })}
              placeholder="https://你的服务/v1/gifs/generations"
            />
            <small>仅与生图服务同源时复用生图密钥；也可使用免密钥的本机地址。</small>
          </label>
        </div>
      </details>
      <div className="privacy-note">
        <ShieldCheck aria-hidden="true" size={17} />
        <span>已保存的密钥和代理地址仅存于本地服务端，页面只显示是否已配置。</span>
      </div>
      {conflict && switched && (
        <div className="error-box" role="alert" tabIndex={-1} ref={conflictBox}>
          <strong>当前配置已切换为「{conflict.settings.profileName}」。</strong>
          <p>载入后将放弃此窗口的草稿和密钥输入。</p>
          <button className="button secondary" onClick={() => resolveConflict(false)}>
            载入当前配置
          </button>
        </div>
      )}
      {conflict && !switched && (
        <div className="error-box" role="alert" tabIndex={-1} ref={conflictBox}>
          <strong>设置冲突：其他窗口已更新以下字段</strong>
          <ul>
            {conflict.fields.map((path) => (
              <li key={path} id={'conflict-' + path}>
                {settingLabels[path]} · 当前已保存：{latestValue(conflict.settings, path)}
              </li>
            ))}
          </ul>
          {currencyConflict && <p>币种不同，三项单价将一起采用所选版本。</p>}
          <p>请选择这些字段使用哪个版本。其他未保存的修改将保留，此处选择后不会立即保存。</p>
          <div className="button-row">
            <button className="button secondary" onClick={() => resolveConflict(false)}>
              采用最新值
            </button>
            <button className="button secondary" onClick={() => resolveConflict(true)}>
              保留我的修改
            </button>
          </div>
        </div>
      )}
      {notice && (
        <p className="field-note" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="error-box" role="alert" tabIndex={-1} ref={errorBox}>
          {error}
        </p>
      )}
      {confirmingClose && unsaved && (
        <div
          className="error-box"
          role="alertdialog"
          aria-labelledby="close-confirm-title"
          aria-describedby="close-confirm-detail"
        >
          <strong id="close-confirm-title">关闭后，这些修改不会保存。</strong>
          <p id="close-confirm-detail">模型连接还有未保存的修改，请选择如何处理。</p>
          <div className="button-row">
            <button className="button danger" onClick={onClose}>
              放弃修改并关闭
            </button>
            <button className="button secondary" ref={keepEditingButton} onClick={keepEditing}>
              继续编辑
            </button>
          </div>
        </div>
      )}
      <footer className="modal-footer">
        <span>
          <Zap aria-hidden="true" size={14} />
          试跑使用当前填写的配置，发起 1 次真实调用。
        </span>
        <button
          ref={saveButton}
          className="button primary"
          disabled={locked}
          onClick={() => void save()}
        >
          {busy === 'save' ? (
            <LoaderCircle aria-hidden="true" size={16} className="spin" />
          ) : (
            <Check aria-hidden="true" size={16} />
          )}
          保存连接
        </button>
      </footer>
    </Modal>
  )
}
