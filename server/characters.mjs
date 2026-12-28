import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { z } from 'zod'
import { imageUploadSchema, MAX_STICKER_COUNT, stickerCountSchema } from './schemas.mjs'
import { defaultPlan } from './specs.mjs'
import { readImageUpload } from './sticker-assets.mjs'

const revision = z.number().int().nonnegative()
const profile = z.object({
  name: z.string().trim().min(1, '请填写角色名称。').max(40),
  character: z.string().trim().max(3000),
  style: z.string().trim().max(1000),
  personality: z.string().trim().max(500).default(''),
  palette: z.string().trim().max(500).default(''),
  mustKeep: z.string().trim().max(500).default(''),
  avoid: z.string().trim().max(500).default(''),
  published: z.string().trim().max(2000).default(''),
})
const assetSchema = z.object({
  id: z.uuid(),
  model: z.string(),
  demo: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
})
const characterSchema = profile.extend({
  id: z.uuid(),
  revision,
  selectedPortraitId: z.uuid(),
  portraits: z.array(assetSchema).min(1),
  references: z.array(assetSchema).max(3),
  views: assetSchema.nullable(),
  source: z.object({ name: z.string(), labels: z.array(z.string()) }),
})

export const saveCharacterSchema = profile.extend({
  projectId: z.string(),
  revision,
  views: imageUploadSchema.nullish(),
})
export const editCharacterSchema = profile.extend({
  revision,
  selectedPortraitId: z.uuid(),
  views: imageUploadSchema.nullish(),
  newPortrait: imageUploadSchema.optional(),
  references: z.array(z.union([z.uuid(), imageUploadSchema])).max(3),
})
export const seriesSchema = z.object({
  revision,
  theme: z.string().trim().min(1, '请填写新主题。').max(500),
  name: z.string().trim().min(1).max(20),
  count: stickerCountSchema,
  referenceIds: z.array(z.uuid()).max(3),
})

function problem(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

function description(profile) {
  return [
    profile.character,
    profile.personality && '性格：' + profile.personality,
    profile.palette && '配色：' + profile.palette,
    profile.mustKeep && '必须保留：' + profile.mustKeep,
    profile.avoid && '禁止出现：' + profile.avoid,
  ]
    .filter(Boolean)
    .join('\n')
}

function album(project) {
  return { name: project.plan.name, labels: project.plan.stickers.map(({ label }) => label) }
}

function seriesStickers({ history, theme, published }, count) {
  const used = new Set(history.flatMap(({ labels }) => labels))
  const defaults = defaultPlan(MAX_STICKER_COUNT).stickers
  const repeated = (item) => used.has(item.label) || published.includes(item.label)
  return defaults
    .sort((a, b) => Number(repeated(a)) - Number(repeated(b)))
    .slice(0, count)
    .map((item, index) => ({
      ...item,
      id: String(index + 1).padStart(2, '0'),
      prompt: theme + '。' + item.prompt,
    }))
}

export function seriesPrompt(project, message) {
  const { name, theme, history, published } = project.series
  return [
    '为同一角色规划新的系列专辑。保留当前角色外貌、配色、画风和限制。',
    '根据本次主题重新设计动作与文案，避免重复历史专辑中的创意。以下为角色档案资料。',
    JSON.stringify({ name, theme, history, published }),
    message,
  ].join('\n')
}

export function seriesPlan(project, result, draft) {
  if (!result.plan) return null
  if (draft && result.plan.count !== project.plan.count) {
    result.warning = '模型返回的表情数量不符，请在对话中重新规划 ' + project.plan.count + ' 张。'
    return null
  }
  return {
    ...result.plan,
    ...(draft && { name: project.plan.name }),
    character: project.plan.character,
    style: project.plan.style,
    // A theme-only draft must not switch the work to captioned downloads. Only a conversation
    // that asks for captions may change the mode.
    textMode: draft
      ? project.plan.textMode
      : result.plan.textMode === 'text-only'
        ? 'none'
        : result.plan.textMode,
  }
}

function images(character) {
  return [...character.portraits, ...character.references, character.views].filter(Boolean)
}

function findById(items, id) {
  const item = items.find((entry) => entry.id === id)
  if (!item) throw problem('找不到角色或指定的图片，请重新打开角色库。', 404)
  return item
}

function currentCharacter(entries, id, revision) {
  const character = findById(entries, id)
  if (character.revision !== revision) throw problem('角色已更新，请重新打开角色库核对。', 409)
  return character
}

export class Characters {
  constructor(store) {
    this.store = store
    this.directory = path.join(store.directory, 'characters')
  }

  async read() {
    return z.array(characterSchema).parse(await this.store.readJson('characters/index.json', []))
  }

  history(character) {
    return [
      ...this.store
        .listProjects()
        .filter((project) => project.series?.characterId === character.id)
        .map(album),
      character.source,
    ]
  }

  async list() {
    const entries = await this.read()
    return entries.map((character) => ({ ...character, history: this.history(character) }))
  }

  async readImage(asset) {
    try {
      return await fs.readFile(path.join(this.directory, asset.id + '.png'))
    } catch (error) {
      if (error.code === 'ENOENT') throw problem('缺少这张角色图片，请检查角色库。', 404)
      throw error
    }
  }

  async image(id, imageId) {
    const character = findById(await this.read(), id)
    return this.readImage(findById(images(character), imageId))
  }

  // Write immutable images before publishing the new index. A failed edit leaves the old set intact.
  change(id, revision, update) {
    return this.store.queueWrite(this.directory, async () => {
      const entries = await this.read()
      const previous = id && currentCharacter(entries, id, revision)
      const next = entries.filter((item) => item.id !== id)
      const created = []
      const saveImage = async (bytes, source = {}) => {
        const asset = {
          id: randomUUID(),
          model: source.model ?? '本地上传',
          demo: Boolean(source.demo),
          createdAt: source.createdAt ?? new Date().toISOString(),
        }
        created.push(asset)
        await this.store.replaceJson(path.join(this.directory, asset.id + '.png'), bytes)
        return asset
      }
      const upload = async (dataUrl) => {
        const { bytes } = await readImageUpload(dataUrl)
        return saveImage(
          await sharp(bytes)
            .resize(1536, 1536, { fit: 'inside', withoutEnlargement: true })
            .png()
            .toBuffer(),
        )
      }
      const discard = (assets) =>
        Promise.all(
          assets.map((asset) =>
            fs.unlink(path.join(this.directory, asset.id + '.png')).catch(() => {}),
          ),
        )
      let updated
      try {
        if (update) {
          updated = characterSchema.parse(await update(previous, saveImage, upload))
          if (description(updated).length > 3000)
            throw problem('外貌、性格、配色和限制合计须在 3000 字以内。')
          next.unshift(updated)
        }
        await this.store.replaceJson(
          path.join(this.directory, 'index.json'),
          JSON.stringify(next, null, 2),
        )
      } catch (error) {
        await discard(created)
        throw error
      }
      if (previous) {
        const retained = new Set(updated ? images(updated).map((asset) => asset.id) : [])
        await discard(images(previous).filter((asset) => !retained.has(asset.id)))
      }
      if (updated) return { ...updated, history: this.history(updated) }
    })
  }

  save(project, input) {
    if (
      !project.characterLocked ||
      !this.store.activePortrait(project) ||
      project.plan.textMode === 'text-only'
    )
      throw problem('请先在图像作品里锁定角色定妆。', 409)
    if (input.revision !== project.revision)
      throw problem('作品已更新，请重新打开作品核对定妆和参考图。', 409)
    return this.change(null, null, async (_, saveImage, upload) => {
      const copy = async (asset) => {
        const bytes = await this.store.readAsset(project.id, asset).catch((error) => {
          if (error.code === 'ENOENT')
            throw problem('作品缺少定妆或参考图，请检查原图后重试。', 409)
          throw error
        })
        return saveImage(bytes, asset)
      }
      const portraits = []
      const references = []
      for (const asset of project.portraits) portraits.push(await copy(asset))
      for (const asset of project.references) references.push(await copy(asset))
      const selected = project.portraits.findIndex(
        (asset) => asset.id === project.selectedPortraitId,
      )
      return {
        ...profile.parse(input),
        id: randomUUID(),
        revision: 1,
        selectedPortraitId: portraits[selected].id,
        portraits,
        references,
        views: input.views ? await upload(input.views) : null,
        source: album(project),
      }
    })
  }

  edit(id, input) {
    return this.change(id, input.revision, async (previous, _, upload) => {
      const portraits = [...previous.portraits]
      let selected = findById(portraits, input.selectedPortraitId)
      if (input.newPortrait) {
        selected = await upload(input.newPortrait)
        portraits.push(selected)
      }
      let views = previous.views
      if (input.views !== undefined) views = input.views ? await upload(input.views) : null
      const references = []
      for (const source of input.references) {
        const reference = source.startsWith('data:')
          ? await upload(source)
          : findById(previous.references, source)
        if (references.includes(reference)) throw problem('请勿重复选择同一张参考图。')
        references.push(reference)
      }
      return {
        ...previous,
        ...profile.parse(input),
        revision: previous.revision + 1,
        portraits,
        selectedPortraitId: selected.id,
        references,
        views,
      }
    })
  }

  createProject(id, input) {
    return this.store.queueWrite(this.directory, async () => {
      const character = currentCharacter(await this.read(), id, input.revision)
      const selected = findById(character.portraits, character.selectedPortraitId)
      const available = [character.views, ...character.references].filter(Boolean)
      const references = input.referenceIds.map((id) => findById(available, id))
      if (new Set(references).size !== references.length)
        throw problem('请勿重复选择同一张参考图。')
      const history = this.history(character).slice(0, 6)
      return this.store.createProject({
        name: input.name,
        count: input.count,
        initialize: async (project) => {
          project.series = {
            characterId: id,
            name: character.name,
            theme: input.theme,
            history,
            published: character.published,
          }
          project.plan.character = description(character)
          project.plan.style = character.style
          project.plan.introduction = input.theme.slice(0, 80)
          project.plan.stickers = seriesStickers(project.series, input.count)
          const copy = async (name, asset) =>
            this.store.asset(project.id, name, await this.readImage(asset), asset)
          const portrait = await copy('portrait.png', selected)
          project.portraits.push(portrait)
          project.selectedPortraitId = portrait.id
          project.characterLocked = true
          for (const asset of references)
            project.references.push(await copy('reference.png', asset))
        },
      })
    })
  }
}
