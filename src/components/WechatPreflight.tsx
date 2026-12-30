import { useEffect, useState } from 'react'
import { AlertTriangle, ArrowRight, CheckCircle2, LoaderCircle } from 'lucide-react'
import { api } from '../api'
import type { ExportCheck, WechatProfile } from '../types'

export default function WechatPreflight({
  projectId,
  revision,
  profile,
  paused,
  onProfileChange,
  onResolve,
  onExport,
}: {
  projectId: string
  revision: number
  profile: WechatProfile
  paused: boolean
  onProfileChange: (profile: WechatProfile) => void
  onResolve: (path: string) => void
  onExport: () => void
}) {
  const [check, setCheck] = useState<{ key: string; result?: ExportCheck; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  const key = [projectId, revision, profile, attempt].join('/')
  const current = check?.key === key ? check : undefined
  useEffect(() => {
    if (paused) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void api<ExportCheck>('/projects/' + projectId + '/export-check?profile=' + profile, {
        signal: controller.signal,
      }).then(
        (result) => {
          if (!controller.signal.aborted) setCheck({ key, result })
        },
        (error: Error) => {
          if (!controller.signal.aborted) setCheck({ key, error: error.message })
        },
      )
    }, 350)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [projectId, key, profile, paused])
  const issues = current?.result?.issues.filter(({ blocking }) => blocking) ?? []

  return (
    <section className="wechat-preflight" aria-label="微信上架预检">
      <div className="studio-panel-heading">
        <h3>微信上架预检</h3>
        <div className="studio-panel-actions">
          <select
            aria-label="微信投稿格式"
            value={profile}
            onChange={(event) => onProfileChange(event.target.value as WechatProfile)}
          >
            <option value="wechat-static">静态 PNG</option>
            <option value="wechat-animated">动态 GIF</option>
          </select>
          <button className="button small secondary" onClick={onExport}>
            导出设置 <ArrowRight aria-hidden="true" size={14} />
          </button>
        </div>
      </div>
      <div
        className={`wechat-preflight-status ${
          current?.result ? (current.result.ready ? 'ready' : 'blocking') : ''
        }`}
        role="status"
      >
        {paused ? (
          '操作结束后更新检查。'
        ) : current?.result ? (
          <>
            {current.result.ready ? (
              <CheckCircle2 aria-hidden="true" size={15} />
            ) : (
              <AlertTriangle aria-hidden="true" size={15} />
            )}
            {current.result.completed}/{current.result.expected} 张主图 ·{' '}
            {current.result.ready ? '通过预检' : issues.length + ' 项需要处理'}
          </>
        ) : current?.error ? (
          current.error
        ) : (
          <>
            <LoaderCircle aria-hidden="true" className="spin" size={15} /> 正在检查素材…
          </>
        )}
      </div>
      {!paused && current?.error && (
        <button className="text-button" onClick={() => setAttempt(attempt + 1)}>
          重新检查
        </button>
      )}
      {!paused && issues.length > 0 && (
        <details className="export-issues">
          <summary>查看待处理项（{issues.length}）</summary>
          <ul>
            {issues.map(({ path, message }) => (
              <li key={path + message}>
                <p>{message}</p>
                {path && (
                  <button className="button small secondary" onClick={() => onResolve(path)}>
                    定位
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
