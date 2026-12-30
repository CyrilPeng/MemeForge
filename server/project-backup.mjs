import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import JSZip from 'jszip'
import sharp from 'sharp'
import { z } from 'zod'
import {
  animationSchema,
  captionSettingsSchema,
  jobSchema,
  planDraftSchema,
  planSchema,
  wechatAppreciationIdsSchema,
} from './schemas.mjs'
import { MATERIAL_SPECS } from './specs.mjs'
import { suiteSchema } from './suite-plan.mjs'
import { findingSchema, identitySchema } from './visual-review.mjs'
import { projectAssets } from './store.mjs'

export const PROJECT_BACKUP_LIMIT = 256 * 1024 * 1024
export const PROJECT_BACKUP_MANIFEST = 'meme-forge-project.json'
const MAX_FILES = 4000
export const MAX_PROJECT_MANIFEST = 16 * 1024 * 1024
export const MAX_PROJECT_ASSET = 32 * 1024 * 1024
const id = z.string().regex(/^[a-z0-9-]{1,80}$/i)
export { id as projectAssetIdSchema }
const stickerId = z.string().regex(/^\d{2}$/u)
const materialId = z.enum(MATERIAL_SPECS.map(({ id }) => id))
const filename = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_.-]{0,175}\.(png|gif)$/u)
  .refine((name) => !name.includes('..') && !/^(con|prn|aux|nul|com\d|lpt\d)\./u.test(name))
const integer = z.number().int().nonnegative()
const date = z.iso.datetime({ offset: true })
const assetFile = z.object({
  id,
  filename,
  bytes: integer,
  model: z.string(),
  demo: z.boolean().default(false),
  createdAt: date,
  prompt: z.string().optional(),
})
const fraction = z.number().min(0).max(1)
const repair = z.object({
  asset: assetFile.extend({ width: integer, height: integer }),
  crop: z.object({ left: fraction, top: fraction, width: fraction, height: fraction }),
  sourcePortraitId: id.nullish(),
  signature: z.string(),
})
const asset = assetFile.extend({
  inspection: z
    .object({
      width: integer,
      height: integer,
      format: z.string(),
      transparent: z.boolean(),
      frames: integer,
      bytes: integer,
      loop: z.number().int().optional(),
      delays: z.array(integer).optional(),
    })
    .optional(),
  frames: integer.optional(),
  bakedCaption: z.boolean().optional(),
  fixedCaption: z.enum(['fixed', 'unknown']).optional(),
  captionEditable: z.literal(true).optional(),
  stale: z.boolean().optional(),
  wechat: z.boolean().optional(),
  materialSource: z.enum(['wechat', 'general', 'unknown']).optional(),
  storyboard: assetFile.optional(),
  sourcePortraitId: id.nullish(),
  sourcePngId: id.optional(),
  signature: z.string().optional(),
  animationSignature: z.string().optional(),
  legacyMotion: z.enum(['bounce', 'sway', 'shake']).optional(),
  contentHash: z.string().optional(),
  artworkInfo: z.object({ opaque: z.boolean(), fingerprint: z.string().max(400) }).optional(),
  repairSource: repair.nullish(),
})
const repairMethod = z.enum(['frame', 'still', 'storyboard', 'material'])
const candidate = z
  .object({
    id,
    originalId: id,
    portraitId: id,
    jobId: id,
    custom: z.literal(true).optional(),
    sourceAnimation: animationSchema.nullish(),
    reportId: id.optional(),
    findingKey: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
    warnings: z
      .array(findingSchema.pick({ frame: true, code: true, confidence: true, message: true }))
      .max(3)
      .optional(),
    format: z.enum(['gif', 'png', 'material']),
    method: repairMethod,
    asset,
    frame: z.number().int().min(1).max(60).optional(),
    message: z.string().max(500),
  })
  .refine((item) =>
    item.custom ? !item.reportId && !item.findingKey : Boolean(item.reportId && item.findingKey),
  )
const target = z.object({
  id,
  label: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
  kind: z.literal('materials').optional(),
  phase: z
    .enum(['plan', 'portrait', 'stickers', 'design', 'gif', 'materials', 'review', 'repair'])
    .optional(),
  findingIndex: integer.optional(),
  method: repairMethod.optional(),
  error: z.string().optional(),
  detail: z.string().optional(),
})
export const projectSnapshotSchema = z.object({
  plan: planSchema,
  planRevision: integer.default(0),
  planDraft: planDraftSchema.nullish(),
  wechatMode: z.boolean().default(false),
  wechatAppreciationIds: wechatAppreciationIdsSchema.optional(),
  isSample: z.boolean().default(false),
  createdAt: date,
  portraits: z.array(asset),
  references: z.array(asset),
  selectedPortraitId: id.nullable(),
  candidatePortraitId: id.nullable().default(null),
  characterLocked: z.boolean(),
  stickers: z.record(
    stickerId,
    z.object({
      png: asset.optional(),
      gif: asset.optional(),
      thumbnail: z.object({ asset, sourceAssetId: id }).optional(),
      versions: z.array(asset.extend({ type: z.enum(['png', 'gif']) })),
      stale: z.boolean().optional(),
      gifStale: z.boolean().optional(),
      repairSource: repair.nullish(),
      qualityIssue: z.string().optional(),
    }),
  ),
  materials: z.partialRecord(materialId, asset),
  materialVersions: z.partialRecord(materialId, z.array(asset)).default({}),
  repairCandidates: z.array(candidate).optional(),
  ignoredFindings: z.array(z.string().regex(/^[0-9a-f]{64}$/u)).optional(),
  messages: z.array(
    z.object({
      id,
      role: z.enum(['user', 'assistant']),
      content: z.string(),
      proposal: planSchema.optional(),
      warning: z.string().optional(),
      error: z.boolean().optional(),
      demo: z.boolean().optional(),
      createdAt: date,
    }),
  ),
  jobs: z.array(
    z.object({
      id,
      kind: z.enum(['portrait', 'stickers', 'gif', 'materials', 'suite']),
      parameters: z.union([jobSchema, suiteSchema.required({ kind: true })]),
      findings: z.array(findingSchema).optional(),
      identities: z.array(identitySchema).optional(),
      status: z.enum(['completed', 'partial', 'failed', 'cancelled']),
      total: integer,
      progress: integer,
      succeeded: integer,
      calls: integer,
      estimatedCalls: integer,
      estimateId: z.string().min(1).max(256).optional(),
      estimatedMode: z.string().optional(),
      model: z.string(),
      demo: z.boolean().optional(),
      items: z.array(target),
      createdAt: date,
      startedAt: date.optional(),
      finishedAt: date.optional(),
      error: z.string().optional(),
      interrupted: z.boolean().optional(),
      resumeOf: id.optional(),
      planRevision: integer.optional(),
      portraitId: id.nullish(),
    }),
  ),
  usage: z.array(
    z.object({
      id,
      jobId: id.optional(),
      kind: z.string(),
      model: z.string(),
      label: z.string(),
      status: integer,
      inputTokens: integer,
      outputTokens: integer,
      cachedTokens: integer,
      images: integer,
      createdAt: date,
    }),
  ),
  animationDrafts: z.record(stickerId, animationSchema).default({}),
  captions: z
    .object({
      default: captionSettingsSchema.partial().optional(),
      stickers: z.record(stickerId, captionSettingsSchema.partial()).optional(),
    })
    .optional(),
})
export const projectDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u)
export const projectAssetLedgerSchema = z
  .array(
    z.object({
      filename,
      size: z.number().int().positive().max(MAX_PROJECT_ASSET),
      sha256: projectDigestSchema,
    }),
  )
  .max(MAX_FILES)
const backupSchema = z.object({
  format: z.literal('Meme Forge Project'),
  version: z.literal(1),
  project: projectSnapshotSchema,
  assets: projectAssetLedgerSchema,
})

export const projectDigest = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const backupError = (message, status = 400) => Object.assign(new Error(message), { status })

export function validateProjectAssets(project, assets) {
  const listed = new Map(assets.map((file) => [file.filename, file]))
  const references = new Set(Array.from(projectAssets(project), (asset) => asset.filename))
  if (
    listed.size !== assets.length ||
    listed.size !== references.size ||
    [...references].some((name) => !listed.has(name))
  )
    throw backupError('工程的素材清单不完整。')
  for (const asset of projectAssets(project))
    if (listed.get(asset.filename).size !== asset.bytes)
      throw backupError('工程记录与素材大小不符：' + asset.filename)
  for (const portraitId of [project.selectedPortraitId, project.candidatePortraitId])
    if (portraitId && !project.portraits.some(({ id }) => id === portraitId))
      throw backupError('工程缺少选定的定妆图。')
}

export async function validateProjectAsset(bytes, file) {
  if (bytes.length !== file.size || projectDigest(bytes) !== file.sha256)
    throw backupError('工程素材的 SHA-256 校验失败。')
  await inspectProjectImage(bytes, file.filename)
}

// A project only ever holds references, 768px portraits, 240px stickers and
// material-sized images, so anything larger than 4096×4096 or 60 frames is not ours.
const MAX_BACKUP_PIXELS = 4096 * 4096
const MAX_BACKUP_FRAMES = 60

async function inspectProjectImage(bytes, filename) {
  try {
    const image = sharp(bytes, { animated: true, limitInputPixels: 30_000_000, failOn: 'warning' })
    const metadata = await image.metadata()
    if (
      metadata.format !== filename.split('.').at(-1) ||
      metadata.width * metadata.height > MAX_BACKUP_PIXELS ||
      (metadata.pages || 1) > MAX_BACKUP_FRAMES
    )
      throw new Error('图片格式或尺寸错误')
    // Reading only the header accepts truncated PNGs and incomplete later GIF frames.
    await image.stats()
  } catch {
    throw backupError('工程包含损坏或格式不符的图片。')
  }
}

export async function createProjectBackup(store, project, signal) {
  const snapshot = projectSnapshotSchema.parse(project)
  const names = new Set(Array.from(projectAssets(snapshot), (asset) => asset.filename))
  if (names.size > MAX_FILES) throw backupError('工程素材过多，无法打包。', 413)
  const zip = new JSZip()
  const assets = []
  let total = 0
  for (const filename of names) {
    signal?.throwIfAborted()
    const bytes = await store.readAsset(project.id, { filename }).catch((error) => {
      if (error.code === 'ENOENT') throw backupError('无法备份，缺少素材：' + filename)
      throw error
    })
    total += bytes.length
    if (!bytes.length) throw backupError('无法备份，素材为空：' + filename)
    if (bytes.length > MAX_PROJECT_ASSET || total >= PROJECT_BACKUP_LIMIT)
      throw backupError('工程素材超过备份大小限制。', 413)
    const file = { filename, size: bytes.length, sha256: projectDigest(bytes) }
    try {
      await inspectProjectImage(bytes, filename)
    } catch (error) {
      throw backupError('无法备份「' + filename + '」：' + error.message)
    }
    assets.push(file)
    zip.file('assets/' + filename, bytes, { createFolders: false })
  }
  validateProjectAssets(snapshot, assets)
  signal?.throwIfAborted()
  const manifest = JSON.stringify({
    format: 'Meme Forge Project',
    version: 1,
    project: snapshot,
    assets,
  })
  if (Buffer.byteLength(manifest) > MAX_PROJECT_MANIFEST)
    throw backupError('工程清单超过备份大小限制。', 413)
  zip.file(PROJECT_BACKUP_MANIFEST, manifest)
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  if (bytes.length > PROJECT_BACKUP_LIMIT) throw backupError('工程包超过 256 MB。', 413)
  return bytes
}

export async function readProjectZipEntry(entry, limit, signal) {
  const parts = []
  let size = 0
  try {
    for await (const chunk of Readable.wrap(entry.nodeStream())) {
      signal?.throwIfAborted()
      size += chunk.length
      if (size > limit) throw backupError('工程包中的文件大小不符。')
      parts.push(chunk)
    }
  } catch {
    signal?.throwIfAborted()
    throw backupError('工程包中的文件大小不符或无法解压。')
  }
  return Buffer.concat(parts, size)
}

export async function readProjectArchive(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw backupError('请选择 Meme Forge 导出的 ZIP。')
  if (bytes.length > PROJECT_BACKUP_LIMIT) throw backupError('工程包超过 256 MB。', 413)
  let zip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch {
    throw backupError('无法读取工程包，请使用 Meme Forge 导出的 ZIP。')
  }
  const files = Object.values(zip.files).filter((entry) => !entry.dir)
  if (!files.length || files.length > MAX_FILES + 1) throw backupError('ZIP 中的文件数量无效。')
  if (
    files.some(
      ({ name, unsafeOriginalName }) =>
        name !== unsafeOriginalName ||
        name.includes('\\') ||
        name.split('/').some((part) => !part || part === '.' || part === '..'),
    )
  )
    throw backupError('ZIP 中的文件路径无效。')
  const firstFolder = files[0].name.split('/')[0] + '/'
  const prefix = files.every(({ name }) => name.startsWith(firstFolder)) ? firstFolder.length : 0
  return new Map(files.map((entry) => [entry.name.slice(prefix), entry]))
}

export async function importProjectBackup(store, entries, signal) {
  let index
  try {
    index = backupSchema.safeParse(
      JSON.parse(
        (
          await readProjectZipEntry(
            entries.get(PROJECT_BACKUP_MANIFEST),
            MAX_PROJECT_MANIFEST,
            signal,
          )
        ).toString('utf8'),
      ),
    )
  } catch {
    signal?.throwIfAborted()
    throw backupError('无法读取工程备份清单。')
  }
  if (!index.success) throw backupError('工程包格式、版本或项目数据无效。')
  const { project, assets } = index.data
  validateProjectAssets(project, assets)
  if (
    entries.size !== assets.length + 1 ||
    assets.reduce((total, file) => total + file.size, 0) >= PROJECT_BACKUP_LIMIT
  )
    throw backupError('工程包的素材清单不完整或大小超限。')
  async function* files() {
    for (const file of assets) {
      signal?.throwIfAborted()
      const entry = entries.get('assets/' + file.filename)
      if (!entry) throw backupError('工程包的素材路径无效。')
      const content = await readProjectZipEntry(entry, file.size, signal)
      await validateProjectAsset(content, file)
      yield [file.filename, content]
    }
    signal?.throwIfAborted()
  }

  return store.importProject(project, files())
}
