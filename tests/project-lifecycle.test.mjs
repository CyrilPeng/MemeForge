import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'
import { createApp } from '../server/index.mjs'
import { planSchema } from '../server/schemas.mjs'
import { defaultPlan } from '../server/specs.mjs'
import { materialSignature } from '../server/versions.mjs'
import { fixture } from './helpers.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'

test('作品副本拥有独立的素材，回收站和清空状态经重启保留', async (t) => {
  const { request, store, dataDirectory } = await fixture(t, { seed: true })
  const [{ id }] = await request('/projects')
  const route = '/projects/' + id
  const png = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const original = await request(route + '/references', 'POST', {
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
  })
  const copy = await request(route + '/copy', 'POST', { name: '寒假篇' }, 201)
  assert.deepEqual(copy.plan, { ...original.plan, name: '寒假篇' })
  assert.equal(copy.characterLocked, true)
  assert.notEqual(copy.selectedPortraitId, original.selectedPortraitId)
  assert.deepEqual(
    await store.readAsset(copy.id, copy.references[0]),
    await store.readAsset(id, original.references[0]),
  )
  assert.deepEqual(
    await store.readAsset(copy.id, copy.portraits[0]),
    await store.readAsset(id, original.portraits[0]),
  )
  assert.deepEqual(copy.stickers, {})
  assert.deepEqual(copy.jobs, [])
  await request(route, 'DELETE', undefined, 409)
  await request(route + '/trash', 'POST')
  await request(route, 'GET', undefined, 404)
  assert.equal((await request('/projects')).length, 1)
  assert.equal((await request('/projects/trash'))[0].id, id)
  const directory = path.join(dataDirectory, '.data')
  const restarted = await createApp({ dataDirectory: directory, env: {} })
  assert.equal(restarted.store.listProjects({ trash: true })[0].id, id)
  assert.equal(restarted.store.getProject(copy.id).updatedAt, copy.updatedAt)
  await request(route + '/restore', 'POST')
  assert.equal((await request(route)).references[0].id, original.references[0].id)
  for (const candidate of [id, copy.id]) {
    const candidateRoute = '/projects/' + candidate
    await request(candidateRoute + '/trash', 'POST')
    await request(candidateRoute, 'DELETE')
    await assert.rejects(fs.access(store.projectDirectory(candidate)), { code: 'ENOENT' })
  }
  const { store: empty } = await createApp({ dataDirectory: directory, env: {} })
  assert.deepEqual(empty.listProjects(), [])
  assert.deepEqual(empty.listProjects({ trash: true }), [])
})

test('进度接口只返回版本和规划状态，保存后版本前进', async (t) => {
  const { request } = await fixture(t)
  const project = await request('/projects', 'POST', { name: '进度', count: 8 }, 201)
  const route = '/projects/' + project.id
  assert.deepEqual(await request(route + '/progress'), {
    revision: project.revision,
    chatting: false,
  })
  const saved = await request(route + '/plan', 'PUT', { ...project.plan, name: '进度二' }, 200, {
    'If-Match': '"' + project.planRevision + '"',
  })
  assert.ok(saved.revision > project.revision)
  assert.deepEqual(await request(route + '/progress'), {
    revision: saved.revision,
    chatting: false,
  })
})

test('参考图上传不改变清单版本，过期的清单保存会保留另一页的更新', async (t) => {
  const { request } = await fixture(t)
  const project = await request('/projects', 'POST', { name: '清单甲', count: 8 }, 201)
  const route = '/projects/' + project.id
  const png = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const referenced = await request(route + '/references', 'POST', {
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
  })
  assert.equal(referenced.planRevision, project.planRevision)
  const revision = { 'If-Match': '"' + project.planRevision + '"' }
  const newer = await request(
    route + '/plan',
    'PUT',
    { ...project.plan, name: '清单乙' },
    200,
    revision,
  )
  const outdated = { ...project.plan, character: '戴围巾的橘猫' }
  const conflict = await request(route + '/plan', 'PUT', outdated, 409, revision)
  assert.equal(conflict.project.plan.name, '清单乙')
  assert.equal(conflict.project.planRevision, newer.planRevision)
  const overwritten = await request(route + '/plan', 'PUT', outdated, 200, {
    'If-Match': '"' + newer.planRevision + '"',
  })
  assert.equal(overwritten.plan.character, outdated.character)
  assert.equal(overwritten.references.length, 1)
})

test('导入与现有作品同名时追加后缀，名称仍满足清单上限且保留微信名', async (t) => {
  const { store } = await fixture(t)
  const snapshot = (name) => ({
    plan: { ...defaultPlan(8), name, wechatName: '微信表情名' },
    createdAt: new Date().toISOString(),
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
  })
  const importPlan = async (name) => (await store.importProject(snapshot(name), [])).plan
  await store.createProject({ name: '同名作品', count: 8 })
  assert.equal((await importPlan('没有重名')).name, '没有重名')
  const suffixed = await importPlan('同名作品')
  assert.equal(suffixed.name, '同名作品（导入）')
  assert.equal(suffixed.wechatName, '微信表情名')
  assert.equal(planSchema.parse(suffixed).name, '同名作品（导入）')

  const longest = '一二三四五六七八九十一二三四五六七八九十'
  await store.createProject({ name: longest, count: 8 })
  const truncated = await importPlan(longest)
  assert.equal(truncated.name, '一二三四五六七八九十一二三四五六（导入）')
  assert.equal(truncated.name.length, 20)
  assert.equal(planSchema.parse(truncated).name, truncated.name)

  // 截断位置落在代理对中间时不能留下半个字符。
  const emoji = '一二三四五六七八九十一二三四五😀六'
  await store.createProject({ name: emoji, count: 8 })
  const safe = await importPlan(emoji)
  assert.equal(safe.name, '一二三四五六七八九十一二三四五（导入）')
  assert.equal(planSchema.parse(safe).name, safe.name)

  // 回收站里的同名作品同样会让导入件改名。
  const trashed = await store.createProject({ name: '回收站同名', count: 8 })
  await store.setTrashed(trashed, true)
  assert.equal((await importPlan('回收站同名')).name, '回收站同名（导入）')

  // 名称参与物料签名，改名后原本有效的横幅仍然有效。
  const bannerPlan = { ...defaultPlan(8), name: '横幅作品' }
  const banner = {
    id: randomUUID(),
    filename: 'banner.png',
    bytes: 1,
    model: '本地排版',
    demo: false,
    createdAt: new Date().toISOString(),
    wechat: false,
    signature: materialSignature(bannerPlan, 'banner', false),
  }
  await store.createProject({ name: '横幅作品', count: 8 })
  const imported = await store.importProject(
    {
      ...snapshot('横幅作品'),
      plan: bannerPlan,
      materials: { banner },
      materialVersions: { banner: [{ ...banner }] },
    },
    [],
  )
  assert.equal(imported.plan.name, '横幅作品（导入）')
  assert.equal(
    imported.materials.banner.signature,
    materialSignature(imported.plan, 'banner', false),
  )
  assert.equal(imported.materialVersions.banner[0].signature, imported.materials.banner.signature)
})

test('不带清单版本的保存被拒绝，避免旧页面静默覆盖清单和分镜', async (t) => {
  const { request } = await fixture(t)
  const project = await request('/projects', 'POST', { name: '版本', count: 8 }, 201)
  const route = '/projects/' + project.id
  const plan = await request(route + '/plan', 'PUT', { ...project.plan, name: '无版本' }, 428)
  assert.equal(plan.code, 'revision_required')
  const designs = await request(route + '/animation-designs', 'PUT', {}, 428)
  assert.equal(designs.code, 'revision_required')
  assert.equal((await request(route)).plan.name, '版本')
})
