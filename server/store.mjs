import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { wechatNameError } from '../shared/sticker-download.mjs'
import { defaultPlan, selectedAppreciationIds } from './specs.mjs'
import { initialSettings, planSchema, settingsSchema } from './schemas.mjs'
import { inheritIgnores } from './review-decisions.mjs'
import {
  materialSignature,
  migrateImportedCaptions,
  migrateVersions,
  reconcileVersions,
  reconcileWechatBanner,
  stickerSignature,
} from './versions.mjs'

const interruptedJobMessage = '服务已重启。已完成的图片已保存，可重新生成剩余项目。'
const nameLimit = 20
const stagedPurge = /^([a-z0-9-]{1,80})\.purge\.([0-9a-f-]{36})$/i
const deletionFile = (id) => 'project-deletions/' + id + '.json'

// 名称上限按 planSchema 的 20 个 UTF-16 码元计，超长时截断原名再接后缀。
function truncateName(name, limit) {
  const head = name.slice(0, limit)
  // 截断不能拆开代理对，否则名称里会留下半个字符。
  const safe = /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head
  return safe.trim()
}

function importedProjectName(name, names, device) {
  if (!device && !names.has(name)) return name
  const label = device ? truncateName(device, 10) : '导入'
  for (let i = 1; ; i++) {
    const suffix = '（' + label + (i === 1 ? '' : i) + '）'
    const candidate = truncateName(name, nameLimit - suffix.length) + suffix
    if (!names.has(candidate)) return candidate
  }
}

// 名称参与横幅、封面等物料签名，改名后只同步原本与旧方案一致的签名，避免素材被误判为过期。
function rebindMaterialSignatures(project, previousPlan) {
  const rebind = (id, asset) => {
    if (!asset?.signature) return
    if (asset.signature !== materialSignature(previousPlan, id, asset.wechat)) return
    asset.signature = materialSignature(project.plan, id, asset.wechat)
  }
  for (const [id, asset] of Object.entries(project.materials ?? {})) rebind(id, asset)
  for (const [id, versions] of Object.entries(project.materialVersions ?? {}))
    for (const version of versions ?? []) rebind(id, version)
}

export async function forEachConcurrently(items, limit, handle) {
  const iterator = items[Symbol.asyncIterator]
    ? items[Symbol.asyncIterator]()
    : items[Symbol.iterator]()
  let failure
  const workers = Array.from({ length: Math.max(1, limit) }, async () => {
    try {
      while (!failure) {
        const next = await iterator.next()
        if (failure || next.done) return
        await handle(next.value)
      }
    } catch (error) {
      failure ??= { error }
    }
  })
  await Promise.all(workers)
  if (failure) {
    try {
      await iterator.return?.()
    } finally {
      throw failure.error
    }
  }
}

export function* projectAssets(project) {
  yield* project.references
  yield* project.portraits
  yield* Object.values(project.materials)
  yield* Object.values(project.materialVersions).flat()
  for (const { asset } of project.repairCandidates ?? []) {
    yield asset
    if (asset.storyboard) yield asset.storyboard
    if (asset.repairSource) yield asset.repairSource.asset
  }
  for (const state of Object.values(project.stickers)) {
    if (state.thumbnail) yield state.thumbnail.asset
    if (state.repairSource) yield state.repairSource.asset
    for (const asset of [state.png, state.gif, ...state.versions]) {
      if (!asset) continue
      yield asset
      if (asset.storyboard) yield asset.storyboard
      if (asset.repairSource) yield asset.repairSource.asset
    }
  }
}

function refreshAssetUrls(project) {
  for (const asset of projectAssets(project))
    asset.url = '/api/assets/' + project.id + '/' + asset.filename + '?v=1'
}

export class Store {
  constructor(directory, { env = process.env } = {}) {
    this.directory = path.resolve(directory)
    this.env = env
    this.projects = new Map()
    this.unavailable = new Set()
    this.writeQueues = new Map()
    this.indexQueue = Promise.resolve()
    this.settingsClock = null
    this.scheduledSaves = new Map()
  }

  async initialize() {
    await fs.mkdir(path.join(this.directory, 'projects'), { recursive: true })
    this.settings = settingsSchema.parse(
      await this.readJson('settings.json', initialSettings(this.env)),
    )
    const listed = await this.readJson('index.json', null).catch(() => null)
    const indexed = Array.isArray(listed)
      ? listed.filter((id) => typeof id === 'string' && /^[a-z0-9-]{1,80}$/i.test(id))
      : null
    // Without a readable index the staged deletions stay untouched for manual recovery.
    if (indexed) await this.recoverPurges(new Set(indexed))
    // A work saved before the index was updated is still a work; never hide it.
    const ids = [...new Set([...(indexed ?? []), ...(await this.projectDirectories())])]
    for (const id of ids) {
      this.assertId(id)
      try {
        const project = await this.readJson(`projects/${id}/project.json`, null)
        if (
          !project ||
          project.id !== id ||
          typeof project.updatedAt !== 'string' ||
          !Array.isArray(project.messages) ||
          !Array.isArray(project.usage) ||
          !Array.isArray(project.jobs)
        )
          throw new Error('作品清单无效')
        planSchema.parse(project.plan) // Validate without replacing unrecognized local metadata.
        const before = JSON.stringify(project)
        project.wechatMode ??= false
        project.wechatAppreciationIds ??= selectedAppreciationIds(project)
        project.planRevision ??= 0
        project.animationDrafts ??= {}
        migrateVersions(project)
        const captionsChanged = migrateImportedCaptions(project)
        const bannerChanged = reconcileWechatBanner(project)
        refreshAssetUrls(project)
        let interrupted = false
        for (const job of project.jobs || []) {
          if (['running', 'queued'].includes(job.status)) {
            interrupted = true
            job.status = 'failed'
            job.error = interruptedJobMessage
            job.finishedAt = new Date().toISOString()
            job.cancelling = false
            for (const item of job.items || [])
              if (['queued', 'running'].includes(item.status)) {
                item.status = 'failed'
                item.error = job.error
              }
          }
          if (job.error === interruptedJobMessage) job.interrupted = true
        }
        if (interrupted || bannerChanged || captionsChanged)
          project.revision = (project.revision || 0) + 1
        if (JSON.stringify(project) !== before)
          await this.writeJson(`projects/${id}/project.json`, project)
        this.projects.set(id, project)
      } catch {
        // Retain both the index entry and original files for recovery.
        this.unavailable.add(id)
      }
    }
    if (!indexed) await this.writeJson('index.json', [...this.projects.keys(), ...this.unavailable])
    await this.saveSettings(this.settings)
    return this
  }

  assertId(id) {
    if (!/^[a-z0-9-]{1,80}$/i.test(id))
      throw Object.assign(new Error('作品编号无效'), { status: 400 })
  }

  projectDirectory(id) {
    this.assertId(id)
    return path.join(this.directory, 'projects', id)
  }

  async readJson(relativePath, fallback) {
    try {
      return JSON.parse(await fs.readFile(path.join(this.directory, relativePath), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return fallback
      throw new Error(`无法读取 ${relativePath}，请检查文件内容。`, { cause: error })
    }
  }

  queueWrite(directory, operation) {
    // 每个目录一条写队列，一份作品被占用时不会阻塞其他作品的保存。
    const queue = this.writeQueues.get(directory) ?? { tail: Promise.resolve(), revision: 0 }
    const write = queue.tail.catch(() => {}).then(() => operation(queue))
    queue.tail = write
    this.writeQueues.set(directory, queue)
    return write
  }

  async replaceJson(target, content) {
    await fs.mkdir(path.dirname(target), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(temporary, content, { mode: 0o600 })
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.rename(temporary, target)
          return
        } catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 7)
            throw new Error(
              '本地数据文件暂时被其他程序占用，请稍后重试。已生成素材仍保留在本机。',
              { cause: error },
            )
          // Windows 的索引器或安全软件可能短暂打开目标文件。重试原子替换。
          await wait(Math.min(25 * 2 ** attempt, 800))
        }
      }
    } catch (error) {
      await fs.unlink(temporary).catch(() => {})
      throw error
    }
  }

  writeJson(relativePath, value) {
    const target = path.join(this.directory, relativePath)
    const content = JSON.stringify(value, null, 2)
    return this.queueWrite(path.dirname(target), () => this.replaceJson(target, content))
  }

  async saveSettings(update) {
    // Compare, merge and commit under the same lock. Readers see the old snapshot until rename.
    return this.queueWrite(this.directory, async () => {
      let clock = this.settingsClock
      if (!clock) {
        // initialize() also calls this for pre-versioned files; the schema strips disk metadata.
        const { _clock: saved } = await this.readJson('settings.json', {})
        clock =
          typeof saved?.id === 'string' &&
          Number.isSafeInteger(saved.revision) &&
          saved.revision >= 0 &&
          saved.fields &&
          typeof saved.fields === 'object' &&
          !Array.isArray(saved.fields) &&
          Object.values(saved.fields).every(
            (v) => Number.isSafeInteger(v) && v >= 0 && v <= saved.revision,
          )
            ? saved
            : { id: randomUUID(), revision: 0, fields: {} }
      }
      const next = settingsSchema.parse(
        typeof update === 'function' ? update(this.settings, clock) : update,
      )
      const changed = []
      for (const [group, value] of Object.entries(next)) {
        if (Array.isArray(value) || typeof value !== 'object') {
          if (!isDeepStrictEqual(value, this.settings[group])) changed.push(group)
        } else {
          for (const [field, child] of Object.entries(value))
            if (child !== this.settings[group][field]) changed.push(group + '.' + field)
        }
      }
      if (changed.length) {
        clock = { ...clock, revision: clock.revision + 1, fields: { ...clock.fields } }
        for (const field of changed) clock.fields[field] = clock.revision
      }
      if (changed.length || !this.settingsClock)
        await this.replaceJson(
          path.join(this.directory, 'settings.json'),
          JSON.stringify({ ...next, _clock: clock }, null, 2),
        )
      this.settings = next
      this.settingsClock = clock
      return next
    })
  }

  listProjects({ trash = false } = {}) {
    return [...this.projects.values()]
      .filter((project) => Boolean(project.trashedAt) === trash)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  getProject(id, { includeTrash = false } = {}) {
    this.assertId(id)
    const project = this.projects.get(id)
    if (!project || (project.trashedAt && !includeTrash))
      throw Object.assign(new Error('找不到这份作品'), { status: 404 })
    return project
  }

  async createProject({
    count = 16,
    name,
    textMode = 'none',
    wechatMode = false,
    wechatAppreciationIds = [],
    copyFrom,
    initialize,
  } = {}) {
    const now = new Date().toISOString()
    const plan = copyFrom ? structuredClone(copyFrom.plan) : defaultPlan(count)
    if (name) plan.name = name
    if (!copyFrom) plan.textMode = textMode
    const project = {
      id: randomUUID(),
      plan,
      wechatMode: copyFrom?.wechatMode ?? wechatMode,
      wechatAppreciationIds: copyFrom
        ? [...selectedAppreciationIds(copyFrom)]
        : wechatAppreciationIds,
      isDemo: false,
      isSample: false,
      createdAt: now,
      updatedAt: now,
      revision: 0,
      planRevision: 0,
      portraits: [],
      selectedPortraitId: null,
      candidatePortraitId: null,
      characterLocked: false,
      references: [],
      stickers: {},
      materials: {},
      materialVersions: {},
      messages: [],
      jobs: [],
      usage: [],
      animationDrafts: {},
      ...(copyFrom?.captions && { captions: structuredClone(copyFrom.captions) }),
      // 副本仍属于同一角色的系列，否则角色库的「近期专辑」历史会漏掉它。
      ...(copyFrom?.series && { series: structuredClone(copyFrom.series) }),
    }
    try {
      if (copyFrom) {
        for (const reference of copyFrom.references)
          project.references.push(
            await this.copyAsset(copyFrom.id, project.id, 'reference.png', reference),
          )
        const portrait = this.activePortrait(copyFrom)
        if (portrait) {
          const copied = await this.copyAsset(copyFrom.id, project.id, 'portrait.png', portrait)
          project.portraits.push(copied)
          project.selectedPortraitId = copied.id
          project.characterLocked = copyFrom.characterLocked
        }
      }
      if (initialize) await initialize(project)
      await this.saveProject(project)
      await this.updateProjectIndex(project, false)
    } catch (error) {
      await this.removeProjectFiles(project.id).catch(() => {})
      throw error
    }
    return project
  }

  updateProjectIndex(project, remove) {
    const update = this.indexQueue
      .catch(() => {})
      .then(async () => {
        const ids = new Set([...this.projects.keys(), ...this.unavailable])
        if (remove) ids.delete(project.id)
        else ids.add(project.id)
        await this.writeJson('index.json', [...ids])
        if (remove) this.projects.delete(project.id)
        else this.projects.set(project.id, project)
      })
    this.indexQueue = update
    return update
  }

  async importProject(snapshot, files, id = randomUUID(), device) {
    if (this.unavailable.has(id) || this.projects.has(id))
      throw Object.assign(new Error('作品编号已被占用，请另存为新作品。'), { status: 409 })
    const project = { ...snapshot, id, revision: 0 }
    // 与启动加载相同的迁移顺序：先让旧公式签名的素材按当前清单重签，再核对横幅与字幕。
    migrateVersions(project)
    migrateImportedCaptions(project)
    reconcileWechatBanner(project)
    // 同名作品并存时无法分辨，导入件追加后缀；改名必须晚于上面的物料核对。
    const names = new Set([...this.projects.values()].map((item) => item.plan.name))
    const name = importedProjectName(project.plan.name, names, device)
    if (name !== project.plan.name) {
      const previousPlan = project.plan
      project.plan = { ...previousPlan, name }
      // Keep the valid implicit WeChat title separate from the library suffix.
      if (project.wechatMode && !previousPlan.wechatName && !wechatNameError(previousPlan.name))
        project.plan.wechatName = previousPlan.name
      rebindMaterialSignatures(project, previousPlan)
    }
    const directory = path.join(this.projectDirectory(project.id), 'assets')
    refreshAssetUrls(project)
    for (const job of project.jobs) job.projectId = project.id
    try {
      await fs.mkdir(directory, { recursive: true })
      await forEachConcurrently(files, 3, ([filename, bytes]) =>
        fs.writeFile(path.join(directory, filename), bytes, { flag: 'wx' }),
      )
      await this.saveProject(project)
      await this.updateProjectIndex(project, false)
      return project
    } catch (error) {
      await this.removeProjectFiles(project.id).catch(() => {})
      throw error
    }
  }

  async applySyncedProject(id, snapshot, { trashDate, files, confirmVersion }) {
    const previous = this.projects.get(id)
    const project = {
      ...snapshot,
      id,
      revision: previous?.revision ?? 0,
      planRevision: (previous?.planRevision ?? 0) + 1,
      planDraft: previous?.planDraft,
      series: previous?.series,
      trashedAt: trashDate,
      messages: previous?.messages ?? [],
      jobs:
        previous?.jobs?.map((job) => ({
          ...job,
          findings: job.findings?.map((finding) => ({ ...finding })),
          // Legacy interrupted tasks may predate revision checks.
          planRevision: job.planRevision ?? previous.planRevision,
        })) ?? [],
      usage: previous?.usage ?? [],
    }
    if (snapshot.ignoredFindings)
      inheritIgnores(
        project,
        project.jobs.flatMap((job) => job.findings ?? []),
      )
    migrateVersions(project)
    migrateImportedCaptions(project)
    reconcileWechatBanner(project)
    refreshAssetUrls(project)
    await forEachConcurrently(files, 3, ([filename, bytes]) =>
      this.restoreAsset(id, filename, bytes),
    )
    await confirmVersion()
    await this.saveProject(project)
    if (previous) this.projects.set(id, project)
    else await this.updateProjectIndex(project, false)
    return project
  }

  async copyAsset(sourceId, projectId, name, asset) {
    return {
      ...asset,
      ...(await this.asset(projectId, name, await this.readAsset(sourceId, asset), asset)),
    }
  }

  async setTrashed(project, trash) {
    if (Boolean(project.trashedAt) === trash) return project
    const updated = { ...project, trashedAt: trash ? new Date().toISOString() : null }
    await this.saveProject(updated)
    this.projects.set(project.id, updated)
    return updated
  }

  async purgeProject(project, { fromSync = false } = {}) {
    if (!project.trashedAt && !fromSync)
      throw Object.assign(new Error('请先将作品移入回收站。'), { status: 409 })
    this.discardScheduledSave(project.id)
    const directory = this.projectDirectory(project.id)
    const removal = this.queueWrite(directory, async () => {
      const { id } = project
      const source = await this.checkedProjectDirectory(id)
      if (!source || this.projects.get(id) !== project)
        throw Object.assign(new Error('作品已变更，请刷新后重试。'), { status: 409 })
      const purgeId = randomUUID()
      const staged = source + '.purge.' + purgeId
      await this.writeJson(deletionFile(id), {
        name: project.plan.name,
        updatedAt: new Date().toISOString(),
        purgeId,
      })
      // The index is the commit point. Keep the entire directory intact until it is durable.
      try {
        await fs.rename(source, staged)
      } catch (error) {
        await fs.unlink(path.join(this.directory, deletionFile(id))).catch(() => {})
        throw error
      }
      try {
        await this.updateProjectIndex(project, true)
      } catch (error) {
        try {
          await this.rollbackPurge(id, staged)
        } catch {
          // Don't let another write recreate the directory before recovery at startup.
          this.projects.delete(id)
          this.unavailable.add(id)
        }
        throw error
      }
      // A file lock can delay cleanup, but cannot undo an already committed deletion.
      await this.removeProjectFiles(id, purgeId).catch(() => {})
    })
    await removal
    if (this.writeQueues.get(directory)?.tail === removal) this.writeQueues.delete(directory)
  }

  async rollbackPurge(id, staged) {
    const destination = this.projectDirectory(id)
    const exists = await fs.lstat(destination).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (exists) throw new Error('原位置已有作品，已保留两份目录。')
    await fs.rename(staged, destination)
    await fs.unlink(path.join(this.directory, deletionFile(id))).catch(() => {})
  }

  async recoverPurges(index) {
    // A malformed index cannot establish that a deletion was committed.
    for (const id of index) this.assertId(id)
    const folders = await fs.readdir(path.join(this.directory, 'projects'), { withFileTypes: true })
    for (const folder of folders) {
      const match = folder.isDirectory() && stagedPurge.exec(folder.name)
      if (!match) continue
      const [, id, purgeId] = match
      try {
        const deletion = await this.readJson(deletionFile(id), null)
        if (deletion?.purgeId !== purgeId) continue
        if (index.has(id)) {
          const staged = await this.checkedProjectDirectory(id, purgeId)
          if (staged) await this.rollbackPurge(id, staged)
        } else await this.removeProjectFiles(id, purgeId)
      } catch {
        // Keep the staged files for retry. Indexed projects still go through normal loading.
      }
    }
  }

  async checkedProjectDirectory(id, purgeId) {
    const root = path.join(await fs.realpath(this.directory), 'projects')
    const target = this.projectDirectory(id) + (purgeId ? '.purge.' + purgeId : '')
    let directory
    try {
      directory = await fs.realpath(target)
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    if (path.dirname(directory) !== root || path.basename(directory) !== path.basename(target))
      throw Object.assign(new Error('无法确认作品文件夹的位置。'), { status: 409 })
    const assets = path.join(directory, 'assets')
    try {
      if ((await fs.realpath(assets)) !== assets)
        throw Object.assign(new Error('无法确认素材文件夹的位置。'), { status: 409 })
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return directory
  }

  async removeProjectFiles(id, purgeId) {
    const directory = await this.checkedProjectDirectory(id, purgeId)
    if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }

  // 进度与用量这类中间状态合并落盘，避免每完成一帧就重写整份作品。
  scheduleSave(project, delay = 400) {
    const scheduled = this.scheduledSaves.get(project.id)
    if (scheduled) return scheduled.promise
    let settle
    const promise = new Promise((resolve, reject) => {
      settle = { resolve, reject }
    })
    const timer = setTimeout(() => {
      this.scheduledSaves.delete(project.id)
      this.persistProject(project).then(settle.resolve, settle.reject)
    }, delay)
    this.scheduledSaves.set(project.id, { timer, promise, settle })
    return promise
  }

  discardScheduledSave(id) {
    const scheduled = this.scheduledSaves.get(id)
    if (!scheduled) return
    clearTimeout(scheduled.timer)
    this.scheduledSaves.delete(id)
    scheduled.settle.resolve(null)
  }

  async saveProject(project) {
    const scheduled = this.scheduledSaves.get(project.id)
    if (!scheduled) return this.persistProject(project)
    clearTimeout(scheduled.timer)
    this.scheduledSaves.delete(project.id)
    try {
      const saved = await this.persistProject(project)
      scheduled.settle.resolve(saved)
      return saved
    } catch (error) {
      scheduled.settle.reject(error)
      throw error
    }
  }

  async persistProject(project) {
    project.wechatAppreciationIds ??= selectedAppreciationIds(project)
    project.isDemo = Boolean(
      this.activePortrait(project)?.demo ||
        project.plan.stickers.some(
          (item) => project.stickers[item.id]?.png?.demo || project.stickers[item.id]?.gif?.demo,
        ) ||
        Object.values(project.materials).some((asset) => asset.demo),
    )
    const snapshot = structuredClone(project)
    const directory = this.projectDirectory(project.id)
    const target = path.join(directory, 'project.json')
    await this.queueWrite(directory, async (queue) => {
      const revision = Math.max(snapshot.revision || 0, queue.revision) + 1
      const updatedAt = new Date().toISOString()
      const content = JSON.stringify({ ...snapshot, revision, updatedAt }, null, 2)
      await this.replaceJson(target, content)
      queue.revision = revision
      project.revision = revision
      project.updatedAt = updatedAt
    })
    return project
  }

  // A cancelled item may have finished writing a file before it became part of
  // the project. Only consider files created by this job, never an older version.
  jobAssetWriter(project) {
    const written = new Set()
    return {
      asset: async (id, ...args) => {
        if (id !== project.id) throw new Error('素材与任务不属于同一份作品。')
        const asset = await this.asset(id, ...args)
        written.add(asset.filename)
        return asset
      },
      discardUnused: () => this.discardUnreferenced(project, written),
    }
  }

  async discardUnreferenced(project, filenames) {
    const unused = new Set(filenames)
    for (const asset of projectAssets(project)) unused.delete(asset.filename)
    for (const name of unused) {
      if (path.basename(name) !== name || !/^[a-z0-9][a-z0-9_.-]*[.](png|gif)$/i.test(name))
        throw new Error('素材文件名无效。')
      await fs.rm(path.join(this.projectDirectory(project.id), 'assets', name), { force: true })
    }
  }

  async asset(projectId, name, bytes, { model = '本地处理', demo = false, prompt = '' } = {}) {
    if (!/^[a-z0-9_.-]{1,120}$/i.test(name)) throw new Error('素材文件名无效')
    const directory = path.join(this.projectDirectory(projectId), 'assets')
    await fs.mkdir(directory, { recursive: true })
    const filename = `${randomUUID()}-${name}`
    await fs.writeFile(path.join(directory, filename), bytes)
    return {
      id: randomUUID(),
      url: `/api/assets/${projectId}/${filename}?v=1`,
      filename,
      bytes: bytes.length,
      model,
      demo,
      prompt,
      createdAt: new Date().toISOString(),
    }
  }

  async restoreAsset(projectId, filename, bytes) {
    if (!/^[a-z0-9_-][a-z0-9_.-]{0,179}$/i.test(filename)) throw new Error('素材文件名无效')
    await this.replaceJson(path.join(this.projectDirectory(projectId), 'assets', filename), bytes)
  }

  async readAsset(projectId, asset) {
    if (!asset || !/^[a-z0-9_.-]{1,180}$/i.test(asset.filename)) throw new Error('素材不存在')
    try {
      return await fs.readFile(
        path.join(this.projectDirectory(projectId), 'assets', asset.filename),
      )
    } catch (error) {
      // Keep the code for callers that recover from a missing file, but never the local path.
      throw Object.assign(new Error('素材不存在或无法读取。'), { code: error.code })
    }
  }

  // Only folders that already hold a manifest count; an interrupted download or
  // import leaves assets behind without a work to show.
  async projectDirectories() {
    const root = path.join(this.directory, 'projects')
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
    const names = entries
      .filter((entry) => entry.isDirectory() && /^[a-z0-9-]{1,80}$/i.test(entry.name))
      .map((entry) => entry.name)
    const present = await Promise.all(
      names.map(async (name) =>
        (await fs.access(path.join(root, name, 'project.json')).then(
          () => true,
          () => false,
        ))
          ? name
          : null,
      ),
    )
    return present.filter(Boolean)
  }

  activePortrait(project) {
    return project.portraits.find((asset) => asset.id === project.selectedPortraitId)
  }

  async savePlanDraft(project, planDraft) {
    const updated = { ...project, planDraft }
    await this.saveProject(updated)
    Object.assign(project, updated)
    return project
  }

  async applyPlan(project, plan, { draftId } = {}) {
    const clearDraft = draftId && project.planDraft?.id === draftId
    if (JSON.stringify(project.plan) === JSON.stringify(plan))
      return clearDraft ? this.savePlanDraft(project, null) : project
    const updated = structuredClone(project)
    if (clearDraft) updated.planDraft = null
    const characterChanged =
      project.plan.character !== plan.character || project.plan.style !== plan.style
    if (characterChanged) {
      updated.characterLocked = false
      updated.candidatePortraitId = null
    }
    for (const id of Object.keys(project.animationDrafts)) {
      const previous = project.plan.stickers.find((item) => item.id === id)
      const next = plan.stickers.find((item) => item.id === id)
      if (
        !previous ||
        !next ||
        next.animation ||
        stickerSignature(project.plan, previous) !== stickerSignature(plan, next)
      )
        delete updated.animationDrafts[id]
    }
    updated.plan = plan
    updated.planRevision++
    reconcileVersions(updated)
    await this.saveProject(updated)
    Object.assign(project, updated)
    return project
  }
}
