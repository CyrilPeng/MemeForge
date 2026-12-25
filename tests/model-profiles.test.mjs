import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { createApp } from '../server/index.mjs'
import { initialSettings } from '../server/schemas.mjs'
import { estimateCost, describeCost } from '../shared/model-cost.mjs'
import { settingsUpdate, rebaseSettings } from '../shared/settings-edit.mjs'
import { fixture, json, listen, temporaryDirectory } from './helpers.mjs'

const secret = 'fixture-private-credential'
const action = (settings, profileAction) => ({ baseVersion: settings.version, profileAction })
function hidden(response) {
  assert.ok(!JSON.stringify(response).includes(secret), '响应必须隐藏所有配置的凭证')
}

test('单套配置升级后可新建、改名、重启并切回，代理共用，删除同时清理对应密钥', async (t) => {
  const dir = await temporaryDirectory(t)
  const filename = path.join(dir, 'settings.json')
  const { chat, image, gif } = initialSettings({ CHAT_API_KEY: secret, IMAGE_API_KEY: secret })
  const proxyUrl = 'http://127.0.0.1:9/' + secret
  await writeFile(filename, JSON.stringify({ chat, image, gif, proxyUrl, timeoutSeconds: 60 }))
  async function open() {
    const { app, store } = await createApp({ dataDirectory: dir, env: {} })
    const origin = await listen(t, app)
    async function request(body) {
      const response = await fetch(
        origin + '/api/settings',
        body && {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      const settings = await response.json()
      hidden(settings)
      assert.equal(response.status, 200)
      return settings
    }
    return { store, request }
  }
  const { request } = await open()
  const first = await request()
  assert.equal(first.profileName, '默认配置')
  assert.equal(first.chat.hasApiKey, true)
  assert.equal(first.canReview, false)
  const second = await request({
    ...action(first, { type: 'create', name: '备用' }),
    changes: { 'pricing.image': 0.011, 'gif.endpoint': 'http://localhost:5050/gifs' },
  })
  assert.equal(second.profiles.length, 2)
  assert.equal(second.image.hasApiKey, false)
  assert.equal(second.chat.hasApiKey, false)
  assert.equal(second.pricing.image, null)
  assert.equal(second.hasProxyUrl, true)
  assert.equal(second.timeoutSeconds, 60)
  assert.deepEqual(Object.keys(second.profiles[1]), ['profileId', 'profileName'])
  const saved = await request({
    profileName: '夜间',
    version: second.version,
    vision: { model: 'vision-2', baseUrl: 'https://vision.invalid', apiKey: secret + '-2' },
    pricing: { currency: 'USD', chat: 0, vision: 0.000009 },
  })
  assert.equal(saved.canReview, true)
  assert.equal(saved.profileName, '夜间')
  const cold = await open()
  assert.deepEqual(await cold.request(), saved)
  const restored = await cold.request(action(saved, { type: 'switch', id: first.profileId }))
  assert.equal(restored.pricing.image, 0.011)
  assert.equal(restored.gif.endpoint, 'http://localhost:5050/gifs')
  assert.equal(restored.canReview, false)
  assert.equal(cold.store.settings.chat.apiKey, secret)
  assert.equal(cold.store.settings.image.apiKey, secret)
  assert.equal(cold.store.settings.proxyUrl, proxyUrl)
  const active = await cold.request(action(restored, { type: 'switch', id: saved.profileId }))
  assert.deepEqual(active.pricing, saved.pricing)
  assert.equal(cold.store.settings.vision.apiKey, secret + '-2')
  const deleted = await cold.request(action(active, { type: 'delete', id: first.profileId }))
  assert.equal(deleted.profiles.length, 1)
  assert.ok(!(await readFile(filename, 'utf8')).includes(secret + '-2'))
})

test('已切换配置的旧页面不能替换同源密钥或发起试跑，视觉质检换源后清除原密钥', async (t) => {
  const { request, store } = await fixture(t)
  const calls = []
  const gateway = () =>
    listen(t, (req, res) => {
      calls.push(req.headers.authorization)
      json(res, { data: [{ id: secret }, { id: 'vision' }] })
    })
  const baseUrl = await gateway()
  const first = await request('/settings', 'PUT', {
    vision: { model: 'vision', baseUrl, apiKey: secret },
  })
  const draft = structuredClone(first)
  draft.vision.apiKey = secret + '-draft'
  const stale = settingsUpdate(first, draft, [])
  await request('/settings', 'PUT', action(first, { type: 'create', name: '另一个账号' }))
  const second = await request('/settings', 'PUT', {
    vision: { model: 'vision', baseUrl, apiKey: secret + '-2' },
  })
  for (const [route, method] of [
    ['/settings', 'PUT'],
    ['/settings/test/vision', 'POST'],
  ]) {
    const conflict = await request(route, method, stale, 409)
    hidden(conflict)
    assert.deepEqual(conflict.fields, ['profileId'])
    assert.equal(rebaseSettings(first, draft, [], conflict, true).draft.vision.apiKey, undefined)
  }
  assert.equal(calls.length, 0)
  const probe = await request(
    '/settings/test/vision',
    'POST',
    settingsUpdate(second, second, [], 'vision'),
  )
  assert.equal(probe.selectedModelFound, true)
  hidden(probe)
  assert.equal(calls[0], 'Bearer ' + secret + '-2')
  const moved = structuredClone(second)
  moved.vision.baseUrl = await gateway()
  moved.chat.apiKey = secret + '-chat'
  const trial = settingsUpdate(second, moved, [], 'vision')
  assert.deepEqual(trial.keyActions, {})
  hidden(await request('/settings/test/vision', 'POST', trial))
  assert.equal(calls[1], undefined)
  assert.equal(store.settings.vision.apiKey, secret + '-2')
  const changed = await request('/settings', 'PUT', trial)
  assert.equal(changed.vision.hasApiKey, false)
})

test('无效操作、重复配置、非法单价和并发删除均不落盘', async (t) => {
  const { request } = await fixture(t)
  const first = await request('/settings')
  for (const operation of [
    { type: 'create', name: ' ' },
    { type: 'create', name: first.profileName },
    { type: 'switch', id: 'unknown' },
    { type: 'delete', id: first.profileId },
  ])
    await request('/settings', 'PUT', action(first, operation), 400)
  for (const price of [-0.3, 0.0000001, '2'])
    await request('/settings', 'PUT', { pricing: { chat: price } }, 400)
  assert.deepEqual(await request('/settings'), first)
  const second = await request('/settings', 'PUT', action(first, { type: 'create', name: '副本' }))
  const latest = await request('/settings', 'PUT', { image: { apiKey: secret } })
  hidden(
    await request('/settings', 'PUT', action(second, { type: 'delete', id: first.profileId }), 409),
  )
  assert.deepEqual(await request('/settings'), latest)
})

test('跨窗口调整币种和单价须按同一币种处理，保留其他连接修改', async (t) => {
  const { request } = await fixture(t)
  const first = await request('/settings', 'PUT', { pricing: { image: 0.7 } })
  const mine = structuredClone(first)
  mine.pricing.chat = 0.25
  mine.image.quality = 'medium'
  const latest = await request('/settings', 'PUT', { pricing: { currency: 'USD', image: 0.1 } })
  const conflict = await request('/settings', 'PUT', settingsUpdate(first, mine, []), 409)
  assert.ok(conflict.fields.includes('pricing.currency'))
  for (const keep of [true, false]) {
    const { draft } = rebaseSettings(first, mine, [], conflict, keep)
    assert.deepEqual(draft.pricing, keep ? mine.pricing : latest.pricing)
    assert.equal(draft.image.quality, 'medium')
  }
})

test('费用按调用数相加，区分免费和缺价，价格变更后原报价过期', async (t) => {
  const settings = { pricing: { currency: 'CNY', chat: 0, image: 0.1, vision: null } }
  assert.equal(estimateCost(settings, { chat: 1, image: 3 }).total, 0.3)
  const partial = estimateCost(settings, { image: 2, vision: 2 })
  assert.deepEqual(partial, { currency: 'CNY', subtotal: 0.2, total: null, missing: ['vision'] })
  assert.match(describeCost(partial), /已计价部分.*0.20.*视觉质检/)
  const { request } = await fixture(t)
  const { id } = await request('/projects', 'POST', { count: 8 }, 201)
  const route = '/projects/' + id
  await request('/settings', 'PUT', settings)
  const params = { kind: 'portrait' }
  const before = await request(route + '/estimate', 'POST', params)
  assert.equal(before.cost.total, 0.1)
  await request('/settings', 'PUT', { pricing: { image: 0.2 } })
  const after = await request(route + '/estimate', 'POST', params)
  assert.equal(after.cost.total, 0.2)
  assert.notEqual(before.estimateId, after.estimateId)
})
