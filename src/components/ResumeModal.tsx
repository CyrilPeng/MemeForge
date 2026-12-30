import { useState } from 'react'
import { LoaderCircle, RotateCcw } from 'lucide-react'
import { ApiError, post } from '../api'
import { useJobEstimate } from '../useJobEstimate'
import { jobName } from '../constants'
import type { Estimate, Job, Project } from '../types'
import { describeEstimate, EstimateChange, replacementEstimate } from './GenerationModal'
import Modal from './Modal'

export default function ResumeModal({
  project,
  onProjectChange,
  job,
  onStarted,
  onClose,
}: {
  project: Project
  onProjectChange: (project: Project) => void
  job: Job
  onStarted: (result: { job: Job; project: Project }) => void
  onClose: () => void
}) {
  const route = `/projects/${project.id}/jobs/${job.id}/resume`
  const { estimate, estimating, error, quoteError, retry, setError, notice, acceptQuote } =
    useJobEstimate(project, onProjectChange, route)
  const [previous, setPrevious] = useState<Estimate>()
  const [busy, setBusy] = useState(false)

  async function confirm() {
    if (!estimate?.estimateId || busy || estimating) return
    setBusy(true)
    setError('')
    try {
      onStarted(
        await post<{ job: Job; project: Project }>(route, { estimateId: estimate.estimateId }),
      )
    } catch (failure) {
      const latest = replacementEstimate(failure)
      if (latest) {
        setPrevious(estimate)
        const current =
          failure instanceof ApiError && failure.data.project
            ? (failure.data.project as Project)
            : project
        acceptQuote(latest, current)
        onProjectChange(current)
      } else setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="续跑未完成项"
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <p>{jobName(job)}只补尚未完成的素材，已完成的不会重绘。</p>
      <div className="estimate-box">
        <strong>原任务整单估算</strong>
        <p>
          {job.total} 项 ·{' '}
          {job.estimatedCalls == null ? '未记录调用估算' : `${job.estimatedCalls} 次模型调用`}
          {job.model && ` · ${job.model}`}
          {job.estimatedMode && ` · ${job.estimatedMode}`}
        </p>
      </div>
      {notice && (
        <p role="status" className="field-note">
          {notice}
        </p>
      )}
      {estimate && !estimating ? (
        <>
          <div className="estimate-box">
            <strong>本次续跑估算</strong>
            <p>{describeEstimate(estimate)}</p>
            <p>
              {estimate.calls || estimate.planningCalls
                ? '按当前配置的单价估算，实际费用以服务商账单为准。'
                : '本次在本机处理。'}
            </p>
          </div>
          <div className="generation-targets" aria-label="本次续跑目标">
            {estimate.targets.map((target) => (
              <span key={target.id}>
                {target.id} {target.label}
              </span>
            ))}
          </div>
          {previous && <EstimateChange before={previous} after={estimate} />}
          {estimate.needsImageConnection && (
            <p className="field-note">请先在模型连接中配置本次生成所需的生图服务。</p>
          )}
          {estimate.referenceNotice && (
            <p className="field-note" role="status">
              {estimate.referenceNotice}
            </p>
          )}
        </>
      ) : (
        !error && <p role="status">正在计算未完成项…</p>
      )}
      {error && (
        <p className="error-box" role="alert">
          {error}
          {quoteError && (
            <>
              {' '}
              <button className="text-button" onClick={retry}>
                重试
              </button>
            </>
          )}
        </p>
      )}
      <footer className="modal-footer">
        <button className="button secondary" disabled={busy} onClick={onClose}>
          暂不续跑
        </button>
        <button
          className="button primary"
          disabled={
            busy ||
            estimating ||
            !estimate?.estimateId ||
            !estimate.outputs ||
            estimate.needsImageConnection ||
            estimate.referenceUnavailable
          }
          onClick={() => void confirm()}
        >
          {busy ? (
            <LoaderCircle className="spin" aria-hidden="true" size={17} />
          ) : (
            <RotateCcw aria-hidden="true" size={17} />
          )}
          {previous ? '按新估算确认续跑' : '确认续跑'}
        </button>
      </footer>
    </Modal>
  )
}
