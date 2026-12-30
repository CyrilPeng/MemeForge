export type AnimationDesign = {
  start: string
  action: string
  peak: string
  loop: string
  pace?: 'brisk' | 'normal' | 'gentle' | 'slow'
}
export type StickerPlan = {
  id: string
  label: string
  wechatKeyword?: string
  caption: string
  prompt: string
  animation?: AnimationDesign
}
export type Plan = {
  name: string
  wechatName?: string
  character: string
  style: string
  count: number
  textMode: 'none' | 'caption' | 'text-only'
  introduction: string
  stickers: StickerPlan[]
}
export type PlanDraft = { id: string; revision: number; plan: Plan }
export type Inspection = {
  width: number
  height: number
  format: string
  transparent: boolean
  frames: number
  bytes: number
  loop?: number
  delays?: number[]
}
export type Asset = {
  id: string
  url: string
  filename: string
  bytes: number
  model: string
  demo: boolean
  createdAt: string
  inspection?: Inspection
  storyboard?: Asset
  frames?: number
  bakedCaption?: boolean
  fixedCaption?: 'fixed' | 'unknown'
  materialSource?: 'wechat' | 'general' | 'unknown'
  needsThemeConfirmation?: boolean
  sourcePngId?: string
  sourcePortraitId?: string | null
  repairSource?: RepairSource
  stale?: boolean
  wechat?: boolean
}
export type StickerState = {
  png?: Asset
  gif?: Asset
  versions: (Asset & { type: string })[]
  stale?: boolean
  gifStale?: boolean
  repairSource?: RepairSource
  qualityIssue?: string
}
export type Crop = { left: number; top: number; width: number; height: number }
export type RepairSource = { asset: Asset & { width: number; height: number }; crop: Crop }
export type StickerRepair =
  | { type: 'crop'; sourceId: string; crop: Crop }
  | { type: 'upload'; dataUrl: string }
export type FrameOffset = { x: number; y: number }
export type OffsetLimits = { left: number; right: number; up: number; down: number }
export type GifEdit = {
  delays?: number[]
  offsets?: (FrameOffset & { frame: number })[]
  replacement?: { frame: number; dataUrl: string }
}
export type SmokeResult =
  | { kind: 'chat'; model: string; plan: Plan }
  | {
      kind: 'image'
      model: string
      withReference: boolean
      inspection: Inspection
      preview: string
    }
export type Message = {
  id: string
  role: 'user' | 'assistant'
  content: string
  proposal?: Plan
  warning?: string
  error?: boolean
  demo?: boolean
  createdAt: string
}
export type JobParameters = {
  kind: 'portrait' | 'stickers' | 'gif' | 'materials'
  ids?: string[]
  trialIds?: string[]
  wechatMaterialIds?: string[]
  note?: string
  action?: string
  gifMode?: 'motion' | 'storyboard' | 'ai' | 'native'
  motion?: 'bounce' | 'sway' | 'shake'
  frames?: number
  delay?: number
  duration?: number
  autoPlan?: boolean
  materialMode?: 'compose' | 'ai' | 'wechat'
}
export type GenerationTarget = { id: string; label: string; kind?: 'materials' }
export type SuiteOptions = {
  mode: 'trial' | 'full' | 'review' | 'repair'
  animated: boolean
  frames: number
  duration?: number
  vision: boolean
  retries: number
  repairBudget?: number
  reportId?: string
  selections?: number[]
  custom?: { id: string; format: 'png' | 'gif'; assetId: string; message: string; frame?: number }
  parallel: number
  retryTrialId?: string
  brief?: string
  limit?: number
}
export type Finding = {
  id: string
  assetId: string
  source: 'local' | 'vision'
  format: 'png' | 'gif' | 'material'
  message: string
  frame?: number
  code?: 'loop' | 'jump' | 'flash' | 'object' | 'sway' | 'identity' | 'repeat' | 'other'
  confidence?: 'high' | 'medium'
  corroborated?: boolean
  ignored?: boolean
}
export type IdentityScore = {
  id: string
  assetId: string
  format: 'gif' | 'png'
  portraitId: string
  score: number
  reason: string
}
export type RepairCandidate = {
  id: string
  originalId: string
  portraitId: string
  jobId: string
  reportId?: string
  custom?: boolean
  sourceAnimation?: AnimationDesign | null
  format: Finding['format']
  method: 'frame' | 'still' | 'storyboard' | 'material'
  warnings?: Pick<Finding, 'frame' | 'code' | 'confidence' | 'message'>[]
  asset: Asset
  frame?: number
  message: string
}
export type Job = (
  | { kind: JobParameters['kind']; parameters: JobParameters }
  | { kind: 'suite'; parameters: SuiteOptions & { kind: 'suite' } }
) & {
  id: string
  findings?: Finding[]
  identities?: IdentityScore[]
  status: string
  total: number
  progress: number
  succeeded: number
  calls: number
  estimateId?: string
  estimatedCalls: number
  estimatedMode?: string
  model: string
  error?: string
  cancelling?: boolean
  interrupted?: boolean
  resumeOf?: string
  items: (GenerationTarget & { phase?: string; status: string; error?: string; detail?: string })[]
  createdAt: string
  finishedAt?: string
}
export type Usage = {
  id: string
  kind: string
  model: string
  label: string
  status: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  images: number
  createdAt: string
}
export type Project = {
  id: string
  plan: Plan
  isDemo: boolean
  isSample: boolean
  wechatMode: boolean
  wechatAppreciationIds?: string[]
  captions?: CaptionPreferences
  createdAt: string
  updatedAt: string
  revision: number
  planRevision: number
  planDraft?: PlanDraft | null
  portraits: Asset[]
  selectedPortraitId: string | null
  candidatePortraitId: string | null
  characterLocked: boolean
  references: Asset[]
  stickers: Record<string, StickerState>
  materials: Record<string, Asset>
  materialVersions?: Record<string, Asset[]>
  messages: Message[]
  jobs: Job[]
  repairCandidates?: RepairCandidate[]
  usage: Usage[]
  animationDrafts?: Record<string, AnimationDesign>
  chatting?: boolean
}
export type ProjectProgress = { revision: number; chatting: boolean; activeJobId?: string }
export type ProjectSummary = {
  id: string
  name: string
  count: number
  completed: number
  gifs: number
  textMode: Plan['textMode']
  previews: string[]
  portrait: string | null
  isDemo: boolean
  updatedAt: string
  trashedAt?: string | null
  sync?: { status: 'synced' | 'pending' | 'conflict'; syncedAt?: string }
}
export type WebdavSettings = {
  url: string
  username: string
  folder: string
  deviceName: string
  hasPassword: boolean
  connection: string
}
export type SyncState = 'active' | 'trashed' | 'deleted'
type SyncVersion = { name: string; state: SyncState; hash: string; updatedAt: string }
type CloudVersion = SyncVersion & { revision: string; deviceName: string }
export type SyncConflict = { local: SyncVersion; remote: CloudVersion }
export type SyncChoice = 'both' | 'local' | 'remote'
export type SyncLocalProject = {
  id: string
  name: string
  state: SyncState
  remoteState?: SyncState
  status: 'new' | 'synced' | 'pending' | 'conflict'
  syncedAt?: string
  conflict?: SyncConflict
}
export type SyncCatalog = {
  connection: string
  local: SyncLocalProject[]
  cloud: (CloudVersion & { id: string })[]
}
export type SyncResult =
  | { status: 'conflict'; conflict: SyncConflict }
  | { status: 'uploaded' | 'downloaded' | 'unchanged'; state: SyncState; copyId?: string }
export type SyncProgress = {
  id: string
  phase: 'checking' | 'uploading' | 'downloading'
  done?: number
  total?: number
}
export type Provider = {
  baseUrl: string
  model: string
  hasApiKey?: boolean
  apiKey?: string
  protocol: string
  extraBody: string
}
type ChatProvider = Provider & {
  structuredOutput: boolean
  maxTokensField: string
  anthropicVersion: string
}
type ProfileInfo = { profileId: string; profileName: string }
export type Settings = ProfileInfo & {
  profiles: ProfileInfo[]
  pricing: Pricing
  version: { id: string; revision: number }
  canPlan: boolean
  canDraw: boolean
  canReview: boolean
  hasProxyUrl: boolean
  proxyUrl: string
  timeoutSeconds: number
  chat: ChatProvider
  vision: ChatProvider
  image: Provider & {
    supportsEdits: boolean
    transparentBackground: boolean
    size: string
    quality: string
    batchMode: string
  }
  gif: { endpoint: string }
}
export type MaterialSpec = {
  id: string
  name: string
  width: number
  height: number
  filename: string
  wechat: { limit: number; transparent: boolean; required?: boolean; framing?: string }
}
export type Estimate = {
  cost: CostEstimate
  estimateId: string
  termsId: string
  targets: GenerationTarget[]
  calls: number
  materialCalls: number
  planningCalls: number
  needsImageConnection: boolean
  referenceUnavailable: boolean
  referenceNotice?: string | null
  model: string
  planningModel: string | null
  connection: string | null
  mode: string
  planRevision: number
  outputs: number
}
export type ExportCheck = {
  revision: number
  ready: boolean
  completed: number
  expected: number
  files: (Inspection & { path: string; name?: string; maxBytes?: number; originalBytes?: number })[]
  wechatName?: string
  missing: string[]
  warnings: string[]
  omittedGifs: { path: string; message: string }[]
  issues: { path: string; message: string; blocking: boolean }[]
  profile: ExportProfile
  compress: boolean
}
export type ExportProfile = 'archive' | 'wechat-static' | 'wechat-animated'
export type WechatProfile = Exclude<ExportProfile, 'archive'>
import type { CaptionPreferences } from '../shared/sticker-download.mjs'
import type { CostEstimate, Pricing } from '../shared/model-cost.mjs'
