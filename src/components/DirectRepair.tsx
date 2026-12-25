import { useEffect, useState } from 'react'
import { Columns2 } from 'lucide-react'
import { describeCost, type CostEstimate } from '../../shared/model-cost.mjs'
import { repairLabel, repairMethod } from '../../shared/repair-targets.mjs'
import { api, ApiError, post } from '../api'
import { flushPlanDraft } from '../plan-draft-queue'
import type { Asset, Project } from '../types'
import './DirectRepair.css'

type Estimate = {
  estimateId: string
  errors: string[]
  targets: { label: string }[]
  models: { image: { model: string; origin: string; protocol: string } }
  maximum: number
  cost: CostEstimate
}

export default function DirectRepair({
  project,
  stickerId,
  asset,
  format,
  initialFrame,
  message,
  disabled,
  pending,
  onBusy,
  onError,
  onProjectChange,
  onClose,
}: {
  project: Project
  stickerId: string
  asset: Asset
  format: 'png' | 'gif'
  initialFrame?: number
  message: string
  disabled: boolean
  pending: boolean
  onBusy: (busy: boolean) => void
  onError: (message: string) => void
  onProjectChange: (project: Project) => void
  onClose: () => void
}) {
  const target = { id: stickerId, format, assetId: asset.id }
  const whole = repairMethod(project, target)
  const canSelectFrame =
    format === 'gif' && repairMethod(project, { ...target, frame: 1 }) === 'frame'
  const count = canSelectFrame ? (asset.frames ?? asset.inspection?.frames ?? 0) : 0
  const [selectedFrame, setSelectedFrame] = useState(initialFrame)
  const defaultFrame = whole ? undefined : 1
  const frame = selectedFrame && selectedFrame <= count ? selectedFrame : defaultFrame
  const [quote, setQuote] = useState<{ estimate: Estimate; revision: number }>()
  useEffect(() => setQuote(undefined), [message, frame])
  if (!whole && !canSelectFrame) return null

  const estimate = quote?.revision === project.revision ? quote.estimate : undefined
  const tooLong = message.length > 500
  const blocked = disabled || pending || !message || tooLong
  const action = estimate ? '确认生成对比稿' : '生成对比稿'
  async function request() {
    if (blocked) return
    onBusy(true)
    onError('')
    const endpoint = '/projects/' + project.id + '/suite'
    const body = { mode: 'repair', custom: { ...target, frame, message }, limit: 1 }
    try {
      if (!estimate) {
        await flushPlanDraft(project.id)
        const next = await api<Estimate>(endpoint + '/estimate', {
          method: 'POST',
          headers: { 'If-Match': '"' + project.revision + '"' },
          body: JSON.stringify(body),
        })
        if (next.errors.length) throw new Error(next.errors.join(' '))
        setQuote({ estimate: next, revision: project.revision })
        return
      }
      const result = await post<{ project: Project }>(endpoint, {
        ...body,
        estimateId: estimate.estimateId,
      })
      onProjectChange(result.project)
      onClose()
    } catch (error) {
      setQuote(undefined)
      if (error instanceof ApiError && error.data.project)
        onProjectChange(error.data.project as Project)
      onError((error as Error).message)
    } finally {
      onBusy(false)
    }
  }

  return (
    <section className="direct-repair" aria-label="生成对比稿">
      {estimate && (
        <div className="direct-repair-quote" role="status">
          <strong>{estimate.targets[0].label} · 保留原稿</strong>
          <p>{message}</p>
          <span>
            {estimate.models.image.model} · {estimate.models.image.origin} ·{' '}
            {estimate.models.image.protocol}
          </span>
          <strong>
            生图 {estimate.maximum} 次 · {describeCost(estimate.cost)}
          </strong>
        </div>
      )}
      <div className="button-row">
        {canSelectFrame && (
          <label className="field">
            <span className="sr-only">对比稿修改范围</span>
            <select
              value={frame ?? ''}
              disabled={pending}
              onChange={(event) => setSelectedFrame(Number(event.target.value) || undefined)}
            >
              {whole && <option value="">{repairLabel(whole)}</option>}
              {Array.from({ length: count }, (_, index) => (
                <option key={index} value={index + 1}>
                  {repairLabel('frame', index + 1)}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className={estimate ? 'button small primary' : 'button small secondary'}
          disabled={blocked}
          onClick={() => void request()}
        >
          <Columns2 size={15} aria-hidden="true" />
          {pending ? (estimate ? '提交中…' : '正在估算…') : action}
        </button>
        {estimate && (
          <button
            type="button"
            className="text-button"
            disabled={pending}
            onClick={() => setQuote(undefined)}
          >
            取消
          </button>
        )}
        {!estimate && !tooLong && <span>先看估算，采用后才替换原稿。</span>}
      </div>
      {tooLong && (
        <p className="error-text" role="alert">
          对比稿的修改说明最多 500 字，当前 {message.length} 字。
        </p>
      )}
      {quote && !estimate && (
        <p className="error-text" role="alert">
          作品已更新，请重新估算。
        </p>
      )}
    </section>
  )
}
