import { useCallback, useState } from 'react'
import { Check, Clapperboard, Download, History, ImagePlus, RotateCcw } from 'lucide-react'
import Modal from './Modal'
import { useCaptionSave, type SaveCaptions } from './useCaptionSave'
import StickerRepair from './StickerRepair'
import DirectRepair from './DirectRepair'
import GifReview from './GifReview'
import { CaptionFields, StickerDownloadPreview } from './CaptionFields'
import { api, ApiError, downloadFile, post, stickerArtworkUrl, stickerDownloadUrl } from '../api'
import {
  captionSettings,
  stickerDownloadName,
  type CaptionSettings,
} from '../../shared/sticker-download.mjs'
import { ANIMATION_BEATS } from '../constants'
import type { Asset, GifEdit, Project, StickerRepair as Repair } from '../types'

export default function StickerDetail({
  project,
  stickerId,
  initialFormat = 'png',
  initialFrame,
  busy: projectBusy,
  onGenerate,
  onRestore,
  onRepair,
  onEditGif,
  onSaveCaptions,
  onProjectChange,
  onClose,
}: {
  project: Project
  stickerId: string
  initialFormat?: 'png' | 'gif'
  initialFrame?: number
  busy: boolean
  onGenerate: (kind: 'stickers' | 'gif', note: string) => void
  onRestore: (asset: Asset) => Promise<void>
  onRepair: (repair: Repair) => Promise<void>
  onEditGif: (asset: Asset, edit: GifEdit) => Promise<void>
  onSaveCaptions: SaveCaptions
  onProjectChange: (project: Project) => void
  onClose: () => void
}) {
  const [format, setFormat] = useState(initialFrame ? 'gif' : initialFormat)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [restoring, setRestoring] = useState(false)
  const [editingGif, setEditingGif] = useState(false)
  const [requestingRepair, setRequestingRepair] = useState(false)
  const busy = projectBusy || editingGif || requestingRepair
  const [captionDraft, setCaptionDraft] = useState<CaptionSettings>()
  const [showDownloadOptions, setShowDownloadOptions] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [confirming, setSavingCaptions] = useState(false)
  const editor = useCaptionSave(project, stickerId, onSaveCaptions, (next) => {
    onProjectChange(next)
    setCaptionDraft(undefined)
    setError('')
  })
  const savingCaptions = confirming || editor.blocked
  const [expiredRevision, setExpiredRevision] = useState<number>()
  const [refreshing, setRefreshing] = useState(false)
  const outdated = expiredRevision === project.revision
  const markOutdated = useCallback(() => setExpiredRevision(project.revision), [project.revision])
  const plan = project.plan.stickers.find((item) => item.id === stickerId)
  if (!plan) return null
  const downloadName = stickerDownloadName(plan)
  const state = project.stickers[stickerId]
  const visibleFormat = format === 'gif' && state?.gif && !state.gifStale ? 'gif' : 'png'
  const asset = visibleFormat === 'gif' ? state.gif : state?.png
  const canGenerate = project.characterLocked || project.plan.textMode === 'text-only'
  const captions = captionDraft ?? captionSettings(project, stickerId)
  const downloadUrl = stickerDownloadUrl(
    project.id,
    stickerId,
    visibleFormat,
    captionDraft,
    project.revision,
  )
  async function download() {
    setDownloading(true)
    setError('')
    try {
      await downloadFile(downloadUrl, `${downloadName}.${visibleFormat}`)
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 412) markOutdated()
      else setError((failure as Error).message)
    } finally {
      setDownloading(false)
    }
  }
  async function refreshPreview() {
    setRefreshing(true)
    setError('')
    try {
      const latest = await api<Project>('/projects/' + project.id)
      onProjectChange(latest)
      setExpiredRevision(undefined)
      setShowDownloadOptions(true)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setRefreshing(false)
    }
  }
  async function confirmNoCaption() {
    if (!asset) return
    setSavingCaptions(true)
    setError('')
    try {
      onProjectChange(
        await post<Project>(`/projects/${project.id}/stickers/${stickerId}/confirm-no-caption`, {
          format: visibleFormat,
          assetId: asset.id,
        }),
      )
    } catch (failure) {
      if (failure instanceof ApiError && failure.data.project)
        onProjectChange(failure.data.project as Project)
      setError((failure as Error).message)
    } finally {
      setSavingCaptions(false)
    }
  }
  async function restore(version: Asset & { type: string }) {
    setRestoring(true)
    setError('')
    try {
      await onRestore(version)
      setFormat(version.type === 'gif' ? 'gif' : 'png')
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setRestoring(false)
    }
  }
  return (
    <Modal
      title={`${stickerId} · ${plan.label}`}
      eyebrow="A LITTLE EXPRESSION"
      onClose={() => {
        if (!requestingRepair) onClose()
      }}
    >
      <div className="detail-preview checkerboard">
        {asset ? (
          <img
            src={stickerArtworkUrl(asset)}
            width={240}
            height={240}
            alt={plan.label + (visibleFormat === 'gif' ? '动图' : '静态表情')}
          />
        ) : (
          <span>
            <ImagePlus aria-hidden="true" size={36} />
            <small>这张表情还没有生成</small>
          </span>
        )}
      </div>
      <div className="detail-meta">
        <div className="segmented">
          <button
            className={visibleFormat === 'png' ? 'active' : ''}
            aria-pressed={visibleFormat === 'png'}
            disabled={editingGif || requestingRepair}
            onClick={() => setFormat('png')}
          >
            静态 PNG
          </button>
          <button
            className={visibleFormat === 'gif' ? 'active' : ''}
            aria-pressed={visibleFormat === 'gif'}
            disabled={!state?.gif || state.gifStale || requestingRepair}
            onClick={() => setFormat('gif')}
          >
            GIF 动图
          </button>
        </div>
        {asset && (
          <button
            className="button small secondary"
            disabled={downloading || savingCaptions || outdated || refreshing || editingGif}
            onClick={() => void download()}
          >
            <Download aria-hidden="true" size={15} />
            {downloading ? '正在准备…' : `下载 ${visibleFormat.toUpperCase()}`}
          </button>
        )}
      </div>
      {outdated && (
        <div className="error-box" role="alert">
          作品已更新，请核对最新预览后再下载。
          <button
            type="button"
            className="text-button"
            disabled={refreshing}
            onClick={() => void refreshPreview()}
          >
            {refreshing ? '正在载入…' : '载入最新版本'}
          </button>
        </div>
      )}
      {asset && (
        <p className="field-note center">
          240 × 240 · {Math.round(asset.bytes / 1024)} KB · {asset.model}
          {asset.frames ? ` · ${asset.frames} 帧` : ''}
          {asset.demo ? ' · 演示素材' : ''}
        </p>
      )}
      {asset?.fixedCaption && (
        <p className="field-note">
          {asset.fixedCaption === 'fixed' ? '字幕已嵌入导入的成品。' : '这份成品的字幕来源不明。'}
          下载将保留原图。
          {asset.fixedCaption === 'unknown' && project.plan.textMode !== 'text-only' ? (
            <button
              className="text-button"
              disabled={busy || savingCaptions || outdated || refreshing}
              onClick={() => void confirmNoCaption()}
            >
              确认这张{visibleFormat === 'gif' ? '动图' : '图片'}没有字幕，启用字幕编辑
            </button>
          ) : (
            '如需编辑字幕，请换入无字原稿或恢复完整工程。'
          )}
        </p>
      )}
      {asset && !asset.fixedCaption && project.plan.textMode !== 'text-only' && (
        <details
          className="download-options"
          open={showDownloadOptions}
          onToggle={(event) => setShowDownloadOptions(event.currentTarget.open)}
        >
          <summary>下载字幕设置</summary>
          {showDownloadOptions && (
            <div className="export-caption-settings">
              <div>
                <CaptionFields
                  value={captions}
                  onChange={(next) => {
                    editor.begin()
                    setCaptionDraft(next)
                  }}
                  disabled={downloading || savingCaptions}
                />
                <div className="button-row">
                  <button
                    className="button small secondary"
                    disabled={
                      busy ||
                      downloading ||
                      savingCaptions ||
                      outdated ||
                      refreshing ||
                      !captionDraft
                    }
                    onClick={() => void editor.save(captions)}
                  >
                    {editor.saving ? '正在保存…' : '保存为单张设置'}
                  </button>
                  {(captionDraft || project.captions?.stickers?.[stickerId]) && (
                    <button
                      className="text-button"
                      disabled={busy || downloading || savingCaptions || outdated || refreshing}
                      onClick={() => void editor.save(null)}
                    >
                      使用整套默认
                    </button>
                  )}
                </div>
                {editor.feedback}
              </div>
              <StickerDownloadPreview
                key={project.revision}
                url={downloadUrl}
                label={plan.label}
                animated={visibleFormat === 'gif'}
                onOutdated={markOutdated}
              />
            </div>
          )}
        </details>
      )}
      {visibleFormat === 'gif' && asset && (
        <GifReview
          key={asset.id}
          initialFrame={initialFrame}
          url={stickerArtworkUrl(asset)}
          disabled={
            projectBusy ||
            requestingRepair ||
            restoring ||
            savingCaptions ||
            outdated ||
            refreshing ||
            state.stale
          }
          redraw={{
            url: `/projects/${project.id}/stickers/${stickerId}/gif-frames/redraw`,
            assetId: asset.id,
            onProjectChange,
          }}
          onBusy={setEditingGif}
          onSave={(edit) => onEditGif(asset, edit)}
        />
      )}
      {plan.animation && (
        <details className="animation-design">
          <summary>动作分镜</summary>
          <dl className="animation-beats">
            {ANIMATION_BEATS.map(([key, label]) => (
              <div key={key}>
                <dt>{label}</dt>
                <dd>{plan.animation?.[key]}</dd>
              </div>
            ))}
          </dl>
          {asset?.storyboard && (
            <img
              className="animation-sheet"
              src={asset.storyboard.url}
              alt="生成的动作分镜"
              loading="lazy"
            />
          )}
        </details>
      )}
      {state?.stale && (
        <p className="field-note error-text">角色或方案已修改，这张表情需要重绘。</p>
      )}
      {!state?.stale && state?.gifStale && (
        <p className="field-note error-text">静态图或动作设计已更新，请重新生成 GIF。</p>
      )}
      {state?.qualityIssue && (
        <p className="error-box" role="status">
          {state.qualityIssue}
        </p>
      )}
      {project.plan.textMode !== 'text-only' && (
        <StickerRepair
          key={state?.repairSource?.asset.id}
          source={state?.repairSource}
          applied={!state?.stale ? state?.png?.repairSource : undefined}
          disabled={busy || restoring || !project.characterLocked}
          onSubmit={async (repair) => {
            await onRepair(repair)
            setFormat('png')
          }}
        />
      )}
      {project.plan.textMode !== 'text-only' && (
        <>
          <div className="detail-prompt">
            <span>动作与道具</span>
            <p>{plan.prompt}</p>
          </div>
          <label className="field">
            这次想怎么改？<span className="optional">可选</span>
            <textarea
              rows={2}
              maxLength={2000}
              value={note}
              disabled={requestingRepair}
              onChange={(event) => setNote(event.target.value)}
              placeholder="更开心一点，双手举高，去掉电脑…"
            />
          </label>
        </>
      )}
      {project.plan.textMode === 'text-only' && (
        <p className="field-note">
          纯文字表情在本机排版。想改文字，请到需求清单修改这一张的文案后重新生成。
        </p>
      )}
      {asset && project.plan.textMode !== 'text-only' && (
        <DirectRepair
          key={'direct-repair-' + asset.id}
          project={project}
          stickerId={stickerId}
          asset={asset}
          format={visibleFormat}
          initialFrame={initialFrame}
          message={note.trim()}
          disabled={busy || restoring || savingCaptions || outdated || refreshing}
          pending={requestingRepair}
          onBusy={setRequestingRepair}
          onError={setError}
          onProjectChange={onProjectChange}
          onClose={onClose}
        />
      )}
      {state?.versions.length > 1 && (
        <details className="version-details">
          <summary>
            <History aria-hidden="true" size={15} />
            历史版本 · {state.versions.length}
          </summary>
          <div className="version-list">
            {state.versions.map((version, index) => (
              <button
                key={version.id}
                disabled={
                  busy ||
                  restoring ||
                  version.id === asset?.id ||
                  (version.type === 'gif' && version.sourcePngId !== state.png?.id)
                }
                onClick={() => void restore(version)}
              >
                <img
                  src={stickerArtworkUrl(version)}
                  alt={`历史版本 ${index + 1}`}
                  loading="lazy"
                />
                <span>
                  v{index + 1} · {version.type.toUpperCase()}
                  {version.type === 'gif' &&
                    version.sourcePngId !== state.png?.id &&
                    ' · 须先恢复配套底图'}
                </span>
                {version.id === asset?.id && <Check aria-hidden="true" size={13} />}
              </button>
            ))}
          </div>
        </details>
      )}
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      <footer className="modal-footer">
        <button
          className="button secondary"
          disabled={busy || restoring || !canGenerate}
          onClick={() => onGenerate('stickers', note)}
        >
          <RotateCcw aria-hidden="true" size={16} />
          {state?.png ? '重绘这一张' : '生成这一张'}
        </button>
        <button
          className="button primary"
          disabled={busy || restoring || !canGenerate || !state?.png || state.stale}
          onClick={() => onGenerate('gif', note)}
        >
          <Clapperboard aria-hidden="true" size={16} />
          {state?.gif ? '重新做动图' : '让它动起来'}
        </button>
      </footer>
    </Modal>
  )
}
