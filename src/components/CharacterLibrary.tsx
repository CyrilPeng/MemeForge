import { useEffect, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  Check,
  ImagePlus,
  LoaderCircle,
  Pencil,
  Plus,
  Save,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { ApiError, readImageFile } from '../api'
import {
  characterImage,
  characters,
  type Character,
  type CharacterDetails,
  type SeriesInput,
} from '../characters'
import type { Project, Settings } from '../types'
import Modal from './Modal'
import './character-library.css'

type Source = { mode: 'save'; project: Project } | { mode: 'edit'; character: Character }
type Screen =
  | Source
  | { mode: 'browse' }
  | { mode: 'series' | 'delete'; character: Character }
  | { mode: 'created'; project: Project; note: string }
type Actions = {
  run: (label: string, operation: () => Promise<void>) => Promise<void>
  back: () => void
}
const titles = {
  browse: '角色库',
  save: '存为角色',
  edit: '编辑角色',
  series: '创作系列专辑',
  delete: '删除角色',
  created: '作品已创建',
}

function Back({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="text-button" onClick={onClick}>
      <ArrowLeft size={16} aria-hidden="true" />
      角色库
    </button>
  )
}

function Upload({
  label,
  run,
  onImage,
}: Pick<Actions, 'run'> & { label: string; onImage: (data: string) => void }) {
  return (
    <label className="button secondary character-upload">
      <ImagePlus size={16} aria-hidden="true" />
      {label}
      <input
        type="file"
        accept="image/png,image/jpeg,image/webp"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void run('读取图片中…', async () => onImage(await readImageFile(file)))
        }}
      />
    </label>
  )
}

const fields = [
  ['character', '外貌特征', 3000],
  ['style', '绘画风格', 1000],
  ['personality', '性格', 500],
  ['palette', '配色', 500],
  ['mustKeep', '必须保留的特征', 500],
  ['avoid', '禁止出现的元素', 500],
  ['published', '已发布专辑和用过的创意', 2000],
] as const

function CharacterEditor({
  source,
  run,
  back,
  saved,
}: Actions & { source: Source; saved: (item: Character) => void }) {
  const item = source.mode === 'edit' ? source.character : null
  const project = source.mode === 'save' ? source.project : null
  const [details, setDetails] = useState<CharacterDetails>({
    name: item?.name ?? project?.plan.name ?? '',
    character: item?.character ?? project?.plan.character ?? '',
    style: item?.style ?? project?.plan.style ?? '',
    personality: item?.personality ?? '',
    palette: item?.palette ?? '',
    mustKeep: item?.mustKeep ?? '',
    avoid: item?.avoid ?? '',
    published: item?.published ?? '',
  })
  const [selected, setSelected] = useState(
    item?.selectedPortraitId ?? project?.selectedPortraitId ?? '',
  )
  const [newPortrait, setNewPortrait] = useState<string>()
  const [views, setViews] = useState<string | null>()
  const [references, setReferences] = useState(
    () => item?.references.map(({ id }) => id) ?? project?.references.map(({ url }) => url) ?? [],
  )
  const viewUrl = views === undefined && item?.views ? characterImage(item, item.views.id) : views
  const portraits = item
    ? item.portraits.map((asset) => ({ ...asset, url: characterImage(item, asset.id) }))
    : (project?.portraits ?? [])

  function submit(event: FormEvent) {
    event.preventDefault()
    void run('正在保存角色…', async () => {
      if (source.mode === 'save') {
        saved(await characters.save(source.project, details, views))
      } else {
        const data = { ...details, selectedPortraitId: selected, newPortrait, views, references }
        if (JSON.stringify(data).length > 31 * 1024 * 1024)
          throw new Error('图片总量过大，请分次保存修改。')
        saved(await characters.edit(source.character, data))
      }
    })
  }

  return (
    <form onSubmit={submit}>
      <div className="character-editor">
        <section className="character-art">
          <h3>{item ? '当前定妆' : '已锁定定妆'}</h3>
          <img
            className="character-portrait checkerboard"
            width={210}
            height={210}
            alt="角色定妆图"
            src={newPortrait ?? portraits.find(({ id }) => id === selected)?.url}
          />
          {item && <Upload label="添加定妆版本" run={run} onImage={setNewPortrait} />}
          {(portraits.length > 1 || newPortrait) && (
            <>
              <h3>历史定妆 · {portraits.length}</h3>
              <div className="character-images">
                {portraits.map(({ id, url }, index) =>
                  item ? (
                    <button
                      type="button"
                      key={id}
                      aria-pressed={id === selected && !newPortrait}
                      onClick={() => {
                        setSelected(id)
                        setNewPortrait(undefined)
                      }}
                    >
                      <img
                        alt={'定妆版本 ' + (index + 1)}
                        src={url}
                        width={58}
                        height={58}
                        loading="lazy"
                      />
                    </button>
                  ) : (
                    <img
                      key={id}
                      alt={'定妆版本 ' + (index + 1)}
                      src={url}
                      width={58}
                      height={58}
                      loading="lazy"
                    />
                  ),
                )}
              </div>
            </>
          )}
          <h3>三视图</h3>
          {viewUrl && (
            <img
              className="character-views"
              alt="正面、侧面、背面三视图"
              src={viewUrl}
              width={240}
              height={100}
            />
          )}
          <div className="character-actions">
            <Upload label={viewUrl ? '替换三视图' : '上传三视图'} run={run} onImage={setViews} />
            {viewUrl && (
              <button
                type="button"
                className="icon-button"
                aria-label="移除三视图"
                title="移除三视图"
                onClick={() => setViews(null)}
              >
                <X size={17} />
              </button>
            )}
          </div>
          {(item || references.length > 0) && <h3>参考图 · {references.length}/3</h3>}
          <div className="character-images">
            {references.map((value, index) => {
              const url = item && !value.startsWith('data:') ? characterImage(item, value) : value
              return (
                <div key={index}>
                  <img width={58} height={58} alt={'参考图 ' + (index + 1)} src={url} />
                  {item && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={'移除参考图 ' + (index + 1)}
                      title="移除参考图"
                      onClick={() =>
                        setReferences(references.filter((_, position) => position !== index))
                      }
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          {item && references.length < 3 && (
            <Upload
              label="添加参考图"
              run={run}
              onImage={(url) => setReferences([...references, url])}
            />
          )}
        </section>
        <div className="character-fields">
          <label className="field">
            角色名称
            <input
              autoFocus
              required
              maxLength={40}
              value={details.name}
              onChange={(event) => setDetails({ ...details, name: event.target.value })}
            />
          </label>
          {fields.map(([key, label, limit]) => (
            <label key={key} className="field">
              {label}
              <textarea
                rows={2}
                maxLength={limit}
                value={details[key]}
                onChange={(event) => setDetails({ ...details, [key]: event.target.value })}
              />
            </label>
          ))}
        </div>
      </div>
      <footer className="modal-footer">
        <Back onClick={back} />
        <button className="button primary" disabled={!details.name.trim()}>
          <Save aria-hidden="true" size={16} />
          保存角色
        </button>
      </footer>
    </form>
  )
}

type Planner = { canPlan?: boolean; planningModel?: string }

function SeriesForm({
  item,
  canPlan,
  planningModel,
  back,
  create,
}: Planner &
  Pick<Actions, 'back'> & {
    item: Character
    create: (input: SeriesInput, draft: boolean) => void
  }) {
  const available = item.views ? [item.views, ...item.references] : item.references
  const [referenceIds, setReferenceIds] = useState(() => available.slice(0, 3).map(({ id }) => id))
  const [theme, setTheme] = useState('')
  const [name, setName] = useState('')
  const [count, setCount] = useState<SeriesInput['count']>(16)
  const [draft, setDraft] = useState(false)
  const suggested = [item.name, theme.trim()].filter(Boolean).join('·').slice(0, 20)
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        create(
          { name: name.trim() || suggested, count, theme: theme.trim(), referenceIds },
          Boolean(canPlan && draft),
        )
      }}
    >
      <div className="character-editor">
        <section className="character-art">
          <h3>{item.name}</h3>
          <img
            src={characterImage(item)}
            width={210}
            height={210}
            className="character-portrait checkerboard"
            alt={item.name + '的定妆图'}
          />
          {available.length > 0 && (
            <>
              <h3>带入参考图 · {referenceIds.length}/3</h3>
              <div className="character-images">
                {available.map(({ id }) => {
                  const selected = referenceIds.includes(id)
                  const label =
                    item.views?.id === id
                      ? '三视图'
                      : '参考图 ' + (item.references.findIndex((asset) => asset.id === id) + 1)
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={selected}
                      disabled={!selected && referenceIds.length === 3}
                      onClick={() =>
                        setReferenceIds(
                          selected
                            ? referenceIds.filter((entry) => entry !== id)
                            : [...referenceIds, id],
                        )
                      }
                    >
                      <img width={58} height={58} src={characterImage(item, id)} alt="" />
                      {selected && <Check size={16} aria-hidden="true" />}
                      {label}
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </section>
        <div>
          <label className="field">
            新主题
            <textarea
              required
              autoFocus
              value={theme}
              rows={3}
              maxLength={500}
              placeholder="例如，露营时遇到下雨、忘带帐篷和烤焦晚饭"
              onChange={(event) => setTheme(event.target.value)}
            />
          </label>
          <label className="field">
            表情包名称
            <input
              maxLength={20}
              placeholder={suggested}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <div className="field">
            表情数量
            <div className="segmented" role="group" aria-label="表情数量">
              {([8, 16, 24] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={count === value ? 'active' : ''}
                  aria-pressed={count === value}
                  onClick={() => setCount(value)}
                >
                  {value} 张
                </button>
              ))}
            </div>
          </div>
          <details className="character-history">
            <summary>历史专辑与创意 · {item.history.length} 份作品</summary>
            {item.published && <p>{item.published}</p>}
            {item.history.map((album, index) => (
              <p key={index}>
                <strong>{album.name}</strong>
                {album.labels.join('、')}
              </p>
            ))}
          </details>
          {canPlan && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={draft}
                onChange={(event) => setDraft(event.target.checked)}
              />
              用 AI 起草清单
            </label>
          )}
          <p className="field-note" aria-live="polite">
            {canPlan && draft
              ? '调用 ' +
                (planningModel || 'LLM') +
                ' 1 次，发送定妆图、' +
                referenceIds.length +
                ' 张参考图、角色资料、主题和最近 ' +
                Math.min(item.history.length, 6) +
                ' 份作品的名称与标签。'
              : '本地创建，沿用锁定的定妆和 ' + referenceIds.length + ' 张参考图。'}
          </p>
        </div>
      </div>
      <footer className="modal-footer">
        <Back onClick={back} />
        <button className="button primary" disabled={!theme.trim()}>
          <Plus size={16} aria-hidden="true" />
          {canPlan && draft ? '创建并起草清单' : '创建专辑'}
        </button>
      </footer>
    </form>
  )
}

export default function CharacterLibrary({
  project,
  initialMode,
  onClose,
  onCreated,
  canPlan,
  planningModel,
  settingsVersion,
}: Planner & {
  project: Project | null
  settingsVersion: Settings['version']
  initialMode?: 'browse' | 'save'
  onClose: () => void
  onCreated: (project: Project) => void
}) {
  const source =
    project?.characterLocked && project.plan.textMode !== 'text-only' && project.selectedPortraitId
      ? project
      : null
  const [screen, setScreen] = useState<Screen>(() =>
    initialMode === 'save' && source ? { mode: 'save', project: source } : { mode: 'browse' },
  )
  const [entries, setEntries] = useState<Character[]>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (screen.mode !== 'browse') return
    const controller = new AbortController()
    characters
      .list(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) setEntries(items)
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError((failure as Error).message)
      })
    return () => controller.abort()
  }, [screen])

  function open(next: Screen, message = '') {
    setScreen(next)
    setError('')
    setNotice(message)
  }

  async function run(label: string, operation: () => Promise<void>) {
    if (busy) return
    setBusy(label)
    setError('')
    try {
      await operation()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy('')
    }
  }

  function back() {
    open({ mode: 'browse' })
  }

  function create(item: Character, input: SeriesInput, draft: boolean) {
    void run('正在创建专辑…', async () => {
      let created = await characters.createProject(item, input)
      if (draft) {
        setBusy('作品已创建，正在起草清单…')
        try {
          created = await characters.draft(created, input.theme, settingsVersion)
          if (!created.planDraft) {
            const message = created.messages.at(-1)
            open({
              mode: 'created',
              project: created,
              note: message?.warning || message?.content || '可在作品内继续规划。',
            })
            return
          }
        } catch (failure) {
          if (failure instanceof ApiError && failure.data.project)
            created = failure.data.project as Project
          open({
            mode: 'created',
            project: created,
            note: '清单起草未完成。' + (failure as Error).message,
          })
          return
        }
      }
      onCreated(created)
    })
  }

  return (
    <Modal
      key={screen.mode}
      wide={screen.mode !== 'delete' && screen.mode !== 'created'}
      title={titles[screen.mode]}
      onClose={() => {
        if (busy) return
        if (screen.mode === 'created') onCreated(screen.project)
        else onClose()
      }}
    >
      <fieldset className="character-library" disabled={Boolean(busy)}>
        {screen.mode === 'browse' && (
          <>
            {source && (
              <button
                className="button secondary"
                onClick={() => open({ mode: 'save', project: source })}
              >
                <Plus aria-hidden="true" size={16} />
                保存当前作品的角色
              </button>
            )}
            {notice && (
              <p className="field-note" role="status">
                {notice}
              </p>
            )}
            {!entries && !error && (
              <p className="field-note" role="status">
                正在加载角色…
              </p>
            )}
            {entries?.length === 0 && (
              <p className="field-note">
                {source
                  ? '角色库为空，可保存当前作品的定妆和参考图。'
                  : '还没有角色。在图像作品里锁定定妆后，可以将角色存入这里。'}
              </p>
            )}
            {entries?.map((item) => (
              <article className="character-row" key={item.id}>
                <img
                  className="checkerboard"
                  width={84}
                  height={84}
                  alt={item.name + '的定妆图'}
                  src={characterImage(item)}
                  loading="lazy"
                />
                <div>
                  <h3>{item.name}</h3>
                  <p>
                    {item.portraits.length} 版定妆 · {item.references.length} 张参考图
                    {item.views ? ' · 三视图' : ''} · {item.history.length} 份作品
                  </p>
                </div>
                <div className="character-actions">
                  <button
                    className="icon-button"
                    aria-label={'编辑角色 ' + item.name}
                    title="编辑角色"
                    onClick={() => open({ mode: 'edit', character: item })}
                  >
                    <Pencil size={17} />
                  </button>
                  <button
                    className="icon-button"
                    aria-label={'删除角色 ' + item.name}
                    title="删除角色"
                    onClick={() => open({ mode: 'delete', character: item })}
                  >
                    <Trash2 size={17} />
                  </button>
                  <button
                    className="button primary"
                    onClick={() => open({ mode: 'series', character: item })}
                  >
                    <Sparkles size={16} aria-hidden="true" />
                    创作新专辑
                  </button>
                </div>
              </article>
            ))}
          </>
        )}
        {(screen.mode === 'save' || screen.mode === 'edit') && (
          <CharacterEditor
            source={screen}
            run={run}
            back={back}
            saved={(item) => open({ mode: 'browse' }, '已保存角色「' + item.name + '」。')}
          />
        )}
        {screen.mode === 'series' && (
          <SeriesForm
            item={screen.character}
            canPlan={canPlan}
            planningModel={planningModel}
            back={back}
            create={(input, draft) => create(screen.character, input, draft)}
          />
        )}
        {screen.mode === 'delete' && (
          <>
            <p>永久删除「{screen.character.name}」的角色资料与图库。已创建的作品有独立副本。</p>
            <footer className="modal-footer">
              <Back onClick={back} />
              <button
                className="button danger"
                onClick={() =>
                  void run('正在删除…', async () => {
                    await characters.remove(screen.character)
                    open({ mode: 'browse' }, '已删除角色「' + screen.character.name + '」。')
                  })
                }
              >
                <Trash2 size={16} aria-hidden="true" />
                确认删除
              </button>
            </footer>
          </>
        )}
        {screen.mode === 'created' && (
          <>
            <p role="alert">{screen.note}</p>
            <footer className="modal-footer">
              <button className="button primary" onClick={() => onCreated(screen.project)}>
                打开作品
              </button>
            </footer>
          </>
        )}
      </fieldset>
      {busy && (
        <p className="character-status" role="status">
          <LoaderCircle size={16} className="spin" aria-hidden="true" />
          {busy}
        </p>
      )}
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
    </Modal>
  )
}
