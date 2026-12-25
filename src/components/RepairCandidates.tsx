import { useState } from 'react'
import { Check, ChevronLeft, ChevronRight, Crop as CropIcon } from 'lucide-react'
import { candidateCurrent, repairLabel } from '../../shared/repair-targets.mjs'
import { api, ApiError, post, put, stickerArtworkUrl } from '../api'
import type { Asset, Crop, Project, RepairCandidate } from '../types'
import FrameRegions, { type RegionPreview } from './FrameRegions'
import { materialNames } from './SuiteReport'
import './RepairCandidates.css'

type Props = { project: Project; onChange: (project: Project) => void; busy: boolean }

function Comparison({ candidate, original }: { candidate: RepairCandidate; original?: Asset }) {
  const { format, asset, frame, warnings } = candidate
  const [number, setNumber] = useState(frame ?? 0)
  const count = asset.frames ?? 0
  const picture = (item: Asset) => {
    const source = stickerArtworkUrl(item)
    return number ? source.split('?')[0] + '/frames?frame=' + number : source
  }
  return (
    <>
      <div className="candidate-images">
        {(
          [
            ['原稿', original],
            ['返工候选', asset],
          ] as const
        ).map(([label, item]) => (
          <figure key={label}>
            {item ? (
              <img className="checkerboard" alt={label} src={picture(item)} />
            ) : (
              <span>原稿已移除</span>
            )}
            <figcaption>{label}</figcaption>
          </figure>
        ))}
      </div>
      {format === 'gif' && count > 1 && (
        <div className="candidate-controls">
          <button
            className="icon-button"
            aria-label="上一帧"
            onClick={() => setNumber(number <= 1 ? count : number - 1)}
          >
            <ChevronLeft size={17} />
          </button>
          <span aria-live="polite">
            {number ? '第 ' + number + ' / ' + count + ' 帧' : '播放中'}
          </span>
          <button
            className="icon-button"
            aria-label="下一帧"
            onClick={() => setNumber((number % count) + 1)}
          >
            <ChevronRight size={17} />
          </button>
          <button className="text-button" onClick={() => setNumber(number ? 0 : (frame ?? 1))}>
            {number ? '播放对比' : frame ? '看第 ' + frame + ' 帧' : '逐帧对比'}
          </button>
        </div>
      )}
      {warnings?.map((warning, index) => (
        <p className="candidate-warning" key={index}>
          本地复检：{warning.message}
        </p>
      ))}
      {warnings?.length === 0 && <small>本地复检未发现明显的动作断点，请播放确认。</small>}
    </>
  )
}

export default function RepairCandidates({ project, onChange, busy }: Props) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [position, setPosition] = useState(0)
  const [editing, setEditing] = useState<string>()
  const [notice, setNotice] = useState('')
  const candidates = project.repairCandidates ?? []
  const index = Math.min(position, candidates.length - 1)
  const candidate = candidates[index]
  if (!candidate)
    return error ? (
      <p role="alert" className="candidate-warning">
        {error}
      </p>
    ) : notice ? (
      <p className="candidate-notice" role="status">
        {notice}
      </p>
    ) : null
  const { id, format, originalId, asset, method, frame, message } = candidate
  const title =
    format === 'material'
      ? materialNames[id]
      : [id, project.plan.stickers.find((item) => item.id === id)?.label].join(' ')
  const state = project.stickers[id]
  const current = candidateCurrent(project, candidate)
  const original =
    format === 'material'
      ? [project.materials[id], ...(project.materialVersions?.[id] ?? [])]
      : [state?.[format], ...(state?.versions ?? [])]
  const locked = busy || saving
  const canAccept = current && !project.planDraft
  const canSelect = canAccept && method === 'frame' && Boolean(frame)
  const partial = canSelect && editing === asset.id
  function move(index: number) {
    setPosition(index)
    setEditing(undefined)
    setError('')
    setNotice('')
  }
  async function decide(action: 'accept' | 'discard' | 'preview', region?: Crop[]) {
    if (locked) return
    setSaving(true)
    setError('')
    setNotice('')
    const root = '/projects/' + project.id
    try {
      const endpoint = root + '/repair-candidates/' + asset.id
      const body = { originalId, revision: project.revision, region }
      if (action === 'preview') return await post<RegionPreview>(endpoint + '/preview', body)
      const result = await put<Project>(endpoint, { action, ...body })
      setEditing(undefined)
      onChange(result)
      setNotice(
        title +
          '：' +
          (region
            ? '已采用选区内的修改，可从版本记录恢复原稿。'
            : action === 'accept'
              ? '已采用候选，可从版本记录恢复原稿。'
              : !current
                ? '已移除过期候选。'
                : candidate.custom
                  ? '已保留原稿。'
                  : '已保留原稿并忽略这条建议。'),
      )
    } catch (e) {
      if (e instanceof ApiError && e.status === 409)
        await api<Project>(root)
          .then(onChange)
          .catch(() => {})
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="repair-candidates" aria-label="返工候选">
      <header>
        <h3>
          返工候选 · {index + 1}/{candidates.length}
        </h3>
        {candidates.length > 1 && (
          <div className="button-row">
            <button
              className="icon-button"
              aria-label="上一个候选"
              disabled={locked || index === 0}
              onClick={() => move(index - 1)}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              className="icon-button"
              aria-label="下一个候选"
              disabled={locked || index + 1 === candidates.length}
              onClick={() => move(index + 1)}
            >
              <ChevronRight size={18} />
            </button>
          </div>
        )}
      </header>
      {notice && <p role="status">{notice}</p>}
      <strong>
        {title} · {repairLabel(method, frame)}
      </strong>
      <p>{message}</p>
      {partial ? (
        <FrameRegions
          key={asset.id}
          revision={project.revision}
          source={stickerArtworkUrl(asset).split('?')[0] + '/frames?frame=' + frame}
          disabled={locked}
          onPreview={(regions) => decide('preview', regions)}
          onAccept={(regions) => void decide('accept', regions)}
          onCancel={() => move(index)}
        />
      ) : (
        <Comparison
          key={asset.id}
          candidate={candidate}
          original={original.find((item) => item?.id === originalId)}
        />
      )}
      {!current ? (
        <p className="candidate-warning">原稿、分镜或定妆已变更，这份候选不能直接采用。</p>
      ) : project.planDraft ? (
        <p className="candidate-warning">采用前请先保存或放弃清单草稿。</p>
      ) : (
        format === 'png' &&
        state.gif &&
        !state.gifStale && (
          <p className="candidate-warning">
            采用新底图后，需要为它重新制作动图。原动图仍保留在历史版本中。
          </p>
        )
      )}
      {error && <p role="alert">{error}</p>}
      {!partial && (
        <div className="button-row">
          <button
            className="button secondary"
            disabled={locked}
            onClick={() => void decide('discard')}
          >
            {!current ? '移除过期候选' : candidate.custom ? '保留原稿' : '保留原稿并忽略'}
          </button>
          {canSelect && (
            <button
              className="button secondary"
              disabled={locked}
              onClick={() => {
                setEditing(asset.id)
                setError('')
                setNotice('')
              }}
            >
              <CropIcon size={15} aria-hidden="true" />
              只采用局部
            </button>
          )}
          <button
            className="button primary"
            disabled={locked || !canAccept}
            onClick={() => void decide('accept')}
          >
            <Check size={15} />
            采用候选
          </button>
        </div>
      )}
    </section>
  )
}
