import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { forEachConcurrently, Store } from '../server/store.mjs'
import { temporaryDirectory } from './helpers.mjs'

test('Windows 文件短暂占用时重试原子替换，保留完整 JSON', async (t) => {
  const directory = await temporaryDirectory(t)
  const store = await new Store(directory, { env: {} }).initialize()
  const rename = fs.rename.bind(fs)
  let attempts = 0
  const mocked = t.mock.method(fs, 'rename', async (...arguments_) => {
    attempts++
    if (attempts <= 2)
      throw Object.assign(new Error('temporary file lock'), {
        code: attempts === 1 ? 'EPERM' : 'EBUSY',
      })
    return rename(...arguments_)
  })
  await store.writeJson('retry.json', { complete: true, name: '中文作品' })
  mocked.mock.restore()
  assert.equal(attempts, 3)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'retry.json'), 'utf8')), {
    complete: true,
    name: '中文作品',
  })
})

test('进度写入合并落盘，立即保存与永久删除会取消待写', async (t) => {
  const directory = await temporaryDirectory(t)
  const store = await new Store(directory, { env: {} }).initialize()
  const project = await store.createProject()
  let writes = 0
  const replaceJson = store.replaceJson.bind(store)
  t.mock.method(store, 'replaceJson', (target, content) => {
    if (path.basename(target) === 'project.json') writes++
    return replaceJson(target, content)
  })

  project.plan.name = '合并写入'
  for (let index = 0; index < 5; index++) store.scheduleSave(project)
  await delay(700)
  assert.equal(writes, 1)
  const saved = JSON.parse(
    await fs.readFile(path.join(store.projectDirectory(project.id), 'project.json'), 'utf8'),
  )
  assert.equal(saved.plan.name, '合并写入')

  writes = 0
  store.scheduleSave(project)
  await store.saveProject(project)
  await delay(700)
  assert.equal(writes, 1)

  const removed = await store.createProject()
  writes = 0
  store.scheduleSave(removed)
  await store.purgeProject(removed, { fromSync: true })
  await delay(700)
  assert.equal(writes, 0)
})

test('并发素材操作失败后停止分派并等待正在处理的条目', async () => {
  const active = Promise.withResolvers()
  const release = Promise.withResolvers()
  const failing = Promise.withResolvers()
  const finished = []
  let closed = false
  let rejected = false
  async function* files() {
    try {
      yield 'active'
      yield 'failure'
      yield 'pending'
    } finally {
      closed = true
    }
  }
  const operation = forEachConcurrently(files(), 2, async (item) => {
    if (item === 'active') {
      active.resolve()
      await release.promise
    }
    if (item === 'failure') {
      await active.promise
      failing.resolve()
      throw new Error('素材写入失败')
    }
    finished.push(item)
  }).catch((error) => {
    rejected = true
    throw error
  })
  const failure = assert.rejects(operation, /素材写入失败/u)
  try {
    await failing.promise
    await nextTurn()
    assert.equal(rejected, false)
  } finally {
    release.resolve()
  }
  await failure
  assert.deepEqual(finished, ['active'])
  assert.equal(closed, true)
})

test('同一作品并发保存不同快照时使用递增的版本号', async (t) => {
  const directory = await temporaryDirectory(t)
  const store = await new Store(directory, { env: {} }).initialize()
  const project = await store.createProject()
  const revision = project.revision
  const first = { ...project, plan: { ...project.plan, name: '第一次保存' } }
  const second = { ...project, plan: { ...project.plan, name: '第二次保存' } }
  await Promise.all([store.saveProject(first), store.saveProject(second)])
  assert.equal(first.revision, revision + 1)
  assert.equal(second.revision, revision + 2)
  const saved = await store.readJson('projects/' + project.id + '/project.json')
  assert.equal(saved.revision, second.revision)
  assert.equal(saved.plan.name, second.plan.name)
})

test('普通保存和重启保留完整的对话、任务与用量记录', async (t) => {
  const directory = await temporaryDirectory(t)
  const store = await new Store(directory, { env: {} }).initialize()
  const project = await store.createProject()
  const history = {
    messages: Array.from({ length: 250 }, (_, index) => ({ id: 'm' + index })),
    jobs: Array.from({ length: 60 }, (_, index) => ({ id: 'j' + index })),
    usage: Array.from({ length: 250 }, (_, index) => ({ id: 'u' + index })),
  }
  Object.assign(project, history)
  await store.saveProject(project)
  project.plan.name = '改名后保留历史'
  await store.saveProject(project)
  const restored = (await new Store(directory, { env: {} }).initialize()).getProject(project.id)
  assert.deepEqual(restored.messages, history.messages)
  assert.deepEqual(restored.jobs, history.jobs)
  assert.deepEqual(restored.usage, history.usage)
})

test('重启将中断任务标为失败，并保留已完成项', async (t) => {
  const directory = await temporaryDirectory(t)
  const store = await new Store(directory, { env: {} }).initialize()
  const project = await store.createProject()
  project.jobs.push({
    id: 'job-1',
    status: 'running',
    total: 2,
    succeeded: 1,
    items: [
      { id: '01', status: 'completed' },
      { id: '02', status: 'running' },
    ],
  })
  await store.saveProject(project)
  const restored = await new Store(directory, { env: {} }).initialize()
  assert.equal(restored.getProject(project.id).revision, project.revision + 1)
  assert.equal(restored.getProject(project.id).updatedAt, project.updatedAt)
  assert.equal(restored.getProject(project.id).jobs[0].status, 'failed')
  assert.equal(restored.getProject(project.id).jobs[0].succeeded, 1)
  assert.equal(restored.getProject(project.id).jobs[0].items[0].status, 'completed')
  assert.equal(restored.getProject(project.id).jobs[0].items[1].status, 'failed')
})

test('单份清单损坏时保留原件与索引，健康作品可继续使用并可重新载入修复后的原件', async (t) => {
  const directory = await temporaryDirectory(t)
  const store = await new Store(directory, { env: {} }).initialize()
  const healthy = await store.createProject(),
    broken = await store.createProject()
  const file = path.join(store.projectDirectory(broken.id), 'project.json')
  const good = await fs.readFile(file)
  await fs.writeFile(file, '{')
  const opened = await new Store(directory, { env: {} }).initialize()
  assert.equal(opened.getProject(healthy.id).id, healthy.id)
  assert.ok(opened.unavailable.has(broken.id))
  await opened.applyPlan(opened.getProject(healthy.id), { ...healthy.plan, name: '仍可编辑的作品' })
  await opened.createProject()
  assert.ok((await opened.readJson('index.json')).includes(broken.id))
  assert.equal(await fs.readFile(file, 'utf8'), '{')
  const invalid = JSON.parse(good)
  invalid.plan.stickers = [{}]
  const malformed = JSON.stringify(invalid)
  await fs.writeFile(file, malformed)
  const invalidStore = await new Store(directory, { env: {} }).initialize()
  assert.ok(invalidStore.unavailable.has(broken.id))
  assert.equal(invalidStore.getProject(healthy.id).plan.name, '仍可编辑的作品')
  assert.equal(await fs.readFile(file, 'utf8'), malformed)
  await fs.writeFile(file, good)
  assert.equal(
    (await new Store(directory, { env: {} }).initialize()).getProject(broken.id).id,
    broken.id,
  )
})
