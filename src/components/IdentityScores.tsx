import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { Finding, IdentityScore, Job, Project } from '../types'
import './IdentityScores.css'

const pageSize = 6

function versionStatus(project: Project, { id, format, assetId, portraitId }: IdentityScore) {
  const sticker = project.stickers[id]
  const current = sticker?.[format]
  const changes = []
  if (!project.plan.stickers.some((item) => item.id === id)) changes.push('已从清单移除')
  else if (current?.id !== assetId) changes.push('旧版本')
  else if (current.stale || sticker.stale || (format === 'gif' && sticker.gifStale))
    changes.push('素材已过期')
  if (portraitId !== project.selectedPortraitId)
    changes.push(project.selectedPortraitId ? '定妆已变更' : '定妆已移除')
  return changes.join(' · ')
}

function ScoreReason({ reason }: { reason: string }) {
  const [expanded, setExpanded] = useState(false)
  const text = Array.from(reason)
  if (text.length <= 64) return <p>{reason}</p>
  return (
    <p>
      {expanded ? reason : text.slice(0, 64).join('') + '…'}
      <button
        type="button"
        className="text-button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? '收起' : '查看完整依据'}
      </button>
    </p>
  )
}

export default function IdentityScores({
  job,
  project,
  onOpen,
  busy,
}: {
  job: Job
  project: Project
  onOpen: (finding: Finding) => void
  busy: boolean
}) {
  const [visible, setVisible] = useState(0)
  if (!job.identities?.length) return null
  const scores = job.identities.map((entry) => ({
    ...entry,
    outdated: versionStatus(project, entry),
  }))
  const low = scores.filter((item) => !item.outdated && item.score < 70).length
  const locked = busy || job.status === 'running' || job.status === 'queued'
  const rows = visible ? scores.sort((a, b) => a.score - b.score).slice(0, visible) : []

  return (
    <details
      className="identity-scores"
      onToggle={(event) => setVisible(event.currentTarget.open ? pageSize : 0)}
    >
      <summary>
        <strong>角色一致性</strong>
        <span>已评分 {scores.length} 项</span>
        {low > 0 && <strong className="identity-low">{low} 项需复核</strong>}
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      {visible > 0 && (
        <div role="list" aria-label="角色一致性评分，按分数从低到高">
          {rows.map(({ id, format, assetId, score, reason, outdated }) => {
            const label = project.plan.stickers.find((item) => item.id === id)?.label
            const title = [id, label, format.toUpperCase()].filter(Boolean).join(' ')
            const review = !outdated && score < 70
            return (
              <div role="listitem" key={assetId} className="identity-row">
                <div className="identity-label">
                  <strong>{title}</strong>
                  <strong className={review ? 'identity-low' : 'identity-score'}>
                    {score} 分{review && ' · 需复核'}
                  </strong>
                  <small>{outdated || '当前版本'}</small>
                </div>
                <ScoreReason reason={reason} />
                {!outdated && label && (
                  <button
                    type="button"
                    className="button small secondary"
                    disabled={locked}
                    aria-label={'查看 ' + title}
                    onClick={() =>
                      onOpen({ id, format, assetId, source: 'vision', message: reason })
                    }
                  >
                    {format === 'gif' ? '查看动图' : '查看静态图'}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
      {visible > 0 && visible < scores.length && (
        <button
          type="button"
          className="button small secondary full"
          onClick={() => setVisible(visible + pageSize)}
        >
          显示更多评分（还剩 {scores.length - visible} 项）
        </button>
      )}
    </details>
  )
}
