import { useEffect, useState } from 'react'
import { Download, FileArchive, LoaderCircle } from 'lucide-react'
import Modal from './Modal'
import { useCaptionSave, type SaveCaptions } from './useCaptionSave'
import { CaptionFields, StickerDownloadPreview } from './CaptionFields'
import { addCaptionQuery, api, ApiError, downloadFile, stickerDownloadUrl } from '../api'
import { flushPlanDraft } from '../plan-draft-queue'
import { captionSettings, stickerDownloadName } from '../../shared/sticker-download.mjs'
import type { ExportCheck, ExportProfile, Project, WechatProfile } from '../types'

const formatSize = (bytes: number) => Math.ceil(bytes / 1024) + ' KB'

export default function ExportModal({
  project: liveProject,
  ids,
  initialProfile = 'archive',
  onSaveCaptions,
  onProjectChange,
  onWechatProfileChange,
  onClose,
  onResolve,
}: {
  project: Project
  ids?: string[]
  initialProfile?: ExportProfile
  onSaveCaptions: SaveCaptions
  onProjectChange: (project: Project) => void
  onWechatProfileChange: (profile: WechatProfile) => void
  onClose: () => void
  onResolve: (path: string) => void
}) {
  const [project, setSnapshot] = useState(liveProject)
  const [profile, setProfile] = useState<ExportProfile | 'backup'>(initialProfile)
  const [compress, setCompress] = useState(false)
  const [partial, setPartial] = useState(false)
  const [check, setCheck] = useState<{ key: string; result: ExportCheck }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [outdated, setOutdated] = useState(false)
  const [downloaded, setDownloaded] = useState(false)
  const [captionMode, setCaptionMode] = useState<'saved' | 'on' | 'off'>('saved')
  const [captionStyle, setCaptionStyle] = useState(() => captionSettings(project))
  const editor = useCaptionSave(project, undefined, onSaveCaptions, (next) => {
    onProjectChange(next)
    setSnapshot(next)
    setCaptionStyle(captionSettings(next))
    setCaptionMode('saved')
    setOutdated(false)
    setError('')
  })
  const saving = editor.saving
  const [previewId, setPreviewId] = useState('')
  const [compareOpen, setCompareOpen] = useState(false)
  const [comparePath, setComparePath] = useState('')
  const archive = profile === 'archive'
  const backup = profile === 'backup'
  const needsRefresh = !backup && (outdated || liveProject.revision > project.revision)
  const illustrated = project.plan.textMode !== 'text-only'
  const captions =
    illustrated && captionMode !== 'saved'
      ? { ...captionStyle, enabled: captionMode === 'on' }
      : undefined
  const items = project.plan.stickers.filter(({ id }) => {
    if (ids && !ids.includes(id)) return false
    const state = project.stickers[id]
    if (!state || state.stale) return false
    return profile === 'wechat-animated' ? state.gif && !state.gifStale : state.png
  })
  const previewItem = items.find(({ id }) => previewId === id) ?? items[0]
  const previewState = previewItem && project.stickers[previewItem.id]
  const previewFormat =
    profile !== 'wechat-static' && previewState?.gif && !previewState.gifStale ? 'gif' : 'png'
  const filename = backup
    ? project.plan.name + '.memeforge.zip'
    : (archive ? project.plan.name : project.plan.wechatName || project.plan.name) +
      (ids ? '-已选表情' : archive ? '' : profile === 'wechat-static' ? '-微信静态' : '-微信动态') +
      '.zip'
  const options = new URLSearchParams({
    profile: backup ? 'archive' : profile,
    compress: String(!archive && !backup && compress),
    revision: String(project.revision),
  })
  if (ids) options.set('ids', ids.join(','))
  addCaptionQuery(options, captions)
  const query = options.toString()
  const checkKey = `${project.id}/${project.revision}/${query}`
  useEffect(() => {
    setError('')
    setDownloaded(false)
    setOutdated(false)
    if (backup) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void api<ExportCheck>('/projects/' + project.id + '/export-check?' + query, {
        signal: controller.signal,
      })
        .then((result) => {
          if (!controller.signal.aborted) setCheck({ key: checkKey, result })
        })
        .catch((failure) => {
          if (!controller.signal.aborted) {
            setError((failure as Error).message)
            setOutdated(failure instanceof ApiError && failure.status === 412)
          }
        })
    }, 300)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [backup, project.id, checkKey, query])

  async function download() {
    setBusy(true)
    setError('')
    try {
      const endpoint = '/api/projects/' + project.id
      const url = backup
        ? endpoint + '/backup'
        : endpoint + '/export?' + query + '&partial=' + (archive && partial)
      if (backup) await flushPlanDraft(project.id)
      await downloadFile(url, filename)
      setDownloaded(true)
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 412) {
        setOutdated(true)
        setCheck(undefined)
      }
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function refreshPreview() {
    setBusy(true)
    try {
      const latest = await api<Project>('/projects/' + project.id)
      setSnapshot(latest)
      if (!editor.editing()) setCaptionStyle(captionSettings(latest))
      onProjectChange(latest)
      setOutdated(false)
      setError('')
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const currentCheck = check?.key === checkKey ? check.result : null
  const blockers = currentCheck?.issues.filter((item) => item.blocking) ?? []
  const warnings = currentCheck?.issues.filter((item) => !item.blocking) ?? []
  const oversizedGifs =
    currentCheck?.files.filter(
      (file) =>
        file.format === 'gif' &&
        file.maxBytes &&
        (file.originalBytes || file.bytes > file.maxBytes),
    ) ?? []
  const compared = oversizedGifs.find(({ path }) => path === comparePath) ?? oversizedGifs[0]
  const comparedId = compared && /^main\/(\d{2})\.gif$/.exec(compared.path)?.[1]
  const comparisonUrl =
    comparedId && stickerDownloadUrl(project.id, comparedId, 'gif', captions, project.revision)
  const title = ids ? `下载已选的 ${ids.length} 张表情` : '导出作品'
  const selection = (
    <label className="field">
      导出类型
      <select
        aria-label="导出类型"
        value={profile}
        disabled={busy || editor.blocked || Boolean(ids)}
        onChange={(event) => {
          const next = event.target.value as typeof profile
          setProfile(next)
          if (next === 'wechat-static' || next === 'wechat-animated') onWechatProfileChange(next)
        }}
      >
        <option value="archive">通用素材包</option>
        <option value="wechat-static">微信表情专辑 · 静态 PNG</option>
        <option value="wechat-animated">微信表情专辑 · 动态 GIF</option>
        {!ids && <option value="backup">完整工程备份</option>}
      </select>
    </label>
  )
  const actions = (
    <>
      {downloaded && (
        <p className="field-note" role="status">
          ZIP 文件已下载。
        </p>
      )}
      {(error || needsRefresh) && (
        <p className="error-box" role="alert">
          {error || '作品已更新。当前仍显示上次预览，请重新核对后下载。'}
          {needsRefresh && (
            <button className="text-button" disabled={busy} onClick={() => void refreshPreview()}>
              载入最新版本并重新预检
            </button>
          )}
        </p>
      )}
      <footer className="modal-footer">
        <span>
          <FileArchive aria-hidden="true" size={16} />
          {filename}
        </span>
        <button
          className="button primary"
          disabled={
            busy ||
            editor.blocked ||
            needsRefresh ||
            (!backup &&
              (!currentCheck?.completed || (!currentCheck.ready && !(archive && partial))))
          }
          onClick={() => void download()}
        >
          {busy ? (
            <LoaderCircle aria-hidden="true" className="spin" size={16} />
          ) : (
            <Download aria-hidden="true" size={16} />
          )}
          {busy ? '正在打包…' : backup ? '下载备份' : '下载 ZIP'}
        </button>
      </footer>
    </>
  )
  if (backup) {
    return (
      <Modal title={title} onClose={onClose}>
        {selection}
        <p className="modal-description">
          保留参考图、分镜、字幕设置和历史版本。下载后可在作品库通过「导入 ZIP」恢复。
        </p>
        {actions}
      </Modal>
    )
  }
  return (
    <Modal title={title} onClose={onClose}>
      {selection}
      {!archive && (
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={compress}
            disabled={busy}
            onChange={(event) => setCompress(event.target.checked)}
          />
          导出时尝试压缩超限图片
        </label>
      )}
      {illustrated && (
        <div className="export-caption-settings">
          <div>
            <label className="field">
              画面字幕
              <select
                aria-label="画面字幕"
                value={captionMode}
                disabled={busy || editor.blocked}
                onChange={(event) => {
                  editor.begin()
                  setCaptionMode(event.target.value as typeof captionMode)
                }}
              >
                <option value="saved">沿用已保存的设置</option>
                <option value="off">全部无字幕</option>
                <option value="on">全部添加字幕</option>
              </select>
            </label>
            {captions?.enabled && (
              <CaptionFields
                value={captions}
                onChange={setCaptionStyle}
                disabled={busy || editor.blocked}
                showSwitch={false}
              />
            )}
            {captions && !ids && (
              <button
                className="button small secondary"
                disabled={busy || editor.blocked}
                onClick={() => void editor.save(captions)}
              >
                {saving ? '正在保存…' : '保存为整套默认'}
              </button>
            )}
            {editor.feedback}
          </div>
          {previewItem && (
            <div>
              {items.some(
                ({ id }) =>
                  project.stickers[id]?.png?.fixedCaption ||
                  project.stickers[id]?.gif?.fixedCaption,
              ) && (
                <p className="field-note">
                  已嵌字或字幕来源不明的导入成品将按原样下载；整套字幕设置仅对可编辑的素材生效。
                </p>
              )}
              <label className="field">
                预览表情
                <select
                  aria-label="预览表情"
                  value={previewItem.id}
                  onChange={(event) => setPreviewId(event.target.value)}
                >
                  {items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {stickerDownloadName(item)}
                    </option>
                  ))}
                </select>
              </label>
              <StickerDownloadPreview
                key={project.revision}
                url={stickerDownloadUrl(
                  project.id,
                  previewItem.id,
                  previewFormat,
                  captions,
                  project.revision,
                )}
                label={previewItem.label}
                animated={previewFormat === 'gif'}
              />
            </div>
          )}
        </div>
      )}
      <div className="export-check-status" role="status">
        {currentCheck
          ? currentCheck.completed +
            '/' +
            currentCheck.expected +
            ' 张主图 · ' +
            currentCheck.files.length +
            ' 个图片文件'
          : !error && (
              <>
                <LoaderCircle aria-hidden="true" className="spin" size={16} />
                正在检查素材…
              </>
            )}
      </div>
      {profile === 'wechat-animated' && compared && comparisonUrl && (
        <details
          className="animation-design"
          open={compareOpen}
          onToggle={(event) => setCompareOpen(event.currentTarget.open)}
        >
          <summary>比较压缩前后的 GIF（{oversizedGifs.length} 张）</summary>
          {compareOpen && (
            <>
              <label className="field">
                选择超限动图
                <select
                  value={compared.path}
                  onChange={(event) => setComparePath(event.target.value)}
                >
                  {oversizedGifs.map((file) => (
                    <option key={file.path} value={file.path}>
                      {file.name || file.path}
                    </option>
                  ))}
                </select>
              </label>
              <div className="gif-compression-compare" key={project.revision + compared.path}>
                <div>
                  <strong>原图 · {formatSize(compared.originalBytes ?? compared.bytes)}</strong>
                  <StickerDownloadPreview url={comparisonUrl} label="压缩前动图" animated />
                </div>
                <div>
                  <strong>压缩后{compress ? ' · ' + formatSize(compared.bytes) : ''}</strong>
                  <StickerDownloadPreview
                    url={comparisonUrl + '&compression=wechat'}
                    label="压缩后动图"
                    animated
                  />
                </div>
              </div>
              <p className="field-note">
                {compress && !compared.originalBytes
                  ? '当前压缩仍无法达到体积限制。'
                  : '压缩预览使用本次导出的字幕设置。勾选导出压缩可查看压缩后的实际大小。'}
              </p>
            </>
          )}
        </details>
      )}
      {blockers.length > 0 && (
        <section aria-label="需要处理的文件" className="export-issues blocking">
          <h3>{blockers.length} 项需要处理</h3>
          <ul>
            {blockers.map(({ path, message }) => (
              <li key={path + message}>
                <div>
                  {path && <strong>{path}</strong>}
                  <p>{message}</p>
                </div>
                {path && (
                  <button className="button small secondary" onClick={() => onResolve(path)}>
                    查看
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {archive && Boolean(currentCheck?.completed) && blockers.length > 0 && (
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={partial}
            disabled={busy}
            onChange={(event) => setPartial(event.target.checked)}
          />
          只导出已完成的素材
        </label>
      )}
      {warnings.length > 0 && (
        <details className="export-warnings">
          <summary>检查提示（{warnings.length}）</summary>
          <ul>
            {warnings.map(({ path, message }) => (
              <li key={path + message}>
                {path ? path + ' · ' : ''}
                {message}
              </li>
            ))}
          </ul>
        </details>
      )}
      {Boolean(currentCheck?.omittedGifs.length) && (
        <section className="export-issues" aria-label="本次省略的动图">
          <h3>本次省略的动图</h3>
          <ul>
            {currentCheck?.omittedGifs.map(({ path, message }) => (
              <li key={path}>
                <div>
                  <strong>{path}</strong>
                  <p>{message}</p>
                </div>
                <button className="button small secondary" onClick={() => onResolve(path)}>
                  查看
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!!currentCheck?.files.length && (
        <details className="export-warnings">
          <summary>文件清单（{currentCheck.files.length}）</summary>
          <ul className="export-files">
            {currentCheck.files.map((file) => (
              <li key={file.path}>
                <span>
                  {file.name && <strong>{file.name} </strong>}
                  {file.path}
                </span>
                <small>
                  {file.originalBytes ? formatSize(file.originalBytes) + ' → ' : ''}
                  {formatSize(file.bytes)}
                  {file.maxBytes ? ' / ' + formatSize(file.maxBytes) : ''}
                </small>
              </li>
            ))}
          </ul>
        </details>
      )}
      {!archive && (
        <p className="field-note">
          界面预检覆盖可自动检查的规格，上传时以
          <a
            className="inline-link"
            href="https://sticker.weixin.qq.com/cgi-bin/mmemoticon-bin/readtemplate?t=guide/index.html#/makingSpecifications#specifications_stickers"
            target="_blank"
            rel="noreferrer"
          >
            微信表情制作规范
          </a>
          为准。
        </p>
      )}
      {actions}
    </Modal>
  )
}
