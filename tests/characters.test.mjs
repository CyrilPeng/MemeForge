import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { createApp } from '../server/index.mjs'
import { seriesPlan } from '../server/characters.mjs'
import { fixture, json, listen, putPlan, readBody } from './helpers.mjs'
import { characterPlan } from './sticker-fixtures.mjs'
import { PROJECT_BACKUP_MANIFEST, readProjectArchive } from '../server/project-backup.mjs'

async function source(t) {
  const fx = await fixture(t)
  const { store } = fx
  const project = await store.createProject()
  project.plan = characterPlan()
  project.plan.stickers[0].label = '去开会'
  const png = (background) =>
    sharp({ create: { width: 80, height: 80, channels: 4, background } })
      .png()
      .toBuffer()
  const firstImage = await png('red')
  const currentImage = await png('green')
  const reference = await png('blue')
  project.portraits = [
    await store.asset(project.id, 'portrait.png', firstImage),
    await store.asset(project.id, 'portrait.png', currentImage, { demo: true }),
  ]
  project.selectedPortraitId = project.portraits[1].id
  project.references.push(await store.asset(project.id, 'reference.png', reference))
  project.messages.push({ role: 'user', content: '私人聊天' })
  project.characterLocked = true
  await store.saveProject(project)
  const input = {
    projectId: project.id,
    revision: project.revision,
    name: '小柴',
    character: project.plan.character,
    style: project.plan.style,
    personality: '慢热',
    palette: '暖黄色',
    mustKeep: '绿色围巾',
    avoid: '戴帽子',
    published: '旧专辑：遛弯、发呆',
    views: 'data:image/png;base64,' + firstImage.toString('base64'),
  }
  return { ...fx, project, input, firstImage, currentImage, reference }
}

const nextAlbum = (character) => ({
  revision: character.revision,
  theme: '去野营',
  name: '小柴的假期',
  count: 8,
  referenceIds: [character.views.id, character.references[0].id],
})

const edit = (character) => ({
  ...character,
  references: character.references.map((image) => image.id),
  views: undefined,
})

test('角色和新专辑各自保留定妆与参考图，备份隔离历史和其余角色素材', async (t) => {
  const { request, store, input, base, currentImage, reference } = await source(t)
  const character = await request('/characters', 'POST', input, 201)
  assert.equal(character.portraits.length, 2)
  assert.equal(character.selectedPortraitId, character.portraits[1].id)
  assert.equal(JSON.stringify(character).includes('私人聊天'), false)
  await request('/projects/' + input.projectId + '/trash', 'POST')
  await request('/projects/' + input.projectId, 'DELETE')
  const restored = await createApp({ dataDirectory: store.directory, env: {} })
  const origin = await listen(t, restored.app)
  const response = await fetch(origin + '/api/characters')
  assert.deepEqual(await response.json(), [character])
  const route = '/characters/' + character.id
  const image = await fetch(origin + '/api' + route + '/images/' + character.selectedPortraitId)
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), currentImage)
  const created = await request(route + '/projects', 'POST', nextAlbum(character), 201)
  assert.equal(created.characterLocked, true)
  assert.equal(created.isDemo, true)
  assert.equal(created.plan.stickers.length, 8)
  assert.equal(
    created.plan.stickers.some(({ label }) => character.history[0].labels.includes(label)),
    false,
  )
  assert.match(created.plan.stickers[0].prompt, /去野营/)
  assert.match(created.plan.character, /慢热.*暖黄色.*绿色围巾.*戴帽子/s)
  assert.equal(created.messages.length, 0)
  assert.equal(created.portraits.length, 1)
  assert.notEqual(created.selectedPortraitId, character.selectedPortraitId)
  assert.equal(created.references.length, 2)
  assert.equal((await request('/characters'))[0].history[0].name, created.plan.name)
  await request(route, 'DELETE', { revision: character.revision })
  assert.deepEqual(await request('/characters'), [])
  assert.deepEqual(await store.readAsset(created.id, created.portraits[0]), currentImage)
  assert.deepEqual(await store.readAsset(created.id, created.references[1]), reference)
  const zip = await fetch(base + '/api/projects/' + created.id + '/backup')
  const bytes = Buffer.from(await zip.arrayBuffer())
  const entries = await readProjectArchive(bytes)
  const manifest = await entries.get(PROJECT_BACKUP_MANIFEST).async('string')
  assert.equal(manifest.includes('旧专辑'), false)
  assert.equal(manifest.includes('去开会'), false)
  assert.equal(manifest.includes(character.id), false)
  assert.equal(JSON.parse(manifest).assets.length, 3)
  const imported = await fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: bytes,
  })
  assert.equal(imported.status, 201)
  const independent = await imported.json()
  assert.equal(independent.series, undefined)
  assert.deepEqual(await store.readAsset(independent.id, independent.portraits[0]), currentImage)
})

test('角色素材缺失时清理未完成的角色或新专辑，保留已保存的数据', async (t) => {
  const { request, input, store, project } = await source(t)
  const character = await request('/characters', 'POST', input, 201)
  const library = path.join(store.directory, 'characters')
  const folders = await fs.readdir(path.join(store.directory, 'projects'))
  await fs.unlink(path.join(library, character.references[0].id + '.png'))
  await request('/characters/' + character.id + '/projects', 'POST', nextAlbum(character), 404)
  assert.deepEqual(await fs.readdir(path.join(store.directory, 'projects')), folders)
  const before = await fs.readdir(library)
  await fs.unlink(
    path.join(store.projectDirectory(project.id), 'assets', project.references[0].filename),
  )
  await request('/characters', 'POST', input, 409)
  assert.deepEqual(await fs.readdir(library), before)
  assert.deepEqual(await request('/characters'), [character])
})

test('保存需锁定当前定妆，角色编辑对同一版本只提交一次，失败时清理新图片', async (t) => {
  const { request, store, project, input, base, firstImage } = await source(t)
  project.characterLocked = false
  await request('/characters', 'POST', input, 409)
  project.characterLocked = true
  await request('/characters', 'POST', { ...input, revision: 0 }, 409)
  const character = await request('/characters', 'POST', input, 201)
  const route = '/characters/' + character.id
  const change = { ...edit(character), selectedPortraitId: character.portraits[0].id }
  const updates = await Promise.all(
    ['甲', '乙'].map((name) =>
      fetch(base + '/api' + route, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...change, name }),
      }),
    ),
  )
  assert.deepEqual(updates.map(({ status }) => status).sort(), [200, 409])
  const [latest] = await request('/characters')
  assert.equal(latest.selectedPortraitId, character.portraits[0].id)
  await request(route, 'DELETE', { revision: character.revision }, 409)
  await request(route + '/projects', 'POST', nextAlbum(character), 409)
  const directory = path.join(store.directory, 'characters')
  const before = await fs.readdir(directory)
  await request(
    route,
    'PUT',
    { ...edit(latest), newPortrait: input.views, references: ['missing'] },
    404,
  )
  assert.deepEqual(await fs.readdir(directory), before)
  const created = await request(route + '/projects', 'POST', nextAlbum(latest), 201)
  assert.deepEqual(await store.readAsset(created.id, created.portraits[0]), firstImage)
})

test('系列起草只发送选定图片及历史摘要，保存清单后保留锁定定妆', async (t) => {
  const { request, input, currentImage } = await source(t)
  const character = await request('/characters', 'POST', input, 201)
  const project = await request(
    '/characters/' + character.id + '/projects',
    'POST',
    {
      ...nextAlbum(character),
      referenceIds: [character.views.id],
    },
    201,
  )
  const proposal = characterPlan()
  proposal.character = '被模型改动的外貌'
  proposal.style = '改动后的画风'
  proposal.stickers[0].label = '搭帐篷'
  proposal.textMode = 'caption'
  const calls = []
  const provider = await listen(t, async (incoming, response) => {
    calls.push(JSON.parse(await readBody(incoming)))
    json(response, {
      choices: [{ message: { content: JSON.stringify({ reply: '请检查草稿', plan: proposal }) } }],
    })
  })
  const first = await request('/settings', 'PUT', { chat: { baseUrl: provider } })
  await request('/settings', 'PUT', {
    baseVersion: first.version,
    profileAction: { type: 'create', name: '备用' },
  })
  const current = await request('/settings', 'PUT', { chat: { baseUrl: provider } })
  const route = '/projects/' + project.id
  const draft = { message: '请起草', seriesDraft: true, revision: project.revision }
  for (const settingsVersion of [undefined, first.version, { ...current.version, id: 'old' }]) {
    const conflict = await request(route + '/chat', 'POST', { ...draft, settingsVersion }, 409)
    assert.match(conflict.error, /模型配置已更新/)
    assert.deepEqual(conflict.project, project)
  }
  await request(
    route + '/chat',
    'POST',
    { message: '继续规划', settingsVersion: first.version },
    409,
  )
  await request(
    route + '/animation-designs',
    'POST',
    { ids: ['01'], settingsVersion: first.version },
    409,
  )
  assert.equal(calls.length, 0)
  const inputDraft = { ...draft, settingsVersion: current.version }
  const planned = await request(route + '/chat', 'POST', inputDraft)
  await request(route + '/chat', 'POST', inputDraft, 409)
  assert.equal(calls.length, 1)
  const content = calls[0].messages.at(-1).content
  assert.equal(content.length, 3)
  assert.equal(content[1].image_url.url, 'data:image/png;base64,' + currentImage.toString('base64'))
  for (const text of ['去开会', '旧专辑', '去野营']) assert.ok(content[0].text.includes(text))
  assert.equal(JSON.stringify(calls).includes('私人聊天'), false)
  assert.deepEqual(planned.plan, project.plan)
  assert.equal(planned.planDraft.plan.character, project.plan.character)
  assert.equal(planned.planDraft.plan.style, project.plan.style)
  assert.equal(project.plan.textMode, 'none')
  assert.equal(planned.planDraft.plan.textMode, 'none')
  const saved = await putPlan(request, route, planned.planDraft.plan, 200, {
    'x-meme-forge-plan-draft': planned.planDraft.id,
  })
  assert.equal(saved.plan.stickers[0].label, '搭帐篷')
  assert.equal(saved.characterLocked, true)
  assert.equal(saved.planDraft, null)
})

test('系列对话可以改变文字模式，主题起草则保留作品当前模式', () => {
  const project = {
    plan: { name: '旧名', character: '橘猫', style: '扁平', count: 8, textMode: 'none' },
  }
  const plan = { name: '新名', character: '别的', style: '别的', count: 8, textMode: 'caption' }
  assert.equal(seriesPlan(project, { plan }, true).textMode, 'none')
  assert.equal(seriesPlan(project, { plan }, false).textMode, 'caption')
  assert.equal(
    seriesPlan(project, { plan: { ...plan, textMode: 'text-only' } }, false).textMode,
    'none',
  )
})

test('角色系列支持 48 张并为每张生成稳定标签', async (t) => {
  const { request, input } = await source(t)
  const character = await request('/characters', 'POST', input, 201)
  const created = await request(
    '/characters/' + character.id + '/projects',
    'POST',
    { ...nextAlbum(character), count: 48 },
    201,
  )
  assert.equal(created.plan.count, 48)
  assert.equal(created.plan.stickers.length, 48)
  assert.equal(created.plan.stickers.at(-1).id, '48')
  assert.ok(created.plan.stickers.every(({ label }) => label))
})
