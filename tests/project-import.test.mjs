import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import { fixture, putPlan } from './helpers.mjs'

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
  await putPlan(request, route, plan)
  const parameters = { kind: 'stickers' }
  const { estimateId } = await request(route + '/estimate', 'POST', parameters)
  const generated = await request(route + '/jobs', 'POST', { ...parameters, estimateId }, 202)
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
  const full = await upload(await download(route + '/backup'))
  assert.equal(full.status, 201)
  const recovered = await full.json()
  // 与原件同名时追加后缀，完整工程备份同样适用。
  assert.equal(recovered.plan.name, '备份测试（导入）')
  assert.equal(recovered.plan.wechatName, plan.name)
  await download('/projects/' + recovered.id + '/export?profile=wechat-animated')
  assert.equal(recovered.jobs.find((job) => job.id === generated.job.id).estimateId, estimateId)
  assert.equal(recovered.jobs.find((job) => job.id === animated.job.id).estimateId, undefined)

  let restoredArchive
  const seen = new Set([plan.name, recovered.plan.name])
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
    assert.ok(!seen.has(imported.plan.name))
    seen.add(imported.plan.name)
    assert.deepEqual(imported.plan, { ...plan, name: imported.plan.name, wechatName: plan.name })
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

test('导出选集只交付选中的真实字段，导入压平字幕的插画按原样下载', async (t) => {
  const { request, store, base } = await fixture(t, { seed: true })
  const project = store.listProjects()[0],
    route = '/projects/' + project.id
  const withheld = {
    label: '未选标签标记',
    prompt: '未选构图标记',
    caption: '未选字幕标记',
    animation: {
      start: '未选动作起手',
      action: '未选动作过程',
      peak: '未选动作高潮',
      loop: '未选动作收尾',
    },
  }
  Object.assign(project.plan.stickers.at(-1), withheld)
  project.plan.introduction = '不交付的专辑介绍'
  project.plan.stickers[2].prompt = '选中项也不交付提示词'
  await store.saveProject(project)
  const fetchZip = async (q) => {
    const r = await fetch(base + '/api' + route + '/export?ids=03' + q)
    assert.equal(r.status, 200)
    return Buffer.from(await r.arrayBuffer())
  }
  const postZip = async (body) => {
    const r = await fetch(base + '/api/project-backups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body,
    })
    assert.equal(r.status, 201, await r.clone().text())
    return r.json()
  }
  const body = await fetchZip('&captions=on'),
    zip = await JSZip.loadAsync(body)
  const selection = JSON.parse(await zip.file('manifest.json').async('string'))
  assert.deepEqual(
    selection.plan.stickers.map((x) => x.id),
    ['03'],
  )
  assert.equal(selection.schemaVersion, 3)
  assert.deepEqual(Object.keys(selection.plan).sort(), ['name', 'stickers', 'textMode'])
  assert.deepEqual(Object.keys(selection.plan.stickers[0]).sort(), ['caption', 'id', 'label'])
  assert.equal(zip.file('introduction.txt'), null)
  const markers = [
    withheld.label,
    withheld.caption,
    withheld.prompt,
    ...Object.values(withheld.animation),
    project.plan.introduction,
    project.plan.stickers[2].prompt,
  ]
  for (const entry of Object.values(zip.files))
    if (!entry.dir) {
      const bytes = await entry.async('nodebuffer')
      for (const marker of markers)
        assert.ok(!entry.name.includes(marker) && !bytes.includes(Buffer.from(marker)), entry.name)
    }
  const imported = await postZip(body)
  assert.equal(imported.plan.count, 8)
  assert.equal(
    imported.plan.stickers.find((x) => x.id === '03').label,
    project.plan.stickers[2].label,
  )
  for (const marker of markers) assert.ok(!JSON.stringify(imported).includes(marker))
  for (const format of ['png', 'gif']) {
    assert.equal(imported.stickers['03'][format].fixedCaption, 'fixed')
    const bytes = await zip.file('main/03-好耶.' + format).async('nodebuffer')
    for (const opts of ['captions=off', 'captions=on&position=top']) {
      const r = await fetch(
        base +
          '/api/projects/' +
          imported.id +
          '/stickers/03/download?format=' +
          format +
          '&' +
          opts,
      )
      assert.equal(r.status, 200)
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes)
    }
  }
  const editable = await postZip(await fetchZip('&captions=off'))
  assert.equal(editable.stickers['03'].png.fixedCaption, undefined)
  assert.equal(editable.stickers['03'].png.captionEditable, true)
  assert.equal(editable.stickers['03'].gif.captionEditable, true)
  const download = async (id, format, options) => {
    const response = await fetch(
      base + '/api/projects/' + id + '/stickers/03/download?format=' + format + '&' + options,
    )
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  for (const format of ['png', 'gif']) {
    assert.notDeepEqual(
      await download(editable.id, format, 'captions=on'),
      await download(editable.id, format, 'captions=off'),
    )
  }
  // Older illustrated archives lack any reliable record of which caption option was exported.
  selection.schemaVersion = 2
  selection.plan = project.plan
  selection.files.forEach((file) => delete file.captionLayer)
  zip.file('manifest.json', JSON.stringify(selection))
  const legacy = await postZip(await zip.generateAsync({ type: 'nodebuffer' }))
  for (const format of ['png', 'gif']) {
    assert.equal(legacy.stickers['03'][format].fixedCaption, 'unknown')
    assert.deepEqual(
      await download(legacy.id, format, 'captions=on'),
      await zip.file('main/03-好耶.' + format).async('nodebuffer'),
    )
  }
  const restored = await postZip(
    await (await fetch(base + '/api/projects/' + imported.id + '/backup')).arrayBuffer(),
  )
  assert.equal(restored.stickers['03'].png.fixedCaption, 'fixed')
  const { revision } = await request(route + '/export-check?ids=03&revision=' + project.revision)
  const options = 'preview=true&revision=' + revision
  const original = await download(project.id, 'png', options)
  // A concurrent edit is visible in memory before the atomic rename. The preview still belongs to the committed revision.
  project.captions = {
    default: { enabled: false, font: 'system', position: 'top', size: 29, outline: 2 },
  }
  if (project.plan.textMode !== 'caption') project.captions.default.enabled = true
  assert.deepEqual(await download(project.id, 'png', options), original)
  await store.saveProject(project)
  assert.notDeepEqual(
    await download(project.id, 'png', 'preview=true&revision=' + project.revision),
    original,
  )
  for (const url of [
    '/export-check?ids=03',
    '/export?ids=03',
    '/stickers/03/download?format=png&preview=true',
  ])
    await request(route + url + '&revision=' + revision, 'GET', undefined, 412)
})
