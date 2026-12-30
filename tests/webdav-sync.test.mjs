import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { createApp } from '../server/index.mjs'
import { fixture, json, listen, readBody } from './helpers.mjs'
import { storyboardSheet } from './sticker-fixtures.mjs'

const password = 'webdav-test-password'
const user = 'sync-test'
const authorization = 'Basic ' + Buffer.from(user + ':' + password).toString('base64')
const assetPath = /\/assets\//

async function davFixture(
  test,
  { honorConditions = true, supportsLocks = false, reprDigest = true } = {},
) {
  const directories = new Set(['/dav/'])
  const files = new Map()
  const locks = new Map()
  const requests = []
  const dav = { files, requests, reject: undefined, beforeCatalogPut: undefined }
  const endpoint = await listen(test, async (request, response) => {
    const { method, headers, url } = request
    if (headers.authorization !== authorization) {
      response.writeHead(401).end('Private server error body')
      return
    }
    const name = new URL(url, 'http://localhost').pathname
    const operation = { method, name, status: 0 }
    requests.push(operation)
    function reply(status, body = null, headers = {}) {
      operation.status = status
      response.writeHead(status, headers).end(body)
    }
    if (dav.reject?.(operation)) {
      request.socket.destroy()
      return
    }
    if (method === 'MKCOL') {
      if (directories.has(name)) return reply(supportsLocks ? 500 : 405)
      if (!directories.has(path.posix.dirname(name.slice(0, -1)) + '/')) return reply(409)
      directories.add(name)
      return reply(201)
    }
    if (method === 'PROPFIND') {
      request.resume()
      if (!directories.has(name)) return reply(404)
      return reply(207, '<D:multistatus xmlns:D="DAV:"><D:collection/></D:multistatus>')
    }
    if (method === 'LOCK') {
      for await (const _ of request) {
        // Read the request before replying so the test connection can be reused.
      }
      if (!supportsLocks) return reply(405)
      if (locks.has(name)) return reply(423)
      const token = '<opaquelocktoken:' + randomUUID() + '>'
      locks.set(name, token)
      if (!files.has(name)) files.set(name, { bytes: Buffer.alloc(0), etag: '"length-0"' })
      return reply(200, null, { 'Lock-Token': token })
    }
    if (method === 'UNLOCK') {
      if (locks.get(name) !== headers['lock-token']) return reply(409)
      locks.delete(name)
      return reply(204)
    }
    if (method === 'PUT') {
      if (!directories.has(path.posix.dirname(name) + '/')) return reply(409)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      if (name.endsWith('/catalog.json')) await dav.beforeCatalogPut?.()
      if (locks.has(name) && headers.if !== '(' + locks.get(name) + ')') return reply(423)
      const current = files.get(name)
      if (
        honorConditions &&
        ((headers['if-none-match'] === '*' && current) ||
          (headers['if-match'] && headers['if-match'] !== current?.etag))
      )
        return reply(412)
      const etag = supportsLocks
        ? '"length-' + bytes.length + '"'
        : '"' + createHash('sha256').update(bytes).digest('hex') + '"'
      files.set(name, { bytes: dav.onWrite?.(name, bytes) ?? bytes, etag })
      return reply(current ? 204 : 201)
    }
    const file = files.get(name)
    if (!file) return reply(404)
    if (method === 'DELETE') {
      files.delete(name)
      return reply(204)
    }
    if (method === 'GET' || method === 'HEAD') {
      return reply(200, method === 'HEAD' ? null : file.bytes, {
        Etag: file.etag,
        'Content-Length': file.bytes.length,
        ...(reprDigest &&
          headers['want-repr-digest'] && {
            'Repr-Digest':
              'sha-256=:' + createHash('sha256').update(file.bytes).digest('base64') + ':',
          }),
      })
    }
    return reply(405)
  })
  const save = async (workspace, deviceName) => {
    const { settings } = await workspace.request('/webdav/settings', 'PUT', {
      url: endpoint + '/dav/',
      username: user,
      password,
      folder: '工作区/MemeForge',
      deviceName,
    })
    assert.equal(settings.password, undefined)
    assert.equal(settings.hasPassword, true)
    return (id, resolution, expected = 200) =>
      workspace.request(
        '/webdav/projects/' + id + '/sync',
        'POST',
        {
          connection: settings.connection,
          resolution,
        },
        expected,
      )
  }
  return { ...dav, endpoint, save, control: dav, locks }
}

async function rename(workspace, id, name) {
  const project = await workspace.request('/projects/' + id)
  return workspace.request('/projects/' + id + '/plan', 'PUT', { ...project.plan, name }, 200, {
    'If-Match': `"${project.planRevision}"`,
  })
}

const cloud = (workspace) => workspace.request('/webdav/catalog')
const matching = (dav, method, pattern) =>
  dav.requests.filter((request) => request.method === method && pattern.test(request.name))
const trash = (workspace, id) => workspace.request('/projects/' + id + '/trash', 'POST')
const restore = (workspace, id) => workspace.request('/projects/' + id + '/restore', 'POST')
const choice = (conflict, value) => ({
  choice: value,
  localHash: conflict.local.hash,
  remoteRevision: conflict.remote.revision,
})

test('WebDAV 双向增量同步保留工程与本机配置，识别冲突并同步回收站和删除记录', async (test) => {
  const [dav, desk, server] = await Promise.all([
    davFixture(test),
    fixture(test, { seed: true }),
    fixture(test),
  ])
  const [deskSync, serverSync] = await Promise.all([
    dav.save(desk, '台式机'),
    dav.save(server, '容器'),
  ])
  const project = desk.store.listProjects()[0]
  const { id } = project
  const initialPngId = project.stickers['01'].png.id
  await desk.store.saveSettings({
    ...desk.store.settings,
    image: { ...desk.store.settings.image, apiKey: 'local-image-key' },
  })
  assert.equal((await deskSync(id)).status, 'uploaded')
  assert.equal((await cloud(server)).cloud[0].id, id)
  assert.equal((await serverSync(id)).status, 'downloaded')
  assert.equal((await server.request('/projects/' + id)).messages.length, 0)
  assert.equal(server.store.settings.image.apiKey, '')
  const remoteFiles = [...dav.files.values()].filter(({ bytes }) => bytes[0] === 123)
  assert.ok(
    remoteFiles.every(
      ({ bytes }) => !bytes.includes(password) && !bytes.includes('local-image-key'),
    ),
  )
  assert.equal((await serverSync(id)).status, 'unchanged')

  await desk.request('/projects/' + id + '/captions', 'PUT', {
    settings: { enabled: true, position: 'top', font: 'sans', size: 24, outline: 1 },
  })
  let putCount = matching(dav, 'PUT', assetPath).length
  let getCount = matching(dav, 'GET', assetPath).length
  assert.equal((await deskSync(id)).status, 'uploaded')
  assert.equal((await serverSync(id)).status, 'downloaded')
  assert.equal(matching(dav, 'PUT', assetPath).length, putCount)
  assert.equal(matching(dav, 'GET', assetPath).length, getCount)
  assert.equal((await server.request('/projects/' + id)).captions.default.position, 'top')

  const generation = await desk.request(
    '/projects/' + id + '/jobs',
    'POST',
    {
      kind: 'gif',
      gifMode: 'motion',
      ids: ['03'],
      frames: 8,
      delay: 110,
    },
    202,
  )
  const { project: generated } = await desk.waitJob(id, generation.job.id)
  const nextGif = generated.stickers['03'].gif
  assert.equal((await deskSync(id)).status, 'uploaded')
  assert.equal((await serverSync(id)).status, 'downloaded')
  assert.equal(matching(dav, 'PUT', assetPath).length - putCount, 1)
  assert.equal(matching(dav, 'GET', assetPath).length - getCount, 1)
  const received = await server.request('/projects/' + id)
  assert.equal(received.stickers['03'].gif.id, nextGif.id)
  assert.ok(
    received.stickers['03'].versions.some(({ type, id }) => type === 'gif' && id !== nextGif.id),
  )
  assert.equal(received.stickers['01'].png.id, initialPngId)
  assert.equal(received.jobs.length, 0)
  const gif = await fetch(server.base + received.stickers['03'].gif.url)
  assert.equal(gif.status, 200)
  assert.equal(
    Buffer.from(await gif.arrayBuffer())
      .subarray(0, 6)
      .toString(),
    'GIF89a',
  )

  await Promise.all([rename(desk, id, '台式机改稿'), rename(server, id, '云端改稿')])
  assert.equal((await serverSync(id)).status, 'uploaded')
  const { conflict } = await deskSync(id)
  assert.equal(conflict.local.name, '台式机改稿')
  assert.equal(conflict.remote.name, '云端改稿')
  assert.equal((await desk.request('/projects'))[0].sync.status, 'conflict')
  await rename(server, id, '云端再次改稿')
  await serverSync(id)
  const stale = await deskSync(id, choice(conflict, 'both'))
  assert.equal(stale.status, 'conflict')
  assert.equal((await desk.request('/projects')).length, 1)
  const preserved = await deskSync(id, choice(stale.conflict, 'both'))
  assert.ok(preserved.copyId)
  const fork = await desk.request('/projects/' + preserved.copyId)
  assert.equal(fork.plan.name, '台式机改稿（台式机）')
  assert.equal(fork.stickers['03'].gif.id, nextGif.id)
  assert.equal((await desk.request('/projects/' + id)).plan.name, '云端再次改稿')
  assert.equal((await deskSync(id)).status, 'unchanged')

  await trash(server, id)
  assert.equal((await serverSync(id)).state, 'trashed')
  assert.equal((await deskSync(id)).state, 'trashed')
  assert.ok((await desk.request('/projects/trash')).some((entry) => entry.id === id))
  await restore(desk, id)
  assert.equal((await deskSync(id)).state, 'active')
  assert.equal((await serverSync(id)).state, 'active')

  await trash(server, id)
  await server.request('/projects/' + id, 'DELETE')
  assert.ok(
    (await cloud(server)).local.some((entry) => entry.id === id && entry.state === 'deleted'),
  )
  assert.equal((await serverSync(id)).state, 'deleted')
  await rename(desk, id, '离线改稿')
  const deleted = await deskSync(id)
  assert.equal(deleted.conflict.remote.state, 'deleted')
  const result = await deskSync(id, choice(deleted.conflict, 'both'))
  assert.equal(result.state, 'deleted')
  assert.equal((await desk.request('/projects/' + result.copyId)).plan.name, '离线改稿（台式机）')
  await desk.request('/projects/' + id, 'GET', undefined, 404)
  assert.equal((await deskSync(id)).status, 'unchanged')
  assert.ok(!(await cloud(desk)).cloud.some((entry) => entry.id === id))
  putCount = matching(dav, 'PUT', assetPath).length
  getCount = matching(dav, 'GET', assetPath).length
  assert.ok(putCount > 0 && getCount > 0)
})

test('WebDAV 拉取和保留两份都延续本机系列归属，角色档案和历史只留在本机', async (t) => {
  const [dav, desk, phone] = await Promise.all([
    davFixture(t),
    fixture(t, { seed: true }),
    fixture(t),
  ])
  const [syncDesk, syncPhone] = await Promise.all([dav.save(desk, '甲'), dav.save(phone, '乙')])
  const source = desk.store.listProjects()[0]
  const character = await desk.request(
    '/characters',
    'POST',
    {
      projectId: source.id,
      revision: source.revision,
      name: '小柴',
      character: source.plan.character,
      style: source.plan.style,
      published: '仅本机保存的创意',
    },
    201,
  )
  const { id, series } = await desk.request(
    '/characters/' + character.id + '/projects',
    'POST',
    { revision: character.revision, name: '新专辑', theme: '露营', count: 8, referenceIds: [] },
    201,
  )
  await syncDesk(id)
  await syncPhone(id)
  assert.equal(phone.store.getProject(id).series, undefined)
  for (const { bytes } of dav.files.values()) {
    assert.ok(!bytes.includes(character.id))
    assert.ok(!bytes.includes(character.published))
    assert.ok(!bytes.includes(source.plan.name))
  }

  await rename(phone, id, '云端改名')
  await syncPhone(id)
  assert.equal((await syncDesk(id)).status, 'downloaded')
  assert.deepEqual(desk.store.getProject(id).series, series)

  await rename(desk, id, '本机改稿')
  await rename(phone, id, '云端改稿')
  await syncPhone(id)
  const { conflict } = await syncDesk(id)
  const { copyId } = await syncDesk(id, choice(conflict, 'both'))
  const restored = await createApp({ dataDirectory: desk.store.directory, env: {} })
  assert.deepEqual(restored.store.getProject(id).series, series)
  assert.deepEqual(restored.store.getProject(copyId).series, series)
  const [profile] = await desk.request('/characters')
  assert.deepEqual(
    profile.history.map(({ name }) => name).sort(),
    ['云端改稿', '本机改稿（甲）', source.plan.name].sort(),
  )
})

test('WebDAV 候选可跨设备比较、采用和放弃，同一问题的忽略生效且不依赖任务历史', async (t) => {
  const [dav, desk, phone] = await Promise.all([
    davFixture(t),
    fixture(t, { seed: true }),
    fixture(t),
  ])
  const [upload, download] = await Promise.all([dav.save(desk, '甲'), dav.save(phone, '乙')])
  const source = desk.store.listProjects()[0]
  const original = source.stickers['08'].gif
  const route = '/projects/' + source.id
  const sheet = await storyboardSheet(8)
  let calls = 0
  const baseUrl = await listen(t, async (req, res) => {
    await readBody(req)
    calls++
    json(res, { data: [{ b64_json: sheet.toString('base64') }] })
  })
  await desk.request('/settings', 'PUT', { image: { baseUrl } })
  async function inspect() {
    const body = { mode: 'review', repairBudget: 2, limit: 2 }
    const { estimateId } = await desk.request(route + '/suite/estimate', 'POST', body)
    const { job } = await desk.request(route + '/suite', 'POST', { ...body, estimateId }, 202)
    return desk.waitJob(source.id, job.id)
  }
  const initial = await inspect()
  assert.equal(initial.job.status, 'completed')
  assert.equal(calls, 2)
  assert.equal((await upload(source.id)).status, 'uploaded')
  assert.equal((await download(source.id)).status, 'downloaded')
  const remote = await phone.request(route)
  assert.deepEqual(remote.jobs, [])
  assert.equal(remote.repairCandidates.length, 2)
  const [keep, accept] = remote.repairCandidates.sort((a, b) => b.id.localeCompare(a.id))
  assert.equal(keep.id, '08')
  for (const asset of [keep.asset, accept.asset, accept.asset.storyboard]) {
    const response = await fetch(phone.base + asset.url)
    assert.equal(response.status, 200)
    assert.ok(
      Buffer.from(await response.arrayBuffer()).equals(
        await desk.store.readAsset(source.id, asset),
      ),
    )
  }
  for (const [candidate, action] of [
    [keep, 'discard'],
    [accept, 'accept'],
  ])
    await phone.request(route + '/repair-candidates/' + candidate.asset.id, 'PUT', {
      originalId: candidate.originalId,
      action,
      revision: (await phone.request(route)).revision,
    })
  assert.equal((await download(source.id)).status, 'uploaded')
  assert.equal((await upload(source.id)).status, 'downloaded')
  const received = await desk.request(route)
  assert.equal(received.stickers['08'].gif.id, original.id)
  assert.equal(received.stickers[accept.id].gif.id, accept.asset.id)
  assert.deepEqual(received.repairCandidates, [])
  assert.ok(received.jobs[0].findings.find((f) => f.assetId === original.id).ignored)
  const next = await inspect()
  assert.ok(next.job.findings.find((f) => f.assetId === original.id).ignored)
  assert.equal(next.job.calls, 0)
  assert.equal(calls, 2)
})

test('WebDAV 断网后继续传剩余文件，下载完成前保留本机工程，重启后可继续', async (test) => {
  const [dav, first, second] = await Promise.all([
    davFixture(test),
    fixture(test, { seed: true }),
    fixture(test),
  ])
  const [firstSync, secondSync] = await Promise.all([
    dav.save(first, '一号'),
    dav.save(second, '二号'),
  ])
  const { id } = first.store.listProjects()[0]
  let assets = 0
  dav.control.reject = ({ method, name }) =>
    method === 'PUT' && assetPath.test(name) && ++assets >= 2
  await firstSync(id, undefined, 502)
  assert.equal(matching(dav, 'PUT', assetPath).filter(({ status }) => status === 201).length, 1)
  assert.equal((await cloud(second)).cloud.length, 0)
  dav.control.reject = undefined
  await firstSync(id)
  const uploaded = matching(dav, 'PUT', assetPath).filter(({ status }) => status === 201)
  assert.equal(new Set(uploaded.map(({ name }) => name)).size, uploaded.length)
  assert.equal(uploaded.length, [...dav.files.keys()].filter((key) => assetPath.test(key)).length)

  assets = 0
  dav.control.reject = ({ method, name }) =>
    method === 'GET' && assetPath.test(name) && ++assets >= 2
  await secondSync(id, undefined, 502)
  assert.equal((await second.request('/projects')).length, 0)
  const keptFiles = await fs.readdir(path.join(second.store.projectDirectory(id), 'assets'))
  assert.ok(keptFiles.length > 0)
  dav.control.reject = undefined
  const restarted = await createApp({ dataDirectory: second.store.directory, env: {} })
  const base = await listen(test, restarted.app)
  const configuration = await (await fetch(base + '/api/webdav')).json()
  const synced = await fetch(base + '/api/webdav/projects/' + id + '/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ connection: configuration.settings.connection }),
  })
  assert.equal(synced.status, 200, await synced.clone().text())
  assert.equal((await synced.json()).status, 'downloaded')
  assert.equal(restarted.store.getProject(id).stickers['03'].gif.inspection.frames, 8)
  const [firstDownload, ...rest] = matching(dav, 'GET', assetPath).filter(
    ({ status }) => status === 200,
  )
  assert.ok(rest.length > 0)
  assert.ok(rest.every(({ name }) => name !== firstDownload.name))
})

test('WebDAV 并发提交不同作品可以重试合并，拒绝没有条件写入保护的连接', async (test) => {
  const [dav, unsupported, first, second] = await Promise.all([
    davFixture(test),
    davFixture(test, { honorConditions: false }),
    fixture(test),
    fixture(test),
  ])
  const configure = {
    url: unsupported.endpoint + '/dav/',
    username: user,
    password,
    folder: 'MemeForge',
    deviceName: '测试机',
  }
  const declined = await first.request('/webdav/settings', 'PUT', configure, 502)
  assert.match(declined.error, /If-None-Match/u)
  assert.equal((await first.request('/webdav')).settings, null)
  assert.equal(unsupported.files.size, 0)
  const [firstSync, secondSync] = await Promise.all([
    dav.save(first, '一号'),
    dav.save(second, '二号'),
  ])
  const [left, right] = await Promise.all([
    first.request('/projects', 'POST', { name: '第一套' }, 201),
    second.request('/projects', 'POST', { name: '第二套' }, 201),
  ])
  const gate = Promise.withResolvers()
  let arrivals = 0
  dav.control.beforeCatalogPut = async () => {
    arrivals++
    if (arrivals === 2) gate.resolve()
    await gate.promise
  }
  const results = await Promise.all([firstSync(left.id), secondSync(right.id)])
  assert.deepEqual(
    results.map(({ status }) => status),
    ['uploaded', 'uploaded'],
  )
  assert.ok(matching(dav, 'PUT', /catalog\.json$/u).some(({ status }) => status === 412))
  assert.ok((await cloud(first)).cloud.some(({ id }) => id === right.id))
  assert.ok((await cloud(second)).cloud.some(({ id }) => id === left.id))

  await secondSync(left.id)
  await Promise.all([rename(first, left.id, '一号新版本'), rename(second, left.id, '二号新版本')])
  arrivals = 0
  const sameProjectGate = Promise.withResolvers()
  dav.control.beforeCatalogPut = async () => {
    if (++arrivals === 2) sameProjectGate.resolve()
    await sameProjectGate.promise
  }
  const concurrent = await Promise.all([firstSync(left.id), secondSync(left.id)])
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), ['conflict', 'uploaded'])
  assert.equal((await first.request('/projects/' + left.id)).plan.name, '一号新版本')
  assert.equal((await second.request('/projects/' + left.id)).plan.name, '二号新版本')
  await first.request(
    '/webdav/projects/' + randomUUID() + '/sync',
    'POST',
    { connection: 'a'.repeat(64) },
    409,
  )
})

test('写锁串行化 WebDAV 提交，同长度的修改也能得到不同的 ETag', async (test) => {
  const [dav, first, second] = await Promise.all([
    davFixture(test, { supportsLocks: true }),
    fixture(test),
    fixture(test),
  ])
  const [firstSync, secondSync] = await Promise.all([
    dav.save(first, '一号'),
    dav.save(second, '二号'),
  ])
  const { id } = await first.request('/projects', 'POST', { name: '同长度一' }, 201)
  await firstSync(id)
  await secondSync(id)
  await Promise.all([rename(first, id, '同长度二'), rename(second, id, '同长度三')])
  const catalog = [...dav.files.keys()].find((name) => /catalog\.json$/u.test(name))
  const before = dav.files.get(catalog).etag
  const results = await Promise.all([firstSync(id), secondSync(id)])
  assert.deepEqual(results.map(({ status }) => status).sort(), ['conflict', 'uploaded'])
  assert.notEqual(dav.files.get(catalog).etag, before)
  assert.equal(dav.locks.size, 0)
})

test('永久删除提交后清理中断，重启可继续清理并同步新旧格式的删除记录', async (t) => {
  const [dav, desk] = await Promise.all([davFixture(t), fixture(t)])
  const sync = await dav.save(desk, '本机')
  const { store } = desk
  const current = await store.createProject({ name: '本次删除' })
  const legacy = await store.createProject({ name: '旧版删除' })
  await sync(current.id)
  await sync(legacy.id)
  await store.purgeProject(await store.setTrashed(legacy, true))
  await store.writeJson('project-deletions/' + legacy.id + '.json', {
    name: legacy.plan.name,
    updatedAt: legacy.updatedAt,
  })
  t.mock.method(store, 'removeProjectFiles', async () => {
    throw new Error('模拟索引提交后未能清理')
  })
  await store.purgeProject(await store.setTrashed(current, true))
  const root = path.join(store.directory, 'projects')
  assert.equal((await fs.readdir(root)).length, 1)
  const restarted = await createApp({ dataDirectory: store.directory, env: {} })
  assert.deepEqual(await fs.readdir(root), [])
  assert.equal(restarted.store.unavailable.size, 0)
  const base = await listen(t, restarted.app)
  const { connection, local } = await (await fetch(base + '/api/webdav/catalog')).json()
  assert.equal(local.length, 2)
  for (const { id, state } of local) {
    assert.equal(state, 'deleted')
    const response = await fetch(base + '/api/webdav/projects/' + id + '/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connection }),
    })
    assert.deepEqual(await response.json(), { status: 'uploaded', state: 'deleted' })
  }
})

test('远端永久删除须确认，且本机新草稿会使旧确认过期', async (t) => {
  const [dav, a, b] = await Promise.all([davFixture(t), fixture(t), fixture(t)])
  const up = await dav.save(a, '甲'),
    sync = await dav.save(b, '乙')
  const { id } = await a.store.createProject()
  await up(id)
  await sync(id)
  const project = b.store.getProject(id)
  const draft = {
    id: randomUUID(),
    revision: project.planRevision,
    plan: { ...project.plan, name: '只在乙端' },
  }
  await b.store.savePlanDraft(project, draft)
  await trash(a, id)
  await a.request('/projects/' + id, 'DELETE')
  await up(id)
  assert.equal((await cloud(b)).local[0].remoteState, 'deleted')
  const first = await sync(id)
  assert.equal(first.status, 'conflict')
  assert.equal(b.store.getProject(id).planDraft.id, draft.id)
  await b.store.savePlanDraft(project, { ...draft, id: randomUUID() })
  const changed = await sync(id, choice(first.conflict, 'remote'))
  assert.equal(changed.status, 'conflict')
  const resolved = await sync(id, choice(changed.conflict, 'both'))
  assert.equal(resolved.state, 'deleted')
  assert.equal(b.store.getProject(resolved.copyId).planDraft.plan.name, '只在乙端')
})

async function interruptedConflictCopy(t) {
  const [dav, a, b] = await Promise.all([davFixture(t), fixture(t), fixture(t)])
  const [up, sync] = await Promise.all([dav.save(a, '甲'), dav.save(b, '乙')])
  const project = await a.store.createProject()
  const { id } = project
  const reference = await a.store.asset(id, 'reference.png', await storyboardSheet(4))
  project.references.push(reference)
  await a.store.saveProject(project)
  await up(id)
  await sync(id)
  const original = b.store.getProject(id)
  const draft = {
    id: randomUUID(),
    revision: original.planRevision,
    plan: { ...original.plan, name: '本机未发布的草稿' },
  }
  await b.store.savePlanDraft(original, draft)
  await trash(a, id)
  await a.request('/projects/' + id, 'DELETE')
  await up(id)
  const { conflict } = await sync(id)
  const both = choice(conflict, 'both')
  dav.control.reject = ({ method, name }) =>
    method === 'GET' && name.endsWith('/' + conflict.remote.revision + '.json')
  await sync(id, both, 502)
  dav.control.reject = undefined
  assert.equal(b.store.getProject(id).planDraft.id, draft.id)
  assert.equal(b.store.getProject(conflict.copyId).planDraft.id, draft.id)
  return { b, sync, id, both, copyId: conflict.copyId, draft, reference }
}

test('保留两份中断后，已编辑的副本不能替代含未发布草稿的原件', async (t) => {
  const { b, sync, id, both, copyId, draft } = await interruptedConflictCopy(t)
  await b.request('/projects/' + copyId + '/plan-draft', 'PUT', { draft: null }, 200, {
    'If-Match': '"' + draft.id + '"',
  })
  const retried = await sync(id, both)
  assert.equal(retried.state, 'deleted')
  assert.notEqual(retried.copyId, copyId)
  assert.equal(b.store.getProject(copyId).planDraft, null)
  assert.equal(b.store.getProject(retried.copyId).planDraft.id, draft.id)
  assert.equal(b.store.projects.has(id), false)
})

test('保留两份中断并重启后，能继续使用原来的副本', async (t) => {
  const { b, id, both, copyId, draft } = await interruptedConflictCopy(t)
  const restarted = await createApp({ dataDirectory: b.store.directory, env: {} })
  const base = await listen(t, restarted.app)
  const { connection } = await cloud(b)
  const response = await fetch(base + '/api/webdav/projects/' + id + '/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ connection, resolution: both }),
  })
  assert.deepEqual(await response.json(), { status: 'downloaded', state: 'deleted', copyId })
  assert.equal(restarted.store.projects.size, 1)
  assert.equal(restarted.store.getProject(copyId).planDraft.id, draft.id)
})

test('保留两份重试时修复缺失文件并保护副本直至原件删除提交', async (t) => {
  const { b, sync, id, both, copyId, draft, reference } = await interruptedConflictCopy(t)
  const bytes = await b.store.readAsset(id, reference)
  await fs.unlink(path.join(b.store.projectDirectory(copyId), 'assets', reference.filename))
  assert.equal((await sync(id)).status, 'conflict')
  const purge = b.store.purgeProject.bind(b.store)
  const pending = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.mock.method(b.store, 'purgeProject', async (...args) => {
    pending.resolve()
    await release.promise
    return purge(...args)
  })
  const retry = sync(id, both)
  try {
    await Promise.race([pending.promise, retry])
    const busy = await b.request('/projects/' + copyId + '/trash', 'POST', {}, 409)
    assert.equal(busy.code, 'project_busy')
  } finally {
    release.resolve()
    await retry
  }
  assert.equal((await retry).copyId, copyId)
  assert.equal(b.store.projects.size, 1)
  assert.equal(b.store.getProject(copyId).planDraft.id, draft.id)
  assert.deepEqual(await b.store.readAsset(copyId, reference), bytes)
  await trash(b, copyId)
})

test('从已验证基线修复本机缺失和截断的素材，不发布坏版本或覆盖其他修改', async (t) => {
  const [dav, a, b, c] = await Promise.all([
    davFixture(t),
    fixture(t, { seed: true }),
    fixture(t),
    fixture(t),
  ])
  const up = await dav.save(a, '甲'),
    sync = await dav.save(b, '乙'),
    fresh = await dav.save(c, '丙')
  const { id } = a.store.listProjects()[0]
  await up(id)
  await sync(id)
  const project = b.store.getProject(id),
    file = project.stickers['01'].png
  const name = path.join(b.store.projectDirectory(id), 'assets', file.filename)
  const original = await fs.readFile(name)
  const writes = () => matching(dav, 'PUT', /catalog\.json$/u).length
  const before = writes()
  await fs.writeFile(name, original.subarray(0, 12))
  assert.equal((await sync(id)).status, 'unchanged')
  assert.equal(writes(), before)
  assert.deepEqual(await fs.readFile(name), original)
  await fs.unlink(name)
  await rename(b, id, '保留本机标题')
  await sync(id)
  assert.deepEqual(await fs.readFile(name), original)
  await fresh(id)
  assert.equal(c.store.getProject(id).plan.name, '保留本机标题')
  assert.deepEqual(await c.store.readAsset(id, file), original)
})

test('新增素材的图片头有效但像素数据已截断时，不推进云端目录', async (t) => {
  const [dav, device] = await Promise.all([davFixture(t), fixture(t, { seed: true })])
  const sync = await dav.save(device, '本机')
  const project = device.store.listProjects()[0]
  await sync(project.id)
  const original = await device.store.readAsset(project.id, project.stickers['01'].png)
  const incomplete = original.subarray(0, Math.floor(original.length / 2))
  const bad = await device.store.asset(project.id, 'new-reference.png', incomplete)
  project.references.push(bad)
  await device.store.saveProject(project)
  const previous = matching(dav, 'PUT', /catalog\.json$/u).length
  await sync(project.id, undefined, 400)
  assert.equal(matching(dav, 'PUT', /catalog\.json$/u).length, previous)
})

test('WebDAV 写坏工程版本时保留原目录，重试时每个版本只读一次', async (t) => {
  const [dav, desk, phone] = await Promise.all([
    davFixture(t, { reprDigest: false }),
    fixture(t),
    fixture(t),
  ])
  const [syncDesk, syncPhone] = await Promise.all([dav.save(desk, '甲'), dav.save(phone, '乙')])
  const { id } = await desk.store.createProject({ name: '旧版' })
  await syncDesk(id)
  const catalog = [...dav.files.keys()].find((name) => name.endsWith('/catalog.json'))
  const previous = dav.files.get(catalog).bytes
  await rename(desk, id, '新版')
  dav.control.onWrite = (name, bytes) =>
    name.includes('/revisions/') ? bytes.subarray(0, -1) : bytes
  assert.match((await syncDesk(id, undefined, 502)).error, /工程版本/)
  assert.deepEqual(dav.files.get(catalog).bytes, previous)
  await syncPhone(id)
  assert.equal(phone.store.getProject(id).plan.name, '旧版')

  delete dav.control.onWrite
  dav.requests.length = 0
  assert.equal((await syncDesk(id)).status, 'uploaded')
  const reads = matching(dav, 'GET', /\/revisions\//u).map(({ name }) => name)
  assert.equal(reads.length, 2)
  assert.equal(new Set(reads).size, 2)
  await syncPhone(id)
  assert.equal(phone.store.getProject(id).plan.name, '新版')
})

test('云端对象缺失或等长损坏时，未改和改名的工程均能补传；写坏不发布新版', async (t) => {
  const [dav, a, b] = await Promise.all([
    davFixture(t, { reprDigest: false }),
    fixture(t),
    fixture(t),
  ])
  const sync = await dav.save(a, '本机')
  const fresh = await dav.save(b, '新设备')
  const project = await a.store.createProject()
  const picture = await sharp({
    create: { width: 32, height: 32, channels: 4, background: '#e56831' },
  })
    .png()
    .toBuffer()
  const asset = await a.store.asset(project.id, 'reference.png', picture)
  project.references.push(asset)
  await a.store.saveProject(project)
  const id = project.id
  await sync(id)
  const object = [...dav.files.keys()].find((name) => assetPath.test(name))
  const catalog = () => matching(dav, 'PUT', /catalog\.json$/u).length
  const writes = catalog()
  const wrong = Buffer.alloc(picture.length, 0x2a)
  dav.files.get(object).bytes = wrong
  assert.equal((await sync(id)).status, 'unchanged')
  assert.deepEqual(dav.files.get(object).bytes, picture)
  assert.equal(catalog(), writes)
  dav.files.delete(object)
  await rename(a, id, '改名后补传')
  dav.control.onWrite = (name, data) => (name === object ? wrong : data)
  assert.match((await sync(id, undefined, 502)).error, /内容校验/)
  assert.equal(catalog(), writes)
  delete dav.control.onWrite
  dav.files.delete(object)
  assert.equal((await sync(id)).status, 'uploaded')
  assert.equal((await fresh(id)).status, 'downloaded')
  assert.equal(b.store.getProject(id).plan.name, '改名后补传')
  assert.deepEqual(await b.store.readAsset(id, asset), picture)
})
