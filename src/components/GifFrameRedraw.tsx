import { useEffect, useRef, useState } from 'react'
import { WandSparkles } from 'lucide-react'
import { describeCost, type CostEstimate } from '../../shared/model-cost.mjs'
import { api, ApiError } from '../api'
import type { GifEdit, Project } from '../types'

type Estimate = {
  estimateId: string
  model: string
  calls: number
  cost: CostEstimate
  connection: string
  frames: number[]
  portrait: boolean
}

export type FrameReplacement = NonNullable<GifEdit['replacement']> & {
  redraw?: { model: string; note: string; signature: string }
}

export type RedrawTarget = {
  url: string
  assetId: string
  onProjectChange: (project: Project) => void
}

export default function GifFrameRedraw({
  target,
  frame,
  onPreview,
  onBusy,
}: {
  target: RedrawTarget
  frame: number
  onPreview: (replacement: FrameReplacement) => void
  onBusy: (active: boolean) => void
}) {
  const [note, setNote] = useState('')
  const [estimate, setEstimate] = useState<Estimate>()
  const [status, setStatus] = useState<'estimating' | 'drawing'>()
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])

  async function request() {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setStatus(estimate ? 'drawing' : 'estimating')
    onBusy(true)
    setError('')
    const options = {
      method: 'POST',
      body: JSON.stringify({
        assetId: target.assetId,
        frame,
        note,
        estimateId: estimate?.estimateId,
      }),
      signal: controller.signal,
    }
    try {
      if (!estimate) {
        setEstimate(await api<Estimate>(target.url + '/estimate', options))
        return
      }
      const result = await api<{ replacement: FrameReplacement; project: Project }>(
        target.url,
        options,
      )
      target.onProjectChange(result.project)
      onPreview(result.replacement)
      setEstimate(undefined)
    } catch (failure) {
      const data = failure instanceof ApiError ? failure.data : undefined
      if (data?.project) target.onProjectChange(data.project as Project)
      setEstimate(data?.estimate as Estimate | undefined)
      if (!controller.signal.aborted) setError((failure as Error).message)
    } finally {
      active.current = null
      setStatus(undefined)
      onBusy(false)
    }
  }

  return (
    <div className="gif-redraw">
      <label className="field">
        第 {frame} 帧的修正要求
        <textarea
          rows={2}
          maxLength={2000}
          value={note}
          disabled={Boolean(status)}
          placeholder="把右手画低一点，让动作接上下一帧"
          onChange={(event) => {
            setNote(event.currentTarget.value)
            setEstimate(undefined)
            setError('')
          }}
        />
      </label>
      {estimate && (
        <div className="gif-redraw-quote" role="status">
          <strong>
            {estimate.model} · 生图 {estimate.calls} 次
          </strong>
          <span>{describeCost(estimate.cost)}</span>
          <span>{estimate.connection}</span>
          <span>
            参考第 {estimate.frames.join('、')} 帧、表情底图{estimate.portrait && '和定妆图'}
          </span>
        </div>
      )}
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      <div className="button-row">
        <button
          type="button"
          className="button small primary"
          disabled={!note.trim() || Boolean(status)}
          onClick={() => void request()}
        >
          <WandSparkles size={15} aria-hidden="true" />
          {status === 'drawing'
            ? '正在重绘…'
            : status === 'estimating'
              ? '正在估算…'
              : estimate
                ? `确认重绘第 ${frame} 帧`
                : '查看调用估算'}
        </button>
        {(estimate || status) && (
          <button
            type="button"
            className="text-button"
            onClick={() => {
              active.current?.abort()
              setEstimate(undefined)
              setError('')
            }}
          >
            取消
          </button>
        )}
      </div>
    </div>
  )
}
