import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { createApp } from '../server/index.mjs'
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
