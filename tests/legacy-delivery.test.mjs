import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import JSZip from 'jszip'
import { Store } from '../server/store.mjs'
import { targetsFor } from '../server/jobs.mjs'
import {
  confirmImportedMaterial,
  legacyMaterialSignature,
  materialSignature,
  reconcileVersions,
} from '../server/versions.mjs'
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
  // Renaming the album or editing its introduction no longer expires a verified banner.
  await cold.applyPlan(reopened, {
    ...reopened.plan,
    name: '换了名字',
    introduction: '换了故事场景',
  })
  assert.equal(reopened.materials.banner.stale, false)
  assert.equal(reopened.materials.banner.needsThemeConfirmation, undefined)
  // In a still-unverified old import, another manifest invalidates the sibling evidence.
  const reprompt = (index, text) => ({
    ...plan,
    stickers: plan.stickers.map((item, position) =>
      position === index ? { ...item, prompt: item.prompt + text } : item,
    ),
  })
  await store.applyPlan(project, reprompt(0, '，戴上圣诞帽'))
  assert.equal(project.materials.banner.needsThemeConfirmation, true)
  const confirm = '/projects/' + project.id + '/materials/banner/confirm'
  const choice = { revision: project.revision, assetId: project.materials.banner.id }
  await store.applyPlan(project, reprompt(1, '，换成雪地'))
  await request(confirm, 'POST', choice, 409)
  assert.equal(project.materials.banner.stale, true)
  const accepted = await request(confirm, 'POST', { ...choice, revision: project.revision })
  assert.equal(accepted.materials.banner.stale, false)
  assert.equal(accepted.materials.banner.needsThemeConfirmation, undefined)
  assert.equal(accepted.materialVersions.banner[0].signature, accepted.materials.banner.signature)
  assert.deepEqual(await store.readAsset(project.id, accepted.materials.banner), original)
  // 改介绍不再使已确认的横幅过期，改前六项清单仍然会。
  await store.applyPlan(project, { ...project.plan, introduction: '再次更换主题' })
  assert.equal(project.materials.banner.stale, false)
  await store.applyPlan(project, reprompt(2, '，再加一句'))
  assert.equal(project.materials.banner.stale, true)
})

test('升级前签名的微信物料在加载与对账后重签，不会被批量作废', async (t) => {
  const { store } = await fixture(t, { seed: 'wechat' })
  const project = store.listProjects()[0]
  const { plan } = project
  const ids = Object.keys(project.materials)
  const legacy = Object.fromEntries(ids.map((id) => [id, legacyMaterialSignature(plan, id, true)]))
  const downgrade = (target) => {
    for (const [id, signature] of Object.entries(legacy)) {
      target.materials[id].signature = signature
      for (const version of target.materialVersions[id] ?? []) version.signature = signature
    }
  }
  const expectResigned = (target) => {
    for (const id of ids) {
      assert.equal(target.materials[id].signature, materialSignature(target.plan, id, true), id)
      assert.equal(target.materials[id].stale, false, id)
      for (const version of target.materialVersions[id])
        assert.equal(version.signature, materialSignature(target.plan, id, true), id)
    }
  }

  // 对账路径：旧公式签名的素材被视为匹配当前清单，并改写为新公式。
  downgrade(project)
  reconcileVersions(project)
  expectResigned(project)

  // 加载路径：升级后既有素材不会被批量作废，之后改名也不会失效。
  downgrade(project)
  await store.saveProject(project)
  const cold = await new Store(store.directory, { env: {} }).initialize()
  const reopened = cold.getProject(project.id)
  expectResigned(reopened)
  await cold.applyPlan(reopened, {
    ...reopened.plan,
    name: '换了名字',
    introduction: '换了故事场景',
  })
  expectResigned(reopened)
  assert.deepEqual(
    targetsFor(reopened, { kind: 'materials', materialMode: 'wechat' }).map(({ id }) => id),
    [],
  )

  // 升级前已改过主题的素材仍然过期，并可在确认沿用后重新参与预检。
  const stale = structuredClone(reopened)
  stale.plan = { ...stale.plan, name: '升级前的旧名字' }
  for (const id of ids) {
    const signature = legacyMaterialSignature(stale.plan, id, true)
    stale.materials[id].signature = signature
    for (const version of stale.materialVersions[id] ?? []) version.signature = signature
  }
  stale.plan = { ...stale.plan, name: '升级后的新名字' }
  reconcileVersions(stale)
  assert.equal(stale.materials.cover.stale, true)
  assert.equal(confirmImportedMaterial(stale, 'cover'), true)
  assert.equal(stale.materials.cover.stale, false)
  assert.equal(stale.materials.cover.signature, materialSignature(stale.plan, 'cover', true))
  assert.deepEqual(
    stale.materialVersions.cover.find(({ id }) => id === stale.materials.cover.id),
    stale.materials.cover,
  )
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
