import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import JSZip from 'jszip'
import { Store } from '../server/store.mjs'
import { reconcileVersions } from '../server/versions.mjs'
import { createExport } from '../server/export.mjs'
import { fixture } from './helpers.mjs'

async function importDelivery(t) {
  const fx = await fixture(t, { seed: 'wechat' })
  const original = fx.store.listProjects()[0]
  const route = '/projects/' + original.id
  await fx.request(route + '/wechat-mode', 'PUT', { enabled: true, appreciationIds: [] })
  const archive = await fetch(fx.base + '/api' + route + '/export?profile=archive&captions=on')
  assert.equal(archive.status, 200)
  const uploaded = await fetch(fx.base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: await archive.arrayBuffer(),
  })
  assert.equal(uploaded.status, 201)
  return { ...fx, project: fx.store.getProject((await uploaded.json()).id) }
}

test('旧版导入横幅可用同批物料核验，缺乏依据时须确认当前图片和修订', async (t) => {
  const { project, store, request } = await importDelivery(t)
  const { plan } = project
  const original = await store.readAsset(project.id, project.materials.banner)
  const weak = createHash('sha256')
    .update(JSON.stringify([plan.character, plan.style, plan.textMode]))
    .digest('hex')
    .slice(0, 20)
  for (const banner of [project.materials.banner, ...project.materialVersions.banner])
    banner.signature = weak
  await store.saveProject(project)
  const cold = await new Store(store.directory, { env: {} }).initialize()
  const reopened = cold.getProject(project.id)
  assert.equal(reopened.materials.banner.stale, false)
  assert.notEqual(reopened.materials.banner.signature, weak)
  assert.equal(reopened.materialVersions.banner[0].signature, reopened.materials.banner.signature)
  const exported = await createExport(cold, reopened, { profile: 'wechat-static' })
  assert.deepEqual(
    await (await JSZip.loadAsync(exported.buffer)).file('banner.png').async('nodebuffer'),
    original,
  )

  // The verified copy has a strong theme: another plan cannot reuse its historical weak signature.
  const changedActions = structuredClone(reopened)
  changedActions.plan.stickers[0].prompt += '，戴上圣诞帽'
  reconcileVersions(changedActions)
  assert.equal(changedActions.materials.banner.stale, true)
  assert.equal(changedActions.materials.banner.needsThemeConfirmation, undefined)
  // In a still-unverified old import, another theme invalidates the sibling evidence.
  await store.applyPlan(project, { ...plan, introduction: '换了故事场景' })
  assert.equal(project.materials.banner.needsThemeConfirmation, true)
  const confirm = '/projects/' + project.id + '/materials/banner/confirm'
  const choice = { revision: project.revision, assetId: project.materials.banner.id }
  await store.applyPlan(project, { ...project.plan, introduction: '又有新主题' })
  await request(confirm, 'POST', choice, 409)
  assert.equal(project.materials.banner.stale, true)
  const accepted = await request(confirm, 'POST', { ...choice, revision: project.revision })
  assert.equal(accepted.materials.banner.stale, false)
  assert.equal(accepted.materials.banner.needsThemeConfirmation, undefined)
  assert.equal(accepted.materialVersions.banner[0].signature, accepted.materials.banner.signature)
  assert.deepEqual(await store.readAsset(project.id, accepted.materials.banner), original)
  await store.applyPlan(project, { ...project.plan, introduction: '再次更换主题' })
  assert.equal(project.materials.banner.stale, true)
})

test('旧工程恢复和重启后保留已压平的字幕，无字确认仅作用于指定版本', async (t) => {
  const { project, store, base, request } = await importDelivery(t)
  const id = '03',
    originals = {}
  for (const format of ['png', 'gif'])
    originals[format] = await store.readAsset(project.id, project.stickers[id][format])
  for (const state of Object.values(project.stickers)) {
    for (const asset of [state.png, state.gif, ...state.versions].filter(Boolean)) {
      delete asset.fixedCaption
      delete asset.captionEditable
    }
  }
  await store.saveProject(project)
  const route = '/api/projects/' + project.id
  const archive = await fetch(base + route + '/backup')
  const restored = await fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: await archive.arrayBuffer(),
  })
  assert.equal(restored.status, 201)
  const copy = await restored.json()
  const cold = await new Store(store.directory, { env: {} }).initialize()
  for (const format of ['png', 'gif']) {
    assert.equal(cold.getProject(project.id).stickers[id][format].fixedCaption, 'unknown')
    assert.equal(copy.stickers[id][format].fixedCaption, 'unknown')
    const res = await fetch(
      base +
        '/api/projects/' +
        copy.id +
        '/stickers/03/download?format=' +
        format +
        '&captions=on&position=top',
    )
    assert.equal(res.status, 200)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), originals[format])
  }
  const confirm = '/projects/' + copy.id + '/stickers/03/confirm-no-caption'
  await request(confirm, 'POST', { format: 'png', assetId: copy.stickers[id].gif.id }, 409)
  await request(confirm, 'POST', { format: 'png', assetId: copy.stickers[id].png.id })
  const reloaded = (await new Store(store.directory, { env: {} }).initialize()).getProject(copy.id)
    .stickers[id]
  assert.equal(reloaded.png.captionEditable, true)
  assert.equal(reloaded.png.fixedCaption, undefined)
  assert.equal(reloaded.versions.find((v) => v.id === reloaded.png.id).captionEditable, true)
  assert.equal(reloaded.gif.fixedCaption, 'unknown')
})
