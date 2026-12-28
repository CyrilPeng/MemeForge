import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import sharp from 'sharp'
import { initialSettings } from '../server/schemas.mjs'
import { defaultPlan } from '../server/specs.mjs'
import { planWithProvider } from '../server/providers.mjs'
import { fixture, json, listen, readBody } from './helpers.mjs'

test('表情数量支持常用预设和自定义范围，并保持连续编号', async (t) => {
  const { request } = await fixture(t)
  for (const count of [8, 9, 12, 16, 24, 48]) {
    const project = await request('/projects', 'POST', { name: '数量 ' + count, count }, 201)
    assert.equal(project.plan.count, count)
    assert.equal(project.plan.stickers.length, count)
    assert.equal(project.plan.stickers[0].id, '01')
    assert.equal(project.plan.stickers.at(-1).id, String(count).padStart(2, '0'))
  }
})

test('表情数量拒绝越界、非整数和缺省外的非法值', async (t) => {
  const { request } = await fixture(t)
  for (const count of [0, 3, 49, 1.5, -1]) await request('/projects', 'POST', { count }, 400)
})

test('规划模型可以返回九宫格的精确数量', async (t) => {
  const plan = defaultPlan(9)
  let body
  const base = await listen(t, async (request, response) => {
    body = JSON.parse(await readBody(request))
    json(response, {
      choices: [{ message: { content: JSON.stringify({ reply: '九宫格方案已准备好', plan }) } }],
    })
  })
  const settings = initialSettings({})
  settings.chat.baseUrl = base + '/v1'
  settings.chat.model = 'test-planner'
  const result = await planWithProvider({
    settings,
    project: { plan, messages: [] },
    message: '请规划一套九宫格表情',
  })
  assert.equal(result.plan.count, 9)
  assert.equal(result.plan.stickers.length, 9)
  assert.ok(body.messages[0].content.includes('count'))
})

test('完整工程备份和恢复保留九宫格数量', async (t) => {
  const { base, request } = await fixture(t)
  const source = await request('/projects', 'POST', { name: '九宫格备份', count: 9 }, 201)
  const backup = await fetch(base + '/api/projects/' + source.id + '/backup')
  assert.equal(backup.status, 200)
  const restoredResponse = await fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: Buffer.from(await backup.arrayBuffer()),
  })
  assert.equal(restoredResponse.status, 201)
  const restored = await restoredResponse.json()
  assert.equal(restored.plan.count, 9)
  assert.equal(restored.plan.stickers.length, 9)
  assert.equal(restored.plan.stickers.at(-1).id, '09')
})

test('大于 24 张的通用专辑仍可检查超过 24 项的选集', async (t) => {
  const { request } = await fixture(t)
  const project = await request('/projects', 'POST', { name: '大套装', count: 48 }, 201)
  const ids = Array.from({ length: 25 }, (_, index) => String(index + 1).padStart(2, '0'))
  const check = await request(
    '/projects/' + project.id + '/export-check?ids=' + ids.join(','),
    'GET',
    undefined,
    200,
  )
  assert.equal(check.expected, 25)
})

test('导入素材清单不会把 25 张自定义专辑截断为旧预设', async (t) => {
  const { base } = await fixture(t)
  const zip = new JSZip()
  const png = await sharp({
    create: { width: 240, height: 240, channels: 4, background: '#ffffff' },
  })
    .png()
    .toBuffer()
  zip.file(
    'manifest.json',
    JSON.stringify({
      schemaVersion: 3,
      profile: 'archive',
      files: [{ path: 'main/01-标签01.png', bytes: png.length }],
      plan: {
        name: '二十五张',
        textMode: 'none',
        stickers: Array.from({ length: 25 }, (_, index) => ({
          id: String(index + 1).padStart(2, '0'),
          label: '标签' + String(index + 1).padStart(2, '0'),
          caption: '',
        })),
      },
    }),
  )
  zip.file('main/01-标签01.png', png)
  const response = await fetch(base + '/api/project-backups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: await zip.generateAsync({ type: 'nodebuffer' }),
  })
  assert.equal(response.status, 201, await response.clone().text())
  const project = await response.json()
  assert.equal(project.plan.count, 25)
  assert.equal(project.plan.stickers.length, 25)
  assert.equal(project.plan.stickers.at(-1).id, '25')
})
