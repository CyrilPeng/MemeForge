import assert from 'node:assert/strict'
import test from 'node:test'
import JSZip from 'jszip'
import sharp from 'sharp'
import { Store } from '../server/store.mjs'
import { fixture } from './helpers.mjs'

const required = ['banner', 'cover', 'icon']
const upload = (base, bytes) =>
  fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: bytes,
  })

test('普通物料不会随专辑开关或 ZIP 往返升级；无来源的旧图须逐张核对', async (t) => {
  const { base, request, store } = await fixture(t, { seed: true })
  const original = store.listProjects()[0]
  const where = (id) => '/projects/' + id
  const route = where(original.id)
  const pending = async (id) =>
    (
      await request(where(id) + '/estimate', 'POST', {
        kind: 'materials',
        materialMode: 'wechat',
      })
    ).targets.map((item) => item.id)
  await request(route + '/wechat-mode', 'PUT', { enabled: true, appreciationIds: [] })
  assert.deepEqual(await pending(original.id), required)
  for (const profile of ['wechat-static', 'wechat-animated']) {
    const query = '?profile=' + profile
    const check = await request(route + '/export-check' + query)
    assert.equal(check.ready, false)
    for (const id of required)
      assert.ok(
        check.issues.some(
          (i) => i.path === id + '.png' && i.blocking && i.message.includes('通用'),
        ),
      )
    await request(route + '/export' + query + '&partial=true', 'GET', undefined, 400)
  }
  const archive = await fetch(base + '/api' + route + '/export?profile=archive&captions=off')
  assert.equal(archive.status, 200)
  const raw = Buffer.from(await archive.arrayBuffer())
  const modern = await upload(base, raw)
  assert.equal(modern.status, 201)
  const copy = await modern.json()
  assert.deepEqual(await pending(copy.id), required)
  assert.equal(copy.materials.cover.materialSource, 'general')
  await request(
    where(copy.id) + '/materials/cover/confirm',
    'POST',
    {
      assetId: copy.materials.cover.id,
      revision: copy.revision,
    },
    409,
  )

  const zip = await JSZip.loadAsync(raw)
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'))
  for (const file of manifest.files) delete file.materialSource
  zip.file('manifest.json', JSON.stringify(manifest))
  const legacy = await upload(base, await zip.generateAsync({ type: 'nodebuffer' }))
  assert.equal(legacy.status, 201)
  let recovered = await legacy.json()
  assert.deepEqual(await pending(recovered.id), required)
  const confirm = (id, status = 200, revision = recovered.revision) =>
    request(
      where(recovered.id) + '/materials/' + id + '/confirm',
      'POST',
      {
        assetId: recovered.materials[id].id,
        revision,
      },
      status,
    )
  const cover = recovered.materials.cover
  const bytes = await store.readAsset(recovered.id, cover)
  await store.restoreAsset(
    recovered.id,
    cover.filename,
    await sharp(bytes).flatten({ background: 'white' }).png().toBuffer(),
  )
  await confirm('cover', 422)
  assert.equal((await request(where(recovered.id))).materials.cover.materialSource, 'unknown')
  await store.restoreAsset(recovered.id, cover.filename, bytes)
  recovered = await confirm('cover')
  assert.deepEqual(await pending(recovered.id), ['banner', 'icon'])
  await confirm('icon', 409, recovered.revision - 1)
  recovered = await confirm('banner')
  recovered = await confirm('icon')
  assert.deepEqual(await pending(recovered.id), [])
  const exported = await fetch(
    base + '/api' + where(recovered.id) + '/export?profile=wechat-static',
  )
  assert.equal(exported.status, 200)
  assert.deepEqual(
    await (await JSZip.loadAsync(await exported.arrayBuffer()))
      .file('cover.png')
      .async('nodebuffer'),
    bytes,
  )
  const cold = await new Store(store.directory, { env: {} }).initialize()
  assert.equal(cold.getProject(recovered.id).materialVersions.cover[0].materialSource, 'wechat')
  // 改名与改介绍不再使已确认的微信物料过期。
  const renamed = await request(where(recovered.id) + '/plan', 'PUT', {
    ...recovered.plan,
    name: '换了名字',
    introduction: '新年拜年',
  })
  assert.deepEqual(await pending(recovered.id), [])
  // 改前六项清单仍然会过期，并可在上架物料里确认沿用。
  await request(where(recovered.id) + '/plan', 'PUT', {
    ...renamed.plan,
    stickers: renamed.plan.stickers.map((item, index) =>
      index === 0 ? { ...item, prompt: item.prompt + '，戴上圣诞帽' } : item,
    ),
  })
  assert.deepEqual(await pending(recovered.id), required)
  const staleCheck = await request(where(recovered.id) + '/export-check?profile=wechat-static')
  for (const id of required)
    assert.ok(
      staleCheck.issues.some(
        (issue) => issue.path === id + '.png' && issue.blocking && issue.message.includes('已过期'),
      ),
      JSON.stringify(staleCheck.issues),
    )
  for (const id of required) {
    const current = await request(where(recovered.id))
    recovered = await request(where(recovered.id) + '/materials/' + id + '/confirm', 'POST', {
      assetId: current.materials[id].id,
      revision: current.revision,
    })
    assert.equal(recovered.materials[id].stale, false)
    assert.deepEqual(
      recovered.materialVersions[id].find(
        ({ id: assetId }) => assetId === recovered.materials[id].id,
      ),
      recovered.materials[id],
    )
  }
  assert.deepEqual(await pending(recovered.id), [])
  const kept = await request(where(recovered.id) + '/export-check?profile=wechat-static')
  for (const id of required) assert.ok(!kept.issues.some((issue) => issue.path === id + '.png'), id)
  const reloaded = (await new Store(store.directory, { env: {} }).initialize()).getProject(
    recovered.id,
  )
  for (const id of required) assert.equal(reloaded.materials[id].stale, false, id)
})

test('完整备份可在空工作台恢复，截断 PNG 或 GIF 时指出文件且不输出 ZIP', async (t) => {
  const [source, fresh] = await Promise.all([fixture(t, { seed: true }), fixture(t)])
  const project = source.store.listProjects()[0]
  const backup = () => fetch(source.base + '/api/projects/' + project.id + '/backup')
  const good = await backup()
  assert.equal(good.status, 200)
  const restored = await upload(fresh.base, await good.arrayBuffer())
  assert.equal(restored.status, 201)
  const imported = await restored.json()
  for (const asset of [project.stickers['03'].png, project.stickers['03'].gif]) {
    const bytes = await source.store.readAsset(project.id, asset)
    assert.deepEqual(await fresh.store.readAsset(imported.id, asset), bytes)
    await source.store.restoreAsset(
      project.id,
      asset.filename,
      bytes.subarray(0, Math.floor(bytes.length / 2)),
    )
    const failed = await backup()
    assert.equal(failed.status, 400)
    assert.ok((await failed.json()).error.includes(asset.filename))
    await source.store.restoreAsset(project.id, asset.filename, bytes)
  }
})
