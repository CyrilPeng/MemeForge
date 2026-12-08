import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import { fixture } from './helpers.mjs'

test('素材 ZIP 导入可恢复原图片，并保留完整工程备份所需的素材', async (t) => {
  const { base, request, waitJob, store } = await fixture(t)
  const source = await request(
    '/projects',
    'POST',
    { name: '备份测试', count: 8, wechatMode: true, wechatAppreciationIds: ['thanks-guide'] },
    201,
  )
  const route = '/projects/' + source.id
  const plan = { ...source.plan, textMode: 'text-only', introduction: '表情备份测试' }
  await request(route + '/plan', 'PUT', plan)
  const generated = await request(route + '/jobs', 'POST', { kind: 'stickers' }, 202)
  assert.equal((await waitJob(source.id, generated.job.id)).job.status, 'completed')
  const animated = await request(route + '/jobs', 'POST', { kind: 'gif', frames: 4 }, 202)
  assert.equal((await waitJob(source.id, animated.job.id)).job.status, 'completed')

  const download = async (url) => {
    const response = await fetch(base + '/api' + url)
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  const upload = (body) =>
    fetch(base + '/api/project-backups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body,
    })
  let restoredArchive
  for (const profile of ['archive', 'wechat-static', 'wechat-animated']) {
    const query = '/export?profile=' + profile
    const original = await JSZip.loadAsync(await download(route + query))
    const wrapped = new JSZip()
    for (const entry of Object.values(original.files)) {
      if (entry.dir) continue
      wrapped.file('备份测试/' + entry.name, await entry.async('nodebuffer'))
    }
    const response = await upload(await wrapped.generateAsync({ type: 'nodebuffer' }))
    assert.equal(response.status, 201)
    const imported = await response.json()
    assert.notEqual(imported.id, source.id)
    assert.deepEqual(imported.plan, plan)
    assert.equal(Object.keys(imported.stickers).length, 8)
    assert.equal(Boolean(imported.stickers['01'].gif), profile !== 'wechat-static')
    assert.equal(imported.stickers['01'].png.inspection.width, 240)
    assert.ok(imported.materials['thanks-guide'])
    assert.deepEqual(imported.wechatAppreciationIds, ['thanks-guide'])

    const restored = await JSZip.loadAsync(await download('/projects/' + imported.id + query))
    const images = Object.keys(original.files).filter((name) => /\.(png|gif)$/u.test(name))
    for (const name of images) {
      assert.deepEqual(
        await restored.file(name).async('nodebuffer'),
        await original.file(name).async('nodebuffer'),
        name,
      )
    }
    if (profile === 'archive') restoredArchive = imported
  }

  const backup = await upload(await download('/projects/' + restoredArchive.id + '/backup'))
  assert.equal(backup.status, 201)
  const project = await backup.json()
  assert.equal(project.stickers['01'].thumbnail.sourceAssetId, project.stickers['01'].png.id)
  assert.deepEqual(
    await store.readAsset(project.id, project.stickers['01'].thumbnail.asset),
    await store.readAsset(restoredArchive.id, restoredArchive.stickers['01'].thumbnail.asset),
  )

  const badArchive = await JSZip.loadAsync(await download(route + '/export?profile=archive'))
  const image = Object.keys(badArchive.files).find(
    (name) => name.startsWith('main/') && name.endsWith('.png'),
  )
  badArchive.remove(image)
  const before = store.listProjects().length
  const invalid = await upload(await badArchive.generateAsync({ type: 'nodebuffer' }))
  assert.equal(invalid.status, 400)
  assert.equal(store.listProjects().length, before)
})
