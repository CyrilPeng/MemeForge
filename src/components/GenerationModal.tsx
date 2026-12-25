import { useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  Clapperboard,
  ImagePlus,
  Layers,
  LoaderCircle,
  Sparkles,
  WandSparkles,
  Zap,
} from 'lucide-react'
import Modal from './Modal'
import AnimationDesigns, { emptyDesign, isCompleteDesign } from './AnimationDesigns'
import GifTimingFields from './GifTimingFields'
import { api, ApiError, post } from '../api'
import { JOB_NAMES } from '../constants'
import { readDesign, recordDesign, type StoryboardEdits } from '../storyboard-edits'
import { acceptsReferenceImages } from '../../shared/image-capabilities.mjs'
import { describeCost } from '../../shared/model-cost.mjs'
import type { AnimationDesign, Estimate, JobParameters, Project, Settings } from '../types'

export function replacementEstimate(failure: unknown) {
  if (
    failure instanceof ApiError &&
    failure.status === 409 &&
    (failure.data.code === 'estimate_changed' || failure.data.code === 'estimate_required')
  )
    return failure.data.estimate as Estimate | undefined
}

export function describeEstimate(estimate: Estimate) {
  const image = estimate.calls
    ? `${estimate.calls} 次图像调用（${estimate.model}）`
    : '0 次图像调用'
  const llm = estimate.planningCalls
    ? `，另有 ${estimate.planningCalls} 次 LLM 规划（${estimate.planningModel}）`
    : ''
  const cost = estimate.calls || estimate.planningCalls ? ` · ${describeCost(estimate.cost)}` : ''
  return `${estimate.outputs} 项 · ${estimate.mode} · ${image}${llm}${cost}`
}

export function EstimateChange({ before, after }: { before: Estimate; after: Estimate }) {
  const labels = (value: Estimate) =>
    value.targets.map(({ id, label }) => id + ' ' + label).join('、')
  const oldTargets = labels(before)
  const newTargets = labels(after)
  return (
    <div className="estimate-box" role="alert">
      <strong>估算已更新，尚未启动任务。请核对后再次确认。</strong>
      <p>原估算：{describeEstimate(before)}</p>
      <p>新估算：{describeEstimate(after)}</p>
      {oldTargets !== newTargets && (
        <p>
          原目标：{oldTargets || '无'}；新目标：{newTargets || '无'}。
        </p>
      )}
      {before.connection !== after.connection && (
        <p>
          生图连接：{before.connection || '无'} → {after.connection || '无'}。
        </p>
      )}
      {before.planRevision !== after.planRevision && (
        <p>
          清单版本：{before.planRevision} → {after.planRevision}。
        </p>
      )}
      {oldTargets === newTargets &&
        before.connection === after.connection &&
        (before.termsId !== after.termsId || before.planRevision === after.planRevision) &&
        describeEstimate(before) === describeEstimate(after) && (
          <p>
            目标和调用次数未变，但原确认已失效。请重新核对当前素材版本、参考图、模型连接和请求参数。
          </p>
        )}
    </div>
  )
}

export default function GenerationModal({
  project,
  settings,
  parameters,
  onConnect,
  onStart,
  onProjectChange,
  onClose,
}: {
  project: Project
  settings: Settings
  parameters: JobParameters
  onConnect: () => void
  onStart: (parameters: JobParameters, estimateId: string) => Promise<void>
  onProjectChange: (project: Project) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState<JobParameters>({
    frames: 8,
    delay: 150,
    duration: 1000,
    autoPlan: settings.canPlan,
    gifMode: 'storyboard',
    motion: 'bounce',
    materialMode: 'compose',
    note: '',
    ...parameters,
    action: parameters.action ?? (parameters.kind === 'gif' ? parameters.note : '') ?? '',
    ...(project.plan.textMode === 'text-only' ? { gifMode: 'motion' as const } : {}),
  })
  const [estimate, setEstimate] = useState<Estimate | null>(null)
  const [quotedInput, setQuotedInput] = useState('')
  const [prior, setPrior] = useState<{ estimate: Estimate; draft: JobParameters }>()
  const previous = prior?.draft === draft ? prior.estimate : null
  const trial = parameters.trialIds
  const choosingTrial = trial && parameters.ids?.length === trial.length
  const [estimating, setEstimating] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [edits, setEdits] = useState<StoryboardEdits>({})
  const [designing, setDesigning] = useState(false)
  const designRequest = useRef<AbortController>(null)
  useEffect(() => () => designRequest.current?.abort(), [])
  const storyboard = draft.kind === 'gif' && draft.gifMode === 'storyboard'
  const drawingAction = draft.kind === 'gif' && draft.gifMode !== 'motion'
  const selected = new Set(estimate?.targets.map(({ id }) => id))
  const targets = project.plan.stickers.filter(({ id }) => selected.has(id))
  const sources: Record<string, AnimationDesign> = {}
  const designs: Record<string, AnimationDesign> = {}
  const conflicts = targets.flatMap(({ id, label, animation }) => {
    const source = animation ?? project.animationDrafts?.[id] ?? emptyDesign
    const result = readDesign(source, edits[id])
    sources[id] = source
    designs[id] = result.design
    return result.conflicts.map((beat) => ({ id, sticker: label, ...beat }))
  })
  const designConflict = drawingAction && conflicts.length > 0
  const singleStoryboard = storyboard && (draft.ids?.length ?? targets.length) === 1
  const directAction = singleStoryboard && Boolean(draft.action?.trim())
  const jobParameters = {
    ...draft,
    action: directAction ? draft.action : '',
    autoPlan: Boolean(directAction && draft.autoPlan),
  }
  const input = JSON.stringify(jobParameters)
  const referenceBlocked =
    estimate?.referenceUnavailable ??
    ((storyboard || (draft.kind === 'gif' && draft.gifMode === 'ai')) &&
      !acceptsReferenceImages(settings.image))
  const incomplete = targets.filter(({ id }) => !isCompleteDesign(designs[id]))
  const changes = Object.fromEntries(
    targets.flatMap(({ id, animation }) => {
      const design = designs[id]
      return isCompleteDesign(design) && JSON.stringify(design) !== JSON.stringify(animation)
        ? [[id, design]]
        : []
    }),
  )
  const hasChanges = Object.keys(changes).length > 0
  const attachedMaterials = estimate?.targets.filter(({ kind }) => kind === 'materials') ?? []
  const wechat = draft.materialMode === 'wechat'
  useEffect(() => {
    const controller = new AbortController()
    setEstimating(true)
    const timer = window.setTimeout(() => {
      void api<Estimate>(`/projects/${project.id}/estimate`, {
        method: 'POST',
        body: input,
        signal: controller.signal,
      })
        .then((result) => {
          if (controller.signal.aborted) return
          setQuotedInput(input)
          setEstimate(result)
          setError('')
        })
        .catch((failure) => {
          if (!controller.signal.aborted) {
            setError((failure as Error).message)
            setEstimate(null)
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setEstimating(false)
        })
    }, 120)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [project.id, input])
  async function draftActions() {
    const controller = new AbortController()
    designRequest.current = controller
    setDesigning(true)
    setError('')
    try {
      const generated = await api<Record<string, AnimationDesign>>(
        `/projects/${project.id}/animation-designs`,
        {
          method: 'POST',
          body: JSON.stringify({
            ids: incomplete.map(({ id }) => id),
            settingsVersion: settings.version,
          }),
          signal: controller.signal,
        },
      )
      setEdits((existing) => ({
        ...existing,
        ...Object.fromEntries(
          Object.entries(generated).map(([id, design]) => [
            id,
            recordDesign(existing[id], sources[id] ?? emptyDesign, design),
          ]),
        ),
      }))
      const missing = incomplete.filter(({ id }) => !generated[id])
      if (missing.length)
        setError(
          `已保留 ${Object.keys(generated).length} 张分镜草稿。可继续补齐 ${missing.map(({ label }) => `「${label}」`).join('、')}。`,
        )
    } catch (failure) {
      if (!controller.signal.aborted) setError((failure as Error).message)
    } finally {
      try {
        const updated = await api<Project>(`/projects/${project.id}`)
        onProjectChange(updated)
      } catch {
        // Drafts already written on the server are available on the next project load.
      }
      setDesigning(false)
    }
  }
  function resolveDesigns(keepMine: boolean) {
    setEdits((existing) => {
      const next = { ...existing }
      for (const { id, key, mine, saved } of conflicts) {
        next[id] = { ...next[id] }
        if (keepMine) next[id][key] = { base: saved, value: mine }
        else delete next[id][key]
      }
      return next
    })
    setError('')
  }
  async function persist() {
    const saved = await api<Project>(`/projects/${project.id}/animation-designs`, {
      method: 'PUT',
      headers: { 'If-Match': `"${project.planRevision}"` },
      body: JSON.stringify(changes),
    })
    onProjectChange(saved)
    setEdits((items) =>
      Object.fromEntries(Object.entries(items).filter(([id]) => !Object.hasOwn(changes, id))),
    )
    return saved
  }
  async function refreshQuote() {
    const next = await post<Estimate>(`/projects/${project.id}/estimate`, jobParameters)
    setEstimate(next)
    setQuotedInput(input)
    return next
  }
  async function reviewPlan(current?: Project) {
    const latest = current ?? (await api<Project>('/projects/' + project.id))
    onProjectChange(latest)
  }
  async function quoteAfterSave() {
    const saved = await persist()
    const next = await refreshQuote()
    if (
      !estimate?.termsId ||
      next.termsId !== estimate.termsId ||
      next.planRevision !== saved.planRevision
    ) {
      if (estimate) setPrior({ estimate, draft })
      await reviewPlan()
      return
    }
    return next
  }
  async function showFailure(failure: unknown, before: Estimate | null) {
    try {
      const latest = replacementEstimate(failure)
      if (latest && before) {
        setPrior({ estimate: before, draft })
        setEstimate(latest)
        await reviewPlan()
        return
      }
      if (failure instanceof ApiError && failure.data.code === 'plan_changed') {
        await reviewPlan(failure.data.project as Project)
        await refreshQuote()
        if (before) setPrior({ estimate: before, draft })
      }
      setError((failure as Error).message)
    } catch (error) {
      setError((error as Error).message)
    }
  }
  async function saveDesigns() {
    setBusy(true)
    setError('')
    try {
      await quoteAfterSave()
    } catch (failure) {
      await showFailure(failure, estimate)
    } finally {
      setBusy(false)
    }
  }
  async function start() {
    if (!estimate?.estimateId || input !== quotedInput || busy || estimating || designConflict)
      return
    setBusy(true)
    setError('')
    let confirmed = estimate
    try {
      if (estimate.planRevision !== project.planRevision) {
        await reviewPlan()
        await refreshQuote()
        setPrior({ estimate, draft })
        setError('清单已更新。请核对当前方案后再确认。')
        return
      }
      if (drawingAction && hasChanges) {
        const next = await quoteAfterSave()
        if (!next) return
        confirmed = next
      }
      await onStart(jobParameters, confirmed.estimateId)
      onClose()
    } catch (failure) {
      await showFailure(failure, confirmed)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={
        choosingTrial
          ? '试跑 GIF 动图'
          : wechat
            ? '生成微信专辑物料'
            : `生成${JOB_NAMES[parameters.kind]}`
      }
      eyebrow="MAKE SOMETHING LOVELY"
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <div className="generation-summary">
        <span className="generation-icon">
          {parameters.kind === 'gif' ? (
            <Clapperboard aria-hidden="true" size={28} />
          ) : parameters.kind === 'materials' ? (
            <Layers aria-hidden="true" size={28} />
          ) : (
            <ImagePlus aria-hidden="true" size={28} />
          )}
        </span>
        <div>
          <strong>
            {parameters.kind === 'portrait'
              ? '先定下角色的样子'
              : `${estimate?.outputs ?? '…'} 项素材，准备开画`}
          </strong>
          <p>
            {parameters.kind === 'portrait'
              ? '满意后锁定，后续表情都以这个版本为参考。'
              : parameters.kind === 'gif'
                ? '静态图是起点，挑一个适合它的动起来的方式。'
                : '成功的素材会逐项保存，可查看进度或取消任务。'}
          </p>
        </div>
      </div>
      {choosingTrial && (
        <fieldset className="gif-trial-picker" disabled={busy || designing}>
          <legend>选择 2–3 张代表性表情</legend>
          <div className="gif-trial-choices">
            {project.plan.stickers
              .filter(({ id }) => project.stickers[id]?.png && !project.stickers[id].stale)
              .map((item) => {
                const ids = draft.ids ?? []
                const checked = ids.includes(item.id)
                return (
                  <label className="checkbox-label" key={item.id}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && ids.length >= 3}
                      onChange={() => {
                        const next = checked
                          ? ids.filter((id) => id !== item.id)
                          : [...ids, item.id]
                        setDraft({ ...draft, ids: next, trialIds: next })
                      }}
                    />
                    {item.id} {item.label}
                  </label>
                )
              })}
          </div>
        </fieldset>
      )}
      {parameters.kind === 'gif' && (
        <>
          {singleStoryboard && (
            <label className="field">
              动作描述
              <textarea
                rows={3}
                maxLength={1200}
                value={draft.action}
                disabled={busy || designing}
                placeholder="例如：抬起左爪挥两下，眨眼后把爪放回去"
                onChange={(event) => setDraft({ ...draft, action: event.target.value })}
              />
              {targets[0]?.animation && (
                <small>留空可直接使用已保存的分镜。填写新动作会生成新的分镜。</small>
              )}
            </label>
          )}
          <details className="advanced-settings">
            <summary>
              {storyboard
                ? `动图设置 · ${draft.frames} 帧 / ${(draft.duration ?? 1000) / 1000} 秒`
                : `动图设置 · ${draft.frames} 帧`}
              <ChevronDown aria-hidden="true" size={16} />
            </summary>
            <div className="advanced-content">
              <label className="field">
                动图制作方式
                <select
                  value={draft.gifMode}
                  disabled={busy || designing}
                  onChange={(event) => {
                    const gifMode = event.target.value as JobParameters['gifMode']
                    setDraft({
                      ...draft,
                      gifMode,
                      frames:
                        gifMode === 'storyboard' && (draft.frames ?? 8) % 4 !== 0
                          ? 8
                          : draft.frames,
                    })
                  }}
                >
                  <option value="storyboard" disabled={project.plan.textMode === 'text-only'}>
                    AI 动作分镜 · 逐张设计
                  </option>
                  <option value="motion">整图预览动效 · 本地处理</option>
                  <option value="ai" disabled={project.plan.textMode === 'text-only'}>
                    AI 逐帧生成 · 合成 GIF
                  </option>
                  <option
                    value="native"
                    disabled={!settings.gif.endpoint || project.plan.textMode === 'text-only'}
                  >
                    原生 GIF 接口{!settings.gif.endpoint ? ' · 需先配置' : ''}
                  </option>
                </select>
              </label>
              {!storyboard && (
                <p className="field-note">
                  {draft.gifMode === 'motion'
                    ? '整体平移或旋转，适合快速预览。'
                    : draft.gifMode === 'ai'
                      ? '每一帧单独调用生图服务，角色动作会变化。连贯性取决于所选模型。'
                      : '调用你配置的原生 GIF 接口，检查帧数后统一导出尺寸。'}
                </p>
              )}
              {draft.gifMode === 'motion' && (
                <div className="motion-choices" role="group" aria-label="轻动效类型">
                  {(
                    [
                      ['bounce', '轻轻弹跳'],
                      ['sway', '左右摇摆'],
                      ['shake', '可爱抖动'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      className={draft.motion === value ? 'selected' : ''}
                      aria-pressed={draft.motion === value}
                      disabled={busy || designing}
                      onClick={() => setDraft({ ...draft, motion: value })}
                      key={value}
                    >
                      <WandSparkles aria-hidden="true" size={17} />
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <GifTimingFields
                storyboard={storyboard}
                frames={draft.frames ?? 8}
                duration={draft.duration ?? 1000}
                delay={draft.delay ?? 150}
                disabled={busy || designing}
                onChange={(change) => setDraft({ ...draft, ...change })}
              />
              {singleStoryboard && settings.canPlan && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={draft.autoPlan}
                    disabled={busy}
                    onChange={(event) => setDraft({ ...draft, autoPlan: event.target.checked })}
                  />
                  用 LLM 完善动作描述
                </label>
              )}
            </div>
          </details>
          {drawingAction && targets.length > 0 && (
            <details
              className="advanced-settings animation-designs"
              open={!singleStoryboard || undefined}
            >
              <summary>
                动作分镜 · {targets.length - incomplete.length}/{targets.length} 张已设计
                <ChevronDown aria-hidden="true" size={16} />
              </summary>
              <div className="advanced-content">
                <div className="animation-design-tools">
                  <button
                    type="button"
                    className="button small secondary"
                    disabled={busy || !settings.canPlan || (!designing && !incomplete.length)}
                    onClick={() =>
                      designing ? designRequest.current?.abort() : void draftActions()
                    }
                  >
                    {designing ? '取消自动设计' : '自动补齐分镜'}
                  </button>
                  <button
                    type="button"
                    className="button small secondary"
                    disabled={busy || designing || estimating || designConflict || !hasChanges}
                    onClick={() => void saveDesigns()}
                  >
                    保存动作设计
                  </button>
                </div>
                {!settings.canPlan && (
                  <p className="field-note">
                    在「模型连接」配置 LLM 后可自动设计。也可以展开每张表情填写动作。
                  </p>
                )}
                <AnimationDesigns
                  targets={targets}
                  designs={designs}
                  disabled={busy || designing}
                  onChange={(id, design) => {
                    if (directAction) setDraft({ ...draft, action: '' })
                    setEdits((existing) => ({
                      ...existing,
                      [id]: recordDesign(existing[id], sources[id], design),
                    }))
                  }}
                />
              </div>
            </details>
          )}
          {designConflict && (
            <div className="error-box" role="alert" aria-label="分镜修改冲突">
              <strong>其他窗口也改了这些分镜，请选择要使用的内容。</strong>
              <ul>
                {conflicts.map(({ id, sticker, key, label, saved, mine }) => (
                  <li key={id + key}>
                    <strong>
                      {id} · {sticker} · {label}
                    </strong>
                    <p>当前已保存：{saved || '（空）'}</p>
                    <p>我的修改：{mine || '（空）'}</p>
                  </li>
                ))}
              </ul>
              <p>没有冲突的修改会保留。选择后仍可编辑，再确认生成。</p>
              <div className="button-row">
                <button className="button secondary" onClick={() => resolveDesigns(false)}>
                  采用最新值
                </button>
                <button className="button secondary" onClick={() => resolveDesigns(true)}>
                  保留我的修改
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {parameters.kind === 'materials' && project.plan.textMode === 'text-only' && (
        <p className="field-note">使用已完成的文字表情本地排版，横幅使用无字图案。</p>
      )}
      {parameters.kind === 'materials' && project.plan.textMode !== 'text-only' && !wechat && (
        <>
          <label className="field">
            物料制作方式
            <select
              value={draft.materialMode}
              disabled={busy || designing}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  materialMode: event.target.value as JobParameters['materialMode'],
                })
              }
            >
              <option value="compose">用定妆图本地排版 · 不调用模型</option>
              <option value="ai">AI 生成新姿势，再统一排版</option>
            </select>
          </label>
          <p className="field-note">封面和聊天图标从角色图裁出；横幅与赞赏图按投稿尺寸排版。</p>
        </>
      )}
      {(wechat || attachedMaterials.length > 0) && (
        <p className="field-note">
          {project.plan.textMode === 'text-only'
            ? '微信物料使用本地排版。'
            : '每项微信物料按自己的尺寸和构图独立绘制。'}
          {attachedMaterials.length > 0 &&
            `本次一并制作${attachedMaterials.map(({ label }) => label).join('、')}。`}
        </p>
      )}
      {!storyboard && (
        <label className="field">
          附加要求<span className="optional">可选</span>
          <textarea
            rows={3}
            value={draft.note}
            disabled={busy || designing}
            maxLength={2000}
            onChange={(event) => setDraft({ ...draft, note: event.target.value })}
            placeholder="比如：动作夸张一点，保留围巾，笑得更开心…"
          />
        </label>
      )}
      {parameters.kind === 'stickers' && (
        <p className="field-note">
          {project.plan.textMode === 'text-only'
            ? '按清单文案在本机排版，每张生成一份静态图和缩略图。'
            : estimate?.mode === '宫格生图'
              ? '每 8 张一批生成宫格。切图后可在单张详情裁切、替换或重绘。'
              : '每张单独生成，失败时可按项重试。'}
        </p>
      )}
      {!drawingAction && (
        <div className="generation-targets">
          {estimate?.targets.map((item) => (
            <span key={item.id}>
              <Check aria-hidden="true" size={12} />
              {item.label}
            </span>
          ))}
        </div>
      )}
      <div className="estimate-box">
        <div>
          <Zap aria-hidden="true" size={17} />
          <strong>
            {estimating ? '正在计算…' : estimate ? `${estimate.calls} 次 API 调用` : '估算暂不可用'}
          </strong>
          {!estimating && Boolean(attachedMaterials.length && estimate?.materialCalls) && (
            <span>含 {estimate?.materialCalls} 次微信物料生图</span>
          )}
          {!estimating && Boolean(estimate?.planningCalls) && (
            <span>
              另有 {estimate?.planningCalls} 次 LLM 规划（{estimate?.planningModel}）
            </span>
          )}
          <span>{estimate?.model}</span>
        </div>
        {!estimating && estimate && Boolean(estimate.calls || estimate.planningCalls) && (
          <p>
            <strong>{describeCost(estimate.cost)}</strong> · 实际费用以服务商账单为准。
          </p>
        )}
        {!estimate && <p>取得估算后才能确认生成。</p>}
        {!estimating && estimate && !estimate.calls && !estimate.planningCalls && (
          <p>本次在本机处理素材。</p>
        )}
      </div>
      {estimate?.referenceNotice && (
        <p role="status" className="field-note">
          {estimate.referenceNotice}
          {estimate.referenceUnavailable && !estimate.needsImageConnection && (
            <button
              type="button"
              className="text-button"
              disabled={busy || designing}
              onClick={onConnect}
            >
              打开模型连接
            </button>
          )}
        </p>
      )}
      {previous && estimate && <EstimateChange before={previous} after={estimate} />}
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      <footer className="modal-footer">
        <button className="button secondary" disabled={busy} onClick={onClose}>
          再想想
        </button>
        {estimate?.needsImageConnection ? (
          <button className="button primary" disabled={busy || designing} onClick={onConnect}>
            <ImagePlus aria-hidden="true" size={17} />
            连接生图服务
          </button>
        ) : (
          <button
            className="button primary"
            disabled={
              busy ||
              designing ||
              estimating ||
              input !== quotedInput ||
              !estimate?.estimateId ||
              !estimate?.outputs ||
              designConflict ||
              Boolean(choosingTrial && (draft.ids?.length ?? 0) < 2) ||
              (drawingAction && !directAction && incomplete.length > 0) ||
              referenceBlocked
            }
            onClick={() => void start()}
          >
            {busy ? (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            ) : (
              <Sparkles aria-hidden="true" size={17} />
            )}
            {previous ? '按新估算确认生成' : singleStoryboard ? '生成动图预览' : '确认生成'}
          </button>
        )}
      </footer>
    </Modal>
  )
}
