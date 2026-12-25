import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, FlaskConical, ScanEye, WandSparkles } from 'lucide-react'
import { describeCost, type CostEstimate } from '../../shared/model-cost.mjs'
import { api, ApiError, post, stickerArtworkUrl } from '../api'
import { JOB_STATES, jobName, type Step } from '../constants'
import { flushPlanDraft } from '../plan-draft-queue'
import type { Finding, Job, Project, Settings, SuiteOptions } from '../types'
import Modal from './Modal'
import SuiteReport from './SuiteReport'
import RepairCandidates from './RepairCandidates'
import './suite.css'

type Estimate = {
  estimateId: string
  maximum: number
  retries: number
  repairBudget: number
  errors: string[]
  grid: boolean
  references: boolean
  cost: CostEstimate
  targets: { phase: string; id: string; label: string }[]
  calls: Record<string, number>
  models: Record<string, { origin: string; protocol: string; model: string }>
}
const modes = [
  ['trial', '引导试做', FlaskConical],
  ['full', '一键补齐', WandSparkles],
  ['review', '仅质检', ScanEye],
] as const
const roles: Record<string, string> = { chat: '规划', image: '生图', vision: '视觉质检' }
export default function SuiteModal({
  project,
  settings,
  job,
  busy,
  onChange,
  onStart,
  onStep,
  onOpen,
  onSettings,
  onClose,
}: {
  project: Project
  settings: Settings
  job?: Job
  busy: boolean
  onChange: (project: Project) => void
  onStart: (project: Project, job: Job) => void
  onStep: (step: Step, stickerId?: string) => void
  onOpen: (finding: Finding) => void
  onSettings: () => void
  onClose: () => void
}) {
  const previous = job?.kind === 'suite' ? job.parameters : undefined
  const report =
    previous?.mode === 'repair'
      ? project.jobs.find((entry) =>
          previous.reportId
            ? entry.id === previous.reportId
            : entry.kind === 'suite' && entry.items.some((item) => item.phase === 'review'),
        )
      : job
  const text = project.plan.textMode === 'text-only'
  const fresh =
    !text &&
    !project.planRevision &&
    !project.portraits.length &&
    !Object.keys(project.stickers).length
  const trialSamples =
    previous?.mode === 'trial' &&
    job?.items.some((item) => item.phase === 'stickers' || item.phase === 'gif')
  const [retryTrial, setRetryTrial] = useState(Boolean(trialSamples && job?.status !== 'completed'))
  const [mode, setMode] = useState<SuiteOptions['mode']>(
    trialSamples && job?.status === 'completed'
      ? 'full'
      : previous?.mode === 'repair'
        ? 'review'
        : previous?.mode || 'trial',
  )
  const [animated, setAnimated] = useState(!text && (previous?.animated ?? true))
  const [frames, setFrames] = useState(previous?.frames || 8)
  const [duration, setDuration] = useState(previous?.duration ?? 0)
  const [vision, setVision] = useState(Boolean(previous?.vision && settings.canReview))
  const [brief, setBrief] = useState(fresh ? previous?.brief || '' : '')
  const [retries, setRetries] = useState(previous?.retries || 0)
  const [parallel, setParallel] = useState(previous?.parallel || 1)
  const [limit, setLimit] = useState(previous?.custom ? '' : (previous?.limit?.toString() ?? ''))
  const [repairBudget, setRepairBudget] = useState(0)
  const [selections, setSelections] = useState<number[]>([])
  const repairing = selections.length > 0
  const canRepair = !text && (mode !== 'trial' || project.characterLocked)
  const [quote, setQuote] = useState<{ key: string; estimate: Estimate }>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const review = mode === 'review'
  const root = '/projects/' + project.id + '/suite'
  const body = JSON.stringify(
    repairing
      ? {
          mode: 'repair',
          reportId: report?.id,
          selections,
          limit: limit === '' ? undefined : Number(limit),
        }
      : {
          mode,
          animated,
          frames,
          duration: !review && animated && !text && duration ? duration : undefined,
          vision,
          parallel,
          retryTrialId: mode === 'trial' && retryTrial ? job?.id : undefined,
          brief: !review && fresh ? brief.trim() : '',
          retries: review ? 0 : retries,
          repairBudget: canRepair ? repairBudget : 0,
          limit: limit === '' ? undefined : Number(limit),
        },
  )
  const key = project.revision + body
  const estimate = quote?.key === key ? quote.estimate : undefined
  const refreshProject = useCallback(
    (latest: Project) => {
      setQuote(undefined)
      setNotice(
        '已刷新最新作品，请核对素材和调用估算后再确认。' + (repairing ? '请重新勾选返工项。' : ''),
      )
      setSelections([])
      onChange(latest)
    },
    [onChange, repairing],
  )
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    const timer = window.setTimeout(async () => {
      try {
        await flushPlanDraft(project.id)
        const estimate = await api<Estimate>(root + '/estimate', {
          method: 'POST',
          headers: { 'If-Match': '"' + project.revision + '"' },
          body,
          signal: controller.signal,
        })
        if (!controller.signal.aborted) setQuote({ key, estimate })
      } catch (e) {
        if (controller.signal.aborted) return
        if (
          e instanceof ApiError &&
          e.status === 409 &&
          e.data.code === 'project_changed' &&
          e.data.project
        )
          refreshProject(e.data.project as Project)
        else setError((e as Error).message)
      }
    }, 180)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [root, body, key, project.id, project.revision, refreshProject])
  async function submit() {
    if (!estimate || busy || saving || estimate.errors.length) return
    setSaving(true)
    setError('')
    try {
      const result = await post<{ project: Project; job: Job }>(root, {
        ...JSON.parse(body),
        estimateId: estimate.estimateId,
      })
      onStart(result.project, result.job)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.data.estimate) {
        const latest = e.data.project as Project | undefined
        if (latest && latest.revision !== project.revision) refreshProject(latest)
        else {
          setQuote({ key, estimate: e.data.estimate as Estimate })
          setNotice(e.message)
        }
      } else setError((e as Error).message)
      setSaving(false)
    }
  }
  const needsLock = !text && !project.characterLocked && !review
  const failures =
    job?.items.filter(
      (item) => item.phase !== 'review' && item.error && item.status === 'failed',
    ) ?? []
  const previewIds = new Set(
    job?.items
      .filter((item) => item.phase === 'stickers' || item.phase === 'gif')
      .map((item) => item.id),
  )
  return (
    <Modal
      title="整套创作"
      eyebrow={project.plan.name}
      wide
      onClose={() => {
        if (!saving) onClose()
      }}
    >
      <RepairCandidates
        project={project}
        busy={busy || saving}
        onChange={(updated) => {
          setSelections([])
          onChange(updated)
        }}
      />
      {job && (
        <section className="suite-history">
          <strong>
            {jobName(job)} · {JOB_STATES[job.status]} · {job.calls} 次调用
          </strong>
          {previous?.custom && (
            <p>
              {previous.custom.id} · {job.items[0]?.label}：{previous.custom.message}
            </p>
          )}
          {job.error && <p role="alert">{job.error}</p>}
          {!job.error && failures.length > 0 && (
            <details className="suite-failures">
              <summary>{failures.length} 项未完成，查看原因</summary>
              <ul>
                {failures.map((item) => (
                  <li key={item.phase + ':' + item.id}>
                    {item.label} · {item.error}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {previous?.mode === 'trial' && (
            <div className="suite-previews">
              {project.plan.stickers
                .filter((item) => previewIds.has(item.id))
                .map((item) => {
                  const state = project.stickers[item.id]
                  const format = previous.animated && state?.gif && !state.gifStale ? 'gif' : 'png'
                  const asset = state?.[format]
                  return asset && !state?.stale ? (
                    <button
                      key={item.id}
                      disabled={busy}
                      onClick={() => onStep(format === 'png' ? 'stickers' : 'gif', item.id)}
                    >
                      <img src={stickerArtworkUrl(asset)} width={84} height={84} alt="" />
                      {item.label}
                    </button>
                  ) : null
                })}
            </div>
          )}
          {report?.items.some((item) => item.phase === 'review') && (
            <SuiteReport
              key={report.id}
              job={report}
              selections={selections}
              onSelect={setSelections}
              project={project}
              onChange={onChange}
              onOpen={onOpen}
              busy={busy || saving}
            />
          )}
        </section>
      )}
      <fieldset className="suite-fields" disabled={busy || saving}>
        {repairing ? (
          <div className="suite-row">
            <strong>已选 {selections.length} 项返工</strong>
            <button className="text-button" onClick={() => setSelections([])}>
              清空选择
            </button>
          </div>
        ) : (
          <>
            <div className="suite-modes" role="group" aria-label="创作方式">
              {modes.map(([id, label, Icon]) => (
                <button key={id} onClick={() => setMode(id)} aria-pressed={mode === id}>
                  <Icon size={16} aria-hidden="true" />
                  {label}
                </button>
              ))}
            </div>
            {mode === 'trial' && trialSamples && job?.status !== 'completed' && (
              <div className="suite-row">
                <label>
                  <input
                    type="checkbox"
                    checked={retryTrial}
                    onChange={(e) => setRetryTrial(e.target.checked)}
                  />
                  只补齐上次试做的样张
                </label>
              </div>
            )}
            {!review && fresh && (
              <label className="field">
                创作主题（可选）
                <textarea
                  rows={2}
                  maxLength={1000}
                  value={brief}
                  placeholder="例如：西瓜喵打工人篇，围绕开会、赶稿和下班设计动作"
                  onChange={(event) => setBrief(event.target.value)}
                />
                <small>
                  {brief.trim()
                    ? '按主题自动起草并采用清单，已有参考图将发送给规划模型。'
                    : '使用已保存的清单。'}
                </small>
              </label>
            )}
            {!review && !text && !(needsLock && mode === 'trial') && (
              <div className="suite-row">
                <label>
                  <input
                    type="checkbox"
                    checked={animated}
                    onChange={(event) => setAnimated(event.target.checked)}
                  />
                  制作 GIF 动图
                </label>
                {animated && (
                  <label>
                    分镜帧数
                    <select
                      value={frames}
                      onChange={(event) => setFrames(Number(event.target.value))}
                    >
                      {[4, 8, 12, 16].map((n) => (
                        <option key={n} value={n}>
                          {n} 帧
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {animated && (
                  <label>
                    循环时长
                    <select
                      value={duration}
                      onChange={(event) => setDuration(Number(event.target.value))}
                    >
                      <option value={0}>按动作</option>
                      {[800, 1000, 1200, 1400, 1600, 1800, 2000].map((ms) => (
                        <option key={ms} value={ms}>
                          {ms / 1000} 秒
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {animated && (
                  <label>
                    并发上限
                    <select
                      value={parallel}
                      onChange={(event) => setParallel(Number(event.target.value))}
                    >
                      {[1, 2, 3, 4].map((n) => (
                        <option key={n} value={n}>
                          {n} 张
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            )}
            <div className="suite-row">
              <label>
                <input
                  type="checkbox"
                  checked={vision}
                  onChange={(event) => setVision(event.target.checked)}
                />
                视觉模型质检
              </label>
              {!review && !text && (
                <label>
                  失败重试配额
                  <select
                    value={retries}
                    onChange={(event) => setRetries(Number(event.target.value))}
                  >
                    {[0, 1, 2, 3].map((n) => (
                      <option key={n} value={n}>
                        {n ? n + ' 次' : '关闭'}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {canRepair && (
              <div className="suite-row suite-budget">
                <label>
                  自动返工
                  <select
                    value={repairBudget}
                    onChange={(event) => setRepairBudget(Number(event.target.value))}
                  >
                    {[0, 1, 2, 3, 4, 6, 8].map((n) => (
                      <option value={n} key={n}>
                        {n ? '最多 ' + n + ' 次' : '关闭'}
                      </option>
                    ))}
                  </select>
                </label>
                <small>
                  {repairBudget
                    ? '只为高置信度问题生成候选，每张一次，采用后才更换原稿。'
                    : '可在质检报告中手动勾选返工项目。'}
                </small>
              </div>
            )}
            {!review &&
              animated &&
              !text &&
              !(mode === 'trial' && needsLock) &&
              (!duration || parallel > 1) && (
                <p className="field-note">
                  {!duration && '按动作逐张安排节奏，奔跑约 0.8 秒，睡觉约 1.8 秒。'}
                  {parallel > 1 && '遇到限流或超时会暂时降至单张处理，恢复后逐步加速。'}
                </p>
              )}
            {vision && (
              <p className="field-note">
                将定妆图、成品缩略图和 GIF 分帧图发送给视觉模型，检查动作并对照定妆评估角色一致性。
              </p>
            )}
            {needsLock && (
              <p className="field-note">
                {project.portraits.length
                  ? '当前角色尚未锁定。'
                  : mode === 'trial'
                    ? '本次先生成定妆候选，采用后再试做表情。'
                    : '本次将自动采用新生成的定妆图。'}
              </p>
            )}
          </>
        )}
        <div className="suite-row suite-limit">
          <label>
            调用上限
            <input
              type="number"
              min={0}
              max={200}
              placeholder="自动"
              value={limit}
              onChange={(event) => setLimit(event.target.value)}
            />
          </label>
          <small>包含本次任务的全部模型调用，超出时不会开始。</small>
        </div>
        {notice && (
          <p role="alert" className="suite-notice">
            {notice}
          </p>
        )}
        {!estimate && !error && (
          <div className="suite-pending" role="status">
            正在核对素材和模型调用…
          </div>
        )}
        {estimate && (
          <section className="suite-estimate" aria-label="任务估算">
            {estimate.targets.length > 0 && (
              <details>
                <summary>
                  本次 {estimate.targets.length} 项 ·{' '}
                  {repairing
                    ? '生成候选，保留原稿'
                    : review
                      ? '按当前素材检查'
                      : mode === 'trial'
                        ? '试做样张'
                        : '保留已有成品'}
                  {estimate.calls.image > 0 &&
                    !review &&
                    !repairing &&
                    ' · ' + (estimate.grid ? '宫格优先' : '逐张生成')}
                </summary>
                <ol>
                  {estimate.targets.map((t) => (
                    <li key={t.phase + t.id}>{t.label}</li>
                  ))}
                </ol>
              </details>
            )}
            {Object.entries(estimate.models).map(([id, m]) => (
              <div key={id}>
                <b>{roles[id]}</b>
                <span>
                  {m.model} · {m.origin} · {m.protocol}
                </span>
                <strong>{estimate.calls[id]} 次</strong>
              </div>
            ))}
            {estimate.calls.image > 0 && (
              <p>
                {estimate.references
                  ? '生图时使用可用的角色参考图和底图。'
                  : '当前生图模型只接收文字，角色外观可能改变。'}
                {estimate.retries > 0 &&
                  '含最多 ' + estimate.retries + ' 次重试，每个失败项最多重试一次。'}
                {estimate.repairBudget > 0 &&
                  '含最多 ' + estimate.repairBudget + ' 次自动返工，未使用的额度不发请求。'}
                {repairing && '每项仅调用一次。候选会和原稿并排展示。'}
              </p>
            )}
            <div aria-live="polite">
              <strong>最多 {estimate.maximum} 次调用</strong>
              {estimate.maximum > 0 && <span>{describeCost(estimate.cost)}</span>}
            </div>
          </section>
        )}
        {estimate?.errors.map((problem) => (
          <p key={problem} role="alert">
            {problem}
          </p>
        ))}
        {error && <p role="alert">{error}</p>}
      </fieldset>
      <footer className="modal-footer suite-footer">
        <button className="text-button" disabled={saving} onClick={onSettings}>
          模型连接
        </button>
        {!review && !repairing && (
          <button
            className="text-button"
            disabled={saving}
            onClick={() =>
              onStep(
                project.planDraft ? 'idea' : needsLock ? 'portrait' : animated ? 'gif' : 'stickers',
              )
            }
          >
            分步编辑
          </button>
        )}
        <button
          className="button primary"
          onClick={() => void submit()}
          disabled={!estimate || busy || saving || Boolean(estimate.errors.length)}
        >
          {saving
            ? '提交中…'
            : !estimate
              ? error
                ? '暂不可用'
                : '正在估算…'
              : repairing
                ? '确认生成候选'
                : review
                  ? estimate.repairBudget
                    ? '开始质检与返工'
                    : '开始质检'
                  : mode === 'trial'
                    ? '确认试做'
                    : '确认补齐'}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </footer>
    </Modal>
  )
}
