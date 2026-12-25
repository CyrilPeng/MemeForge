import { useState } from 'react'
import { ImageOff, LoaderCircle, Undo2, Wrench } from 'lucide-react'
import { put } from '../api'
import { repairLabel, repairMethod } from '../../shared/repair-targets.mjs'
import IdentityScores from './IdentityScores'
import { formatTime } from '../constants'
import type { Finding, Job, Project } from '../types'
import './SuiteReport.css'

export const materialNames: Record<string, string> = {
  banner: '详情页横幅',
  cover: '表情包封面',
  icon: '聊天页图标',
  'thanks-guide': '赞赏引导图',
  thanks: '赞赏致谢图',
}

function findingAsset(project: Project, { id, format, assetId, frame }: Finding) {
  const sticker = project.stickers[id]
  const material = format === 'material'
  const current = material ? project.materials[id] : sticker?.[format]
  const versions = material ? project.materialVersions?.[id] : sticker?.versions
  const replaced = current?.id !== assetId
  const removed = !material && !project.plan.stickers.some((item) => item.id === id)
  const original = replaced ? versions?.find((asset) => asset.id === assetId) : current
  const stale =
    current?.stale || (!material && (sticker?.stale || (format === 'gif' && sticker?.gifStale)))
  const label = material
    ? materialNames[id] || id
    : [id, project.plan.stickers.find((item) => item.id === id)?.label, format.toUpperCase()].join(
        ' ',
      )
  const preview =
    original && format === 'gif'
      ? original.url.split('?')[0] + '/frames?frame=' + (frame ?? 1)
      : original?.url
  return {
    label,
    preview,
    outdated: removed ? '已从清单移除' : replaced ? '已替换' : stale ? '已过期' : '',
  }
}

export default function SuiteReport({
  job,
  project,
  onChange,
  onOpen,
  busy,
  selections,
  onSelect,
}: {
  job: Job
  project: Project
  onChange: (project: Project) => void
  onOpen: (finding: Finding) => void
  busy: boolean
  selections: number[]
  onSelect: (indexes: number[]) => void
}) {
  const [saving, setSaving] = useState<number>()
  const [error, setError] = useState<{ index: number; message: string }>()
  if (job.kind !== 'suite') return null
  const reviews = job.items.filter((item) => item.phase === 'review')
  const findings = (job.findings ?? []).map((finding) => ({
    finding,
    method: repairMethod(project, finding),
    ...findingAsset(project, finding),
  }))
  if (!reviews.length && !findings.length) return null
  const running = job.status === 'running' || job.status === 'queued'
  const locked = busy || running || saving !== undefined
  const reviewed = reviews.filter((item) => item.status === 'completed').length
  const historical = project.jobs.some(
    (entry) =>
      entry.kind === 'suite' &&
      entry.createdAt > job.createdAt &&
      entry.items.some((item) => item.phase === 'review' && item.status === 'completed'),
  )
  const complete =
    job.status === 'completed' &&
    !job.error &&
    !job.interrupted &&
    reviews.length > 0 &&
    reviewed === reviews.length &&
    Array.isArray(job.findings)
  const outdated = findings.filter((entry) => entry.outdated).length
  const ignored = findings.filter((entry) => !entry.outdated && entry.finding.ignored).length
  const pending = findings.length - ignored - outdated
  const selectable = findings.filter((entry) => entry.method).length

  async function toggleIgnored(finding: Finding, index: number) {
    setError(undefined)
    setSaving(index)
    try {
      const updated = await put<Project>(
        '/projects/' + project.id + '/jobs/' + job.id + '/findings/' + index,
        {
          assetId: finding.assetId,
          ignored: !finding.ignored,
        },
      )
      if (!finding.ignored) onSelect(selections.filter((i) => i !== index))
      onChange(updated)
    } catch (failure) {
      setError({ index, message: (failure as Error).message })
    } finally {
      setSaving(undefined)
    }
  }

  return (
    <section className="suite-report" aria-label="质检报告">
      <header>
        <h3>{historical ? '历史质检报告' : '质检报告'}</h3>
        <small>
          {formatTime(job.finishedAt || job.createdAt)} · 已检查 {reviewed}/{reviews.length} 组
        </small>
      </header>
      <div role="status" aria-atomic="true">
        {job.parameters.vision && findings.some(({ finding }) => finding.source === 'vision') && (
          <p>视觉模型的建议请对照原图和相邻帧核实。</p>
        )}
        {running && <p>质检结果将在任务结束后汇总。</p>}
        {!running && !complete && <p className="error-text">任务未全部完成，质检结果可能不全。</p>}
        {complete && !findings.length && (
          <p>{historical ? '当时未记录问题，已有更新的质检记录。' : '本次检查未记录问题。'}</p>
        )}
        {findings.length > 0 && (
          <p>
            待处理 {pending} 项 · 已忽略 {ignored} 项 · 已替换或过期 {outdated} 项
          </p>
        )}
      </div>
      <IdentityScores job={job} project={project} onOpen={onOpen} busy={locked} />
      {selectable > 0 && !running && (
        <p className="suite-repair-help">
          勾选建议可批量生成候选，每张最多选一项。先看估算，采用后才会更换原稿。
        </p>
      )}
      {reviews
        .filter((item) => item.error)
        .map((item) => (
          <p key={item.id} className="error-text">
            {item.label} · {item.error}
          </p>
        ))}
      {findings.length > 0 && (
        <ul>
          {findings.map(({ finding, label, preview, outdated, method }, index) => (
            <li key={job.id + '-' + index}>
              {preview ? (
                <img
                  className="checkerboard"
                  src={preview}
                  alt=""
                  width={64}
                  height={64}
                  loading="lazy"
                />
              ) : (
                <span className="suite-preview-missing" role="img" aria-label="原图已移除">
                  <ImageOff aria-hidden="true" size={20} />
                </span>
              )}
              <div>
                <strong>
                  {label}
                  {finding.frame && ' · 第 ' + finding.frame + ' 帧'}
                </strong>
                <small>
                  {finding.corroborated
                    ? '本地与视觉质检'
                    : finding.source === 'vision'
                      ? '视觉质检'
                      : '本地检查'}
                  {finding.confidence === 'high'
                    ? ' · 高置信度'
                    : finding.confidence === 'medium'
                      ? ' · 需复核'
                      : ''}
                  {outdated && ' · ' + outdated}
                  {finding.ignored && ' · 已忽略'}
                </small>
                <p>{finding.message}</p>
                {method && (
                  <label className="suite-select-repair">
                    <input
                      type="checkbox"
                      disabled={locked || (!selections.includes(index) && selections.length >= 24)}
                      checked={selections.includes(index)}
                      onChange={(e) => {
                        const rest = selections.filter(
                          (i) => findings[i]?.finding.id !== finding.id,
                        )
                        onSelect(e.target.checked ? [...rest, index] : rest)
                      }}
                    />
                    返工{repairLabel(method, finding.frame)}
                  </label>
                )}
                {!outdated && (
                  <div className="button-row">
                    <button
                      type="button"
                      className="button small secondary"
                      disabled={locked}
                      onClick={() => onOpen(finding)}
                    >
                      <Wrench aria-hidden="true" size={14} />
                      查看修复
                    </button>
                    <button
                      type="button"
                      className="button small"
                      disabled={locked}
                      onClick={() => void toggleIgnored(finding, index)}
                    >
                      {saving === index ? (
                        <LoaderCircle className="spin" aria-hidden="true" size={14} />
                      ) : (
                        finding.ignored && <Undo2 aria-hidden="true" size={14} />
                      )}
                      {finding.ignored ? '撤回忽略' : '忽略'}
                    </button>
                  </div>
                )}
                {error?.index === index && (
                  <p role="alert" className="error-text">
                    {error.message}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
