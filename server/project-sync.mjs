import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { legacyGifMotion } from './captions.mjs'
import {
  MAX_PROJECT_MANIFEST,
  projectAssetLedgerSchema,
  projectDigest,
  projectDigestSchema,
  projectSnapshotSchema,
  validateProjectAsset,
  validateProjectAssets,
} from './project-backup.mjs'
import { forEachConcurrently, projectAssets } from './store.mjs'
import { normalizeWebdavSettings, strongEtag, WebdavClient, webdavError } from './webdav.mjs'

const SETTINGS_FILE = 'webdav.json'
const STATE_FILE = 'webdav-state.json'
const CATALOG = 'catalog.json'
const state = z.enum(['active', 'trashed', 'deleted'])
const portableProject = projectSnapshotSchema.omit({
  planRevision: true,
  planDraft: true,
  messages: true,
  jobs: true,
  usage: true,
})
const snapshotSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.enum(['active', 'trashed']),
    project: portableProject,
    assets: projectAssetLedgerSchema,
  }),
  z.object({ state: z.literal('deleted') }),
])
const versionInfo = z.object({
  state,
  name: z.string().min(1).max(20),
  updatedAt: z.iso.datetime(),
  hash: projectDigestSchema,
})
const remoteVersion = versionInfo.extend({ revision: z.uuid(), deviceName: z.string().max(24) })
const catalogSchema = z.object({
  version: z.literal(1),
  projects: z.record(z.uuid(), remoteVersion),
})
const conflictSchema = z.object({ local: versionInfo, remote: remoteVersion, copyId: z.uuid() })
const recordsSchema = z.record(
  z.uuid(),
  z.object({
    base: remoteVersion
      .extend({ localRevision: z.number().int().nullish(), syncedAt: z.iso.datetime() })
      .optional(),
    conflict: conflictSchema.optional(),
    copyFingerprint: projectDigestSchema.optional(),
  }),
)
const syncResolutionSchema = z.object({
  choice: z.enum(['both', 'local', 'remote']),
  localHash: projectDigestSchema,
  remoteRevision: z.uuid(),
})
export const syncRequestSchema = z.object({
  connection: projectDigestSchema,
  resolution: syncResolutionSchema.optional(),
})

function canonicalJson(value) {
  return JSON.stringify(value, (_key, member) => {
    if (member && typeof member === 'object' && !Array.isArray(member))
      return Object.fromEntries(
        Object.keys(member)
          .sort()
          .map((key) => [key, member[key]]),
      )
    return member
  })
}

// Both manifests include device-only data (drafts, history and series). A portable
// project hash alone cannot tell whether a previous local copy still preserves it.
function copyFingerprint(project, copy) {
  return projectDigest(canonicalJson([project, copy]))
}

function readDocument(schema, bytes, subject) {
  try {
    return schema.parse(JSON.parse(bytes.toString('utf8')))
  } catch {
    throw webdavError('WebDAV 的' + subject + '格式无效，请检查同步目录。')
  }
}

async function readCatalog(client) {
  const { status, response, bytes } = await client.get(CATALOG, MAX_PROJECT_MANIFEST, {
    optional: true,
  })
  // A LOCK on a new file can create an empty resource before its first write.
  const empty = { version: 1, projects: {} }
  if (status === 404) return { etag: null, size: 0, data: empty }
  return {
    etag: strongEtag(response),
    size: bytes.length,
    data: bytes.length ? readDocument(catalogSchema, bytes, '作品清单') : empty,
  }
}

const revisionFile = (id, revision) => 'revisions/' + id + '/' + revision + '.json'
const blobFile = (sha256) => 'assets/' + sha256 + '.bin'

async function readRevision(client, id, entry) {
  const { bytes } = await client.get(revisionFile(id, entry.revision), MAX_PROJECT_MANIFEST)
  const snapshot = readDocument(snapshotSchema, bytes, '工程版本')
  if (
    projectDigest(bytes) !== entry.hash ||
    snapshot.state !== entry.state ||
    (snapshot.project && snapshot.project.plan.name !== entry.name)
  )
    throw webdavError('WebDAV 工程版本与清单不符。')
  if (snapshot.project) validateProjectAssets(snapshot.project, snapshot.assets)
  return snapshot
}

async function writeCatalog(client, catalog, id, previous, next) {
  return client.withWriteLock(CATALOG, async (token) => {
    if (token) catalog = await readCatalog(client)
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = catalog.data.projects[id]
      if (current?.revision !== previous?.revision || current?.hash !== previous?.hash) return false
      const data = { ...catalog.data, projects: { ...catalog.data.projects, [id]: next } }
      const json = canonicalJson(data)
      const size = Buffer.byteLength(json)
      const nextSize = Math.max(size, catalog.size + 1)
      if (nextSize > MAX_PROJECT_MANIFEST) throw webdavError('WebDAV 同步目录的作品清单过大。', 413)
      // Advance the representation length for servers with size-and-time ETags.
      const body = json + ' '.repeat(nextSize - size)
      if (await client.put(CATALOG, body, { etag: catalog.etag, json: true, token })) return true
      catalog = await readCatalog(client)
    }
    throw webdavError('多台设备正在更新云端清单，请稍后重试。', 409)
  })
}

async function readVerifiedAsset(store, id, file) {
  const bytes = await store.readAsset(id, file)
  if (bytes.length !== file.size || projectDigest(bytes) !== file.sha256)
    throw webdavError('素材在同步期间发生变化，请重新同步。', 409)
  return bytes
}

async function ensureRemoteAsset(client, file, readBytes) {
  const name = blobFile(file.sha256)
  const first = await client.head(name)
  async function complete(head) {
    if (head.status === 404) return false
    const length = head.response.headers.get('content-length')
    if (length !== null && Number(length) !== file.size) return false
    // Repr-Digest describes the stored representation; an ETag or a length alone does not.
    const digest = head.response.headers
      .get('repr-digest')
      ?.split(',')
      .map((field) => field.trim())
      .find((field) => /^sha-256=:[a-zA-Z0-9+/]{43}=:$/.test(field))
    if (digest)
      return digest === 'sha-256=:' + Buffer.from(file.sha256, 'hex').toString('base64') + ':'
    const { bytes, status } = await client.get(name, file.size, { optional: true })
    return status !== 404 && bytes.length === file.size && projectDigest(bytes) === file.sha256
  }
  if (await complete(first)) return
  await client.withWriteLock(name, async (token) => {
    let head = token ? await client.head(name) : first
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await complete(head)) return
      const bytes = await readBytes()
      const etag = head.status === 404 ? undefined : strongEtag(head.response)
      if (await client.put(name, bytes, { etag, token })) {
        if (!(await complete(await client.head(name))))
          throw webdavError('云端写入后未通过内容校验：' + file.filename)
        return
      }
      head = await client.head(name)
    }
    throw webdavError('素材正在被其他设备更新，请重新同步。', 409)
  })
}

async function localSnapshot(store, project, client, baseline) {
  // Immutable filenames must match the last common revision, not today's disk contents.
  const known = new Map((baseline?.assets ?? []).map((file) => [file.filename, file]))
  const snapshot = portableProject.parse(project)
  for (const [id, sticker] of Object.entries(snapshot.stickers)) {
    for (const version of [sticker.gif, ...sticker.versions.filter(({ type }) => type === 'gif')]) {
      if (!version?.bakedCaption || version.legacyMotion) continue
      if (['本地轻动效', '演示轻动效'].includes(version.model))
        version.legacyMotion = legacyGifMotion(project, id, version)
    }
  }
  const assets = []
  const names = [...new Set(Array.from(projectAssets(snapshot), ({ filename }) => filename))].sort()
  const digests = new Map()
  await forEachConcurrently(names, 4, async (filename) => {
    client.signal?.throwIfAborted()
    const expected = known.get(filename)
    const bytes = await store.readAsset(project.id, { filename }).catch((error) => {
      if (error.code !== 'ENOENT' || !expected) throw error
    })
    if (expected) {
      if (!bytes || bytes.length !== expected.size || projectDigest(bytes) !== expected.sha256) {
        const replacement = await client.get(blobFile(expected.sha256), expected.size)
        await validateProjectAsset(replacement.bytes, expected)
        await store.restoreAsset(project.id, filename, replacement.bytes)
      }
      digests.set(filename, expected)
    } else {
      const file = { filename, size: bytes.length, sha256: projectDigest(bytes) }
      await validateProjectAsset(bytes, file)
      digests.set(filename, file)
    }
  })
  for (const filename of names) assets.push(digests.get(filename))
  const { state, ...payload } = snapshotSchema.parse({
    state: project.trashedAt ? 'trashed' : 'active',
    project: snapshot,
    assets,
  })
  validateProjectAssets(payload.project, payload.assets)
  return createLocalVersion({ state, ...payload }, project.plan.name, project.updatedAt)
}

function createLocalVersion(snapshot, name, updatedAt) {
  const body = Buffer.from(canonicalJson(snapshot))
  if (body.length > MAX_PROJECT_MANIFEST) throw webdavError('工程清单超过 WebDAV 的大小限制。', 413)
  return {
    snapshot,
    body,
    info: { name, updatedAt, state: snapshot.state, hash: projectDigest(body) },
  }
}

async function* downloadAssets(store, client, id, assets, progress) {
  const byHash = new Map()
  for (const file of assets) {
    const siblings = byHash.get(file.sha256) ?? []
    siblings.push(file)
    byHash.set(file.sha256, siblings)
  }
  for (const siblings of byHash.values()) {
    client.signal?.throwIfAborted()
    let bytes
    const missing = []
    for (const file of siblings) {
      const existing = await store.readAsset(id, file).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!existing) {
        missing.push(file)
        continue
      }
      // Filenames are immutable. Keep files that may still be referenced by an open project.
      if (existing.length !== file.size || projectDigest(existing) !== file.sha256)
        throw webdavError('本机素材与云端校验值不符，请先保留本机工程备份。', 409)
      bytes ??= existing
      progress.done++
    }
    if (!missing.length) continue
    if (!bytes) {
      const { sha256, size } = missing[0]
      const downloaded = await client.get(blobFile(sha256), size)
      bytes = downloaded.bytes
    }
    for (const file of missing) {
      await validateProjectAsset(bytes, file)
      yield [file.filename, bytes]
      progress.done++
    }
  }
}

export class ProjectSync {
  constructor(store) {
    this.store = store
  }

  async initialize() {
    const saved = await this.store.readJson(SETTINGS_FILE, null)
    this.settings = saved
      ? {
          ...normalizeWebdavSettings(saved),
          writeMode: z.enum(['lock', 'conditional']).parse(saved.writeMode),
        }
      : null
    this.profiles = z
      .record(projectDigestSchema, recordsSchema)
      .parse(await this.store.readJson(STATE_FILE, {}))
    return this
  }

  get scope() {
    return (
      this.settings &&
      projectDigest(
        JSON.stringify([this.settings.url, this.settings.folder, this.settings.username]),
      )
    )
  }

  get records() {
    return this.profiles[this.scope] ?? {}
  }

  publicSettings() {
    if (!this.settings) return null
    const { password, writeMode, ...fields } = this.settings
    return { ...fields, connection: this.scope, hasPassword: Boolean(password) }
  }

  client(signal) {
    if (!this.settings) throw webdavError('请先保存 WebDAV 连接设置。', 400)
    return new WebdavClient(this.settings, signal)
  }

  async exclusive(task) {
    if (this.busy) throw webdavError('正在同步或测试连接，请稍后重试。', 409)
    this.busy = true
    try {
      return await task()
    } finally {
      this.busy = false
      this.progress = undefined
    }
  }

  async configure(input, signal, save) {
    return this.exclusive(async () => {
      const settings = normalizeWebdavSettings(input, this.settings)
      const client = new WebdavClient(settings, signal)
      settings.writeMode = await client.test()
      await readCatalog(client)
      if (save) {
        await this.store.writeJson(SETTINGS_FILE, settings)
        this.settings = settings
      }
      return this.publicSettings()
    })
  }

  async disconnect() {
    return this.exclusive(async () => {
      await this.store.writeJson(SETTINGS_FILE, null)
      this.settings = null
    })
  }

  async record(id, value) {
    const profiles = { ...this.profiles, [this.scope]: { ...this.records, [id]: value } }
    await this.store.writeJson(STATE_FILE, profiles)
    this.profiles = profiles
  }

  projectStatus(project) {
    const record = this.records[project.id]
    if (!this.settings || !record) return undefined
    return {
      status: record.conflict
        ? 'conflict'
        : record.base?.localRevision === project.revision
          ? 'synced'
          : 'pending',
      syncedAt: record.base?.syncedAt,
    }
  }

  async catalog(signal) {
    const scope = this.scope
    const { data } = await readCatalog(this.client(signal))
    if (scope !== this.scope) throw webdavError('同步连接已更换，请刷新云端作品。', 409)
    const local = []
    const cloud = []
    for (const project of this.store.projects.values()) {
      const remote = data.projects[project.id]
      const record = this.records[project.id]
      const base = record?.base
      let status = this.projectStatus(project)?.status ?? 'new'
      if (base && status !== 'conflict' && remote?.revision !== base.revision) status = 'pending'
      local.push({
        id: project.id,
        name: project.plan.name,
        state: project.trashedAt ? 'trashed' : 'active',
        status,
        syncedAt: base?.syncedAt,
        remoteState: remote?.state,
        conflict: record?.conflict,
      })
    }
    for (const [id, record] of Object.entries(this.records)) {
      if (this.store.projects.has(id) || this.store.unavailable.has(id)) continue
      const deletion = await this.store.readJson('project-deletions/' + id + '.json', null)
      const remote = data.projects[id]
      if (
        deletion &&
        (record.conflict ||
          record.base?.state !== 'deleted' ||
          (remote && remote.state !== 'deleted'))
      ) {
        local.push({
          id,
          name: deletion.name,
          state: 'deleted',
          status: record.conflict ? 'conflict' : 'pending',
          syncedAt: record.base?.syncedAt,
          conflict: record.conflict,
        })
      }
    }
    const localIds = new Set([...local.map(({ id }) => id), ...this.store.unavailable])
    for (const [id, entry] of Object.entries(data.projects)) {
      if (entry.state !== 'deleted' && !localIds.has(id)) cloud.push({ id, ...entry })
    }
    return { connection: scope, local, cloud }
  }

  async ensureAssets(client, id, local) {
    const files = local.snapshot.assets ?? []
    this.progress = { id, phase: 'uploading', done: 0, total: files.length }
    const inflight = new Map()
    await forEachConcurrently(files, 3, async (file) => {
      let task = inflight.get(file.sha256)
      if (!task) {
        task = ensureRemoteAsset(client, file, () => readVerifiedAsset(this.store, id, file))
        inflight.set(file.sha256, task)
      }
      await task
      this.progress.done++
    })
  }

  async upload(client, catalog, id, local, remote) {
    await this.ensureAssets(client, id, local)
    const entry = {
      ...local.info,
      revision: randomUUID(),
      deviceName: this.settings.deviceName,
      updatedAt: new Date().toISOString(),
    }
    await client.makeDirectory(client.directory + 'revisions/' + id + '/')
    if (!(await client.put(revisionFile(id, entry.revision), local.body, { json: true })))
      throw webdavError('无法创建新的工程版本，请重试。', 409)
    // Publish only after the exact version other devices will read has passed validation.
    await readRevision(client, id, entry)
    return (await writeCatalog(client, catalog, id, remote, entry)) ? entry : null
  }

  async download(client, id, remote, project) {
    const snapshot = await readRevision(client, id, remote)
    const confirmVersion = async () => {
      const latest = (await readCatalog(client)).data.projects[id]
      if (latest?.revision !== remote.revision || latest.hash !== remote.hash)
        throw webdavError('下载期间云端版本已更新，请重新同步。', 409)
    }
    if (snapshot.state === 'deleted') {
      await confirmVersion()
      if (project) await this.store.purgeProject(project, { fromSync: true })
      return null
    }
    this.progress = { id, phase: 'downloading', done: 0, total: snapshot.assets.length }
    return this.store.applySyncedProject(id, snapshot.project, {
      trashDate: remote.state === 'trashed' ? remote.updatedAt : null,
      files: downloadAssets(this.store, client, id, snapshot.assets, this.progress),
      confirmVersion,
    })
  }

  conflictVersion(id, local, remote) {
    // A destructive choice must also expire when a device-only draft changes.
    const revision = this.store.projects.get(id)?.revision
    return remote?.state === 'deleted' && revision != null
      ? { ...local.info, hash: projectDigest(local.info.hash + ':' + revision) }
      : local.info
  }

  async saveConflict(id, base, local, remote) {
    const version = this.conflictVersion(id, local, remote)
    const existing = this.records[id]
    const sameLocal = existing?.conflict?.local.hash === version.hash
    const copyId = sameLocal ? existing.conflict.copyId : randomUUID()
    const conflict = { local: version, remote, copyId }
    await this.record(id, {
      base,
      conflict,
      copyFingerprint: sameLocal ? existing.copyFingerprint : undefined,
    })
    return { status: 'conflict', conflict }
  }

  async copyConflict(project, local, copyId, signal) {
    const store = this.store
    const snapshot = projectSnapshotSchema.parse(project)
    // 系列资料只属于本机角色库，在创建本机冲突副本时单独保留。
    if (project.series) snapshot.series = structuredClone(project.series)
    async function* files() {
      for (const file of local.snapshot.assets) {
        signal?.throwIfAborted()
        yield [file.filename, await readVerifiedAsset(store, project.id, file)]
      }
    }
    return store.importProject(snapshot, files(), copyId, this.settings.deviceName)
  }

  async verifyCopyAssets(project, copy, files, signal) {
    await forEachConcurrently(files, 3, async (file) => {
      signal?.throwIfAborted()
      const bytes = await this.store.readAsset(copy.id, file).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (bytes && projectDigest(bytes) === file.sha256) return
      const source = await readVerifiedAsset(this.store, project.id, file)
      await this.store.restoreAsset(copy.id, file.filename, source)
    })
  }

  async preserveCopy(project, local, record, signal, withLocalProject, download) {
    const { copyId } = record.conflict
    const previous = this.store.projects.get(copyId)
    const reusable =
      previous &&
      !previous.trashedAt &&
      record.copyFingerprint &&
      record.copyFingerprint === copyFingerprint(project, previous)
    let copy = previous
    if (!reusable) {
      // A changed, discarded or unverified copy belongs to the user. Never replace it.
      const newId =
        previous || record.copyFingerprint || this.store.unavailable.has(copyId)
          ? randomUUID()
          : copyId
      copy = await this.copyConflict(project, local, newId, signal)
    }
    // Hold the copy's edit guard until the original has been replaced or deleted.
    return withLocalProject(copy.id, async (current) => {
      if (current !== copy) throw webdavError('本机副本已变更，请重新同步。', 409)
      if (reusable) {
        await this.verifyCopyAssets(project, copy, local.snapshot.assets, signal)
      } else {
        await this.record(project.id, {
          ...record,
          conflict: { ...record.conflict, copyId: copy.id },
          copyFingerprint: copyFingerprint(project, copy),
        })
      }
      return download(copy.id)
    })
  }

  sync(id, { connection, resolution }, signal, withLocalProject) {
    return this.exclusive(() => {
      if (connection !== this.scope) throw webdavError('同步连接已更换，请刷新云端作品。', 409)
      return withLocalProject(id, (project) =>
        this.syncLocked(id, project, resolution, this.client(signal), withLocalProject),
      )
    })
  }

  async syncLocked(id, project, resolution, client, withLocalProject) {
    if (this.store.unavailable.has(id))
      throw webdavError('这份作品的本机文件待恢复，请先从备份恢复或修复清单。', 409)
    const record = this.records[id]
    const base = record?.base
    const catalog = await readCatalog(client)
    let remote = catalog.data.projects[id]
    const remoteAtBase = remote && base?.revision === remote.revision && base.hash === remote.hash
    let verifiedRemote = false
    let local
    if (project) {
      this.progress = { id, phase: 'checking' }
      const baseline =
        base && base.state !== 'deleted' ? await readRevision(client, id, base) : null
      verifiedRemote =
        baseline && remoteAtBase && base.name === remote.name && base.state === remote.state
      local = await localSnapshot(this.store, project, client, baseline)
    } else if (record) {
      const deletion = await this.store.readJson('project-deletions/' + id + '.json', null)
      const source = deletion ?? (base?.state === 'deleted' ? base : undefined)
      if (source) local = createLocalVersion({ state: 'deleted' }, source.name, source.updatedAt)
    }
    if (!remote && base)
      throw webdavError('云端版本记录已缺失，请检查同步目录或恢复 WebDAV 备份。', 409)
    if (!remote && !local) throw webdavError('找不到要同步的作品。', 404)

    const finish = async (status, next, current, copyId) => {
      await this.record(id, {
        base: {
          ...next,
          localRevision: current?.revision ?? null,
          syncedAt: new Date().toISOString(),
        },
      })
      return { status, state: next.state, copyId }
    }
    if (local && remote && local.info.hash === remote.hash) {
      if (!verifiedRemote) await readRevision(client, id, remote)
      await this.ensureAssets(client, id, local)
      if ((await readCatalog(client)).data.projects[id]?.revision !== remote.revision)
        throw webdavError('核验期间云端版本已更新，请重新同步。', 409)
      return finish('unchanged', remote, project)
    }

    const freshChoice =
      resolution &&
      local &&
      resolution.localHash === this.conflictVersion(id, local, remote).hash &&
      resolution.remoteRevision === remote?.revision &&
      resolution.localHash === record?.conflict?.local.hash &&
      resolution.remoteRevision === record?.conflict?.remote.revision
    if (resolution && !freshChoice) {
      if (local && remote) return this.saveConflict(id, base, local, remote)
      throw webdavError('同步版本已变化，请重新检查。', 409)
    }
    if (project && remote?.state === 'deleted' && !freshChoice)
      return this.saveConflict(id, base, local, remote)
    const pull = freshChoice
      ? resolution.choice !== 'local'
      : !local || local.info.hash === base?.hash
    if (pull) {
      const download = async (copyId) => {
        const current = await this.download(client, id, remote, project)
        return finish('downloaded', remote, current, copyId)
      }
      if (freshChoice && resolution.choice === 'both') {
        if (!project) throw webdavError('本机仅有删除记录，请选择要保留的版本。', 409)
        return this.preserveCopy(project, local, record, client.signal, withLocalProject, download)
      }
      return download()
    }
    if (!remote || freshChoice || remoteAtBase) {
      if (remote && !verifiedRemote) await readRevision(client, id, remote)
      const saved = await this.upload(client, catalog, id, local, remote)
      if (saved) return finish('uploaded', saved, project)
      remote = (await readCatalog(client)).data.projects[id]
      if (remote?.hash === local.info.hash) return finish('unchanged', remote, project)
    }
    if (!remote) throw webdavError('云端版本记录已变化，请刷新后重试。', 409)
    return this.saveConflict(id, base, local, remote)
  }
}
