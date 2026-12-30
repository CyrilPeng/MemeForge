import { useEffect, useState } from 'react'
import { Cloud, LoaderCircle, RefreshCw, Settings2 } from 'lucide-react'
import { api, post, put } from '../api'
import { formatTime } from '../constants'
import type {
  SyncCatalog,
  SyncChoice,
  SyncConflict,
  SyncLocalProject,
  SyncProgress,
  SyncResult,
  SyncState,
  WebdavSettings,
} from '../types'
import Modal from './Modal'

const statusLabels = {
  new: '未同步',
  pending: '待同步',
  conflict: '有冲突',
  synced: '已同步',
}
const stateLabels = { active: '作品库', trashed: '回收站', deleted: '永久删除' }
type WebdavStatus = { settings: WebdavSettings | null; progress?: SyncProgress }

function ConnectionForm({
  settings,
  disabled,
  onPending,
  onSaved,
  onCancel,
}: {
  settings: WebdavSettings | null
  disabled: boolean
  onPending: (pending: boolean) => void
  onSaved: (saved: WebdavSettings | null) => void
  onCancel: () => void
}) {
  const [url, setUrl] = useState(settings?.url ?? '')
  const [username, setUsername] = useState(settings?.username ?? '')
  const [password, setPassword] = useState('')
  const [clearPassword, setClearPassword] = useState(false)
  const [folder, setFolder] = useState(settings?.folder ?? 'MemeForge')
  const [deviceName, setDeviceName] = useState(settings?.deviceName ?? '')
  const [operation, setOperation] = useState('')
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')

  async function submit(action: 'test' | 'save' | 'disconnect') {
    setOperation(action)
    onPending(true)
    setError('')
    setSuccess('')
    const input = {
      url,
      username,
      folder,
      deviceName,
      password: clearPassword ? '' : password || undefined,
    }
    try {
      if (action === 'disconnect') {
        await api('/webdav/settings', { method: 'DELETE' })
        onSaved(null)
        setPassword('')
        setClearPassword(false)
      } else if (action === 'test') {
        await post('/webdav/test', input)
        setSuccess('连接成功。已验证目录读写和并发保护。')
      } else {
        const result = await put<WebdavStatus>('/webdav/settings', input)
        onSaved(result.settings)
      }
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setOperation('')
      onPending(false)
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void submit('save')
      }}
    >
      <p className="modal-description">在两台设备上填写同一个 WebDAV 地址和同步目录。</p>
      <fieldset className="webdav-fields" disabled={disabled || Boolean(operation)}>
        <label className="field">
          WebDAV 服务地址
          <input
            type="url"
            required
            placeholder="https://nas.example.com/dav/"
            autoComplete="off"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <div className="webdav-grid">
          <label className="field">
            账号
            <input
              value={username}
              autoComplete="off"
              maxLength={256}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
          <label className="field">
            密码或应用密码
            <input
              type="password"
              value={password}
              autoComplete="new-password"
              disabled={clearPassword}
              placeholder={settings?.hasPassword ? '留空沿用此账号的密码' : ''}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <label className="field">
            同步目录
            <input
              required
              value={folder}
              maxLength={240}
              onChange={(event) => setFolder(event.target.value)}
            />
          </label>
          <label className="field">
            本机显示名称
            <input
              required
              placeholder="例如 我的台式机"
              value={deviceName}
              maxLength={24}
              onChange={(event) => setDeviceName(event.target.value)}
            />
          </label>
        </div>
        {settings?.hasPassword && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={clearPassword}
              onChange={(event) => setClearPassword(event.target.checked)}
            />
            清除已保存的密码
          </label>
        )}
        <p className="field-note">同步按作品启用。模型配置和 WebDAV 凭据保存在当前设备。</p>
        {error && (
          <p className="error-box" role="alert">
            {error}
          </p>
        )}
        {success && (
          <p className="field-note" role="status">
            {success}
          </p>
        )}
        <footer className="modal-footer">
          <div className="button-row">
            {settings && (
              <>
                <button type="button" className="text-button" onClick={onCancel}>
                  返回作品
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => void submit('disconnect')}
                >
                  断开连接
                </button>
              </>
            )}
          </div>
          <div className="button-row">
            <button
              type="button"
              className="button secondary"
              disabled={!url || !folder || !deviceName}
              onClick={() => void submit('test')}
            >
              测试连接
            </button>
            <button type="submit" className="button primary">
              测试并保存
            </button>
          </div>
        </footer>
      </fieldset>
      {operation && (
        <p className="field-note" role="status">
          <LoaderCircle aria-hidden="true" className="spin" size={15} /> 正在处理连接…
        </p>
      )}
    </form>
  )
}

function ConflictPanel({
  conflict,
  onResolve,
  disabled,
}: {
  conflict: SyncConflict
  onResolve: (choice: SyncChoice) => void
  disabled: boolean
}) {
  const localDeleted = conflict.local.state === 'deleted'
  const cloudDeleted = conflict.remote.state === 'deleted'
  const [pending, setPending] = useState<SyncChoice>()
  useEffect(() => setPending(undefined), [conflict])
  const pendingWarning = !pending
    ? ''
    : pending === 'remote'
      ? cloudDeleted
        ? '确认接受云端删除？本机的原稿、草稿和对话会被移除，无法恢复。'
        : '确认使用云端版本？本机这份作品的修改会被覆盖。'
      : localDeleted
        ? '确认同步永久删除？作品会从云端列表中移除。'
        : '确认上传本机版本？云端这份作品的修改会被覆盖。'
  return (
    <section className="webdav-conflict" aria-label="同步冲突">
      <h3>请选择保留的版本</h3>
      <div className="webdav-grid">
        <div>
          <strong>本机版本</strong>
          <span>
            {conflict.local.name} · {stateLabels[conflict.local.state]}
          </span>
          <small>{formatTime(conflict.local.updatedAt)}</small>
        </div>
        <div>
          <strong>云端版本 · {conflict.remote.deviceName}</strong>
          <span>
            {conflict.remote.name} · {stateLabels[conflict.remote.state]}
          </span>
          <small>{formatTime(conflict.remote.updatedAt)}</small>
        </div>
      </div>
      {cloudDeleted && (
        <p className="field-note">
          远端已删除。接受删除会移除本机原稿、草稿和对话；选「保留两份」可先另存本机副本。
        </p>
      )}
      {(localDeleted || cloudDeleted) && (
        <p className="field-note">
          同步删除会从云端作品列表移除作品；历史版本和共享素材仍保留在 WebDAV 存储中。
        </p>
      )}
      {!localDeleted && (
        <p className="field-note">
          保留两份会另存本机作品，再{cloudDeleted ? '应用云端的永久删除' : '应用云端版本'}。
        </p>
      )}
      <div className="button-row">
        {!localDeleted && (
          <button className="button primary" disabled={disabled} onClick={() => onResolve('both')}>
            保留两份
          </button>
        )}
        <button
          className="button secondary"
          disabled={disabled}
          onClick={() => (localDeleted ? onResolve('remote') : setPending('remote'))}
        >
          {localDeleted ? '恢复云端作品' : cloudDeleted ? '接受云端删除' : '使用云端版本'}
        </button>
        <button
          className="button secondary"
          disabled={disabled}
          onClick={() => setPending('local')}
        >
          {localDeleted ? '同步永久删除' : '上传本机版本'}
        </button>
      </div>
      {pending && (
        <div className="error-box" role="alert">
          <p>{pendingWarning}</p>
          <div className="button-row">
            <button
              className="button small secondary"
              disabled={disabled}
              onClick={() => setPending(undefined)}
            >
              取消
            </button>
            <button
              className="button small danger"
              disabled={disabled}
              onClick={() => {
                onResolve(pending)
                setPending(undefined)
              }}
            >
              确认
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

export default function WebdavModal({
  initialProjectId,
  offline,
  onChanged,
  onClose,
}: {
  initialProjectId?: string
  offline: boolean
  onChanged: (downloads: { id: string; state: SyncState }[]) => Promise<void>
  onClose: () => void
}) {
  const [focusId, setFocusId] = useState(initialProjectId)
  const [settings, setSettings] = useState<WebdavSettings | null>()
  const [catalog, setCatalog] = useState<SyncCatalog>()
  const [editing, setEditing] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [conflictRow, setConflictRow] = useState<{ id: string; conflict: SyncConflict }>()
  const [progress, setProgress] = useState<SyncProgress>()
  const [running, setRunning] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  async function loadCatalog(signal?: AbortSignal) {
    const configuration = await api<WebdavStatus>('/webdav', { signal })
    signal?.throwIfAborted()
    setSettings(configuration.settings)
    if (!configuration.settings) {
      setCatalog(undefined)
      return
    }
    const next = await api<SyncCatalog>('/webdav/catalog', { signal })
    signal?.throwIfAborted()
    setCatalog(next)
    setSelected((current) =>
      current.filter(
        (id) =>
          next.local.some((entry) => entry.id === id) ||
          next.cloud.some((entry) => entry.id === id),
      ),
    )
  }

  useEffect(() => {
    if (offline) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void loadCatalog(controller.signal)
      .catch((failure: Error) => {
        if (!controller.signal.aborted) setError(failure.message)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [offline])

  useEffect(() => {
    if (!running || offline) return
    const controller = new AbortController()
    const timer = window.setInterval(() => {
      void api<WebdavStatus>('/webdav', { signal: controller.signal })
        .then(({ progress }) => {
          if (!controller.signal.aborted) setProgress(progress)
        })
        .catch(() => {})
    }, 600)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [running, offline])

  async function refresh() {
    setLoading(true)
    setError('')
    try {
      await loadCatalog()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setLoading(false)
    }
  }

  async function sync(ids: string[], choice?: SyncChoice) {
    if (!catalog || busy || offline) return
    setBusy(true)
    setError('')
    setMessage('')
    const downloads: { id: string; state: SyncState }[] = []
    const finished: string[] = []
    let copies = 0
    try {
      for (const id of ids) {
        setRunning(id)
        setProgress(undefined)
        setRowErrors((current) => ({ ...current, [id]: '' }))
        try {
          const conflict = choice && conflictRow?.id === id ? conflictRow.conflict : undefined
          const result = await post<SyncResult>('/webdav/projects/' + id + '/sync', {
            connection: catalog.connection,
            ...(choice &&
              conflict && {
                resolution: {
                  choice,
                  localHash: conflict.local.hash,
                  remoteRevision: conflict.remote.revision,
                },
              }),
          })
          if (result.status === 'conflict') {
            setConflictRow((current) =>
              current && current.id !== id ? current : { id, conflict: result.conflict },
            )
            continue
          }
          if (result.status === 'downloaded') downloads.push({ id, state: result.state })
          if (result.copyId) copies++
          finished.push(id)
          setConflictRow((current) => (current?.id === id ? undefined : current))
        } catch (failure) {
          setRowErrors((current) => ({ ...current, [id]: (failure as Error).message }))
        }
      }
      setSelected((current) => current.filter((id) => !finished.includes(id)))
      if (finished.length)
        setMessage(
          '已同步 ' + finished.length + ' 套作品。' + (copies ? ' 本机副本已放入作品库。' : ''),
        )
      await onChanged(downloads)
      await refresh()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setRunning('')
      setProgress(undefined)
      setBusy(false)
    }
  }

  function toggle(id: string) {
    setSelected((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    )
  }

  const local = catalog?.local.filter(({ id }) => !focusId || id === focusId) ?? []
  const cloud = catalog?.cloud.filter(({ id }) => !focusId || id === focusId) ?? []
  const disabled = offline || busy || loading || settings?.connection !== catalog?.connection
  const currentName = [...local, ...cloud].find(({ id }) => id === running)?.name
  const shownConflict = (project: SyncLocalProject) =>
    conflictRow?.id === project.id ? conflictRow.conflict : undefined

  return (
    <Modal title="WebDAV 同步" wide onClose={() => !busy && onClose()}>
      {offline && (
        <p className="error-box" role="status">
          本地服务正在重连。
        </p>
      )}
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      {settings === undefined ? (
        <div className="button-row">
          {loading ? (
            <p className="field-note" role="status">
              正在读取同步设置…
            </p>
          ) : (
            <button className="button secondary" disabled={offline} onClick={() => void refresh()}>
              重新读取
            </button>
          )}
        </div>
      ) : editing || !settings ? (
        <ConnectionForm
          key={settings?.connection ?? 'new'}
          settings={settings}
          disabled={offline}
          onPending={setBusy}
          onSaved={(saved) => {
            setSettings(saved)
            setCatalog(undefined)
            setEditing(false)
            setConflictRow(undefined)
            setSelected([])
            setRowErrors({})
            setMessage(saved ? 'WebDAV 设置已保存。请选择要同步的作品。' : '已断开连接。')
            void onChanged([]).catch((failure: Error) => setError(failure.message))
            if (saved) void refresh()
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          <div className="studio-panel-heading webdav-heading">
            <p>
              {settings.deviceName} · {settings.folder}
            </p>
            <div className="button-row">
              {focusId && (
                <button className="text-button" onClick={() => setFocusId(undefined)}>
                  查看全部作品
                </button>
              )}
              <button
                className="button secondary"
                disabled={busy || offline || loading}
                onClick={() => void refresh()}
              >
                <RefreshCw aria-hidden="true" size={16} /> 刷新
              </button>
              <button
                className="button secondary"
                disabled={busy || offline}
                onClick={() => setEditing(true)}
              >
                <Settings2 aria-hidden="true" size={16} /> 连接设置
              </button>
            </div>
          </div>
          <div className="webdav-progress" role="status">
            {running ? (
              <>
                <LoaderCircle aria-hidden="true" className="spin" size={16} />
                {currentName && currentName + ' · '}
                {progress?.phase === 'uploading'
                  ? '正在检查并上传素材'
                  : progress?.phase === 'downloading'
                    ? '正在下载并校验素材'
                    : '正在检查版本'}
                {Boolean(progress?.total) && (
                  <progress aria-label="已处理素材" value={progress?.done} max={progress?.total} />
                )}
              </>
            ) : loading ? (
              '正在读取云端作品…'
            ) : (
              message
            )}
          </div>
          {catalog && (
            <>
              <section className="webdav-section">
                <h3>本机作品</h3>
                {!local.length && <p className="field-note">没有匹配的本机作品。</p>}
                {local.map((project) => {
                  const conflict = shownConflict(project)
                  return (
                    <div className="webdav-entry" key={project.id}>
                      <div className="webdav-entry-row">
                        <label className="checkbox-label">
                          {!focusId && (
                            <input
                              type="checkbox"
                              checked={selected.includes(project.id)}
                              disabled={disabled}
                              onChange={() => toggle(project.id)}
                            />
                          )}
                          <span>
                            <strong>{project.name}</strong>
                            <small>
                              {statusLabels[project.status]}
                              {project.remoteState === 'deleted' &&
                                ' · 远端已删除，需确认本机处理方式'}
                              {project.state !== 'active' && ' · ' + stateLabels[project.state]}
                              {project.syncedAt && ' · 上次同步 ' + formatTime(project.syncedAt)}
                            </small>
                          </span>
                        </label>
                        <button
                          className="button secondary"
                          disabled={disabled}
                          onClick={() => {
                            if (project.conflict && !conflict)
                              setConflictRow({ id: project.id, conflict: project.conflict })
                            else void sync([project.id])
                          }}
                        >
                          {project.conflict && !conflict ? '处理冲突' : '立即同步'}
                        </button>
                      </div>
                      {rowErrors[project.id] && (
                        <p className="error-box" role="alert">
                          {rowErrors[project.id]}
                        </p>
                      )}
                      {conflict && (
                        <ConflictPanel
                          conflict={conflict}
                          disabled={disabled}
                          onResolve={(choice) => void sync([project.id], choice)}
                        />
                      )}
                    </div>
                  )
                })}
              </section>
              {(!focusId || cloud.length > 0) && (
                <section className="webdav-section">
                  <h3>可下载的云端作品</h3>
                  {!cloud.length && <p className="field-note">没有新的云端作品。</p>}
                  {cloud.map((project) => (
                    <div className="webdav-entry" key={project.id}>
                      <div className="webdav-entry-row">
                        <label className="checkbox-label">
                          {!focusId && (
                            <input
                              type="checkbox"
                              checked={selected.includes(project.id)}
                              disabled={disabled}
                              onChange={() => toggle(project.id)}
                            />
                          )}
                          <span>
                            <strong>{project.name}</strong>
                            <small>
                              {project.deviceName} · {stateLabels[project.state]} ·{' '}
                              {formatTime(project.updatedAt)}
                            </small>
                          </span>
                        </label>
                        <button
                          className="button secondary"
                          disabled={disabled}
                          onClick={() => void sync([project.id])}
                        >
                          下载
                        </button>
                      </div>
                      {rowErrors[project.id] && (
                        <p className="error-box" role="alert">
                          {rowErrors[project.id]}
                        </p>
                      )}
                    </div>
                  ))}
                </section>
              )}
              {!focusId && (
                <footer className="modal-footer">
                  <span>已选 {selected.length} 套作品</span>
                  <button
                    className="button primary"
                    disabled={disabled || !selected.length}
                    onClick={() => void sync(selected)}
                  >
                    <Cloud aria-hidden="true" size={17} /> 同步选中作品
                  </button>
                </footer>
              )}
            </>
          )}
        </>
      )}
    </Modal>
  )
}
