import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { z } from 'zod'
import { DEFAULT_CAPTION, stickerDownloadName } from '../shared/sticker-download.mjs'
import { checkImage } from './images.mjs'
import {
  backupError,
  MAX_PROJECT_ASSET,
  MAX_PROJECT_MANIFEST,
  PROJECT_BACKUP_LIMIT,
  projectSnapshotSchema,
  readProjectZipEntry,
} from './project-backup.mjs'
import {
  MAX_STICKER_COUNT,
  MIN_STICKER_COUNT,
  planSchema,
  stickerCountSchema,
  wechatAppreciationIdsSchema,
} from './schemas.mjs'
import { MATERIAL_SPECS, WECHAT_APPRECIATION_IDS } from './specs.mjs'
import { materialSignature, rememberMaterial, stickerSignature } from './versions.mjs'

const exportManifest = z.object({
  profile: z.enum(['archive', 'wechat-static', 'wechat-animated']),
  demo: z.boolean().default(false),
  wechatMode: z.boolean().optional(),
  wechatAppreciationIds: wechatAppreciationIdsSchema.optional(),
  files: z
    .array(
      z.object({
        path: z.string().max(250),
        materialSource: z.enum(['wechat', 'general', 'unknown']).optional(),
        captionLayer: z.enum(['editable', 'fixed', 'unknown']).optional(),
        bytes: z.number().int().positive().max(MAX_PROJECT_ASSET),
      }),
    )
    .max(MAX_STICKER_COUNT * 3 + MATERIAL_SPECS.length),
})

const archiveSchema = z.discriminatedUnion('schemaVersion', [
  exportManifest.extend({ schemaVersion: z.literal(2), plan: planSchema }),
  exportManifest.extend({
    schemaVersion: z.literal(3),
    profile: z.literal('archive'),
    plan: z.object({
      name: z.string().min(1).max(20),
      textMode: z.enum(['none', 'caption', 'text-only']),
      count: stickerCountSchema.optional(),
      stickers: z
        .array(
          z.object({
            id: z.string().regex(/^\d{2}$/u),
            label: z.string().min(1).max(16),
            caption: z.string().max(24),
          }),
        )
        .min(1)
        .max(MAX_STICKER_COUNT),
    }),
  }),
])

function editableSelection(selection) {
  const stickers = selection.stickers.map((item) => ({ ...item, prompt: '' }))
  const usedIds = new Set(stickers.map((item) => item.id))
  const labels = new Set(stickers.map((item) => item.label))
  const highest = Math.max(
    stickers.length,
    ...stickers
      .map((item) => Number(item.id))
      .filter((i) => Number.isInteger(i) && i >= 1 && i <= MAX_STICKER_COUNT),
  )
  // Full archives already carry the exact count. Subset exports from older versions do not;
  // keep their historical 8-slot behavior for the first eight slots, while preserving
  // nine-or-more custom counts instead of rounding to 16/24.
  const inferred = selection.count ?? (highest <= 8 ? 8 : highest)
  const count = Math.min(MAX_STICKER_COUNT, Math.max(MIN_STICKER_COUNT, inferred))
  // Fill only with newly generated empty slots, never metadata from withheld stickers.
  for (let i = 1; stickers.length < count; i++) {
    const id = String(i).padStart(2, '0')
    if (usedIds.has(id)) continue
    let label = '待创作 ' + id
    while (labels.has(label)) label += '·'
    labels.add(label)
    stickers.push({ id, label, caption: '', prompt: '' })
  }
  return planSchema.parse({
    ...selection,
    count,
    character: '',
    style: '',
    introduction: '',
    stickers: stickers.sort((a, b) => a.id.localeCompare(b.id)),
  })
}

async function readExport(entries, signal) {
  const entry = entries.get('manifest.json')
  if (!entry) throw backupError('无法识别这个 ZIP，请选择 Meme Forge 导出的工程备份或素材包。')
  try {
    const bytes = await readProjectZipEntry(entry, MAX_PROJECT_MANIFEST, signal)
    const parsed = archiveSchema.parse(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')))
    return parsed.schemaVersion === 3 ? { ...parsed, plan: editableSelection(parsed.plan) } : parsed
  } catch {
    signal?.throwIfAborted()
    throw backupError('素材包清单损坏或版本不受支持。')
  }
}

export async function importStickerArchive(store, entries, signal) {
  const source = await readExport(entries, signal)
  const { plan, profile, demo } = source
  const animated = profile === 'wechat-animated'
  const materialSources = new Map(source.files.map((file) => [file.path, file.materialSource]))
  const captionLayers = new Map(source.files.map((file) => [file.path, file.captionLayer]))
  function captionProvenance(name) {
    if (plan.textMode === 'text-only') return {}
    const layer = captionLayers.get(name) ?? 'unknown'
    return layer === 'editable' ? { captionEditable: true } : { fixedCaption: layer }
  }
  const declared = new Map(source.files.map(({ path, bytes }) => [path, bytes]))
  const remaining = new Set(entries.keys())
  for (const metadata of ['manifest.json', 'introduction.txt', '素材说明.txt'])
    remaining.delete(metadata)
  if (
    declared.size !== source.files.length ||
    declared.size !== remaining.size ||
    [...remaining].some((name) => !declared.has(name))
  )
    throw backupError('素材包清单与 ZIP 中的文件不一致。')
  if ([...declared.values()].reduce((total, bytes) => total + bytes, 0) > PROJECT_BACKUP_LIMIT)
    throw backupError('素材包解压后超过 256 MB。', 413)

  const wechatMode =
    source.wechatMode ??
    (profile !== 'archive' ||
      ['banner.png', 'cover.png', 'icon.png'].every((name) => entries.has(name)))
  const createdAt = new Date().toISOString()
  const project = {
    plan,
    createdAt,
    wechatMode,
    wechatAppreciationIds:
      source.wechatAppreciationIds ??
      WECHAT_APPRECIATION_IDS.filter((id) => entries.has(id + '.png')),
    portraits: [],
    references: [],
    selectedPortraitId: null,
    characterLocked: false,
    stickers: {},
    materials: {},
    materialVersions: {},
    messages: [],
    jobs: [],
    usage: [],
    captions: { default: DEFAULT_CAPTION },
  }
  const files = []
  let total = 0
  async function addAsset(name, bytes, width, height, format) {
    total += bytes.length
    if (total > PROJECT_BACKUP_LIMIT) throw backupError('素材包解压后超过 256 MB。', 413)
    let inspection
    try {
      inspection = await checkImage(bytes, width, height, { gif: format === 'gif' })
    } catch {
      throw backupError('「' + name + '」的图片格式、尺寸或内容无效。')
    }
    const id = randomUUID()
    const filename = id + '.' + format
    files.push([filename, bytes])
    return {
      id,
      filename,
      inspection,
      createdAt,
      demo,
      bytes: bytes.length,
      model: '导入素材包',
    }
  }
  async function media(name, width, height) {
    const entry = entries.get(name)
    if (!entry) return
    const length = declared.get(name)
    signal?.throwIfAborted()
    const bytes = await readProjectZipEntry(
      entry,
      Math.min(length, PROJECT_BACKUP_LIMIT - total),
      signal,
    )
    if (bytes.length !== length) throw backupError('「' + name + '」与素材清单的文件大小不符。')
    remaining.delete(name)
    const asset = await addAsset(name, bytes, width, height, name.split('.').at(-1))
    return { asset, bytes }
  }

  for (const item of plan.stickers) {
    const stem = profile === 'archive' ? stickerDownloadName(item) : item.id
    let png = !animated && (await media('main/' + stem + '.png', 240, 240))?.asset
    const gif = profile !== 'wechat-static' && (await media('main/' + stem + '.gif', 240, 240))
    if (!png && !gif) continue
    const stillSource = 'main/' + stem + (png ? '.png' : '.gif')
    if (!png) {
      const still = await sharp(gif.bytes).png().toBuffer()
      png = await addAsset('主图预览 ' + stem, still, 240, 240, 'png')
    }
    png.sourcePortraitId = null
    png.signature = stickerSignature(plan, item)
    png.bakedCaption = false
    Object.assign(png, captionProvenance(stillSource))
    const state = { png, versions: [{ ...png, type: 'png' }] }
    if (gif) {
      state.gif = {
        ...gif.asset,
        frames: gif.asset.inspection.frames,
        sourcePngId: png.id,
        bakedCaption: false,
        ...captionProvenance('main/' + stem + '.gif'),
      }
      state.versions.push({ ...state.gif, type: 'gif' })
    }
    const thumb = await media('thumb/' + stem + '.png', 120, 120)
    if (thumb)
      state.thumbnail = { asset: thumb.asset, sourceAssetId: animated ? state.gif.id : png.id }
    project.stickers[item.id] = state
  }
  if (!Object.keys(project.stickers).length) throw backupError('素材包缺少可导入的表情主图。')

  for (const { id, filename, width, height, wechat: rule } of MATERIAL_SPECS) {
    const material = await media(filename, width, height)
    if (!material) continue
    const declaredSource = materialSources.get(filename) ?? 'unknown'
    const materialSource =
      declaredSource === 'wechat' && material.asset.inspection.transparent !== rule.transparent
        ? 'unknown'
        : declaredSource
    const wechat = materialSource === 'wechat'
    rememberMaterial(project, id, {
      ...material.asset,
      materialSource,
      wechat,
      sourcePortraitId: null,
      signature: materialSignature(plan, id, wechat),
    })
  }
  if (remaining.size) throw backupError('素材包包含不符合清单或命名规则的文件。')
  signal?.throwIfAborted()
  return store.importProject(projectSnapshotSchema.parse(project), files)
}
