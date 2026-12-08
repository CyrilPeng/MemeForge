import { useEffect, useRef, useState } from 'react'
import { Check, ImagePlus, LoaderCircle, Save, Sparkles, X } from 'lucide-react'
import type { Plan, PlanDraft, Project } from '../types'
import { DEFAULT_LABELS } from '../constants'
import { api, ApiError } from '../api'
import {
  stickerDownloadName,
  wechatKeyword,
  wechatKeywordIssues,
  wechatNameError,
} from '../../shared/sticker-download.mjs'

type LocalDraft = { draft: PlanDraft; basedOn: string | null }

function loadDraft(key: string, basedOn: string | null): LocalDraft | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (stored?.draft?.id && Array.isArray(stored.draft.plan?.stickers)) return stored
    if (Number.isInteger(stored?.revision) && Array.isArray(stored?.plan?.stickers))
      return { draft: { ...stored, id: crypto.randomUUID() }, basedOn }
    return null
  } catch {
    return null
  }
}

function TextStickerPreview({ stickers }: { stickers: Plan['stickers'] }) {
  const [selected, setSelected] = useState('01')
  const item = stickers.find(({ id }) => id === selected) ?? stickers[0]
  const caption = item?.caption.trim() || item?.label.trim() || ''
  const [result, setResult] = useState<{ caption: string; preview?: string; error?: string }>()
  useEffect(() => {
    if (!caption) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void api<{ preview: string }>('/text-sticker-preview', {
        method: 'POST',
        body: JSON.stringify({ caption }),
        signal: controller.signal,
      })
        .then(({ preview }) => {
          if (!controller.signal.aborted) setResult({ caption, preview })
        })
        .catch((failure) => {
          if (!controller.signal.aborted) setResult({ caption, error: (failure as Error).message })
        })
    }, 250)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [caption])
  const current = result?.caption === caption ? result : undefined
  return (
    <div className="text-sticker-preview">
      <label className="field">
        预览文字表情
        <select value={item?.id ?? ''} onChange={(event) => setSelected(event.target.value)}>
          {stickers.map(({ id, label }) => (
            <option key={id} value={id}>
              {id} · {label}
            </option>
          ))}
        </select>
      </label>
      <div className="checkerboard" aria-live="polite">
        {current?.preview ? (
          <img src={current.preview} alt={caption} width={144} height={144} />
        ) : (
          <span>{current?.error || (caption ? '正在排版…' : '填写文案后预览')}</span>
        )}
      </div>
    </div>
  )
}

export default function PlanEditor({
  project,
  busy,
  wechatField,
  onWechatFieldFocus,
  onSave,
  onDraftUpdate,
  onUpload,
  onRemoveReference,
  onGenerate,
}: {
  project: Project
  busy: boolean
  wechatField?: string
  onWechatFieldFocus: () => void
  onSave: (plan: Plan, revision: number, draftId?: string) => Promise<void>
  onDraftUpdate: (project: Project) => void
  onUpload: (files: FileList) => Promise<void>
  onRemoveReference: (id: string) => void
  onGenerate: () => void
}) {
  const key = `meme-forge-plan-draft:${project.id}`
  const storedId = project.planDraft?.id ?? null
  const [localDraft, setLocalDraft] = useState(() => loadDraft(key, storedId))
  const working = localDraft?.draft ?? project.planDraft
  const draft = working?.plan ?? project.plan
  const conflict = working && working.revision !== project.planRevision
  const pendingDraft = localDraft && localDraft.draft.id !== storedId
  const draftConflict = pendingDraft && localDraft.basedOn !== storedId
  const [writingDraft, setWritingDraft] = useState(false)
  const [draftError, setDraftError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const wechatFields = useRef<HTMLDetailsElement>(null)
  const wechatName = draft.wechatName?.trim() || draft.name.trim()
  const titleError = wechatNameError(wechatName)
  const keywordIssues = wechatKeywordIssues(draft.stickers)
  const wechatIssueCount = Object.keys(keywordIssues).length + Number(Boolean(titleError))
  useEffect(() => {
    if (!wechatField) return
    const frame = window.requestAnimationFrame(() => {
      if (wechatFields.current) wechatFields.current.open = true
      document.getElementById(`wechat-field-${wechatField}`)?.focus()
      onWechatFieldFocus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [wechatField, onWechatFieldFocus])
  useEffect(() => {
    try {
      if (localDraft) sessionStorage.setItem(key, JSON.stringify(localDraft))
      else sessionStorage.removeItem(key)
    } catch {
      // An unavailable browser store still allows editing the current form.
    }
  }, [key, localDraft])

  useEffect(() => {
    if (!pendingDraft || draftConflict || draftError || busy || saving || writingDraft) return
    const sent = localDraft.draft
    const timer = window.setTimeout(() => {
      setWritingDraft(true)
      void api<Project>(`/projects/${project.id}/plan-draft`, {
        method: 'PUT',
        headers: { 'If-Match': `"${storedId ?? 'none'}"` },
        body: JSON.stringify({ draft: sent }),
        signal: AbortSignal.timeout(10000),
      })
        .then((updated) => {
          onDraftUpdate(updated)
          setLocalDraft((current) =>
            current && current.draft.id !== sent.id ? { ...current, basedOn: sent.id } : null,
          )
        })
        .catch((failure) => {
          if (failure instanceof ApiError && failure.status === 409 && failure.data.project)
            onDraftUpdate(failure.data.project as Project)
          else setDraftError((failure as Error).message)
        })
        .finally(() => setWritingDraft(false))
    }, 400)
    return () => window.clearTimeout(timer)
  }, [
    pendingDraft,
    draftConflict,
    draftError,
    busy,
    saving,
    writingDraft,
    localDraft,
    project.id,
    storedId,
    onDraftUpdate,
  ])

  function setDraft(plan: Plan) {
    setSaved(false)
    setDraftError('')
    setLocalDraft({
      draft: { id: crypto.randomUUID(), plan, revision: working?.revision ?? project.planRevision },
      basedOn: pendingDraft ? localDraft.basedOn : storedId,
    })
  }
  function setCount(count: 8 | 16 | 24) {
    const stickers = draft.stickers.slice(0, count)
    const used = new Set(stickers.map((item) => item.label))
    for (let index = stickers.length; index < count; index++) {
      const label = DEFAULT_LABELS.find((candidate) => !used.has(candidate)) || `表情${index + 1}`
      used.add(label)
      stickers.push({
        id: String(index + 1).padStart(2, '0'),
        label,
        caption: label,
        prompt: `表现「${label}」的情绪和动作`,
      })
    }
    setDraft({ ...draft, count, stickers })
  }
  async function save(revision: number) {
    setSaving(true)
    setError('')
    try {
      await onSave(draft, revision, storedId ?? undefined)
      setLocalDraft(null)
      setDraftError('')
      setSaved(true)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }
  async function discardDraft() {
    setSaving(true)
    setError('')
    try {
      if (storedId)
        onDraftUpdate(
          await api<Project>(`/projects/${project.id}/plan-draft`, {
            method: 'PUT',
            headers: { 'If-Match': `"${storedId}"` },
            body: JSON.stringify({ draft: null }),
            signal: AbortSignal.timeout(10000),
          }),
        )
      setLocalDraft(null)
      setDraftError('')
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409 && failure.data.project)
        onDraftUpdate(failure.data.project as Project)
      setError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="plan-editor">
      <div className="section-heading">
        <div>
          <h2>先聊想法，再定细节</h2>
          <p>在右侧和 AI 聊聊，或直接填写你的创作清单。</p>
        </div>
        <span className="soft-tag">可随时修改</span>
      </div>
      <fieldset disabled={busy || saving} className="plan-fields">
        <div className="form-row">
          <label className="field">
            表情包名称<span className="field-counter">{draft.name.length}/20</span>
            <input
              maxLength={20}
              value={draft.name}
              onChange={(event) => {
                setSaved(false)
                setDraft({ ...draft, name: event.target.value })
              }}
            />
          </label>
          <label className="field">
            画风
            <input
              maxLength={1000}
              value={draft.style}
              onChange={(event) => {
                setSaved(false)
                setDraft({ ...draft, style: event.target.value })
              }}
              placeholder="粗描边扁平插画，奶油配色"
            />
          </label>
        </div>
        <label className="field">
          你的角色是什么样的？
          <textarea
            rows={3}
            maxLength={3000}
            value={draft.character}
            onChange={(event) => {
              setSaved(false)
              setDraft({ ...draft, character: event.target.value })
            }}
            placeholder="外貌、性格、配色，还有那个让人一眼记住的小细节…"
          />
        </label>
        <div className="reference-row">
          <label className="upload-reference">
            <ImagePlus aria-hidden="true" size={24} />
            <span>添加参考图</span>
            <small>PNG / JPG / WebP</small>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              aria-label="上传参考图"
              onChange={(event) => {
                if (event.target.files) void onUpload(event.target.files)
                event.target.value = ''
              }}
            />
          </label>
          {project.references.map((asset) => (
            <div className="reference-thumb" key={asset.id}>
              <img src={asset.url} alt="角色参考图" />
              <button
                className="icon-button"
                aria-label="移除参考图"
                onClick={() => onRemoveReference(asset.id)}
              >
                <X aria-hidden="true" size={13} />
              </button>
            </div>
          ))}
          <span className="reference-note">
            最多 3 张<br />
            {project.references.length}/3 已添加
          </span>
        </div>
        <div className="form-row">
          <div className="field">
            一套做多少张？
            <div className="segmented" role="group" aria-label="表情数量">
              {([8, 16, 24] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  className={draft.count === count ? 'active' : ''}
                  aria-pressed={draft.count === count}
                  onClick={() => {
                    setSaved(false)
                    setCount(count)
                  }}
                >
                  {count} 张
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            表情类型
            <select
              value={draft.textMode === 'text-only' ? 'text-only' : 'none'}
              onChange={(event) => {
                setSaved(false)
                setDraft({ ...draft, textMode: event.target.value as Plan['textMode'] })
              }}
            >
              <option value="none">图像表情</option>
              <option value="text-only">纯文字贴纸</option>
            </select>
          </label>
        </div>
        <div className="section-heading compact">
          <div>
            <h3>每一张，都有自己的小情绪</h3>
            <p>
              {draft.textMode === 'text-only'
                ? '填写每张表情的文字。'
                : '标签用于文件命名，文案可在下载时嵌入画面。'}
            </p>
          </div>
          <span className="count-label">{draft.stickers.length} 张</span>
        </div>
        <div className="label-editor">
          <div className="label-editor-head">
            <span>编号</span>
            <span>表情标签</span>
            <span>{draft.textMode === 'text-only' ? '文字内容' : '画面字幕'}</span>
            <span>动作与道具</span>
          </div>
          {draft.stickers.map((item, index) => (
            <div className="label-editor-row" key={item.id}>
              <span>{item.id}</span>
              <input
                aria-label={`表情 ${item.id} 标签`}
                value={item.label}
                maxLength={16}
                onChange={(event) => {
                  setSaved(false)
                  setDraft({
                    ...draft,
                    stickers: draft.stickers.map((candidate, position) =>
                      position === index ? { ...candidate, label: event.target.value } : candidate,
                    ),
                  })
                }}
              />
              <input
                aria-label={`表情 ${item.id} 文案`}
                value={item.caption}
                maxLength={24}
                onChange={(event) => {
                  setSaved(false)
                  setDraft({
                    ...draft,
                    stickers: draft.stickers.map((candidate, position) =>
                      position === index
                        ? { ...candidate, caption: event.target.value }
                        : candidate,
                    ),
                  })
                }}
              />
              <input
                aria-label={`表情 ${item.id} 动作`}
                value={item.prompt}
                maxLength={2000}
                onChange={(event) => {
                  setSaved(false)
                  setDraft({
                    ...draft,
                    stickers: draft.stickers.map((candidate, position) =>
                      position === index ? { ...candidate, prompt: event.target.value } : candidate,
                    ),
                  })
                }}
              />
            </div>
          ))}
        </div>
        {draft.textMode === 'text-only' && <TextStickerPreview stickers={draft.stickers} />}
        <details className="wechat-copy" ref={wechatFields}>
          <summary>
            微信投稿文案
            {project.wechatMode && wechatIssueCount > 0 && (
              <span> · {wechatIssueCount} 项需调整</span>
            )}
          </summary>
          <label className="field">
            微信专辑名称 <span className="field-counter">{[...wechatName].length}/8</span>
            <input
              id="wechat-field-title"
              value={draft.wechatName ?? ''}
              placeholder={draft.name}
              maxLength={20}
              aria-invalid={Boolean(titleError)}
              aria-describedby={titleError ? 'wechat-title-error' : undefined}
              onChange={(event) => setDraft({ ...draft, wechatName: event.target.value })}
            />
            {titleError && (
              <small className="field-error" id="wechat-title-error">
                {titleError}
              </small>
            )}
          </label>
          <div className="wechat-keyword-fields">
            {draft.stickers.map((item, index) => {
              const word = wechatKeyword(item)
              const issue = keywordIssues[item.id]
              return (
                <label key={item.id} className="field">
                  <span className="wechat-keyword-label">{stickerDownloadName(item)} · 含义词</span>
                  <span className="field-counter">
                    {/\p{Script=Han}/u.test(word) ? `${[...word].length}/4` : '中文最多 4 字'}
                  </span>
                  <input
                    id={`wechat-field-${item.id}`}
                    value={item.wechatKeyword ?? ''}
                    placeholder={item.label}
                    maxLength={32}
                    aria-invalid={Boolean(issue)}
                    aria-describedby={issue ? `wechat-error-${item.id}` : undefined}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        stickers: draft.stickers.map((sticker, position) =>
                          position === index
                            ? { ...sticker, wechatKeyword: event.target.value }
                            : sticker,
                        ),
                      })
                    }
                  />
                  {issue && (
                    <small className="field-error" id={`wechat-error-${item.id}`}>
                      {issue}
                    </small>
                  )}
                </label>
              )
            })}
          </div>
        </details>
        <label className="field">
          上架介绍<span className="field-counter">{draft.introduction.length}/80</span>
          <textarea
            rows={2}
            maxLength={80}
            value={draft.introduction}
            onChange={(event) => {
              setSaved(false)
              setDraft({ ...draft, introduction: event.target.value })
            }}
            placeholder="用一句话介绍你的角色和这套表情的感觉"
          />
        </label>
      </fieldset>
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      {draftConflict ? (
        <div className="error-box" role="alert">
          <p>草稿已在另一页面更新。请选择要继续编辑的版本。</p>
          <div className="button-row">
            <button
              className="button small secondary"
              disabled={busy || saving || writingDraft}
              onClick={() => {
                setLocalDraft(null)
                setDraftError('')
              }}
            >
              载入工作台已保存的版本
            </button>
            <button
              className="button small secondary"
              disabled={busy || saving || writingDraft}
              onClick={() => {
                setLocalDraft((current) => current && { ...current, basedOn: storedId })
                setDraftError('')
              }}
            >
              保留我的编辑
            </button>
          </div>
        </div>
      ) : (
        conflict && (
          <div className="error-box" role="alert">
            <p>这份作品已保存了更新的清单。你的草稿仍可恢复。</p>
            <div className="button-row">
              <button
                className="button small secondary"
                disabled={busy || saving || writingDraft}
                onClick={() => void discardDraft()}
              >
                放弃草稿并载入最新版
              </button>
              <button
                className="button small secondary"
                disabled={busy || saving || writingDraft}
                onClick={() => void save(project.planRevision)}
              >
                用我的草稿覆盖最新版
              </button>
            </div>
          </div>
        )
      )}
      {draftError && (
        <p className="field-note error-text" role="alert">
          草稿暂未保存到工作台。{draftError}{' '}
          <button className="text-button" disabled={busy} onClick={() => setDraftError('')}>
            重试
          </button>
        </p>
      )}
      <footer className="plan-footer">
        <small role="status">
          {working
            ? pendingDraft
              ? '最新编辑已暂存在此标签页。'
              : '草稿已保存到作品。'
            : '修改角色或画风后，需要重新锁定角色。'}
        </small>
        <div className="button-row">
          <button
            className="button secondary"
            disabled={busy || saving || writingDraft || Boolean(conflict || draftConflict)}
            onClick={() => void save(working?.revision ?? project.planRevision)}
          >
            {saving ? (
              <LoaderCircle aria-hidden="true" size={16} className="spin" />
            ) : saved ? (
              <Check aria-hidden="true" size={16} />
            ) : (
              <Save aria-hidden="true" size={16} />
            )}
            {saved ? '已保存' : '保存清单'}
          </button>
          <button
            className="button primary"
            disabled={busy || saving || Boolean(working)}
            onClick={onGenerate}
          >
            <Sparkles aria-hidden="true" size={16} />
            {draft.textMode === 'text-only' ? '生成文字表情' : '开始角色定妆'}
          </button>
        </div>
      </footer>
    </div>
  )
}
