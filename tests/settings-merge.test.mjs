import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp } from '../server/index.mjs'
import { defaultPlan } from '../server/specs.mjs'
import {
  draftConflict,
  rebaseSettings,
  settingsRequest,
  settingsUpdate,
} from '../shared/settings-edit.mjs'
import { fixture, json, listen, readBody } from './helpers.mjs'

// All credentials below are synthetic markers; only the fixture's temporary store and
// loopback listeners are touched. Check for leaks without logging a response or a credential.
const chatKey = 'fixture-chat-credential'
const imageKey = 'fixture-image-credential'
const newKey = 'fixture-replacement-credential'
const proxy =
  'http://fixture-proxy-user:fixture-proxy-pass@127.0.0.1:9/fixture?token=fixture-proxy-token'
const proxyBasic = Buffer.from('fixture-proxy-user:fixture-proxy-pass').toString('base64')
function hidden(value) {
  const encoded = JSON.stringify(value)
  for (const secret of [
    chatKey,
    imageKey,
    newKey,
    proxy,
    proxyBasic,
    'fixture-proxy-user',
    'fixture-proxy-pass',
    'fixture-proxy-token',
  ])
    assert.ok(!encoded.includes(secret), '响应不应包含测试凭证或代理配置')
}
async function putRaw(base, body) {
  const res = await fetch(base + '/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

test('两个窗口同时保存：仅传脏字段，独立修改和凭证经冷启动保留', async (t) => {
  const { base, request, store } = await fixture(t)
  const a = await listen(t, (_req, res) => json(res, { data: [] }))
  const b = await listen(t, (_req, res) => json(res, { data: [] }))
  await request('/settings', 'PUT', { chat: { baseUrl: a, apiKey: chatKey }, proxyUrl: proxy })
  const [left, right] = await Promise.all([request('/settings'), request('/settings')])
  const first = structuredClone(left)
  Object.assign(first.chat, { baseUrl: b + '/v1', model: 'new-planner', apiKey: newKey })
  const second = structuredClone(right)
  second.image.model = 'new-drawing-model'
  const update = settingsUpdate(right, second, [])
  assert.deepEqual(update, {
    baseVersion: left.version,
    changes: { 'image.model': 'new-drawing-model' },
    keyActions: {},
  })
  const results = await Promise.all([
    putRaw(base, settingsUpdate(left, first, [])),
    putRaw(base, update),
  ])
  assert.deepEqual(
    results.map((r) => r.status),
    [200, 200],
  )
  hidden(results)
  const saved = await request('/settings')
  assert.equal(saved.chat.baseUrl, b + '/v1')
  assert.equal(saved.chat.model, 'new-planner')
  assert.equal(saved.chat.hasApiKey, true)
  assert.equal(saved.image.model, 'new-drawing-model')
  assert.equal(saved.version.revision, left.version.revision + 2)
  assert.equal(saved.proxyUrl, '')
  assert.equal(saved.hasProxyUrl, true)
  const restarted = await createApp({ dataDirectory: store.directory, env: {} })
  const cold = await listen(t, restarted.app)
  const recovered = await (await fetch(cold + '/api/settings')).json()
  assert.deepEqual(recovered, saved)
  assert.equal(restarted.store.settings.chat.apiKey, newKey)
  assert.equal(restarted.store.settings.proxyUrl, proxy)
  const stale = await putRaw(cold, {
    baseVersion: right.version,
    changes: { 'chat.model': 'stale' },
  })
  assert.equal(stale.status, 409)
  assert.deepEqual(stale.body.fields, ['chat.model'])
  hidden(stale)
})

test('同字段竞争只提交一个；采用最新或保留草稿均保留无关修改，再次竞争仍会提示', async (t) => {
  const { base, request } = await fixture(t)
  const initial = await request('/settings')
  const drafts = [structuredClone(initial), structuredClone(initial)]
  Object.assign(drafts[0].image, { model: 'left-model', quality: 'high' })
  Object.assign(drafts[1].image, { model: 'right-model', size: '768x768' })
  const results = await Promise.all(drafts.map((d) => putRaw(base, settingsUpdate(initial, d, []))))
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
  const loser = results.findIndex((r) => r.status === 409)
  const winner = 1 - loser
  const response = results[loser].body
  assert.deepEqual(response.fields, ['image.model'])
  const conflict = draftConflict(initial, drafts[loser], [], response)
  const adopt = rebaseSettings(initial, drafts[loser], [], conflict, false)
  const mine = rebaseSettings(initial, drafts[loser], [], conflict, true)
  const ownField = loser === 0 ? 'quality' : 'size'
  const other = loser === 0 ? 'size' : 'quality'
  assert.equal(adopt.draft.image.model, drafts[winner].image.model)
  assert.equal(mine.draft.image.model, drafts[loser].image.model)
  for (const choice of [adopt, mine]) {
    assert.equal(choice.draft.image[ownField], drafts[loser].image[ownField])
    assert.equal(choice.draft.image[other], drafts[winner].image[other])
  }
  const retry = settingsUpdate(response.settings, mine.draft, mine.clears)
  await request('/settings', 'PUT', { image: { model: 'third-model' } })
  const again = await request('/settings', 'PUT', retry, 409)
  assert.deepEqual(again.fields, ['image.model'])
  const result = await request(
    '/settings',
    'PUT',
    settingsUpdate(response.settings, adopt.draft, adopt.clears),
  )
  assert.equal(result.image.model, 'third-model')
  assert.equal(result.image[ownField], drafts[loser].image[ownField])
})

test('同源保留、跨源隔离、显式替换或清除；试跑不落盘，不带另一服务的密钥', async (t) => {
  const { request, store } = await fixture(t)
  const calls = []
  const gateway = async (name) =>
    listen(t, async (req, res) => {
      calls.push({ name, path: req.url, auth: req.headers.authorization })
      await readBody(req)
      if (req.url.endsWith('/models')) return json(res, { data: [{ id: chatKey }, { id: proxy }] })
      json(res, {
        choices: [
          { message: { content: JSON.stringify({ reply: '测试成功', plan: defaultPlan(8) }) } },
        ],
      })
    })
  const a = await gateway('A')
  const b = await gateway('B')
  const saved = await request('/settings', 'PUT', {
    chat: { baseUrl: a, apiKey: chatKey },
    image: { baseUrl: b, apiKey: imageKey },
    proxyUrl: proxy,
  })
  hidden(saved)
  const draft = structuredClone(saved)
  draft.chat.baseUrl = a + '/other'
  draft.image.apiKey = newKey
  const same = settingsUpdate(saved, draft, [], 'chat')
  assert.deepEqual(same.changes, { 'chat.baseUrl': a + '/other' })
  assert.deepEqual(same.keyActions, {})
  hidden(await request('/settings/test/chat', 'POST', same))
  assert.deepEqual(calls.at(-1), { name: 'A', path: '/other/models', auth: 'Bearer ' + chatKey })

  draft.chat.baseUrl = b + '/v1'
  const moved = settingsUpdate(saved, draft, [], 'chat')
  const smoke = await request('/settings/smoke/chat', 'POST', moved)
  assert.equal(smoke.kind, 'chat')
  assert.equal(calls.at(-1).name, 'B')
  assert.equal(calls.at(-1).auth, undefined)
  draft.chat.apiKey = newKey
  const replace = settingsUpdate(saved, draft, [], 'chat')
  hidden(await request('/settings/test/chat', 'POST', replace))
  assert.equal(calls.at(-1).auth, 'Bearer ' + newKey)
  assert.deepEqual((await request('/settings')).version, saved.version)
  assert.equal(store.settings.chat.baseUrl, a)
  assert.equal(store.settings.chat.apiKey, chatKey)

  const wrong = structuredClone(replace)
  wrong.keyActions.chat.origin = a
  const count = calls.length
  hidden(await request('/settings/test/chat', 'POST', wrong, 400))
  hidden(await request('/settings', 'PUT', wrong, 400))
  assert.equal(calls.length, count)
  await request('/settings', 'PUT', moved)
  assert.equal(store.settings.chat.apiKey, '')
  const atB = await request('/settings')
  const rotate = structuredClone(atB)
  rotate.chat.apiKey = newKey
  const rotated = await request('/settings', 'PUT', settingsUpdate(atB, rotate, []))
  await request('/settings', 'PUT', { ...rotated, chat: { ...rotated.chat, apiKey: '' } })
  assert.equal(store.settings.chat.apiKey, newKey)
  assert.equal(store.settings.proxyUrl, proxy)
  const clear = settingsUpdate(rotated, rotated, ['chat', 'proxy'])
  assert.deepEqual(clear.changes, { proxyUrl: '' })
  assert.deepEqual(clear.keyActions, { chat: { action: 'clear', origin: b } })
  const cleared = await request('/settings', 'PUT', clear)
  assert.equal(cleared.chat.hasApiKey, false)
  assert.equal(cleared.hasProxyUrl, false)
  assert.equal(store.settings.image.apiKey, imageKey)
  await request('/settings', 'PUT', { clearKeys: ['image'] })
  assert.equal(store.settings.image.apiKey, '')
})

test('旧窗口的替换密钥不重新绑定；试跑冲突恢复还会检查另一服务的待存修改', async (t) => {
  const { request, store } = await fixture(t)
  let calls = 0
  const handler = (_req, res) => {
    calls++
    json(res, { data: [] })
  }
  const a = await listen(t, handler)
  const b = await listen(t, handler)
  const start = await request('/settings', 'PUT', {
    chat: { baseUrl: a, apiKey: chatKey },
    proxyUrl: proxy,
  })
  const draft = structuredClone(start)
  draft.chat.apiKey = newKey
  draft.image.quality = 'mine'
  await request('/settings', 'PUT', {
    chat: { baseUrl: b, apiKey: imageKey },
    image: { quality: 'latest' },
  })
  const probeBody = settingsUpdate(start, draft, [], 'chat')
  for (const route of ['/settings/test/chat', '/settings/smoke/chat']) {
    const result = await request(route, 'POST', probeBody, 409)
    assert.deepEqual(new Set(result.fields), new Set(['chat.baseUrl', 'chat.apiKey']))
    const conflict = draftConflict(start, draft, [], result)
    assert.ok(conflict.fields.includes('image.quality'))
    const mine = rebaseSettings(start, draft, [], conflict, true)
    assert.equal(mine.draft.chat.baseUrl, b)
    assert.equal(mine.reenterKey, true)
    assert.equal(mine.draft.chat.apiKey, undefined)
    assert.deepEqual(settingsUpdate(conflict.settings, mine.draft, mine.clears).keyActions, {})
    assert.equal(mine.draft.image.quality, 'mine')
    assert.equal(rebaseSettings(start, draft, [], conflict, false).draft.image.quality, 'latest')
    hidden(result)
  }
  hidden(await request('/settings', 'PUT', settingsUpdate(start, draft, []), 409))
  assert.equal(calls, 0)
  assert.equal(store.settings.chat.apiKey, imageKey)
})

test('跨源切换导致的隐式清除也参与冲突；同源路径变更保留已轮换的密钥', async (t) => {
  const { request, store } = await fixture(t)
  const a = await listen(t, (_req, res) => json(res, { data: [] }))
  const b = await listen(t, (_req, res) => json(res, { data: [] }))
  const start = await request('/settings', 'PUT', { image: { baseUrl: a, apiKey: imageKey } })
  await request('/settings', 'PUT', { image: { apiKey: newKey } })
  const draft = structuredClone(start)
  draft.image.baseUrl = b
  const blocked = await request('/settings', 'PUT', settingsUpdate(start, draft, []), 409)
  assert.deepEqual(blocked.fields, ['image.apiKey'])
  const adopt = rebaseSettings(start, draft, [], blocked, false)
  assert.equal(adopt.draft.image.baseUrl, a)
  draft.image.baseUrl = a + '/v2'
  const pathOnly = await request('/settings', 'PUT', settingsUpdate(start, draft, []))
  assert.equal(store.settings.image.apiKey, newKey)
  const rotate = structuredClone(pathOnly)
  rotate.image.apiKey = imageKey
  await request('/settings', 'PUT', { image: { baseUrl: a + '/v3' } })
  const merged = await request('/settings', 'PUT', settingsUpdate(pathOnly, rotate, []))
  assert.equal(merged.image.baseUrl, a + '/v3')
  assert.equal(store.settings.image.apiKey, imageKey)
})

test('试跑不跟随模型重定向或接受外站请求；上游错误不回显密钥与代理凭证', async (t) => {
  const { request } = await fixture(t)
  let outbound = 0
  let redirected = 0
  let fail = false
  const sink = await listen(t, (_req, res) => {
    redirected++
    json(res, { data: [] })
  })
  const gateway = await listen(t, async (req, res) => {
    outbound++
    assert.equal(req.headers['x-api-key'], chatKey)
    await readBody(req)
    if (fail)
      return json(
        res,
        { error: { message: [chatKey, proxy, 'fixture-proxy-pass', proxyBasic].join(' ') } },
        502,
      )
    res.writeHead(307, { Location: sink + '/v1/models' })
    res.end()
  })
  const start = await request('/settings', 'PUT', {
    chat: { baseUrl: gateway, apiKey: chatKey, protocol: 'anthropic' },
    proxyUrl: proxy,
  })
  const body = settingsUpdate(start, start, [], 'chat')
  for (const route of ['/settings/test/chat', '/settings/smoke/chat'])
    hidden(await request(route, 'POST', body, 502))
  assert.equal(redirected, 0)
  assert.equal(outbound, 2)
  fail = true
  hidden(await request('/settings/test/chat', 'POST', body, 502))
  for (const [route, method] of [
    ['/settings', 'GET'],
    ['/settings', 'PUT'],
    ['/settings/test/chat', 'POST'],
    ['/settings/smoke/chat', 'POST'],
  ])
    hidden(
      await request(route, method, method === 'GET' ? undefined : body, 403, {
        Origin: 'https://foreign.invalid',
      }),
    )
  assert.equal(outbound, 3)
  assert.equal(redirected, 0)
})

test('磁盘提交失败不发布新配置或版本，后续写入仍可使用原版本重试', async (t) => {
  const { request, store } = await fixture(t)
  const initial = await request('/settings')
  const draft = structuredClone(initial)
  draft.chat.model = 'atomic-model'
  const body = settingsUpdate(initial, draft, [])
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const original = store.replaceJson
  store.replaceJson = async () => {
    entered.resolve()
    await release.promise
    throw new Error('模拟磁盘占用')
  }
  const failed = request('/settings', 'PUT', body, 500)
  try {
    await entered.promise
    assert.deepEqual(await request('/settings'), initial, '未落盘前，GET 仍应看到旧快照')
  } finally {
    release.resolve()
    store.replaceJson = original
    await failed
  }
  assert.deepEqual(await request('/settings'), initial)
  const saved = await request('/settings', 'PUT', body)
  assert.equal(saved.chat.model, draft.chat.model)
  assert.equal(saved.version.revision, initial.version.revision + 1)
})

test('设置表单的 PUT 和试跑 POST 在网关跳转时不会重放请求体', async (t) => {
  let received = 0
  let replayed = 0
  const other = await listen(t, (_req, res) => {
    replayed++
    json(res, {})
  })
  const workspace = await listen(t, async (req, res) => {
    await readBody(req)
    received++
    res.writeHead(307, { Location: other + '/unexpected' })
    res.end()
  })
  for (const method of ['PUT', 'POST']) {
    const options = settingsRequest(method, {
      keyActions: { chat: { action: 'replace', value: newKey } },
    })
    assert.equal(options.mode, 'same-origin')
    await assert.rejects(fetch(workspace + '/api/settings', options))
  }
  assert.equal(received, 2)
  assert.equal(replayed, 0)
})

test('升级前无版本的整页快照不能撤销新连接；旧嵌套 partial 仍可独立保存', async (t) => {
  const { request, store } = await fixture(t)
  let calls = 0
  const handler = (_req, res) => {
    calls++
    json(res, { data: [] })
  }
  const oldOrigin = await listen(t, handler)
  const newOrigin = await listen(t, handler)
  const old = await request('/settings', 'PUT', { chat: { baseUrl: oldOrigin, apiKey: chatKey } })
  delete old.version
  delete old.hasProxyUrl
  await request('/settings', 'PUT', { chat: { baseUrl: newOrigin, apiKey: newKey } })
  old.image.model = 'legacy-image'
  for (const [path, method] of [
    ['/settings', 'PUT'],
    ['/settings/test/chat', 'POST'],
    ['/settings/smoke/chat', 'POST'],
  ]) {
    const stale = await request(path, method, old, 409)
    assert.match(stale.error, /刷新/)
    hidden(stale)
  }
  const accepted = await request('/settings', 'PUT', { image: { model: old.image.model } })
  assert.equal(accepted.image.model, old.image.model)
  assert.equal(accepted.chat.baseUrl, newOrigin)
  assert.equal(store.settings.chat.apiKey, newKey)
  assert.equal(calls, 0)
})

test('明文始终隐藏时，密钥与代理仍分别检测同字段冲突，且不会部分写入', async (t) => {
  const { request, store } = await fixture(t)
  const origin = await listen(t, (_req, res) => json(res, { data: [] }))
  const before = await request('/settings', 'PUT', {
    chat: { baseUrl: origin, apiKey: chatKey },
    proxyUrl: proxy,
  })
  const rotatedProxy = proxy.replace(':9/', ':19/')
  const latest = await request('/settings', 'PUT', {
    chat: { apiKey: newKey },
    proxyUrl: rotatedProxy,
  })
  assert.equal(latest.chat.hasApiKey, before.chat.hasApiKey)
  assert.equal(latest.hasProxyUrl, before.hasProxyUrl)
  const draft = structuredClone(before)
  draft.image.quality = 'not-yet-saved'
  const stale = await request(
    '/settings',
    'PUT',
    settingsUpdate(before, draft, ['chat', 'proxy']),
    409,
  )
  assert.deepEqual(new Set(stale.fields), new Set(['chat.apiKey', 'proxyUrl']))
  hidden(stale)
  assert.deepEqual(await request('/settings'), latest)
  assert.equal(store.settings.chat.apiKey, newKey)
  assert.equal(store.settings.proxyUrl, rotatedProxy)
})
