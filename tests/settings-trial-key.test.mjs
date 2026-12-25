import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { defaultPlan } from '../server/specs.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { serviceOrigin, settingsUpdate } from '../shared/settings-edit.mjs'
import { fixture, json, listen, readBody } from './helpers.mjs'

// All credentials below are synthetic markers; only the fixture's temporary store and loopback
// listeners are touched, and no response body is logged.
const chatKey = 'fixture-chat-credential'
const imageKey = 'fixture-image-credential'

// The settings form sends settingsUpdate(base, draft, clears, kind) plus withReference. A checked
// "clear the saved key" clears the typed key and marks the kind in clears.
function trialBody(saved, draft, clears, kind) {
  return { ...settingsUpdate(saved, draft, clears, kind), withReference: false }
}

async function gateways(t) {
  const png = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const calls = []
  const open = (name) =>
    listen(t, async (request, response) => {
      calls.push({
        name,
        path: request.url,
        auth: request.headers.authorization,
        apiKey: request.headers['x-api-key'],
      })
      await readBody(request)
      if (request.url.endsWith('/models'))
        return json(response, { data: [{ id: 'fixture-model' }] })
      if (name === 'chat')
        return json(response, {
          choices: [
            {
              message: {
                content: JSON.stringify({ reply: '测试成功', plan: defaultPlan(8) }),
              },
            },
          ],
        })
      json(response, { data: [{ b64_json: png.toString('base64') }] })
    })
  return { calls, chat: await open('chat'), image: await open('image') }
}

test('勾选清除已保存的密钥后，测试连接与试跑都不再携带已保存的密钥', async (t) => {
  const { request, store } = await fixture(t)
  const { calls, chat, image } = await gateways(t)
  const saved = await request('/settings', 'PUT', {
    chat: { baseUrl: chat + '/v1', apiKey: chatKey },
    image: { baseUrl: image + '/v1', apiKey: imageKey },
  })
  assert.equal(saved.chat.hasApiKey, true)
  assert.equal(saved.image.hasApiKey, true)
  const draft = structuredClone(saved)
  draft.chat.apiKey = ''
  draft.image.apiKey = ''
  for (const kind of ['chat', 'image']) {
    const body = trialBody(saved, draft, [kind], kind)
    assert.deepEqual(body.keyActions, {
      [kind]: { action: 'clear', origin: serviceOrigin(draft[kind].baseUrl) },
    })
    assert.ok(!('profileAction' in body), '试跑请求体不应携带配置操作')
    const before = calls.length
    await request('/settings/test/' + kind, 'POST', body)
    await request('/settings/smoke/' + kind, 'POST', body)
    assert.equal(calls.length, before + 2, '两条试跑路由都应真正发起调用')
    for (const call of calls.slice(before)) {
      assert.equal(call.auth, undefined, '清除后的试跑不应发送 Authorization')
      assert.equal(call.apiKey, undefined, '清除后的试跑不应发送 x-api-key')
    }
  }
  // A trial previews, it never writes: the saved keys survive for the next time the form opens.
  assert.equal(store.settings.chat.apiKey, chatKey)
  assert.equal(store.settings.image.apiKey, imageKey)
  assert.deepEqual((await request('/settings')).version, saved.version)
})

test('未勾选清除时，测试连接与试跑仍使用已保存的密钥', async (t) => {
  const { request } = await fixture(t)
  const { calls, chat, image } = await gateways(t)
  const saved = await request('/settings', 'PUT', {
    chat: { baseUrl: chat + '/v1', apiKey: chatKey },
    image: { baseUrl: image + '/v1', apiKey: imageKey },
  })
  for (const kind of ['chat', 'image']) {
    const body = trialBody(saved, saved, [], kind)
    assert.deepEqual(body.keyActions, {})
    await request('/settings/test/' + kind, 'POST', body)
    assert.equal(calls.at(-1).auth, 'Bearer ' + (kind === 'chat' ? chatKey : imageKey))
    await request('/settings/smoke/' + kind, 'POST', body)
    assert.equal(calls.at(-1).auth, 'Bearer ' + (kind === 'chat' ? chatKey : imageKey))
  }
})

test('非回环地址下，清除后的试跑直接提示缺少密钥，且不发起任何调用', async (t) => {
  const { request, store } = await fixture(t)
  const saved = await request('/settings', 'PUT', {
    chat: { baseUrl: 'https://chat-fixture.invalid/v1', apiKey: chatKey },
    image: { baseUrl: 'https://image-fixture.invalid/v1', apiKey: imageKey },
  })
  const draft = structuredClone(saved)
  draft.chat.apiKey = ''
  draft.image.apiKey = ''
  for (const kind of ['chat', 'image']) {
    for (const mode of ['test', 'smoke']) {
      const body = trialBody(saved, draft, [kind], kind)
      const result = await request('/settings/' + mode + '/' + kind, 'POST', body, 400)
      assert.match(result.error, /API Key/)
      assert.ok(!JSON.stringify(result).includes(chatKey))
      assert.ok(!JSON.stringify(result).includes(imageKey))
    }
  }
  assert.equal(store.settings.chat.apiKey, chatKey)
  assert.equal(store.settings.image.apiKey, imageKey)
})

test('试跑请求体只携带本次服务：其他服务的字段、密钥操作与配置操作都会被拒绝', async (t) => {
  const { request, store } = await fixture(t)
  const { chat, image } = await gateways(t)
  const saved = await request('/settings', 'PUT', {
    chat: { baseUrl: chat + '/v1', apiKey: chatKey },
    image: { baseUrl: image + '/v1', apiKey: imageKey },
  })
  const draft = structuredClone(saved)
  draft.chat.apiKey = ''
  draft.image.apiKey = ''
  draft.chat.model = 'chat-fixture-model'
  draft.image.model = 'image-fixture-model'
  const body = trialBody(saved, draft, ['chat', 'image'], 'chat')
  assert.deepEqual(body.changes, { 'chat.model': 'chat-fixture-model' })
  assert.deepEqual(body.keyActions, {
    chat: { action: 'clear', origin: serviceOrigin(draft.chat.baseUrl) },
  })
  assert.ok(!('profileAction' in body))
  // The trimmed body the form sends is accepted, and previews without the saved key.
  const probe = await request('/settings/test/chat', 'POST', body)
  assert.deepEqual(probe.models, ['fixture-model'])
  // Anything the server refuses in a single-provider trial must stay out of the request body.
  await request(
    '/settings/test/chat',
    'POST',
    { ...body, profileAction: { type: 'create', name: 'x' } },
    400,
  )
  await request(
    '/settings/test/chat',
    'POST',
    { ...body, changes: { ...body.changes, 'image.model': 'other' } },
    400,
  )
  await request(
    '/settings/test/chat',
    'POST',
    {
      ...body,
      keyActions: {
        ...body.keyActions,
        image: { action: 'clear', origin: serviceOrigin(draft.image.baseUrl) },
      },
    },
    400,
  )
  const unversioned = await request(
    '/settings/test/chat',
    'POST',
    { changes: {}, keyActions: {} },
    400,
  )
  assert.match(unversioned.error, /版本/)
  assert.equal(store.settings.chat.apiKey, chatKey)
  assert.equal(store.settings.image.apiKey, imageKey)
})
