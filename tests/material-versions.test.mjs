import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import sharp from 'sharp'
import {
  createProjectBackup,
  importProjectBackup,
  readProjectArchive,
} from '../server/project-backup.mjs'
import { wechatThemeLines } from '../server/specs.mjs'
import { Store } from '../server/store.mjs'
import {
  legacyMaterialSignature,
  materialSignature,
  rememberMaterial,
  stickerSignature,
} from '../server/versions.mjs'
import { fixture } from './helpers.mjs'

async function sample(t, { wechat = false, textOnly = false } = {}) {
  const { store, request } = await fixture(t)
  const project = await store.createProject({
    count: 8,
    textMode: textOnly ? 'text-only' : 'none',
    wechatMode: wechat,
  })
  const png = (color) =>
    sharp({ create: { width: 216, height: 216, channels: 4, background: color } })
      .extend({ top: 12, bottom: 12, left: 12, right: 12, background: '#0000' })
      .png()
      .toBuffer()
  const first = await png('#e0a950')
  const second = await png('#457133')
  const source = await store.asset(project.id, textOnly ? 'sticker-01.png' : 'portrait.png', first)
  let attributes
  if (textOnly) {
    source.signature = stickerSignature(project.plan, project.plan.stickers[0])
    project.stickers['01'] = { png: source, versions: [{ ...source, type: 'png' }] }
    attributes = { sourcePngId: source.id }
  } else {
    project.portraits.push(source)
    project.selectedPortraitId = source.id
    project.characterLocked = true
    attributes = {
      sourcePortraitId: source.id,
      signature: materialSignature(project.plan, 'cover', wechat),
    }
  }
  for (const bytes of [first, second])
    rememberMaterial(project, 'cover', {
      ...(await store.asset(project.id, 'cover.png', bytes)),
      ...attributes,
      wechat,
      materialSource: wechat ? 'wechat' : 'general',
    })
  await store.saveProject(project)
  const [original, latest] = project.materialVersions.cover
  const base = '/projects/' + project.id + '/materials/cover'
  const choice = () => ({ assetId: project.materials.cover.id, revision: project.revision })
  const restore = (version, status = 200, body = choice()) =>
    request(base + '/versions/' + version.id, 'POST', body, status)
  return { project, store, request, base, choice, restore, original, latest, first, second }
}

test('普通物料按预览切回历史原图，重启仍可换回，两份文件均保留且不创建任务', async (t) => {
  const { project, store, restore, choice, original, latest, first, second } = await sample(t)
  const old = choice()
  const history = structuredClone(project.materialVersions)
  const restored = await restore(original)
  assert.equal(restored.materials.cover.id, original.id)
  assert.equal(restored.materials.cover.stale, false)
  assert.deepEqual(await store.readAsset(project.id, restored.materials.cover), first)
  assert.equal((await restore(original)).revision, restored.revision)
  assert.equal((await restore(latest, 409, old)).project.materials.cover.id, original.id)
  await restore(latest, 409, { ...choice(), assetId: latest.id })
  await restore(latest, 400, { revision: project.revision })
  const cold = await new Store(store.directory, { env: {} }).initialize()
  const saved = cold.getProject(project.id)
  assert.equal(saved.materials.cover.id, original.id)
  assert.deepEqual(await cold.readAsset(saved.id, saved.materialVersions.cover[1]), second)
  const switched = await restore(latest)
  assert.equal(switched.materials.cover.id, latest.id)
  assert.deepEqual(switched.materialVersions, history)
  assert.deepEqual(switched.jobs, [])
  assert.deepEqual(switched.usage, [])
})

test('导入工程后可在旧编号和 UUID 物料之间双向切换，旧预览仍会被拒绝', async (t) => {
  const { store, project, request, original, latest } = await sample(t)
  original.id = 'cover-v1'
  const archive = await createProjectBackup(store, project)
  const imported = await importProjectBackup(store, await readProjectArchive(archive))
  const route = '/projects/' + imported.id + '/materials/cover/versions/'
  const choice = { assetId: latest.id, revision: imported.revision }
  const old = await request(route + original.id, 'POST', choice)
  assert.equal(old.materials.cover.id, original.id)
  await request(route + latest.id, 'POST', { ...choice, revision: old.revision }, 409)
  await request(route + latest.id, 'POST', { assetId: '../cover', revision: old.revision }, 400)
  const restored = await request(route + latest.id, 'POST', {
    assetId: old.materials.cover.id,
    revision: old.revision,
  })
  assert.equal(restored.materials.cover.id, latest.id)
  assert.deepEqual(restored.materialVersions, old.materialVersions)
})

test('微信物料可在改名后恢复，修改清单后只有已确认沿用的图片能再次恢复', async (t) => {
  const { project, store, request, restore, base, choice, original, latest } = await sample(t, {
    wechat: true,
  })
  original.signature = legacyMaterialSignature(project.plan, 'cover', true)
  const upgraded = await restore(original)
  assert.equal(
    upgraded.materialVersions.cover[0].signature,
    materialSignature(project.plan, 'cover', true),
  )
  await store.applyPlan(project, { ...project.plan, name: '新名字', introduction: '新介绍' })
  await restore(latest)
  const revised = structuredClone(project.plan)
  revised.stickers[0].prompt += '，撑开雨伞'
  await store.applyPlan(project, revised)
  assert.equal(project.materials.cover.stale, true)
  await restore(original, 409)
  const confirmed = await request(base + '/confirm', 'POST', choice())
  const next = await store.copyAsset(project.id, project.id, 'cover.png', confirmed.materials.cover)
  rememberMaterial(project, 'cover', next)
  await store.saveProject(project)
  await restore(original, 409)
  const restored = await restore(latest)
  assert.deepEqual(restored.materials.cover, confirmed.materials.cover)
  assert.equal(restored.materialVersions.cover.length, 3)
  assert.deepEqual(restored.usage, [])
})

test('旧微信横幅须有对应清单的绘制依据，恢复后同步升级历史签名', async (t) => {
  const { project, store, request } = await sample(t, { wechat: true })
  const bytes = await sharp({
    create: { width: 750, height: 400, channels: 3, background: 'orange' },
  })
    .png()
    .toBuffer()
  const current = materialSignature(project.plan, 'banner', true)
  const weak = materialSignature(project.plan, 'thanks', true)
  const prompt = '制作横幅\n' + wechatThemeLines(project.plan).join('\n') + '\n'
  for (const [signature, description] of [
    [weak, '其他主题'],
    [weak, prompt],
    [current, '新横幅'],
  ]) {
    rememberMaterial(project, 'banner', {
      ...(await store.asset(project.id, 'banner.png', bytes, { prompt: description })),
      wechat: true,
      sourcePortraitId: project.selectedPortraitId,
      signature,
    })
  }
  await store.saveProject(project)
  const [unverified, matching, active] = project.materialVersions.banner
  const route = '/projects/' + project.id + '/materials/banner/versions/'
  const choice = { assetId: active.id, revision: project.revision }
  await request(route + unverified.id, 'POST', choice, 409)
  const restored = await request(route + matching.id, 'POST', choice)
  assert.equal(restored.materials.banner.id, matching.id)
  assert.equal(restored.materials.banner.signature, current)
  assert.deepEqual(
    restored.materialVersions.banner.map(({ signature }) => signature),
    [weak, current, current],
  )

  // An old backup may have copied the active banner's pending confirmation into history.
  const id = randomUUID()
  const imported = {
    ...unverified,
    id,
    filename: id + '.png',
    model: '导入素材包',
    materialSource: 'wechat',
    prompt: '',
    stale: true,
    needsThemeConfirmation: true,
  }
  await store.restoreAsset(project.id, imported.filename, bytes)
  project.materials.banner = imported
  project.materialVersions.banner.push({ ...imported })
  await store.saveProject(project)
  const choose = () => ({ assetId: project.materials.banner.id, revision: project.revision })
  await request('/projects/' + project.id + '/materials/banner/confirm', 'POST', choose())
  await request(route + active.id, 'POST', choose())
  const accepted = await request(route + id, 'POST', choose())
  assert.equal(accepted.materials.banner.needsThemeConfirmation, undefined)
  assert.equal(accepted.materials.banner.stale, false)
  assert.equal(accepted.materialVersions.banner.length, 4)
})

test('微信物料核对来源、定妆、文字模式及实际文件，冲突与写入失败均保留当前选择', async (t) => {
  const { project, store, request, restore, original, latest, base, choice } = await sample(t, {
    wechat: true,
  })
  const rejected = [
    { stale: true },
    { sourcePortraitId: randomUUID() },
    {
      materialSource: 'general',
      wechat: false,
      signature: materialSignature(project.plan, 'cover'),
    },
    { materialSource: 'unknown' },
    { signature: materialSignature({ ...project.plan, textMode: 'text-only' }, 'cover', true) },
    { sourcePngId: randomUUID() },
  ].map((values) => ({ ...original, ...values, id: randomUUID() }))
  project.materialVersions.cover.push(...rejected)
  const { issues } = await request(base + '/versions?revision=' + project.revision)
  for (const version of rejected) {
    assert.ok(issues[version.id])
    assert.equal((await restore(version, 409)).error, issues[version.id])
  }
  await request(base + '/versions?revision=0', 'GET', undefined, 409)
  await request(
    base.replace('cover', 'icon') + '/versions/' + original.id,
    'POST',
    { ...choice(), assetId: null },
    404,
  )
  await restore({ id: randomUUID() }, 404)
  project.jobs.push({ status: 'queued' })
  assert.equal((await restore(original, 409)).code, 'project_busy')
  project.jobs.pop()
  const originalName = original.filename
  original.filename = 'missing.png'
  await restore(original, 422)
  const opaque = await sharp({
    create: { width: 240, height: 240, channels: 3, background: 'red' },
  })
    .png()
    .toBuffer()
  original.filename = (await store.asset(project.id, 'opaque.png', opaque)).filename
  await restore(original, 422)
  original.filename = originalName
  const before = structuredClone(project)
  t.mock.method(
    store,
    'saveProject',
    async () => {
      throw new Error('模拟写入失败')
    },
    { times: 1 },
  )
  await restore(original, 500)
  assert.deepEqual(project, before)
  assert.equal(project.materials.cover.id, latest.id)
  assert.equal((await restore(original)).materials.cover.id, original.id)
})

test('纯文字物料只允许恢复引用当前有效文字底图的版本', async (t) => {
  const { project, restore, original, latest } = await sample(t, { textOnly: true })
  const state = project.stickers['01']
  state.stale = true
  await restore(original, 409)
  state.stale = false
  const source = state.png
  state.png = { ...source, id: randomUUID() }
  await restore(original, 409)
  assert.equal(project.materials.cover.id, latest.id)
  state.png = source
  const restored = await restore(original)
  assert.equal(restored.materials.cover.id, original.id)
  assert.equal(restored.materials.cover.sourcePngId, source.id)
  assert.equal(restored.materials.cover.signature, undefined)
})
