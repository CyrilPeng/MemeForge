import {
  materialReady as isMaterialReady,
  materialSource,
} from '../../shared/material-readiness.mjs'
import { useEffect, useState } from 'react'
import {
  ArrowRight,
  Cable,
  Check,
  CheckCircle2,
  Cloud,
  Download,
  FileImage,
  FolderHeart,
  FolderUp,
  History,
  ImagePlus,
  Layers,
  LockKeyhole,
  MessageCircle,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  Type,
  UnlockKeyhole,
  Zap,
} from 'lucide-react'
import MaterialHistory from './MaterialHistory'
import { formatTime, jobName, JOB_STATES, retryJobParameters } from '../constants'
import type { Job, JobParameters, MaterialSpec, Project, ProjectSummary } from '../types'

// A cover always shows this work's own artwork, or says plainly that there is none yet.
function ProjectCover({ project }: { project: ProjectSummary }) {
  const previews = project.previews ?? []
  const label = project.isDemo ? <span className="sample-label">演示作品</span> : null
  if (previews.length) {
    return (
      <div className={`project-cover previews-${previews.length}`}>
        {previews.map((url) => (
          <img key={url} src={url} alt="" loading="lazy" width={120} height={120} />
        ))}
        {label}
      </div>
    )
  }
  if (project.portrait) {
    return (
      <div className="project-cover">
        <img src={project.portrait} alt="" width={240} height={240} />
        {label}
      </div>
    )
  }
  return (
    <div className="project-cover empty">
      <span className="cover-monogram" aria-hidden="true">
        {[...project.name][0] ?? '?'}
      </span>
      <small>{project.textMode === 'text-only' ? '尚未生成文字表情' : '尚未生成内容'}</small>
      {label}
    </div>
  )
}

export function PortraitPanel({
  project,
  busy,
  background,
  onGenerate,
  onLock,
  onSaveCharacter,
  onEdit,
  onSkip,
}: {
  project: Project
  busy: boolean
  background: string
  onGenerate: () => void
  onLock: (id: string, locked: boolean) => void
  onSaveCharacter: () => void
  onEdit: () => void
  onSkip: () => void
}) {
  const [previewId, setPreviewId] = useState<string>()
  useEffect(
    () => setPreviewId(undefined),
    [project.id, project.selectedPortraitId, project.candidatePortraitId],
  )
  const portrait = project.portraits.find(
    (asset) =>
      asset.id === (previewId || project.candidatePortraitId || project.selectedPortraitId),
  )
  const adopted = Boolean(project.characterLocked && portrait?.id === project.selectedPortraitId)
  if (project.plan.textMode === 'text-only') {
    return (
      <section className="portrait-panel">
        <div className="section-heading">
          <div>
            <h2>角色定妆</h2>
            <p>纯文字表情在本机排版，不需要角色定妆。</p>
          </div>
        </div>
        <p className="field-note">文字内容在需求清单里填写，生成时使用本机字体排版。</p>
        <div className="button-row">
          <button className="button primary" disabled={busy} onClick={onSkip}>
            <ArrowRight aria-hidden="true" size={16} />
            去生成文字表情
          </button>
        </div>
      </section>
    )
  }
  return (
    <section className="portrait-panel">
      <div className="section-heading">
        <div>
          <h2>角色定妆</h2>
          <p>锁定外观、配色和标志性细节，保证整套表情保持一致。</p>
        </div>
      </div>
      <div className="portrait-content">
        <div className={`portrait-preview preview-${background}`}>
          {portrait ? (
            <img src={portrait.url} width={768} height={768} alt="当前角色定妆图" />
          ) : (
            <div className="empty-portrait">
              <ImagePlus aria-hidden="true" size={42} strokeWidth={1.3} />
              <span>
                {project.plan.character || project.references.length
                  ? '角色描述或参考图已就绪，可以生成第一张定妆图'
                  : '先填写角色设定或上传参考图'}
              </span>
              <button
                className="button primary"
                disabled={busy}
                onClick={project.plan.character || project.references.length ? onGenerate : onEdit}
              >
                {project.plan.character || project.references.length ? (
                  <>
                    <Sparkles aria-hidden="true" size={16} />
                    生成第一张定妆图
                  </>
                ) : (
                  <>
                    <Settings2 aria-hidden="true" size={16} />
                    去填写角色设定
                  </>
                )}
              </button>
            </div>
          )}
          {adopted && (
            <span className="locked-label">
              <LockKeyhole aria-hidden="true" size={13} />
              角色已锁定
            </span>
          )}
          {portrait && !adopted && (
            <span className="locked-label portrait-candidate">等待确认</span>
          )}
        </div>
        <div className="portrait-description">
          <span className="eyebrow">CHARACTER PROFILE</span>
          <h3>{project.plan.name}</h3>
          <dl>
            <dt>角色设定</dt>
            <dd>{project.plan.character || '先在需求清单里描述角色，或和创作搭档聊聊。'}</dd>
            <dt>画风</dt>
            <dd>{project.plan.style}</dd>
            <dt>参考图</dt>
            <dd>
              {project.references.length} 张参考图 · {project.plan.count} 张表情
            </dd>
          </dl>
          <button className="text-button" disabled={busy} onClick={onEdit}>
            修改角色设定
            <ArrowRight aria-hidden="true" size={14} />
          </button>
          {portrait && (
            <div className="button-stack">
              {adopted && (
                <button className="button primary" disabled={busy} onClick={onSaveCharacter}>
                  <FolderHeart aria-hidden="true" size={16} />
                  存为角色
                </button>
              )}
              <button
                className={`button ${adopted ? 'secondary' : 'primary'}`}
                disabled={busy}
                onClick={() => onLock(portrait.id, !adopted)}
              >
                {adopted ? (
                  <UnlockKeyhole aria-hidden="true" size={16} />
                ) : (
                  <LockKeyhole aria-hidden="true" size={16} />
                )}
                {adopted ? '解除角色锁定' : '采用并锁定此版本'}
              </button>
              <button className="button secondary" disabled={busy} onClick={onGenerate}>
                <RotateCcw aria-hidden="true" size={16} />
                再试一个版本
              </button>
            </div>
          )}
        </div>
      </div>
      {project.portraits.length > 0 && (
        <div className="portrait-history">
          <div>
            <History aria-hidden="true" size={16} />
            <h3>角色历史版本</h3>
            <span>{project.portraits.length} 个</span>
          </div>
          <div className="portrait-version-list">
            {project.portraits.map((asset, index) => (
              <button
                key={asset.id}
                disabled={busy}
                className={asset.id === portrait?.id ? 'active' : ''}
                aria-pressed={asset.id === portrait?.id}
                onClick={() => setPreviewId(asset.id)}
              >
                <img src={asset.url} alt={`角色版本 ${index + 1}`} loading="lazy" />
                <span>
                  版本 {index + 1}
                  {asset.id === project.selectedPortraitId && project.characterLocked
                    ? ' · 使用中'
                    : ''}
                </span>
                {asset.id === portrait?.id && <CheckCircle2 aria-hidden="true" size={14} />}
              </button>
            ))}
          </div>
          <p className="field-note">
            点选历史版本可先预览。采用后会恢复与该定妆和需求清单匹配的表情、动图及物料。
          </p>
        </div>
      )}
    </section>
  )
}

export function WechatModeSwitch({
  enabled,
  disabled,
  onChange,
}: {
  enabled: boolean
  disabled?: boolean
  onChange: (enabled: boolean) => void
}) {
  return (
    <label className={`mode-switch ${enabled ? 'enabled' : ''}`}>
      <span className="mode-icon">
        <MessageCircle aria-hidden="true" size={20} />
      </span>
      <span>
        <strong>微信表情专辑</strong>
        <small>生成整套静态表情时，一并制作详情页横幅、表情包封面和聊天页图标。</small>
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-label="微信表情专辑"
        checked={enabled}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  )
}

export function WechatAppreciationOptions({
  specs,
  selected,
  disabled,
  onChange,
}: {
  specs: MaterialSpec[]
  selected: string[]
  disabled: boolean
  onChange: (ids: string[]) => void
}) {
  return (
    <fieldset className="wechat-appreciation" disabled={disabled}>
      <legend>赞赏物料（可选）</legend>
      <p className="field-note">勾选的图片会随整套生成，并在准备好后加入微信导出。</p>
      <div className="wechat-appreciation-options">
        {specs
          .filter(({ wechat }) => !wechat.required)
          .map((spec) => (
            <label className="checkbox-label" key={spec.id}>
              <input
                type="checkbox"
                checked={selected.includes(spec.id)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...selected, spec.id]
                      : selected.filter((id) => id !== spec.id),
                  )
                }
              />
              <span>
                {spec.name}
                <small>
                  {spec.width} × {spec.height} 像素
                </small>
              </span>
            </label>
          ))}
      </div>
    </fieldset>
  )
}

export function MaterialsPanel({
  project,
  specs,
  busy,
  focusMaterial,
  onMaterialFocused,
  onConfirmMaterial,
  onRestoreMaterial,
  onProjectChange,
  onGenerate,
  onExport,
  onWechatModeChange,
}: {
  project: Project
  specs: MaterialSpec[]
  busy: boolean
  focusMaterial?: string
  onMaterialFocused: () => void
  onConfirmMaterial: (id: string) => void
  onRestoreMaterial: (id: string, versionId: string) => Promise<void>
  onProjectChange: (project: Project) => void
  onGenerate: (parameters: JobParameters) => void
  onExport: () => void
  onWechatModeChange: (enabled: boolean, appreciationIds?: string[]) => void
}) {
  const [history, setHistory] = useState<MaterialSpec>()
  const textOnly = project.plan.textMode === 'text-only'
  useEffect(() => {
    if (!focusMaterial) return
    const element = document.getElementById('material-' + focusMaterial)
    element?.scrollIntoView({ block: 'nearest' })
    element?.focus({ preventScroll: true })
    onMaterialFocused()
  }, [focusMaterial, onMaterialFocused])
  const materialReady = textOnly
    ? project.plan.stickers.some(({ id }) => {
        const state = project.stickers[id]
        return state?.png && !state.stale
      })
    : project.characterLocked
  const optional = new Set(project.wechatAppreciationIds)
  const requiredSpecs = project.wechatMode ? specs.filter((spec) => spec.wechat.required) : specs
  const primarySpecs = project.wechatMode
    ? specs.filter((spec) => spec.wechat.required || optional.has(spec.id))
    : specs
  const prepared = primarySpecs.filter((spec) =>
    isMaterialReady(project.materials[spec.id], project.wechatMode),
  )
  const allReady = prepared.length === primarySpecs.length
  const requiredReady = project.wechatMode
    ? prepared.filter(({ wechat }) => wechat.required).length
    : prepared.length
  return (
    <section className="materials-panel">
      <div className="section-heading">
        <div>
          <h2>上架物料</h2>
          <p>
            {textOnly
              ? '使用已完成的文字表情制作物料。'
              : '按投稿尺寸生成横幅、封面、图标和可选赞赏图。'}
          </p>
        </div>
        <button
          className="button primary"
          disabled={busy || !materialReady}
          onClick={() =>
            onGenerate({
              kind: 'materials',
              materialMode: project.wechatMode ? 'wechat' : 'compose',
              ids: allReady ? primarySpecs.map((spec) => spec.id) : undefined,
            })
          }
        >
          <Layers aria-hidden="true" size={16} />
          {project.wechatMode
            ? allReady
              ? '重做微信物料'
              : '补齐微信物料'
            : allReady
              ? '重新制作物料'
              : '一键补齐物料'}
        </button>
      </div>
      <WechatModeSwitch
        enabled={project.wechatMode}
        onChange={(enabled) => onWechatModeChange(enabled)}
        disabled={busy}
      />
      {project.wechatMode && (
        <WechatAppreciationOptions
          specs={specs}
          selected={project.wechatAppreciationIds ?? []}
          disabled={busy}
          onChange={(ids) => onWechatModeChange(true, ids)}
        />
      )}
      {textOnly && !materialReady && (
        <p className="field-note">先生成至少一张文字表情，就可以制作物料。</p>
      )}
      {!textOnly && !materialReady && (
        <p className="field-note">
          先在「角色定妆」锁定角色版本，再生成静态表情，然后就能制作物料。
        </p>
      )}
      <div className="materials-grid">
        {specs.map((spec) => {
          const asset = project.materials[spec.id]
          const wechat = project.wechatMode
          const appreciation = wechat && !spec.wechat.required
          const current = isMaterialReady(asset, wechat)
          const needsReview =
            wechat &&
            asset &&
            (materialSource(asset) === 'unknown' ||
              (spec.id === 'banner' && asset.needsThemeConfirmation))
          const staleConfirmable =
            wechat &&
            asset &&
            asset.wechat &&
            asset.stale &&
            (!asset.sourcePortraitId || asset.sourcePortraitId === project.selectedPortraitId)
          const reviewable = Boolean(needsReview || staleConfirmable)
          return (
            <article
              key={spec.id}
              id={'material-' + spec.id}
              tabIndex={-1}
              className={`material-card material-${spec.id}`}
            >
              <div className="material-preview">
                {asset ? (
                  <img
                    src={asset.url}
                    alt={spec.name}
                    width={spec.width}
                    height={spec.height}
                    loading="lazy"
                  />
                ) : (
                  <div className="material-placeholder">
                    <FileImage aria-hidden="true" size={34} strokeWidth={1.2} />
                    <span>
                      {spec.width} × {spec.height}
                    </span>
                  </div>
                )}
                {asset?.stale && (
                  <span
                    className="stale-tag"
                    title={
                      asset.needsThemeConfirmation
                        ? '这张横幅的主题尚未核对'
                        : '清单或定妆已变更，这张图不再对应当前清单'
                    }
                  >
                    {asset.needsThemeConfirmation ? '待核对主题' : '需要更新'}
                  </span>
                )}
                {asset &&
                  !asset.stale &&
                  wechat &&
                  !current &&
                  (!appreciation || optional.has(spec.id)) && (
                    <span className="stale-tag">
                      {needsReview ? '待核对微信用途' : '可生成微信版'}
                    </span>
                  )}
              </div>
              <div className="material-card-info">
                <div>
                  <h3>
                    {spec.name}
                    {appreciation && <span className="optional">可选</span>}
                  </h3>
                  <span>
                    {spec.width} × {spec.height} · PNG{wechat ? ` · ≤ ${spec.wechat.limit} KB` : ''}
                  </span>
                </div>
                <span className={`material-dot ${current ? 'complete' : ''}`}>
                  {current && <Check aria-hidden="true" size={13} />}
                </span>
              </div>
              {wechat && (
                <p className="material-guidance">
                  {textOnly && spec.wechat.transparent
                    ? spec.id === 'cover'
                      ? '文字成品 · 透明底'
                      : '简洁对话图案 · 透明底'
                    : spec.wechat.framing}
                </p>
              )}
              {reviewable && (
                <p className="material-guidance">
                  {needsReview
                    ? '请核对原图的主题、构图和背景；符合本专辑微信投稿要求时可沿用这张图片。'
                    : '清单或定妆已变更；这张图仍符合本专辑投稿要求时可确认沿用。'}
                </p>
              )}
              <div className="material-actions">
                {reviewable && (
                  <button
                    className="button small secondary"
                    disabled={busy}
                    onClick={() => onConfirmMaterial(spec.id)}
                  >
                    {needsReview
                      ? spec.id === 'banner'
                        ? '确认沿用这张横幅'
                        : '确认用作微信' + spec.name
                      : '确认沿用这张' + spec.name}
                  </button>
                )}
                {asset && (
                  <a className="button small secondary" href={asset.url} download={spec.filename}>
                    <Download aria-hidden="true" size={14} />
                    下载
                  </a>
                )}
                <button
                  className="button small secondary"
                  disabled={busy || !materialReady || (appreciation && !optional.has(spec.id))}
                  title={
                    appreciation && !optional.has(spec.id) ? '先在上方勾选这项赞赏物料' : undefined
                  }
                  onClick={() =>
                    onGenerate({
                      kind: 'materials',
                      ids: [spec.id],
                      materialMode: wechat ? 'wechat' : 'compose',
                    })
                  }
                >
                  <Sparkles aria-hidden="true" size={14} />
                  {asset ? '重新生成' : '生成'}
                </button>
              </div>
              {appreciation && !optional.has(spec.id) && (
                <p className="material-guidance">先在上方勾选这项赞赏物料。</p>
              )}
              {project.materialVersions?.[spec.id]?.some((version) => version.id !== asset?.id) && (
                <button
                  className="material-history-toggle"
                  aria-label={spec.name + '历史版本'}
                  aria-haspopup="dialog"
                  disabled={busy}
                  onClick={() => setHistory(spec)}
                >
                  <History aria-hidden="true" size={14} />
                  历史版本
                </button>
              )}
            </article>
          )
        })}
      </div>
      {history && (
        <MaterialHistory
          project={project}
          spec={history}
          busy={busy}
          onChange={onProjectChange}
          onRestore={onRestoreMaterial}
          onClose={() => setHistory(undefined)}
        />
      )}
      <div className="export-nudge">
        <span className="export-nudge-icon">
          <FolderHeart aria-hidden="true" size={27} />
        </span>
        <div>
          <h3>导出当前作品</h3>
          <p>
            {requiredReady}/{requiredSpecs.length} 项
            {project.wechatMode ? '微信必备物料' : '上架物料'}
            已准备
            {project.wechatMode &&
              optional.size > 0 &&
              ` · ${prepared.length - requiredReady}/${optional.size} 张已选赞赏图已准备`}
          </p>
        </div>
        <button className="button secondary" onClick={onExport}>
          检查并导出
          <ArrowRight aria-hidden="true" size={16} />
        </button>
      </div>
    </section>
  )
}

export function LibraryView({
  unavailable,
  projects,
  trash,
  imageConfigured,
  busy,
  onSelect,
  onCreate,
  onCreateText,
  onConnect,
  onBackup,
  onImport,
  onWebdav,
  onManage,
}: {
  unavailable: string[]
  projects: ProjectSummary[]
  trash: ProjectSummary[]
  imageConfigured: boolean
  busy: boolean
  onSelect: (id: string) => void
  onCreate: () => void
  onCreateText: () => void
  onConnect: () => void
  onBackup: (item: ProjectSummary) => void
  onImport: () => void
  onWebdav: (id?: string) => void
  onManage: (item: ProjectSummary, kind: 'trash' | 'restore' | 'copy' | 'purge') => void
}) {
  const [query, setQuery] = useState('')
  const [showTrash, setShowTrash] = useState(false)
  const showWelcome = !showTrash && projects.length === 0 && !query.trim()
  const filtered = (showTrash ? trash : projects).filter((project) =>
    project.name.toLowerCase().includes(query.trim().toLowerCase()),
  )
  return (
    <div className="library-view">
      <div className="page-heading">
        <h1>我的表情包</h1>
        <div className="button-row">
          <button className="button secondary" onClick={() => onWebdav()} disabled={busy}>
            <Cloud aria-hidden="true" size={17} />
            WebDAV 同步
          </button>
          {!showWelcome && (
            <button className="button secondary" onClick={onImport} disabled={busy}>
              <FolderUp aria-hidden="true" size={17} />
              导入 ZIP
            </button>
          )}
          {!showWelcome && (
            <button className="button primary" onClick={onCreate} disabled={busy}>
              <Plus aria-hidden="true" size={17} />
              新建表情包
            </button>
          )}
        </div>
      </div>
      {unavailable.length > 0 && (
        <section className="error-box" role="status">
          <strong>有 {unavailable.length} 份作品的清单待恢复，其他作品可继续使用。</strong>
          <p>
            原始文件及索引已保留。可从工程备份恢复为新作品，或修复对应作品文件夹内的清单后重启。
          </p>
          <ul>
            {unavailable.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
          <button className="button secondary" onClick={onImport} disabled={busy}>
            从备份恢复为新作品
          </button>
        </section>
      )}
      <div className="library-toolbar">
        <div className="segmented" role="group" aria-label="作品分类">
          <button
            aria-pressed={!showTrash}
            className={!showTrash ? 'active' : ''}
            onClick={() => setShowTrash(false)}
          >
            全部作品 · {projects.length}
          </button>
          <button
            aria-pressed={showTrash}
            className={showTrash ? 'active' : ''}
            onClick={() => setShowTrash(true)}
          >
            回收站 · {trash.length}
          </button>
        </div>
        <label className="search-input">
          <Search aria-hidden="true" size={16} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索作品名称"
            aria-label="搜索表情包"
          />
        </label>
      </div>
      {showWelcome && (
        <section className="library-welcome">
          <h2>创建第一套表情包</h2>
          <p>纯文字表情可直接在本机生成 PNG 和 GIF。已有作品可以从 ZIP 恢复。</p>
          <div className="button-row">
            <button
              className="button primary"
              onClick={imageConfigured ? onCreate : onConnect}
              disabled={busy}
            >
              {imageConfigured ? (
                <ImagePlus aria-hidden="true" size={17} />
              ) : (
                <Cable aria-hidden="true" size={17} />
              )}
              {imageConfigured ? '新建图像表情包' : '连接生图服务'}
            </button>
            <button className="button secondary" onClick={onCreateText} disabled={busy}>
              <Type aria-hidden="true" size={17} />
              新建纯文字表情包
            </button>
            <button className="button secondary" onClick={onImport} disabled={busy}>
              <FolderUp aria-hidden="true" size={17} />
              导入 ZIP
            </button>
          </div>
        </section>
      )}
      {!showWelcome && filtered.length === 0 && (
        <p className="field-note">
          {query.trim()
            ? `没有找到「${query.trim()}」。`
            : showTrash
              ? '回收站为空。'
              : '这里还没有作品。'}
        </p>
      )}
      <div className="library-grid">
        {filtered.map((project) => (
          <article
            key={project.id}
            className={`project-card ${showTrash ? 'trashed-project-card' : 'managed-project-card'}`}
          >
            {showTrash ? (
              <>
                <ProjectCover project={project} />
                <div className="trash-card-content">
                  <h3>{project.name}</h3>
                  {project.trashedAt && <p>移入时间 · {formatTime(project.trashedAt)}</p>}
                  <ProjectSyncStatus status={project.sync} />
                  <div className="button-row">
                    <button
                      className="button small secondary"
                      disabled={busy}
                      onClick={() => onWebdav(project.id)}
                    >
                      同步
                    </button>
                    <button
                      className="button small secondary"
                      disabled={busy}
                      onClick={() => onManage(project, 'restore')}
                    >
                      恢复
                    </button>
                    <button
                      className="button small secondary danger-text"
                      disabled={busy}
                      onClick={() => onManage(project, 'purge')}
                    >
                      永久删除
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <button
                  className="project-card-open"
                  onClick={() => onSelect(project.id)}
                  disabled={busy}
                >
                  <ProjectCover project={project} />
                  <div className="project-card-info">
                    <h3>{project.name}</h3>
                    <p>
                      {project.textMode === 'text-only' ? '纯文字 · ' : ''}静态 {project.completed}/
                      {project.count} · GIF {project.gifs}/{project.count} ·{' '}
                      {formatTime(project.updatedAt)}
                    </p>
                    <ProjectSyncStatus status={project.sync} />
                    <span>
                      继续创作 <ArrowRight aria-hidden="true" size={14} />
                    </span>
                  </div>
                </button>
                <details className="project-actions">
                  <summary aria-label={`${project.name} 的作品操作`}>
                    <MoreHorizontal aria-hidden="true" size={20} />
                  </summary>
                  <div className="project-action-menu">
                    <button
                      disabled={busy}
                      onClick={(event) => {
                        event.currentTarget.closest('details')?.removeAttribute('open')
                        onManage(project, 'copy')
                      }}
                    >
                      复制为新作品
                    </button>
                    <button
                      disabled={busy}
                      onClick={(event) => {
                        event.currentTarget.closest('details')?.removeAttribute('open')
                        onBackup(project)
                      }}
                    >
                      备份工程
                    </button>
                    <button
                      disabled={busy}
                      onClick={(event) => {
                        event.currentTarget.closest('details')?.removeAttribute('open')
                        onWebdav(project.id)
                      }}
                    >
                      {project.sync?.status === 'conflict' ? '处理同步冲突' : '同步此作品'}
                    </button>
                    <button
                      disabled={busy}
                      className="danger-text"
                      onClick={(event) => {
                        event.currentTarget.closest('details')?.removeAttribute('open')
                        onManage(project, 'trash')
                      }}
                    >
                      移入回收站
                    </button>
                  </div>
                </details>
              </>
            )}
          </article>
        ))}
        {!showTrash && !showWelcome && !(query.trim() && filtered.length === 0) && (
          <button className="project-card new-project-card" onClick={onCreate} disabled={busy}>
            <span>
              <Plus aria-hidden="true" size={29} />
            </span>
            <h3>新建表情包</h3>
          </button>
        )}
      </div>
    </div>
  )
}

function ProjectSyncStatus({ status }: { status: ProjectSummary['sync'] }) {
  if (!status) return null
  const label = { synced: '已同步', pending: '待同步', conflict: '有同步冲突' }[status.status]
  return (
    <small className={'project-sync-status ' + status.status}>
      <Cloud aria-hidden="true" size={14} />
      {label}
      {status.syncedAt && ' · ' + formatTime(status.syncedAt)}
    </small>
  )
}

export function ActivityView({
  project,
  busy,
  onRetry,
  onResume,
  onSuite,
  onCancel,
  onStudio,
}: {
  project: Project
  busy: boolean
  onRetry: (parameters: JobParameters) => void
  onResume: (job: Job) => void
  onSuite: (job: Job) => void
  onCancel: (job: Job) => void
  onStudio: () => void
}) {
  const imageCalls = project.usage.filter(
    (item) => item.kind === 'image' || item.kind === 'gif',
  ).length
  const tokens = project.usage.reduce(
    (total, item) => total + item.inputTokens + item.outputTokens,
    0,
  )
  return (
    <div className="activity-view">
      <div className="page-heading">
        <div>
          <span className="eyebrow">CREATION LOG</span>
          <h1>生成记录</h1>
          <p>查看当前作品的生成任务与模型调用用量。</p>
        </div>
        <span className="soft-tag">{project.plan.name}</span>
      </div>
      <div className="activity-stats">
        <div>
          <Zap aria-hidden="true" size={20} />
          <span>模型调用</span>
          <strong>
            {project.usage.length}
            <small> 次</small>
          </strong>
        </div>
        <div>
          <ImagePlus aria-hidden="true" size={20} />
          <span>生图调用</span>
          <strong>
            {imageCalls}
            <small> 次</small>
          </strong>
        </div>
        <div>
          <Sparkles aria-hidden="true" size={20} />
          <span>Token 用量</span>
          <strong>
            {tokens.toLocaleString()}
            <small> tokens</small>
          </strong>
        </div>
      </div>
      <section className="activity-section">
        <h2>生成任务</h2>
        {project.jobs.length === 0 ? (
          <div className="empty-activity">
            <History aria-hidden="true" size={30} />
            <p>还没有生成任务。</p>
            <button className="button secondary" onClick={onStudio}>
              返回工作台
            </button>
          </div>
        ) : (
          project.jobs.map((job) => {
            const active = ['running', 'queued'].includes(job.status)
            return (
              <details className="job-record" key={job.id} open={active}>
                <summary>
                  <span className="job-record-icon">
                    <ImagePlus aria-hidden="true" size={17} />
                  </span>
                  <span>
                    <strong>{jobName(job)}</strong>
                    <small>
                      {formatTime(job.createdAt)} · {job.succeeded}/{job.total} 项完成 · {job.calls}{' '}
                      次 API 调用
                    </small>
                  </span>
                  <span className={`job-status ${job.status}`}>
                    {JOB_STATES[job.status] || job.status}
                  </span>
                </summary>
                <div className="job-record-items">
                  {active && (
                    <div className="job-record-progress">
                      <progress
                        value={job.progress}
                        max={job.total}
                        aria-label={`${jobName(job)}进度`}
                      />
                      <span>
                        {job.items.find((item) => item.status === 'running')?.detail ||
                          `${job.progress}/${job.total} 项已处理`}
                      </span>
                      <button
                        className="button small secondary"
                        disabled={busy || job.cancelling}
                        onClick={() => onCancel(job)}
                      >
                        {job.cancelling ? '取消中…' : '取消任务'}
                      </button>
                    </div>
                  )}
                  {job.kind === 'suite' && (
                    <button
                      className="button small secondary"
                      disabled={busy}
                      onClick={() => onSuite(job)}
                    >
                      查看整套任务
                    </button>
                  )}
                  {job.kind !== 'suite' &&
                    job.interrupted &&
                    job.items.some(({ status }) => status !== 'completed') &&
                    !project.jobs.some(({ resumeOf }) => resumeOf === job.id) && (
                      <div>
                        <span>服务重启时，此任务还有未完成项。</span>
                        <button
                          className="button small secondary"
                          disabled={busy}
                          onClick={() => onResume(job)}
                        >
                          <RotateCcw aria-hidden="true" size={14} />
                          续跑未完成项
                        </button>
                      </div>
                    )}
                  {job.items.map((item) => (
                    <div key={[item.phase, item.id].join('-')}>
                      <span>
                        {item.label}
                        <small>
                          {item.error ||
                            (item.status === 'running' && item.detail) ||
                            JOB_STATES[item.status]}
                        </small>
                      </span>
                      {job.kind !== 'suite' && item.status === 'failed' && (
                        <button
                          className="button small secondary"
                          disabled={busy}
                          onClick={() => onRetry(retryJobParameters(job, [item]))}
                        >
                          <RotateCcw aria-hidden="true" size={14} />
                          重试
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            )
          })
        )}
      </section>
      <section className="activity-section">
        <h2>API 用量</h2>
        <p className="field-note">
          记录服务端返回的 Token 数据与调用次数。费用以你的服务商账单为准。
        </p>
        {project.usage.length === 0 ? (
          <div className="empty-activity">
            <Zap aria-hidden="true" size={30} />
            <p>连接模型并生成后，调用记录会出现在这里。</p>
            <button className="button secondary" onClick={onStudio}>
              返回工作台
            </button>
          </div>
        ) : (
          <div className="usage-table">
            <table>
              <thead>
                <tr>
                  <th>操作与模型</th>
                  <th>输入</th>
                  <th>输出</th>
                  <th>缓存</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {project.usage.map((record) => (
                  <tr key={record.id}>
                    <td>
                      {record.label}
                      <small>
                        {record.model} · {formatTime(record.createdAt)}
                      </small>
                    </td>
                    <td>{record.inputTokens.toLocaleString()}</td>
                    <td>{record.outputTokens.toLocaleString()}</td>
                    <td>{record.cachedTokens.toLocaleString()}</td>
                    <td>
                      {record.status >= 200 && record.status < 300
                        ? '已响应'
                        : `HTTP ${record.status}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
