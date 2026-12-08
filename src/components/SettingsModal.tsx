import { useEffect, useRef, useState } from 'react'
import {
  Cable,
  Check,
  ChevronDown,
  ImagePlus,
  LoaderCircle,
  MessageSquare,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-react'
import Modal from './Modal'
import { api, put } from '../api'
import type { Settings, SmokeResult } from '../types'
import { isLoopbackUrl, sameServiceOrigin } from '../../shared/loopback.mjs'

export default function SettingsModal({
  settings,
  onSaved,
  onClose,
}: {
  settings: Settings
  onSaved: (settings: Settings) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState<Settings>(() => structuredClone(settings))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [testResults, setTestResults] = useState<Record<string, string>>({})
  const [clearKeys, setClearKeys] = useState<string[]>([])
  const [smokeResults, setSmokeResults] = useState<Partial<Record<'chat' | 'image', SmokeResult>>>(
    {},
  )
  const pending = useRef<AbortController>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const change = (kind: 'chat' | 'image', field: string, value: string | boolean) => {
    setTestResults((current) => ({ ...current, [kind]: '' }))
    setSmokeResults((current) => ({ ...current, [kind]: undefined }))
    setDraft((current) => ({ ...current, [kind]: { ...current[kind], [field]: value } }))
  }
  function changeProtocol(kind: 'chat' | 'image', protocol: string) {
    change(kind, 'protocol', protocol)
    if (kind !== 'chat') return
    const openai = 'https://api.openai.com/v1'
    const anthropic = 'https://api.anthropic.com/v1'
    if (protocol === 'anthropic' && draft.chat.baseUrl === openai)
      setDraft((value) => ({
        ...value,
        chat: {
          ...value.chat,
          baseUrl: anthropic,
          apiKey: '',
          model: value.chat.model === 'gpt-4.1' ? '' : value.chat.model,
        },
      }))
    if (protocol !== 'anthropic' && draft.chat.baseUrl === anthropic)
      setDraft((value) => ({ ...value, chat: { ...value.chat, baseUrl: openai, apiKey: '' } }))
  }
  async function test(kind: 'chat' | 'image', mode: 'test' | 'smoke', withReference = false) {
    const controller = new AbortController()
    pending.current = controller
    setBusy(
      kind === 'image' && mode === 'smoke'
        ? `image-smoke-${withReference ? 'edit' : 'generate'}`
        : kind + '-' + mode,
    )
    setError('')
    setTestResults((current) => ({ ...current, [kind]: '' }))
    if (mode === 'smoke') setSmokeResults((current) => ({ ...current, [kind]: undefined }))
    try {
      const result = await api<SmokeResult | { message: string }>(`/settings/${mode}/${kind}`, {
        method: 'POST',
        body: JSON.stringify({ ...draft, clearKeys, withReference }),
        signal: controller.signal,
      })
      if ('message' in result) setTestResults((current) => ({ ...current, [kind]: result.message }))
      else setSmokeResults((current) => ({ ...current, [kind]: result }))
    } catch (failure) {
      if (controller.signal.aborted) {
        setTestResults((current) => ({ ...current, [kind]: '已取消试跑。' }))
        return
      }
      setTestResults((current) => ({
        ...current,
        [kind]: (failure as Error).message,
      }))
    } finally {
      setBusy('')
    }
  }
  async function save() {
    setBusy('save')
    setError('')
    try {
      onSaved(await put<Settings>('/settings', { ...draft, clearKeys }))
      onClose()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy('')
    }
  }
  return (
    <Modal title="连接你的 AI" eyebrow="MODEL CONNECTIONS" onClose={onClose} wide>
      <p className="modal-description">
        图像表情使用生图服务。需要对话规划或自动设计分镜时，再连接 LLM。
      </p>
      <div className="provider-grid">
        {(['chat', 'image'] as const).map((kind) => {
          const savedKey =
            draft[kind].hasApiKey && sameServiceOrigin(draft[kind].baseUrl, settings[kind].baseUrl)
          const result = smokeResults[kind]
          return (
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
              <label className="field">
                基础地址
                <input
                  type="url"
                  disabled={Boolean(busy)}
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
                    disabled={Boolean(busy)}
                    autoComplete="off"
                    value={draft[kind].apiKey || ''}
                    onChange={(event) => {
                      change(kind, 'apiKey', event.target.value)
                      setClearKeys((current) => current.filter((item) => item !== kind))
                    }}
                    placeholder={
                      savedKey && !clearKeys.includes(kind)
                        ? '已保存，留空保持原密钥'
                        : isLoopbackUrl(draft[kind].baseUrl)
                          ? '本地网关允许时可留空'
                          : '填写你的 API Key'
                    }
                  />
                  {savedKey && !clearKeys.includes(kind) && (
                    <span>
                      <ShieldCheck aria-hidden="true" size={15} />
                      已保存
                    </span>
                  )}
                </div>
              </label>
              {savedKey && (
                <label className="checkbox-label mini">
                  <input
                    type="checkbox"
                    disabled={Boolean(busy)}
                    checked={clearKeys.includes(kind)}
                    onChange={(event) =>
                      setClearKeys((current) =>
                        event.target.checked
                          ? [...current, kind]
                          : current.filter((item) => item !== kind),
                      )
                    }
                  />
                  清除已保存的密钥
                </label>
              )}
              <label className="field">
                模型名称
                <input
                  disabled={Boolean(busy)}
                  value={draft[kind].model}
                  onChange={(event) => change(kind, 'model', event.target.value)}
                  placeholder={kind === 'chat' ? 'gpt-4.1' : 'gpt-image-1'}
                />
              </label>
              <label className="field">
                接口协议
                <select
                  disabled={Boolean(busy)}
                  value={draft[kind].protocol}
                  onChange={(event) => changeProtocol(kind, event.target.value)}
                >
                  {kind === 'chat' ? (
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
              {kind === 'chat' && (
                <p className="field-note">可选配置，用于创作规划和自动设计动作。</p>
              )}
              <div className="provider-actions">
                <button
                  className="button secondary"
                  disabled={Boolean(busy)}
                  onClick={() => void test(kind, 'test')}
                >
                  {busy === kind + '-test' ? (
                    <LoaderCircle aria-hidden="true" size={16} className="spin" />
                  ) : (
                    <Cable aria-hidden="true" size={16} />
                  )}
                  测试连接
                </button>
                <button
                  className="button secondary"
                  disabled={Boolean(busy)}
                  onClick={() => void test(kind, 'smoke')}
                >
                  {busy === (kind === 'chat' ? 'chat-smoke' : 'image-smoke-generate') ? (
                    <LoaderCircle aria-hidden="true" size={16} className="spin" />
                  ) : (
                    <Sparkles aria-hidden="true" size={16} />
                  )}
                  {kind === 'chat' ? '试跑创作方案' : '试跑文生图'}
                </button>
                {kind === 'image' && (
                  <button
                    className="button secondary"
                    disabled={
                      Boolean(busy) ||
                      (draft.image.protocol === 'images' && !draft.image.supportsEdits)
                    }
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
                  <button
                    className="button small secondary"
                    onClick={() => pending.current?.abort()}
                  >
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
                  <a
                    className="button small secondary"
                    href={result.preview}
                    download="model-test.png"
                  >
                    下载测试图
                  </a>
                </div>
              )}
            </section>
          )
        })}
      </div>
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
                type="url"
                value={draft.proxyUrl}
                onChange={(event) => setDraft({ ...draft, proxyUrl: event.target.value })}
                placeholder="http://127.0.0.1:7897"
              />
              <small>可用于中国网络环境下访问模型服务</small>
            </label>
            <label className="field">
              响应超时（秒）
              <input
                type="number"
                min="15"
                max="600"
                value={draft.timeoutSeconds}
                onChange={(event) =>
                  setDraft({ ...draft, timeoutSeconds: Number(event.target.value) })
                }
              />
            </label>
          </div>
          <div className="form-row">
            <label className="field">
              生图尺寸
              <input
                value={draft.image.size}
                onChange={(event) => change('image', 'size', event.target.value)}
              />
              <small>留空表示不传 size，导出由本地调整尺寸</small>
            </label>
            <label className="field">
              画质
              <input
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
                value={draft.image.batchMode}
                onChange={(event) => change('image', 'batchMode', event.target.value)}
              >
                <option value="single">逐张生成 · 更稳定</option>
                <option value="grid">8 张宫格 · 减少调用</option>
              </select>
            </label>
            {draft.chat.protocol === 'chat-completions' && (
              <label className="field">
                Chat Completions Token 参数
                <select
                  value={draft.chat.maxTokensField}
                  onChange={(event) => change('chat', 'maxTokensField', event.target.value)}
                >
                  <option value="max_completion_tokens">max_completion_tokens</option>
                  <option value="max_tokens">max_tokens</option>
                </select>
              </label>
            )}
            {draft.chat.protocol === 'anthropic' && (
              <label className="field">
                Anthropic API 版本
                <input
                  value={draft.chat.anthropicVersion}
                  onChange={(event) => change('chat', 'anthropicVersion', event.target.value)}
                  placeholder="2026-10-21"
                />
              </label>
            )}
          </div>
          <div className="check-list">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={draft.image.supportsEdits}
                onChange={(event) => change('image', 'supportsEdits', event.target.checked)}
              />
              生图服务支持参考图编辑（Images Edits）
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={draft.image.transparentBackground}
                onChange={(event) => change('image', 'transparentBackground', event.target.checked)}
              />
              请求透明背景（background=transparent）
            </label>
            {draft.chat.protocol !== 'anthropic' && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={draft.chat.structuredOutput}
                  onChange={(event) => change('chat', 'structuredOutput', event.target.checked)}
                />
                LLM 支持 JSON 结构化输出
              </label>
            )}
          </div>
          <div className="form-row">
            <label className="field">
              LLM 附加参数（JSON）
              <textarea
                rows={3}
                className="code-input"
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
              value={draft.gif.endpoint}
              onChange={(event) => setDraft({ ...draft, gif: { endpoint: event.target.value } })}
              placeholder="https://你的服务/v1/gifs/generations"
            />
            <small>不填写时，可使用本地轻动效或 AI 逐帧合成</small>
          </label>
        </div>
      </details>
      <div className="privacy-note">
        <ShieldCheck aria-hidden="true" size={17} />
        <span>密钥仅存于本地服务端，页面不会回传已保存的密钥。</span>
      </div>
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      <footer className="modal-footer">
        <span>
          <Zap aria-hidden="true" size={14} />
          试跑使用当前填写的配置，发起 1 次真实调用。
        </span>
        <button className="button primary" disabled={Boolean(busy)} onClick={() => void save()}>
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
