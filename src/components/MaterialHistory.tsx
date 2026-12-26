import { useEffect, useState } from 'react'
import { materialSource } from '../../shared/material-readiness.mjs'
import { api, ApiError } from '../api'
import { formatTime } from '../constants'
import type { MaterialSpec, Project } from '../types'
import Modal from './Modal'
import './MaterialHistory.css'

const sourceLabel = { wechat: '微信物料', general: '普通物料', unknown: '用途待核对' }

type Props = {
  project: Project
  spec: MaterialSpec
  busy: boolean
  onChange: (project: Project) => void
  onRestore: (id: string, versionId: string) => Promise<void>
  onClose: () => void
}

export default function MaterialHistory({
  project,
  spec,
  busy,
  onChange,
  onRestore,
  onClose,
}: Props) {
  const [check, setCheck] = useState<{ revision: number; issues: Record<string, string> }>()
  const [error, setError] = useState('')
  const versions = project.materialVersions?.[spec.id] ?? []
  const { id, revision } = project
  const ready = check?.revision === revision

  useEffect(() => {
    const controller = new AbortController()
    void api<{ issues: Record<string, string> }>(
      `/projects/${id}/materials/${spec.id}/versions?revision=${revision}`,
      { signal: controller.signal },
    )
      .then(({ issues }) => setCheck({ revision, issues }))
      .catch((failure) => {
        if (controller.signal.aborted) return
        if (failure instanceof ApiError && failure.data.project)
          onChange(failure.data.project as Project)
        setError((failure as Error).message)
      })
    return () => controller.abort()
  }, [id, revision, spec.id, onChange])

  async function restore(versionId: string) {
    setError('')
    try {
      await onRestore(spec.id, versionId)
      onClose()
    } catch (failure) {
      if (failure instanceof ApiError && failure.data.project)
        onChange(failure.data.project as Project)
      setError((failure as Error).message)
    }
  }

  return (
    <Modal title={spec.name + '历史版本'} onClose={onClose}>
      <p className="modal-description">恢复后仍可切回原图，恢复操作不调用模型。</p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {!ready && !error && <p role="status">正在核对物料…</p>}
      <ol className="material-history">
        {versions
          .slice()
          .reverse()
          .map((version) => {
            const current = version.id === project.materials[spec.id]?.id
            const issue = ready && check.issues[version.id]
            return (
              <li key={version.id} aria-current={current || undefined}>
                <img
                  src={version.url}
                  alt={spec.name + ' ' + formatTime(version.createdAt)}
                  loading="lazy"
                />
                <div>
                  <strong>{sourceLabel[materialSource(version)]}</strong>
                  <span>
                    {formatTime(version.createdAt)} · {version.model}
                  </span>
                  {current ? (
                    <strong className="material-history-current">当前版本</strong>
                  ) : issue ? (
                    <span>{issue}</span>
                  ) : (
                    <button
                      className="button small secondary"
                      disabled={busy || !ready}
                      onClick={() => void restore(version.id)}
                    >
                      恢复这版
                    </button>
                  )}
                </div>
              </li>
            )
          })}
      </ol>
    </Modal>
  )
}
