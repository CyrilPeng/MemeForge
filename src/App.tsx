import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Cable,
  ContactRound,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleHelp,
  Clapperboard,
  Cloud,
  Download,
  FlaskConical,
  FolderHeart,
  Grid2X2,
  History,
  ImagePlus,
  Layers,
  LayoutGrid,
  LoaderCircle,
  LockKeyhole,
  Menu,
  MessageCircle,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Settings2,
  Sparkles,
  Square,
  WandSparkles,
  WifiOff,
  X,
} from 'lucide-react'
import { api, ApiError, downloadFile, post, put, readImageFile, stickerArtworkUrl } from './api'
import { materialReady } from '../shared/material-readiness.mjs'
import { flushPlanDraft } from './plan-draft-queue'
import { useServiceConnection } from './useServiceConnection'
import type { CaptionEditBase, CaptionSettings } from '../shared/sticker-download.mjs'
import { jobName, JOB_STATES, retryJobParameters, STEPS, type Step } from './constants'
import StickerCountPicker from './components/StickerCountPicker'
import type {
  Asset,
  Finding,
  GifEdit,
  Job,
  JobParameters,
  MaterialSpec,
  Plan,
  Project,
  ProjectProgress,
  ProjectSummary,
  Settings,
  StickerRepair,
  SyncState,
  WechatProfile,
} from './types'
import Modal from './components/Modal'
import WorkspaceNavigation from './components/WorkspaceNavigation'
import ChatPanel from './components/ChatPanel'
import CharacterLibrary from './components/CharacterLibrary'
import SuiteModal from './components/SuiteModal'
import StickerCard from './components/StickerCard'
import SettingsModal from './components/SettingsModal'
import GenerationModal from './components/GenerationModal'
import ResumeModal from './components/ResumeModal'
import ExportModal from './components/ExportModal'
import PlanEditor from './components/PlanEditor'
import StickerDetail from './components/StickerDetail'
import QuickGifModal from './components/QuickGifModal'
import WechatPreflight from './components/WechatPreflight'
import ProjectImportModal from './components/ProjectImportModal'
import WebdavModal from './components/WebdavModal'
import {
  ActivityView,
  LibraryView,
  MaterialsPanel,
  PortraitPanel,
  WechatAppreciationOptions,
  WechatModeSwitch,
} from './components/ProjectViews'

type View = 'studio' | 'library' | 'activity'
type Filter = 'all' | 'png' | 'gif'

function startingStep(project: Project): Step {
  if (project.planDraft) return 'idea'
  if (Object.keys(project.stickers).length) return 'stickers'
  if (project.plan.textMode === 'text-only') return 'idea'
  return project.plan.character || project.portraits.length || project.references.length
    ? 'portrait'
    : 'idea'
}

const stepStorageKey = (projectId: string) => `emoji-studio-step:${projectId}`

// A remembered step is a convenience, never a reason to open a step this work cannot use yet.
function stepUsable(project: Project, step: Step) {
  const hasSticker = Object.values(project.stickers).some((state) => state.png)
  if (step === 'gif') return hasSticker
  if (step === 'materials')
    return project.plan.textMode === 'text-only' ? hasSticker : project.characterLocked
  return true
}

function resumeStep(project: Project): Step {
  const derived = startingStep(project)
  // An unsaved manifest draft still takes precedence, as it always has.
  if (project.planDraft) return derived
  let stored: string | null = null
  try {
    stored = localStorage.getItem(stepStorageKey(project.id))
  } catch {
    return derived
  }
  if (!stored || !STEPS.some((item) => item.id === stored)) return derived
  const step = stored as Step
  return stepUsable(project, step) ? step : derived
}

export default function App() {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [unavailable, setUnavailable] = useState<string[]>([])
  const [trash, setTrash] = useState<ProjectSummary[]>([])
  const [project, setProject] = useState<Project | null>(null)
  const [specs, setSpecs] = useState<MaterialSpec[]>([])
  const [view, setView] = useState<View>('studio')
  const [step, setStep] = useState<Step>('stickers')
  const [filter, setFilter] = useState<Filter>('all')
  const [background, setBackground] = useState('warm')
  const [multiSelect, setMultiSelect] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [playGifs, setPlayGifs] = useState(
    () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  const [action, setAction] = useState('')
  const [bootError, setBootError] = useState('')
  const [booting, setBooting] = useState(true)
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0)
  const { state: service, version, check: checkService } = useServiceConnection()
  const initialized = useRef(false)
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [showCreate, setShowCreate] = useState(false)
  const [showProjectImport, setShowProjectImport] = useState(false)
  const [webdavDialog, setWebdavDialog] = useState<{ id?: string } | null>(null)
  const [showExport, setShowExport] = useState<'project' | 'selected' | null>(null)
  const [wechatField, setWechatField] = useState<string>()
  const [materialFocus, setMaterialFocus] = useState<string>()
  const [wechatTargets, setWechatTargets] = useState<Partial<Record<string, WechatProfile>>>({})
  const [showQuickGif, setShowQuickGif] = useState(false)
  const [characters, setCharacters] = useState<'browse' | 'save' | null>(null)
  const [suite, setSuite] = useState<{ projectId: string; jobId?: string } | null>(null)
  const [showHelp, setShowHelp] = useState(false)
  const [chatOpen, setChatOpen] = useState(true)
  const [mobileNav, setMobileNav] = useState(false)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const closeNavigation = useCallback(() => setMobileNav(false), [])
  const [generation, setGeneration] = useState<
    JobParameters | { resume: Job; projectId: string } | null
  >(null)
  const [detailSelection, setDetailSelection] = useState<{
    projectId: string
    stickerId: string
    frame?: number
  } | null>(null)
  const detail =
    project &&
    detailSelection?.projectId === project.id &&
    project.plan.stickers.some(({ id }) => id === detailSelection.stickerId)
      ? detailSelection.stickerId
      : null
  const [chatDrafts, setChatDrafts] = useState<Record<string, { text: string }>>({})
  const sending = useRef(new Set<string>())
  const navigation = useRef(0)
  const [selecting, setSelecting] = useState(false)
  const [newName, setNewName] = useState('')
  const [newCount, setNewCount] = useState(16)
  const [newTextOnly, setNewTextOnly] = useState(false)
  const [newWechatMode, setNewWechatMode] = useState(false)
  const [newAppreciationIds, setNewAppreciationIds] = useState<string[]>([])
  const [projectDialog, setProjectDialog] = useState<{
    kind: 'copy' | 'purge'
    item: ProjectSummary
  } | null>(null)
  const [copyName, setCopyName] = useState('')
  const [projectError, setProjectError] = useState('')
  const selectedRef = useRef('')
  const setDetail = useCallback((id: string | null) => {
    setDetailSelection(id ? { projectId: selectedRef.current, stickerId: id } : null)
  }, [])
  useEffect(() => {
    if (detailSelection && !detail) {
      setDetailSelection(null)
      if (document.activeElement === document.body)
        document.getElementById('main-content')?.focus({ preventScroll: true })
    }
  }, [detailSelection, detail])
  const revisionRef = useRef(-1)
  const gifPreviewJob = useRef('')
  const overlayOpen = Boolean(
    generation ||
      detail ||
      showSettings ||
      showCreate ||
      showProjectImport ||
      webdavDialog ||
      showExport ||
      showQuickGif ||
      characters ||
      suite ||
      showHelp ||
      projectDialog,
  )
  const activeJob = project?.jobs.find((job) => ['running', 'queued'].includes(job.status))
  const busy = service === 'offline' || Boolean(action || activeJob || project?.chatting)
  const notify = useCallback((message: string, error = false) => setToast({ message, error }), [])
  const listRequest = useRef(0)
  const refreshList = useCallback(async () => {
    const attempt = ++listRequest.current
    const [current, removed] = await Promise.all([
      api<ProjectSummary[]>('/projects'),
      api<ProjectSummary[]>('/projects/trash'),
    ])
    if (attempt !== listRequest.current) return
    setProjects(current)
    setTrash(removed)
  }, [])

  async function refreshAfterSync(downloads: { id: string; state: SyncState }[]) {
    const selected = selectedRef.current
    const updated = downloads.find(({ id }) => id === selected)
    if (updated?.state === 'active') {
      const loaded = await api<Project>('/projects/' + selected)
      acceptProject(loaded)
    } else if (updated) {
      selectedRef.current = ''
      localStorage.removeItem('emoji-studio-project')
      setProject(null)
      setView('library')
      setDetail(null)
      setSelectedIds([])
      setMultiSelect(false)
    }
    await refreshList()
  }

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), toast.error ? 8000 : 4500)
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (service !== 'online') return
    const controller = new AbortController()
    const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) }
    const selected = selectedRef.current
    const attempt = ++listRequest.current
    const initial = !initialized.current
    let retry: number | undefined
    void Promise.all([
      api<Settings>('/settings', options),
      api<ProjectSummary[]>('/projects', options),
      api<MaterialSpec[]>('/material-specs', options),
      api<ProjectSummary[]>('/projects/trash', options),
      api<string[]>('/projects/unavailable', options),
    ])
      .then(async ([configuration, list, materialSpecs, removed, broken]) => {
        const savedId = selected || localStorage.getItem('emoji-studio-project')
        const id = list.find((item) => item.id === savedId)?.id || list[0]?.id
        const loaded = id ? await api<Project>(`/projects/${id}`, options) : null
        if (controller.signal.aborted) return
        setSettings(configuration)
        const listCurrent = attempt === listRequest.current
        if (listCurrent) {
          setProjects(list)
          setTrash(removed)
        }
        setUnavailable(broken)
        setSpecs(materialSpecs)
        if (listCurrent && selectedRef.current === selected) {
          selectedRef.current = id || ''
          if (!initial && id !== selected) {
            setDetail(null)
            setGeneration(null)
            setShowExport(null)
            setSelectedIds([])
            setMultiSelect(false)
            setWechatField(undefined)
            setMaterialFocus(undefined)
            gifPreviewJob.current = ''
          }
          setProject((current) =>
            current?.id === loaded?.id && current && loaded && current.revision > loaded.revision
              ? current
              : loaded,
          )
          if (loaded && (initial || id !== selected)) setStep(resumeStep(loaded))
          else if (!loaded) setView('library')
        }
        initialized.current = true
        setBootError('')
        setBooting(false)
      })
      .catch((failure) => {
        if (controller.signal.aborted) return
        setBootError((failure as Error).message)
        checkService()
        retry = window.setTimeout(() => setBootstrapAttempt((attempt) => attempt + 1), 4000)
      })
    return () => {
      controller.abort()
      window.clearTimeout(retry)
    }
  }, [service, bootstrapAttempt, checkService])

  useEffect(() => {
    revisionRef.current = project?.revision ?? -1
  }, [project?.revision])

  // The assistant panel only earns its width when a planning model can actually answer.
  const chatUsable = Boolean(settings?.canPlan) && project?.plan.textMode !== 'text-only'
  useEffect(() => {
    setChatOpen(chatUsable)
  }, [project?.id, chatUsable])

  // Every step change is remembered per work, so a reload resumes where the user left off.
  useEffect(() => {
    const id = project?.id
    if (!id) return
    try {
      localStorage.setItem(stepStorageKey(id), step)
    } catch {
      // Without storage the derived step still opens the work.
    }
  }, [project?.id, step])

  // Read the current view inside the poll instead of restarting it on every step or dialog change.
  const viewRef = useRef({ view, step, overlayOpen })
  useEffect(() => {
    viewRef.current = { view, step, overlayOpen }
  }, [view, step, overlayOpen])

  useEffect(() => {
    if (service !== 'online' || !project || (!activeJob && !project.chatting)) return
    const id = project.id
    const chatting = Boolean(project.chatting)
    const controller = new AbortController()
    let polling = false
    function poll() {
      if (polling) return
      polling = true
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
      void api<ProjectProgress>(`/projects/${id}/progress`, { signal })
        .then(async (progress) => {
          if (controller.signal.aborted || selectedRef.current !== id) return
          if (
            progress.revision === revisionRef.current &&
            progress.chatting === chatting &&
            progress.activeJobId === activeJob?.id
          )
            return
          const loaded = await api<Project>(`/projects/${id}`, { signal })
          if (controller.signal.aborted || selectedRef.current !== id) return
          setProject((current) =>
            current?.id === id && current.revision <= loaded.revision ? loaded : current,
          )
          if (
            !loaded.jobs.some((job) => ['running', 'queued'].includes(job.status)) &&
            !loaded.chatting
          ) {
            void refreshList().catch(() => {})
            const finished = loaded.jobs.find((job) => job.id === activeJob?.id)
            if (finished?.id === gifPreviewJob.current) {
              gifPreviewJob.current = ''
              const { view, step, overlayOpen } = viewRef.current
              if (
                finished.status === 'completed' &&
                view === 'studio' &&
                step === 'gif' &&
                !overlayOpen
              )
                setDetail(finished.items[0]?.id ?? null)
            }
            if (finished)
              notify(
                finished.status === 'completed'
                  ? finished.kind === 'suite'
                    ? `整套任务完成，共 ${finished.succeeded} 项，调用模型 ${finished.calls} 次。`
                    : `${jobName(finished)}完成，${finished.succeeded} 项素材已保存。`
                  : finished.error || `${JOB_STATES[finished.status]}，已完成素材已保存。`,
                ['failed', 'partial'].includes(finished.status),
              )
          }
        })
        .catch((failure) => {
          if (controller.signal.aborted) return
          // A failed request means the service is unreachable; anything else is a bug in
          // this callback and must not disappear into a health check.
          if (failure instanceof ApiError || failure instanceof TypeError) checkService()
          else {
            console.error(failure)
            notify('读取任务进度时出错，请刷新页面后重试。', true)
          }
        })
        .finally(() => {
          polling = false
        })
    }
    const timer = window.setInterval(poll, 1100)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [project?.id, activeJob?.id, project?.chatting, refreshList, notify, service, checkService])

  const acceptProject = useCallback((loaded: Project) => {
    if (selectedRef.current === loaded.id)
      setProject((current) =>
        current?.id === loaded.id && current.revision <= loaded.revision ? loaded : current,
      )
  }, [])

  async function selectProject(id: string) {
    const attempt = ++navigation.current
    const displayed = selectedRef.current
    setSelecting(true)
    setMobileNav(false)
    try {
      const loaded = await api<Project>(`/projects/${id}`)
      if (attempt !== navigation.current || selectedRef.current !== displayed) return
      selectedRef.current = id
      setProject((current) =>
        current?.id === id && current.revision > loaded.revision ? current : loaded,
      )
      setSelectedIds([])
      setMultiSelect(false)
      setWechatField(undefined)
      setMaterialFocus(undefined)
      setGeneration(null)
      setShowExport(null)
      setView('studio')
      setFilter('all')
      setStep(resumeStep(loaded))
      localStorage.setItem('emoji-studio-project', id)
    } catch (failure) {
      if (attempt === navigation.current && selectedRef.current === displayed) {
        notify((failure as Error).message, true)
        void refreshList().catch(() => {})
      }
    } finally {
      if (attempt === navigation.current) setSelecting(false)
    }
  }

  function openCreate(textOnly = false) {
    setNewTextOnly(textOnly)
    setShowCreate(true)
  }

  function openCreatedProject(created: Project) {
    navigation.current++
    setSelecting(false)
    selectedRef.current = created.id
    setProject(created)
    setView('studio')
    setStep('idea')
    setSelectedIds([])
    setMultiSelect(false)
    setFilter('all')
    setMaterialFocus(undefined)
    setWechatField(undefined)
    localStorage.setItem('emoji-studio-project', created.id)
  }

  async function createProject() {
    setAction('create')
    try {
      const created = await post<Project>('/projects', {
        name: newName.trim() || undefined,
        count: newCount,
        textMode: newTextOnly ? 'text-only' : 'none',
        wechatMode: newWechatMode,
        wechatAppreciationIds: newWechatMode ? newAppreciationIds : [],
      })
      openCreatedProject(created)
      setShowCreate(false)
      setNewName('')
      setNewWechatMode(false)
      setNewAppreciationIds([])
      await refreshList()
      notify(newTextOnly ? '纯文字表情包已创建，可以直接生成或修改文案。' : '表情包已创建。')
    } catch (failure) {
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  async function manageProject(item: ProjectSummary, kind: 'trash' | 'restore' | 'copy' | 'purge') {
    setProjectError('')
    if (kind === 'copy') {
      setCopyName(`${item.name.slice(0, 17)} 副本`)
      setProjectDialog({ kind, item })
      return
    }
    if (kind === 'purge') {
      setProjectDialog({ kind, item })
      return
    }
    setAction('manage')
    try {
      await post(`/projects/${item.id}/${kind}`)
      if (kind === 'trash' && selectedRef.current === item.id) {
        selectedRef.current = ''
        localStorage.removeItem('emoji-studio-project')
        setProject(null)
        setView('library')
        setDetail(null)
      }
      await refreshList()
      notify(kind === 'trash' ? '作品已移入回收站，可在回收站恢复。' : '作品已恢复。')
    } catch (failure) {
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  async function backupProject(item: ProjectSummary) {
    setAction('backup')
    notify('正在打包工程备份…')
    try {
      await flushPlanDraft(item.id)
      await downloadFile(`/api/projects/${item.id}/backup`, item.name + '.memeforge.zip')
      notify('工程备份已下载。')
    } catch (failure) {
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  async function importProject(file: File) {
    setAction('import')
    try {
      const imported = await api<Project>('/project-backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: file,
      })
      selectedRef.current = imported.id
      localStorage.setItem('emoji-studio-project', imported.id)
      setProject(imported)
      setView('studio')
      setStep(resumeStep(imported))
      setFilter('all')
      setSelectedIds([])
      setMultiSelect(false)
      setWechatField(undefined)
      setShowProjectImport(false)
      void refreshList().catch(() => {})
      notify('已导入为新作品。')
    } finally {
      setAction('')
    }
  }

  async function confirmProjectAction() {
    if (!projectDialog) return
    const { kind, item } = projectDialog
    setAction('manage')
    setProjectError('')
    try {
      if (kind === 'copy') {
        const copied = await post<Project>(`/projects/${item.id}/copy`, { name: copyName.trim() })
        selectedRef.current = copied.id
        localStorage.setItem('emoji-studio-project', copied.id)
        setProject(copied)
        setView('studio')
        setStep('idea')
        setFilter('all')
        setDetail(null)
        setMultiSelect(false)
        setSelectedIds([])
      } else {
        await api(`/projects/${item.id}`, { method: 'DELETE' })
        sessionStorage.removeItem(`meme-forge-plan-draft:${item.id}`)
        try {
          localStorage.removeItem(stepStorageKey(item.id))
        } catch {
          // A remembered step of a deleted work is disposable.
        }
      }
      setProjectDialog(null)
      await refreshList()
      notify(kind === 'copy' ? '已复制为新作品。' : '作品已永久删除。')
    } catch (failure) {
      setProjectError((failure as Error).message)
    } finally {
      setAction('')
    }
  }

  async function savePlan(plan: Plan, revision: number, draftId?: string) {
    if (!project) return
    setAction('plan')
    try {
      const loaded = await api<Project>(`/projects/${project.id}/plan`, {
        method: 'PUT',
        headers: {
          'If-Match': `"${revision}"`,
          ...(draftId && { 'X-Meme-Forge-Plan-Draft': draftId }),
        },
        body: JSON.stringify(plan),
      })
      acceptProject(loaded)
      void refreshList().catch(() => {})
      notify('需求清单已保存。')
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409 && failure.data.project)
        acceptProject(failure.data.project as Project)
      throw failure
    } finally {
      setAction('')
    }
  }

  async function applyPlan(plan: Plan) {
    if (!project) return
    await savePlan(plan, project.planRevision)
    setStep('idea')
  }

  async function sendMessage(message: string): Promise<boolean> {
    if (!project || busy || sending.current.has(project.id)) return false
    const id = project.id
    const submitted = chatDrafts[id]
    if (!submitted || submitted.text.trim() !== message) return false
    const cleared = { text: '' }
    sending.current.add(id)
    setChatDrafts((current) =>
      current[id] === submitted ? { ...current, [id]: cleared } : current,
    )
    setProject((current) => (current?.id === id ? { ...current, chatting: true } : current))
    try {
      acceptProject(
        await post<Project>(`/projects/${id}/chat`, {
          message,
          revision: project.revision,
          settingsVersion: settings?.version,
        }),
      )
      return true
    } catch (failure) {
      setChatDrafts((current) =>
        current[id] === cleared ? { ...current, [id]: submitted } : current,
      )
      if (failure instanceof ApiError && failure.data.project)
        acceptProject(failure.data.project as Project)
      else setProject((current) => (current?.id === id ? { ...current, chatting: false } : current))
      notify((failure as Error).message, true)
      return false
    } finally {
      sending.current.delete(id)
    }
  }

  async function uploadReferences(files: FileList) {
    if (!project) return
    const toUpload = Array.from(files)
    const id = project.id
    setAction('upload')
    try {
      if (toUpload.length + project.references.length > 3) throw new Error('最多上传 3 张参考图。')
      for (const file of toUpload) {
        const dataUrl = await readImageFile(file)
        acceptProject(await post<Project>(`/projects/${id}/references`, { dataUrl }))
      }
      notify('参考图已添加。')
    } catch (failure) {
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  async function removeReference(assetId: string) {
    if (!project) return
    setAction('reference')
    try {
      acceptProject(
        await api<Project>(`/projects/${project.id}/references/${assetId}`, { method: 'DELETE' }),
      )
    } catch (failure) {
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  async function lockCharacter(portraitId: string, locked: boolean) {
    if (!project) return
    setAction('lock')
    try {
      acceptProject(await post<Project>(`/projects/${project.id}/lock`, { portraitId, locked }))
      notify(locked ? '角色已锁定，可以开始生成整套表情。' : '角色已解锁，可以调整设定。')
    } catch (failure) {
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  const requestGeneration = useCallback(
    (parameters: JobParameters) => {
      if (busy) {
        notify('请等当前任务完成，或先取消任务。')
        return
      }
      setGeneration(parameters)
    },
    [busy, notify],
  )
  const openSticker = useCallback((id: string) => setDetail(id), [])
  const toggleSticker = useCallback(
    (id: string) =>
      setSelectedIds((current) =>
        current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
      ),
    [],
  )
  const redrawSticker = useCallback(
    (id: string) => requestGeneration({ kind: 'stickers', ids: [id] }),
    [requestGeneration],
  )

  async function changeWechatMode(enabled: boolean, appreciationIds?: string[]) {
    if (!project || busy) return
    setAction('wechat-mode')
    try {
      acceptProject(
        await put<Project>(`/projects/${project.id}/wechat-mode`, { enabled, appreciationIds }),
      )
    } catch (failure) {
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  async function startJob(parameters: JobParameters, estimateId: string) {
    if (!project) return
    const result = await post<{ job: Job; project: Project }>(`/projects/${project.id}/jobs`, {
      ...parameters,
      estimateId,
    })
    if (selectedRef.current !== project.id) return
    if (result.job.kind === 'gif' && result.job.total === 1) gifPreviewJob.current = result.job.id
    acceptProject(result.project)
    setSelectedIds([])
    setMultiSelect(false)
    setStep(parameters.kind === 'portrait' ? 'portrait' : parameters.kind)
  }

  async function saveCaptions(
    settings: CaptionSettings | null,
    base: CaptionEditBase,
    stickerId?: string,
  ) {
    if (!project) throw new Error('请重新打开作品。')
    const saved = await put<Project>(`/projects/${project.id}/captions`, {
      stickerId,
      settings,
      base,
    })
    acceptProject(saved)
    notify('已保存字幕设置。')
    return saved
  }

  async function cancelJob(job = activeJob) {
    if (!project || !job) return
    try {
      const latest = await post<Project>(`/projects/${project.id}/jobs/${job.id}/cancel`)
      acceptProject(latest)
      const cancelled = latest.jobs.find(({ id }) => id === job.id)
      notify(
        cancelled?.cancelling
          ? '正在取消任务，已完成的素材会保留。'
          : cancelled?.status === 'cancelled'
            ? '任务已取消。'
            : '任务结果已提交，已保留完成的素材。',
      )
    } catch (failure) {
      notify((failure as Error).message, true)
    }
  }

  function resumeJob(job: Job) {
    if (!project || busy) return
    setGeneration({ projectId: project.id, resume: job })
  }

  async function restoreSticker(asset: Asset) {
    if (!project || !detail) return
    acceptProject(
      await post<Project>(`/projects/${project.id}/stickers/${detail}/versions/${asset.id}`),
    )
    notify('已选择这个历史版本。')
  }

  async function confirmMaterial(id: string) {
    if (!project?.materials[id] || busy) return
    setAction('confirm-material')
    try {
      acceptProject(
        await post<Project>(`/projects/${project.id}/materials/${id}/confirm`, {
          assetId: project.materials[id].id,
          revision: project.revision,
        }),
      )
      notify('已确认当前图片的微信用途，可重新检查投稿素材。')
    } catch (failure) {
      if (failure instanceof ApiError && failure.data.project)
        acceptProject(failure.data.project as Project)
      notify((failure as Error).message, true)
    } finally {
      setAction('')
    }
  }

  async function restoreMaterial(id: string, versionId: string) {
    if (!project || busy) throw new Error('正在处理作品，请稍后再试。')
    setAction('restore-material')
    try {
      const updated = await post<Project>(
        `/projects/${project.id}/materials/${id}/versions/${versionId}`,
        { assetId: project.materials[id]?.id ?? null, revision: project.revision },
      )
      acceptProject(updated)
      notify('已恢复这版物料，原图保留在历史版本中。')
      void refreshList().catch(() => {})
    } finally {
      setAction('')
    }
  }

  async function editGif(asset: Asset, edit: GifEdit) {
    if (!project || !detail) return
    acceptProject(
      await put<Project>(`/projects/${project.id}/stickers/${detail}/gif-frames`, {
        assetId: asset.id,
        ...edit,
      }),
    )
    notify('已保存新的 GIF 版本。')
  }

  async function repairSticker(repair: StickerRepair) {
    if (!project || !detail) return
    setAction('repair')
    try {
      acceptProject(
        await post<Project>(`/projects/${project.id}/stickers/${detail}/repair`, repair),
      )
      notify('已检查并保存表情。')
      void refreshList().catch(() => {})
    } catch (failure) {
      if (failure instanceof ApiError && failure.data.project)
        acceptProject(failure.data.project as Project)
      throw failure
    } finally {
      setAction('')
    }
  }

  if (!initialized.current && (bootError || service === 'offline'))
    return (
      <div className="boot-screen">
        <ImagePlus aria-hidden="true" size={34} />
        <h1>工作台还没有准备好</h1>
        <p role="status">
          {service === 'offline' ? '本地服务连接中断，正在自动重连。' : bootError}
        </p>
        <button
          className="button primary"
          onClick={() => {
            checkService()
            setBootstrapAttempt((attempt) => attempt + 1)
          }}
        >
          重新连接
        </button>
      </div>
    )
  if (!settings || booting)
    return (
      <div className="boot-screen">
        <span className="brand-symbol">
          <Sparkles aria-hidden="true" size={27} />
        </span>
        <h1>Meme Forge</h1>
        <p>
          <LoaderCircle aria-hidden="true" size={18} className="spin" />
          正在准备你的创作空间…
        </p>
      </div>
    )

  const completed =
    project?.plan.stickers.filter(
      (item) => project.stickers[item.id]?.png && !project.stickers[item.id].stale,
    ).length ?? 0
  const gifCount =
    project?.plan.stickers.filter(
      (item) =>
        project.stickers[item.id]?.gif &&
        !project.stickers[item.id].gifStale &&
        !project.stickers[item.id].stale,
    ).length ?? 0
  const wechatProfile =
    (project && wechatTargets[project.id]) || (gifCount > 0 ? 'wechat-animated' : 'wechat-static')
  const pendingWechat = project?.wechatMode
    ? specs.filter(
        ({ id, wechat }) =>
          (wechat.required || project.wechatAppreciationIds?.includes(id)) &&
          !materialReady(project.materials[id], true),
      )
    : []
  const pendingWechatMaterials = pendingWechat.length
  const onlyWechatMaterials =
    step === 'stickers' &&
    !selectedIds.length &&
    completed === project?.plan.count &&
    pendingWechatMaterials > 0
  const stepComplete = project
    ? [
        Boolean(project.plan.character),
        project.plan.textMode === 'text-only' || project.characterLocked,
        completed === project.plan.count,
        gifCount > 0,
        project.wechatMode
          ? !pendingWechat.some(({ wechat }) => wechat.required)
          : specs.every((spec) => project.materials[spec.id] && !project.materials[spec.id].stale),
      ]
    : []
  const validPngIds =
    project?.plan.stickers
      .filter((item) => project.stickers[item.id]?.png && !project.stickers[item.id].stale)
      .map((item) => item.id) ?? []
  const pendingGifIds = validPngIds.filter((id) => {
    const sticker = project?.stickers[id]
    return !sticker?.gif || sticker.gifStale
  })
  const trialJob = project?.jobs.find(
    (job): job is Exclude<Job, { kind: 'suite' }> =>
      job.kind === 'gif' && Boolean(job.parameters.trialIds),
  )
  const lastSuite = project?.jobs.find((job) => job.kind === 'suite')
  const openSuite = (job?: Job) => {
    if (project) setSuite({ projectId: project.id, jobId: job?.id })
  }
  const trialIds = trialJob?.parameters.trialIds ?? []
  const trialItems = project?.plan.stickers.filter(({ id }) => trialIds.includes(id)) ?? []
  const trialReady =
    trialJob?.status === 'completed' &&
    trialItems.length === trialIds.length &&
    trialItems.every(({ id }) => validPngIds.includes(id) && !pendingGifIds.includes(id))
  const remainingAfterTrial = pendingGifIds.filter((id) => !trialIds.includes(id))
  const shownStickers =
    project?.plan.stickers.filter(
      (item) =>
        filter !== 'gif' || (project.stickers[item.id]?.gif && !project.stickers[item.id].gifStale),
    ) ?? []
  const imageConfigured = settings.canDraw
  let connectionStatus = '待连接模型'
  if (settings.canPlan && imageConfigured) connectionStatus = '模型已配置'
  else if (settings.canPlan) connectionStatus = 'LLM 已配置'
  else if (imageConfigured) connectionStatus = '生图已配置'
  const lastJob = project?.jobs[0]
  const failedItems =
    (!activeJob && lastJob?.items.filter((item) => item.status === 'failed')) || []
  const changeView = (next: View) => {
    navigation.current++
    setSelecting(false)
    setView(project ? next : 'library')
    setMobileNav(false)
    if (next === 'library') void refreshList().catch(() => {})
  }
  const changeStep = (next: Step) => {
    setStep(next)
    setFilter('all')
    setMultiSelect(false)
    setSelectedIds([])
  }
  const selectWechatProfile = (profile: WechatProfile) => {
    if (project?.wechatMode) setWechatTargets((current) => ({ ...current, [project.id]: profile }))
  }
  const openFinding = (finding: Finding) => {
    if (!project) return
    setSuite(null)
    setView('studio')
    if (finding.format === 'material') {
      setMaterialFocus(finding.id)
      changeStep('materials')
    } else {
      changeStep(finding.format === 'gif' ? 'gif' : 'stickers')
      setDetailSelection({ projectId: project.id, stickerId: finding.id, frame: finding.frame })
    }
  }
  const resolveExportIssue = (path: string) => {
    setShowExport(null)
    setView('studio')
    const sticker = /^(?:main|thumb)\/([0-9]{2})(?:[.-])/.exec(path)
    const keyword = /^wechat-keywords\/([0-9]{2})$/.exec(path)
    if (sticker) {
      changeStep(path.endsWith('.gif') ? 'gif' : 'stickers')
      setDetail(sticker[1])
    } else if (keyword || path === 'introduction.txt') {
      setWechatField(keyword?.[1] ?? 'title')
      changeStep('idea')
    } else {
      setMaterialFocus(specs.find(({ filename }) => filename === path)?.id)
      changeStep('materials')
    }
  }

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        跳到创作区域
      </a>
      <WorkspaceNavigation open={mobileNav} onClose={closeNavigation} opener={menuTrigger}>
        <a className="brand" href="/" aria-label="Meme Forge 首页">
          <img src="/favicon.svg" alt="" width={38} height={38} />
          <span>
            Meme Forge<small>表情工坊</small>
          </span>
        </a>
        <button className="new-pack-button" onClick={() => openCreate()}>
          <Plus aria-hidden="true" size={18} />
          新建表情包
        </button>
        <span className="nav-caption">创作空间</span>
        <nav aria-label="主导航">
          <button
            className={view === 'studio' ? 'active' : ''}
            onClick={() => changeView('studio')}
          >
            <WandSparkles aria-hidden="true" size={19} />
            创作工作台{view === 'studio' && <span className="nav-dot" />}
          </button>
          <button
            className={view === 'library' ? 'active' : ''}
            onClick={() => changeView('library')}
          >
            <FolderHeart aria-hidden="true" size={19} />
            我的表情包<span className="nav-count">{projects.length}</span>
          </button>
          <button
            onClick={() => {
              setMobileNav(false)
              setCharacters('browse')
            }}
          >
            <ContactRound aria-hidden="true" size={19} />
            角色库
          </button>
          <button
            onClick={() => {
              setMobileNav(false)
              setShowQuickGif(true)
            }}
          >
            <Clapperboard aria-hidden="true" size={19} />
            单张动图
          </button>
          <button
            className={view === 'activity' ? 'active' : ''}
            disabled={!project}
            onClick={() => changeView('activity')}
          >
            <History aria-hidden="true" size={19} />
            生成记录
          </button>
        </nav>
        <div className="sidebar-divider" />
        <span className="nav-caption recent-caption">
          最近创作
          <button
            className="icon-button"
            aria-label="查看所有作品"
            onClick={() => changeView('library')}
          >
            <MoreHorizontal aria-hidden="true" size={16} />
          </button>
        </span>
        <div className="recent-projects">
          {projects.slice(0, 5).map((item) => (
            <button
              key={item.id}
              className={item.id === project?.id ? 'selected' : ''}
              onClick={() => void selectProject(item.id)}
            >
              <span className="recent-thumbnail">
                {item.previews?.[0] || item.portrait ? (
                  <img src={item.previews?.[0] || item.portrait || ''} alt="" />
                ) : (
                  <ImagePlus aria-hidden="true" size={18} />
                )}
              </span>
              <span>
                {item.name}
                <small>
                  {item.completed}/{item.count} 张{item.isDemo ? ' · 演示' : ''}
                </small>
              </span>
            </button>
          ))}
        </div>
        <div className="sidebar-bottom">
          <button className="sidebar-settings" onClick={() => setShowSettings(true)}>
            <Settings2 aria-hidden="true" size={18} />
            模型连接
          </button>
          <button className="sidebar-settings" onClick={() => setWebdavDialog({})}>
            <Cloud aria-hidden="true" size={18} />
            WebDAV 同步
          </button>
          <button className="sidebar-settings" onClick={() => setShowHelp(true)}>
            <CircleHelp aria-hidden="true" size={18} />
            创作小指南
          </button>
          <div className="local-profile">
            <span>我</span>
            <div>
              个人创作空间<small>作品保存在本机</small>
            </div>
            <LockKeyhole aria-hidden="true" size={14} />
          </div>
        </div>
      </WorkspaceNavigation>
      <div className="app-body">
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="icon-button mobile-menu"
              ref={menuTrigger}
              aria-expanded={mobileNav}
              aria-controls="workspace-navigation"
              aria-haspopup="dialog"
              aria-label="打开导航"
              onClick={() => setMobileNav(true)}
            >
              <Menu aria-hidden="true" size={21} />
            </button>
            <span>创作空间</span>
            <ChevronRight aria-hidden="true" size={13} />
            <strong>
              {view === 'studio' ? '创作工作台' : view === 'library' ? '我的表情包' : '生成记录'}
            </strong>
          </div>
          <div className="topbar-right">
            {service === 'online' && <span className="service-state">服务在线</span>}
            <button
              className={`model-status ${imageConfigured || settings.canPlan ? '' : 'unconfigured'}`}
              onClick={() => setShowSettings(true)}
            >
              <span className="status-dot" />
              {connectionStatus}
              <Settings2 aria-hidden="true" size={13} />
            </button>
            <span className="topbar-private">
              <LockKeyhole aria-hidden="true" size={13} />
              本地工作台
            </span>
          </div>
        </header>
        {(service === 'offline' || bootError) && (
          <div className="service-banner" role="status">
            <WifiOff aria-hidden="true" size={18} />
            <span>
              {service === 'offline'
                ? '与本地服务断开，正在自动重连。连接后会重新读取当前作品和任务。'
                : '重新读取作品和任务暂未完成，正在重试。'}
            </span>
            <button
              className="text-button"
              onClick={() => {
                checkService()
                if (service === 'online') setBootstrapAttempt((attempt) => attempt + 1)
              }}
            >
              立即重试
            </button>
          </div>
        )}
        <main
          id="main-content"
          tabIndex={-1}
          aria-busy={selecting || undefined}
          className={`main-content ${view !== 'studio' ? 'full-view' : ''}`}
        >
          {view === 'library' || !project ? (
            <LibraryView
              unavailable={unavailable}
              projects={projects}
              trash={trash}
              imageConfigured={imageConfigured}
              busy={Boolean(action) || service === 'offline'}
              onSelect={(id) => void selectProject(id)}
              onCreate={() => openCreate()}
              onCreateText={() => openCreate(true)}
              onConnect={() => setShowSettings(true)}
              onBackup={(item) => void backupProject(item)}
              onImport={() => setShowProjectImport(true)}
              onWebdav={(id) => setWebdavDialog({ id })}
              onManage={(item, kind) => void manageProject(item, kind)}
            />
          ) : view === 'activity' ? (
            <ActivityView
              project={project}
              busy={busy}
              onRetry={requestGeneration}
              onResume={resumeJob}
              onSuite={openSuite}
              onCancel={(job) => void cancelJob(job)}
              onStudio={() => changeView('studio')}
            />
          ) : (
            <>
              <div className="workspace-heading">
                <div>
                  <div className="workspace-eyebrow">
                    <span>我的表情包</span>
                    <ChevronRight aria-hidden="true" size={12} />
                    <span>{project.isDemo ? '演示作品' : '原创作品'}</span>
                  </div>
                  <div className="workspace-title">
                    <h1>{project.plan.name}</h1>
                    <span className="pack-status">
                      {completed === project.plan.count ? (
                        <CheckCircle2 aria-hidden="true" size={12} />
                      ) : project.characterLocked ? (
                        <LockKeyhole aria-hidden="true" size={12} />
                      ) : (
                        <span className="tiny-dot" />
                      )}
                      {completed === project.plan.count
                        ? gifCount === project.plan.count && stepComplete[4]
                          ? '整套可导出'
                          : '静态图可导出'
                        : project.characterLocked
                          ? '已定妆'
                          : '草稿'}
                    </span>
                  </div>
                  <p>
                    静态 {completed}/{project.plan.count} · GIF {gifCount}/{project.plan.count} ·{' '}
                    {project.plan.textMode === 'text-only'
                      ? '纯文字表情'
                      : project.characterLocked
                        ? '角色已定妆'
                        : '等待定妆'}
                  </p>
                </div>
                <div className="workspace-actions">
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() => openSuite(lastSuite)}
                  >
                    <WandSparkles aria-hidden="true" size={16} />
                    批量生成
                  </button>
                  <button className="button secondary" onClick={() => changeStep('idea')}>
                    <Settings2 aria-hidden="true" size={16} />
                    需求清单
                  </button>
                  {completed ? (
                    <button className="button secondary" onClick={() => setShowExport('project')}>
                      <Download aria-hidden="true" size={16} />
                      导出素材包
                    </button>
                  ) : (
                    <button
                      className="button secondary"
                      onClick={() =>
                        changeStep(
                          step === 'idea'
                            ? project.plan.textMode === 'text-only'
                              ? 'stickers'
                              : project.characterLocked
                                ? 'stickers'
                                : project.plan.character || project.references.length
                                  ? 'portrait'
                                  : 'idea'
                            : step === 'portrait'
                              ? 'stickers'
                              : step === 'stickers'
                                ? 'gif'
                                : 'materials',
                        )
                      }
                    >
                      <ArrowRight aria-hidden="true" size={16} />
                      继续制作
                    </button>
                  )}
                </div>
              </div>
              <div className={`studio-layout ${chatOpen ? '' : 'chat-collapsed'}`}>
                <div className="creative-canvas">
                  <nav className="workflow-steps" aria-label="表情包创作步骤">
                    {STEPS.map((item, index) => (
                      <button
                        key={item.id}
                        className={`${step === item.id ? 'active' : ''} ${stepComplete[index] ? 'complete' : ''}`}
                        aria-current={step === item.id ? 'step' : undefined}
                        onClick={() => changeStep(item.id)}
                      >
                        <span className="step-number">
                          {stepComplete[index] && step !== item.id ? (
                            <Check aria-hidden="true" size={13} />
                          ) : (
                            index + 1
                          )}
                        </span>
                        <span className="step-label">{item.label}</span>
                        <span className="step-label-short">{item.short}</span>
                        {index < STEPS.length - 1 && (
                          <ChevronRight aria-hidden="true" size={13} className="step-chevron" />
                        )}
                      </button>
                    ))}
                  </nav>
                  {activeJob && (
                    <div className="active-job" role="status">
                      <LoaderCircle aria-hidden="true" className="spin" size={19} />
                      <div>
                        <strong>
                          {jobName(activeJob)}
                          {JOB_STATES[activeJob.status]} · {activeJob.progress}/{activeJob.total}
                        </strong>
                        <small>
                          {activeJob.items.find((item) => item.status === 'running')?.detail ||
                            activeJob.items.find((item) => item.status === 'running')?.label ||
                            '每完成一项就保存，关闭页面也能稍后回来查看。'}
                        </small>
                        <progress value={activeJob.progress} max={activeJob.total} />
                      </div>
                      <button
                        className="button small secondary"
                        disabled={activeJob.cancelling || service === 'offline'}
                        onClick={() => void cancelJob()}
                      >
                        {activeJob.cancelling ? '取消中…' : '取消任务'}
                      </button>
                    </div>
                  )}
                  {!!project.repairCandidates?.length && !activeJob && (
                    <div className="suite-status" role="status">
                      <span>
                        {project.repairCandidates.length} 份返工候选待比较 · 当前仍使用原稿
                      </span>
                      <button className="text-button" onClick={() => openSuite(lastSuite)}>
                        比较候选 <ArrowRight size={15} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  {lastJob?.kind === 'suite' &&
                    !activeJob &&
                    (!project.repairCandidates?.length || lastJob.status !== 'completed') && (
                      <div className="suite-status" role="status">
                        <span>
                          {jobName(lastJob)} · {JOB_STATES[lastJob.status]} · {lastJob.calls} 次调用
                          {lastJob.findings?.length
                            ? ' · ' + lastJob.findings.length + ' 条建议'
                            : ''}
                        </span>
                        <button className="text-button" onClick={() => openSuite(lastJob)}>
                          {lastJob.status !== 'completed'
                            ? '核对剩余任务'
                            : lastJob.parameters.custom
                              ? '查看对比稿任务'
                              : lastJob.parameters.mode === 'trial'
                                ? '查看试做结果'
                                : '查看质检报告'}
                          <ArrowRight size={15} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  {lastJob && lastJob.kind !== 'suite' && failedItems.length > 0 && (
                    <div className="failed-job" role="status">
                      <span>
                        {failedItems.length} 项生成未完成。{lastJob?.error}
                      </span>
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() =>
                          lastJob.interrupted
                            ? void resumeJob(lastJob)
                            : requestGeneration(retryJobParameters(lastJob, failedItems))
                        }
                      >
                        <RotateCcw aria-hidden="true" size={14} />
                        {lastJob.interrupted ? '续跑未完成项' : '重试失败项'}
                      </button>
                    </div>
                  )}
                  {project.wechatMode && (
                    <WechatPreflight
                      projectId={project.id}
                      revision={project.revision}
                      profile={wechatProfile}
                      paused={busy || Boolean(showExport)}
                      onProfileChange={selectWechatProfile}
                      onResolve={resolveExportIssue}
                      onExport={() => setShowExport('project')}
                    />
                  )}
                  {step === 'idea' ? (
                    <PlanEditor
                      wechatField={wechatField}
                      onWechatFieldFocus={() => setWechatField(undefined)}
                      key={project.id}
                      project={project}
                      busy={busy}
                      onSave={savePlan}
                      onDraftUpdate={acceptProject}
                      onUpload={uploadReferences}
                      onRemoveReference={(id) => void removeReference(id)}
                      onGenerate={() =>
                        requestGeneration({
                          kind: project.plan.textMode === 'text-only' ? 'stickers' : 'portrait',
                        })
                      }
                    />
                  ) : step === 'portrait' ? (
                    <PortraitPanel
                      project={project}
                      busy={busy}
                      background={background}
                      onGenerate={() => requestGeneration({ kind: 'portrait' })}
                      onLock={(id, locked) => void lockCharacter(id, locked)}
                      onSaveCharacter={() => setCharacters('save')}
                      onEdit={() => changeStep('idea')}
                      onSkip={() => changeStep('stickers')}
                    />
                  ) : step === 'materials' ? (
                    <MaterialsPanel
                      project={project}
                      specs={specs}
                      busy={busy}
                      focusMaterial={materialFocus}
                      onMaterialFocused={() => setMaterialFocus(undefined)}
                      onConfirmMaterial={(id) => void confirmMaterial(id)}
                      onRestoreMaterial={restoreMaterial}
                      onProjectChange={acceptProject}
                      onGenerate={requestGeneration}
                      onExport={() => setShowExport('project')}
                      onWechatModeChange={(enabled, ids) => void changeWechatMode(enabled, ids)}
                    />
                  ) : (
                    <section className="sticker-section">
                      <header className="gallery-heading">
                        <div>
                          <h2>
                            {step === 'gif' ? '动图制作' : '整套生成'}
                            <span>
                              {step === 'gif'
                                ? `${gifCount} 个 GIF`
                                : `${completed}/${project.plan.count}`}
                            </span>
                          </h2>
                          <p>
                            {step === 'gif'
                              ? '选择表情，分别设计起手、动作、强调和回环。'
                              : pendingWechatMaterials
                                ? `整套生成将一并补齐 ${pendingWechatMaterials} 项微信物料。`
                                : '点击任意一张，可以单独重绘、转动图或下载。'}
                          </p>
                        </div>
                        <button
                          className="button primary"
                          disabled={
                            busy ||
                            (step === 'gif' &&
                              (!(selectedIds.length || pendingGifIds.length) ||
                                (!project.characterLocked &&
                                  project.plan.textMode !== 'text-only'))) ||
                            (step === 'stickers' &&
                              !project.characterLocked &&
                              project.plan.textMode !== 'text-only')
                          }
                          onClick={() => {
                            if (onlyWechatMaterials) {
                              requestGeneration({ kind: 'materials', materialMode: 'wechat' })
                            } else
                              requestGeneration({
                                kind: step === 'gif' ? 'gif' : 'stickers',
                                ids: selectedIds.length
                                  ? selectedIds
                                  : step === 'gif'
                                    ? pendingGifIds
                                    : completed === project.plan.count
                                      ? project.plan.stickers.map((item) => item.id)
                                      : undefined,
                              })
                          }}
                        >
                          {step === 'gif' ? (
                            <Clapperboard aria-hidden="true" size={16} />
                          ) : (
                            <Sparkles aria-hidden="true" size={16} />
                          )}
                          {step === 'gif'
                            ? selectedIds.length
                              ? `制作 ${selectedIds.length} 张动图`
                              : pendingGifIds.length
                                ? `制作 ${pendingGifIds.length} 张待生成动图`
                                : '动图已生成'
                            : selectedIds.length
                              ? `生成 ${selectedIds.length} 张`
                              : onlyWechatMaterials
                                ? '补齐微信物料'
                                : completed === project.plan.count
                                  ? '重绘整套'
                                  : pendingWechatMaterials
                                    ? '生成表情与物料'
                                    : `生成 ${project.plan.count - completed} 张表情`}
                        </button>
                      </header>
                      {step === 'gif' && validPngIds.length >= 2 && (
                        <section className="gif-trial-panel" aria-label="动图试跑">
                          <div className="studio-panel-heading">
                            <div>
                              <h3>小批量试跑</h3>
                              <p>先做 2–3 张，在聊天气泡大小下确认动作和循环。</p>
                            </div>
                            <button
                              className="button small secondary"
                              disabled={
                                busy ||
                                (!project.characterLocked && project.plan.textMode !== 'text-only')
                              }
                              onClick={() => {
                                const candidates =
                                  pendingGifIds.length >= 2 ? pendingGifIds : validPngIds
                                const ids = [
                                  ...new Set([
                                    candidates[0],
                                    candidates[Math.floor(candidates.length / 2)],
                                    candidates[candidates.length - 1],
                                  ]),
                                ]
                                requestGeneration({ kind: 'gif', ids, trialIds: ids })
                              }}
                            >
                              {trialJob ? '重新选择试跑' : '选择试跑表情'}
                            </button>
                          </div>
                          {trialItems.length > 0 && (
                            <div className="gif-trial-previews">
                              {trialItems.map((item) => {
                                const state = project.stickers[item.id]
                                const gif =
                                  state?.gif && !state.gifStale && !state.stale
                                    ? state.gif
                                    : undefined
                                const preview = playGifs ? gif : state?.png
                                return (
                                  <button
                                    className="gif-trial-preview"
                                    key={item.id}
                                    disabled={!gif}
                                    aria-label={`检查 ${item.id} ${item.label} 的 GIF`}
                                    onClick={() => setDetail(item.id)}
                                  >
                                    {gif && preview ? (
                                      <img
                                        src={stickerArtworkUrl(preview)}
                                        width={72}
                                        height={72}
                                        alt=""
                                      />
                                    ) : (
                                      <span className="gif-trial-empty">待生成</span>
                                    )}
                                    <small>
                                      {item.id} {item.label}
                                    </small>
                                  </button>
                                )
                              })}
                            </div>
                          )}
                          {trialReady && trialJob && remainingAfterTrial.length > 0 && (
                            <button
                              className="button small primary"
                              disabled={busy}
                              onClick={() =>
                                requestGeneration({
                                  ...trialJob.parameters,
                                  ids: remainingAfterTrial,
                                  trialIds: undefined,
                                  action: '',
                                  autoPlan: false,
                                })
                              }
                            >
                              继续生成其余 {remainingAfterTrial.length} 张
                              <ArrowRight aria-hidden="true" size={14} />
                            </button>
                          )}
                        </section>
                      )}
                      {!project.characterLocked && project.plan.textMode !== 'text-only' && (
                        <div className="unlock-notice">
                          <LockKeyhole aria-hidden="true" size={17} />
                          <span>先锁定角色，整套表情才能保持一致。</span>
                          <button className="text-button" onClick={() => changeStep('portrait')}>
                            去定妆
                            <ArrowRight aria-hidden="true" size={13} />
                          </button>
                        </div>
                      )}
                      <div className="gallery-toolbar">
                        <div className="gallery-filters" role="group" aria-label="表情格式筛选">
                          <button
                            className={filter === 'all' ? 'active' : ''}
                            aria-pressed={filter === 'all'}
                            onClick={() => setFilter('all')}
                          >
                            全部表情<span>{project.plan.count}</span>
                          </button>
                          <button
                            className={filter === 'png' ? 'active' : ''}
                            aria-pressed={filter === 'png'}
                            onClick={() => setFilter('png')}
                          >
                            静态
                          </button>
                          <button
                            className={filter === 'gif' ? 'active' : ''}
                            aria-pressed={filter === 'gif'}
                            onClick={() => setFilter('gif')}
                          >
                            GIF 动图<span>{gifCount}</span>
                          </button>
                        </div>
                        <div className="gallery-view-controls">
                          <span>背景</span>
                          <div className="background-options" role="group" aria-label="预览背景">
                            {[
                              ['warm', '浅色背景'],
                              ['dark', '深色背景'],
                              ['grid', '透明棋盘格'],
                            ].map(([value, label]) => (
                              <button
                                className={`background-swatch ${value} ${background === value ? 'selected' : ''}`}
                                aria-label={label}
                                aria-pressed={background === value}
                                onClick={() => setBackground(value)}
                                key={value}
                              >
                                {value === 'grid' && <Grid2X2 aria-hidden="true" size={13} />}
                              </button>
                            ))}
                          </div>
                          <button
                            className={`icon-button ${multiSelect ? 'selected' : ''}`}
                            aria-label="多选表情"
                            aria-pressed={multiSelect}
                            onClick={() => {
                              setMultiSelect(!multiSelect)
                              setSelectedIds([])
                            }}
                          >
                            <LayoutGrid aria-hidden="true" size={16} />
                          </button>
                          <button
                            className={`icon-button ${playGifs ? 'selected' : ''}`}
                            aria-label={playGifs ? '暂停动图预览' : '播放动图预览'}
                            aria-pressed={playGifs}
                            onClick={() => setPlayGifs(!playGifs)}
                          >
                            <Clapperboard aria-hidden="true" size={16} />
                          </button>
                        </div>
                      </div>
                      {multiSelect && (
                        <div className="selection-toolbar">
                          <span>已选 {selectedIds.length} 张</span>
                          <button
                            className="text-button"
                            disabled={!selectedIds.length}
                            onClick={() => setShowExport('selected')}
                          >
                            <Download aria-hidden="true" size={15} /> 下载已选
                          </button>
                          <button
                            className="text-button"
                            onClick={() =>
                              setSelectedIds(
                                selectedIds.length === project.plan.count
                                  ? []
                                  : project.plan.stickers.map((item) => item.id),
                              )
                            }
                          >
                            {selectedIds.length === project.plan.count ? '取消全选' : '全选'}
                          </button>
                          <button
                            className="text-button"
                            onClick={() => {
                              setMultiSelect(false)
                              setSelectedIds([])
                            }}
                          >
                            完成选择
                          </button>
                        </div>
                      )}
                      <div className="sticker-grid">
                        {shownStickers.map((item, index) => {
                          const state = project.stickers[item.id]
                          const gif = Boolean(state?.gif && !state.gifStale)
                          const source =
                            gif && filter !== 'png' && playGifs ? state.gif : state?.png
                          const jobItem = activeJob?.items.find(
                            (candidate) =>
                              candidate.id === item.id &&
                              ['running', 'queued'].includes(candidate.status),
                          )
                          const generating = jobItem ? JOB_STATES[jobItem.status] : undefined
                          return (
                            <StickerCard
                              key={item.id}
                              id={item.id}
                              label={item.label}
                              index={index}
                              previewUrl={source ? stickerArtworkUrl(source) : undefined}
                              hasPng={Boolean(state?.png)}
                              isGif={gif}
                              frames={state?.gif?.frames}
                              stale={Boolean(state?.stale)}
                              qualityIssue={state?.qualityIssue}
                              generating={generating}
                              selected={selectedIds.includes(item.id)}
                              multiSelect={multiSelect}
                              background={background}
                              canRedraw={
                                project.characterLocked || project.plan.textMode === 'text-only'
                              }
                              busy={busy}
                              onOpen={openSticker}
                              onToggle={toggleSticker}
                              onRedraw={redrawSticker}
                            />
                          )
                        })}
                      </div>
                      {shownStickers.length === 0 && (
                        <div className="no-gif-state">
                          <Clapperboard aria-hidden="true" size={34} />
                          <h3>还没有可制作的动图</h3>
                          <p>从已有静态表情里，挑一张试试。</p>
                          <button
                            className="button secondary"
                            onClick={() => {
                              setFilter('all')
                              changeStep('gif')
                            }}
                          >
                            查看可以制作的表情
                            <ArrowRight aria-hidden="true" size={15} />
                          </button>
                        </div>
                      )}
                      <div className="gallery-footnote">
                        <span>
                          <CheckCircle2 aria-hidden="true" size={13} />
                          240 × 240 主表情 · 自动生成 120 × 120 缩略图
                        </span>
                        <span>
                          {project.isDemo ? (
                            <>
                              <FlaskConical aria-hidden="true" size={13} />
                              当前包含演示素材
                            </>
                          ) : (
                            <>
                              <LockKeyhole aria-hidden="true" size={13} />
                              作品已保存到本地
                            </>
                          )}
                        </span>
                      </div>
                      <div className="next-step-card">
                        <span className="next-step-icon">
                          {step === 'gif' ? (
                            <Layers aria-hidden="true" size={24} />
                          ) : (
                            <Clapperboard aria-hidden="true" size={24} />
                          )}
                        </span>
                        <div>
                          <h3>{step === 'gif' ? '准备上架物料' : '从已完成的静态图制作动图'}</h3>
                          <p>
                            {step === 'gif'
                              ? '封面、横幅、聊天图标和赞赏图，一起做好。'
                              : '一键加上轻动效，也能用生图模型逐帧绘制。'}
                          </p>
                        </div>
                        <button
                          className="button secondary"
                          onClick={() => changeStep(step === 'gif' ? 'materials' : 'gif')}
                        >
                          {step === 'gif' ? '准备上架物料' : '去做动图'}
                          <ArrowRight aria-hidden="true" size={15} />
                        </button>
                      </div>
                    </section>
                  )}
                </div>
                {chatOpen ? (
                  <ChatPanel
                    key={project.id}
                    input={chatDrafts[project.id]?.text ?? ''}
                    onInput={(text) =>
                      setChatDrafts((current) => ({ ...current, [project.id]: { text } }))
                    }
                    project={project}
                    settings={settings}
                    busy={busy}
                    onConnect={() => setShowSettings(true)}
                    onSend={sendMessage}
                    onApply={applyPlan}
                    onUpload={uploadReferences}
                    onCollapse={() => setChatOpen(false)}
                  />
                ) : (
                  <aside className="chat-rail">
                    <button
                      className="icon-button"
                      aria-label="展开需求助手"
                      title={
                        chatUsable
                          ? '展开需求助手'
                          : settings?.canPlan
                            ? '纯文字作品用不到需求助手'
                            : '尚未连接 LLM，需求助手暂不可用'
                      }
                      onClick={() => setChatOpen(true)}
                    >
                      <MessageCircle aria-hidden="true" size={18} />
                    </button>
                  </aside>
                )}
              </div>
            </>
          )}
        </main>
        <footer className="app-footer">
          <span>Meme Forge · 本地创作工作台</span>
          {version && <span>个人工作台 v{version}</span>}
        </footer>
      </div>
      {toast && (
        <div
          className={`toast ${toast.error ? 'error' : ''}`}
          role={toast.error ? 'alert' : 'status'}
        >
          {toast.error ? (
            <CircleHelp aria-hidden="true" size={17} />
          ) : (
            <CheckCircle2 aria-hidden="true" size={17} />
          )}
          <span>{toast.message}</span>
          <button aria-label="关闭提示" onClick={() => setToast(null)}>
            <X aria-hidden="true" size={16} />
          </button>
        </div>
      )}
      {showSettings && (
        <SettingsModal
          settings={settings}
          onLoaded={setSettings}
          onSaved={(configuration) => {
            setSettings(configuration)
            notify('模型连接已保存。')
          }}
          onClose={() => setShowSettings(false)}
        />
      )}
      {showCreate && (
        <Modal title="新建表情包" eyebrow="NEW STICKER PACK" onClose={() => setShowCreate(false)}>
          <div className="field">
            表情类型
            <div className="segmented" role="group" aria-label="表情类型">
              <button
                className={newTextOnly ? '' : 'active'}
                aria-pressed={!newTextOnly}
                onClick={() => setNewTextOnly(false)}
              >
                图像表情
              </button>
              <button
                className={newTextOnly ? 'active' : ''}
                aria-pressed={newTextOnly}
                onClick={() => setNewTextOnly(true)}
              >
                纯文字表情
              </button>
            </div>
            <small>
              {newTextOnly
                ? '直接在本机排版，可生成 PNG 和 GIF。'
                : '连接生图服务后，为同一个角色绘制整套表情。'}
            </small>
          </div>
          <label className="field">
            表情包名称<span className="optional">可稍后再定</span>
            <input
              value={newName}
              maxLength={20}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="比如：摸鱼小柴的打工日常"
              autoFocus
            />
          </label>
          <div className="field">
            表情数量
            <StickerCountPicker value={newCount} onChange={setNewCount} />
            <small>可选常用套装，也可以自定义 4–48 张。</small>
          </div>
          <WechatModeSwitch
            enabled={newWechatMode}
            onChange={setNewWechatMode}
            disabled={Boolean(action)}
          />
          {newWechatMode && (
            <WechatAppreciationOptions
              specs={specs}
              selected={newAppreciationIds}
              onChange={setNewAppreciationIds}
              disabled={Boolean(action)}
            />
          )}
          <footer className="modal-footer">
            <span>新建作品不调用模型</span>
            <button
              className="button primary"
              disabled={Boolean(action)}
              onClick={() => void createProject()}
            >
              {action === 'create' ? (
                <LoaderCircle aria-hidden="true" className="spin" size={16} />
              ) : (
                <Plus aria-hidden="true" size={16} />
              )}
              开始创作
            </button>
          </footer>
        </Modal>
      )}
      {showProjectImport && (
        <ProjectImportModal
          offline={service === 'offline'}
          onImport={importProject}
          onClose={() => setShowProjectImport(false)}
        />
      )}
      {webdavDialog && (
        <WebdavModal
          initialProjectId={webdavDialog.id}
          offline={service === 'offline'}
          onChanged={refreshAfterSync}
          onClose={() => setWebdavDialog(null)}
        />
      )}
      {project && generation && 'resume' in generation && generation.projectId === project.id && (
        <ResumeModal
          key={project.id + generation.resume.id}
          project={project}
          onProjectChange={acceptProject}
          job={generation.resume}
          onStarted={(result) => {
            if (selectedRef.current !== project.id) return
            acceptProject(result.project)
            notify(`已续跑 ${result.job.total} 个未完成项。`)
            setGeneration(null)
          }}
          onClose={() => setGeneration(null)}
        />
      )}
      {project && generation && !('resume' in generation) && (
        <GenerationModal
          key={project.id}
          project={project}
          settings={settings}
          parameters={generation}
          onConnect={() => {
            setGeneration(null)
            setShowSettings(true)
          }}
          onStart={startJob}
          onProjectChange={acceptProject}
          onClose={() => setGeneration(null)}
        />
      )}
      {project && showExport && (
        <ExportModal
          key={project.id + showExport}
          onProjectChange={acceptProject}
          project={project}
          ids={showExport === 'selected' ? selectedIds : undefined}
          initialProfile={
            showExport !== 'selected' && project.wechatMode ? wechatProfile : 'archive'
          }
          onSaveCaptions={saveCaptions}
          onWechatProfileChange={selectWechatProfile}
          onClose={() => setShowExport(null)}
          onResolve={resolveExportIssue}
        />
      )}
      {suite && project?.id === suite.projectId && (
        <SuiteModal
          key={suite.projectId}
          project={project}
          settings={settings}
          job={project.jobs.find((job) => job.id === suite.jobId)}
          busy={busy}
          onChange={acceptProject}
          onClose={() => setSuite(null)}
          onOpen={openFinding}
          onSettings={() => {
            setSuite(null)
            setShowSettings(true)
          }}
          onStep={(next, stickerId) => {
            setSuite(null)
            setView('studio')
            changeStep(next)
            if (stickerId) setDetail(stickerId)
          }}
          onStart={(updated, job) => {
            acceptProject(updated)
            setSuite(null)
            setView('studio')
            changeStep(
              job.items.some((item) => item.phase === 'portrait')
                ? 'portrait'
                : job.items.some((item) => item.phase === 'gif' || item.phase === 'repair')
                  ? 'gif'
                  : 'stickers',
            )
          }}
        />
      )}
      {characters && (
        <CharacterLibrary
          project={project}
          initialMode={characters}
          canPlan={settings.canPlan}
          settingsVersion={settings.version}
          planningModel={settings.chat.model}
          onClose={() => setCharacters(null)}
          onCreated={(created) => {
            setCharacters(null)
            openCreatedProject(created)
            void refreshList().catch(() => notify('作品已创建，暂时无法刷新列表。', true))
          }}
        />
      )}
      {showQuickGif && <QuickGifModal settings={settings} onClose={() => setShowQuickGif(false)} />}
      {project && detail && (
        <StickerDetail
          key={project.id + detail}
          project={project}
          stickerId={detail}
          initialFormat={step === 'gif' ? 'gif' : 'png'}
          initialFrame={detailSelection?.frame}
          busy={busy}
          onGenerate={(kind, note) => {
            const id = detail
            setDetail(null)
            requestGeneration({ kind, ids: [id], note })
          }}
          onRestore={restoreSticker}
          onRepair={repairSticker}
          onEditGif={editGif}
          onSaveCaptions={(settings, base) => saveCaptions(settings, base, detail)}
          onProjectChange={acceptProject}
          onClose={() => setDetail(null)}
        />
      )}
      {projectDialog && (
        <Modal
          title={projectDialog.kind === 'copy' ? '复制为新作品' : '永久删除作品'}
          onClose={() => {
            if (action !== 'manage') setProjectDialog(null)
          }}
        >
          {projectDialog.kind === 'copy' ? (
            <>
              <p className="modal-description">
                复用清单、动作设计、参考图和已采用的定妆，开始一套新表情。
              </p>
              <label className="field">
                新作品名称
                <input
                  value={copyName}
                  maxLength={20}
                  onChange={(event) => setCopyName(event.target.value)}
                  autoFocus
                />
              </label>
            </>
          ) : (
            <p className="modal-description">
              永久删除「{projectDialog.item.name}」及其原图、成品和历史记录。此操作无法撤销。
            </p>
          )}
          {projectError && (
            <p className="error-box" role="alert">
              {projectError}
            </p>
          )}
          <footer className="modal-footer">
            <button
              className="button secondary"
              disabled={action === 'manage'}
              onClick={() => setProjectDialog(null)}
            >
              取消
            </button>
            <button
              className={`button ${projectDialog.kind === 'purge' ? 'danger' : 'primary'}`}
              disabled={action === 'manage' || (projectDialog.kind === 'copy' && !copyName.trim())}
              onClick={() => void confirmProjectAction()}
            >
              {projectDialog.kind === 'copy' ? '复制作品' : '永久删除'}
            </button>
          </footer>
        </Modal>
      )}
      {showHelp && (
        <Modal title="使用说明" eyebrow="WORKFLOW GUIDE" onClose={() => setShowHelp(false)}>
          <div className="help-steps">
            {[
              [
                MessageCircle,
                '聊聊想法',
                '在右侧用 LLM 规划角色、文案和动作，也可以直接编辑需求清单。',
              ],
              [ImagePlus, '角色定妆', '生成定妆图，满意后锁定；保留历史版本，可以随时再选。'],
              [
                Square,
                '先静后动',
                '选一张静态图，描述要画的动作。也可以为多张表情分别设计分镜后批量生成。',
              ],
              [Layers, '物料与导出', '准备横幅、封面、图标和赞赏图，检查尺寸后导出 ZIP。'],
            ].map(([Icon, title, description], index) => {
              const HelpIcon = Icon as typeof MessageCircle
              return (
                <div key={index}>
                  <span>
                    <HelpIcon aria-hidden="true" size={21} />
                  </span>
                  <div>
                    <h3>{title as string}</h3>
                    <p>{description as string}</p>
                  </div>
                </div>
              )
            })}
          </div>
          <div className="privacy-note">
            <Cable aria-hidden="true" size={18} />
            <span>图像创作使用你在「模型连接」配置的生图服务。纯文字表情由本地排版。</span>
          </div>
          <footer className="modal-footer">
            <span>作品会自动保存在本机</span>
            <button className="button primary" onClick={() => setShowHelp(false)}>
              返回工作台
              <ArrowRight aria-hidden="true" size={16} />
            </button>
          </footer>
        </Modal>
      )}
    </div>
  )
}
