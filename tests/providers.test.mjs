import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { initialSettings } from '../server/schemas.mjs'
import { defaultPlan } from '../server/specs.mjs'
import {
  planWithProvider,
  probeProvider,
  generateImage,
  generateNativeGif,
  endpoint,
  extractImageSource,
} from '../server/providers.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'
import { listen, json, readBody } from './helpers.mjs'

test('GPT Chat Completions：JSON 规划、图片参考和实际 Token 用量', async (t) => {
  let received
  const plan = defaultPlan(8)
  const base = await listen(t, async (request, response) => {
    received = {
      path: request.url,
      authorization: request.headers.authorization,
      body: JSON.parse(await readBody(request)),
    }
    json(response, {
      choices: [{ message: { content: JSON.stringify({ reply: '方案已准备好', plan }) } }],
      usage: {
        prompt_tokens: 900,
        completion_tokens: 500,
        prompt_tokens_details: { cached_tokens: 400 },
      },
    })
  })
  const settings = initialSettings({})
  settings.chat.baseUrl = `${base}/v1`
  settings.chat.apiKey = 'test-chat-key'
  const records = []
  const image = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const result = await planWithProvider({
    settings,
    project: { plan, messages: [] },
    message: '画八张柴犬',
    references: [{ bytes: image }],
    onUsage: (record) => records.push(record),
  })
  assert.equal(received.path, '/v1/chat/completions')
  assert.equal(received.authorization, 'Bearer test-chat-key')
  assert.equal(received.body.response_format.type, 'json_object')
  assert.equal(received.body.messages.at(-1).content[1].type, 'image_url')
  assert.equal(result.plan.stickers.length, 8)
  assert.equal(records[0].inputTokens, 900)
  assert.equal(records[0].cachedTokens, 400)
})

test('GPT Responses：正确转换视觉输入并读取 output_text', async (t) => {
  let body
  const base = await listen(t, async (request, response) => {
    assert.equal(request.url, '/v1/responses')
    body = JSON.parse(await readBody(request))
    json(response, {
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: JSON.stringify({ reply: '请先描述角色', plan: null }) },
          ],
        },
      ],
      usage: { input_tokens: 25, output_tokens: 10 },
    })
  })
  const settings = initialSettings({})
  settings.chat = {
    ...settings.chat,
    baseUrl: `${base}/v1`,
    apiKey: 'test-responses-key',
    protocol: 'responses',
  }
  const image = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const result = await planWithProvider({
    settings,
    project: { plan: defaultPlan(8), messages: [] },
    message: '帮我规划',
    references: [{ bytes: image }],
  })
  assert.equal(body.input.at(-1).content[0].type, 'input_text')
  assert.equal(body.input.at(-1).content[1].type, 'input_image')
  assert.equal(body.text.format.type, 'json_object')
  assert.equal(result.reply, '请先描述角色')
  assert.equal(result.plan, null)
})

test('Anthropic Messages：独立认证、系统提示、图片参考和结果解析', async (t) => {
  const seen = []
  const plan = defaultPlan(8)
  const base = await listen(t, async (request, response) => {
    seen.push({ headers: request.headers, path: request.url, body: await readBody(request) })
    if (request.method === 'GET') return json(response, { data: [{ id: 'test-claude' }] })
    json(response, {
      content: [
        { type: 'thinking', thinking: '不可作为方案' },
        { type: 'text', text: JSON.stringify({ reply: '方案已准备好', plan }) },
      ],
      usage: { input_tokens: 52, output_tokens: 31, cache_read_input_tokens: 17 },
    })
  })
  const settings = initialSettings({
    CHAT_PROTOCOL: 'anthropic',
    CHAT_BASE_URL: `${base}/v1/messages`,
    CHAT_MODEL: 'test-claude',
    CHAT_API_KEY: 'test-claude-key',
  })
  const image = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const usage = []
  const result = await planWithProvider({
    settings,
    project: { plan, messages: [] },
    message: '画八张柴犬',
    references: [{ bytes: image }],
    onUsage: (record) => usage.push(record),
  })
  assert.equal(result.plan.count, 8)
  assert.equal(seen[0].path, '/v1/messages')
  assert.equal(seen[0].headers['x-api-key'], 'test-claude-key')
  assert.equal(seen[0].headers['anthropic-version'], settings.chat.anthropicVersion)
  const body = JSON.parse(seen[0].body)
  assert.match(body.system, /当前方案/)
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].content[1].source.data, image.toString('base64'))
  assert.equal(body.response_format, undefined)
  assert.equal(usage[0].cachedTokens, 17)
  assert.equal((await probeProvider(settings, 'chat')).selectedModelFound, true)
  assert.equal(seen[1].path, '/v1/models')
})

test('Images Edits：参考图作为 multipart 发送；不支持编辑时调用 Generations', async (t) => {
  const image = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const seen = []
  const base = await listen(t, async (request, response) => {
    seen.push({
      path: request.url,
      contentType: request.headers['content-type'],
      body: await readBody(request),
    })
    json(response, { data: [{ b64_json: image.toString('base64') }] })
  })
  const settings = initialSettings({})
  settings.image = { ...settings.image, baseUrl: `${base}/v1`, apiKey: 'test-image-key' }
  const result = await generateImage({
    settings,
    prompt: '画一只柴犬',
    references: [{ bytes: image }],
    label: '测试',
  })
  assert.deepEqual(result, image)
  assert.equal(seen[0].path, '/v1/images/edits')
  assert.match(seen[0].contentType, /multipart\/form-data; boundary=/)
  assert.match(seen[0].body, /name="image"; filename="reference-1.png"/)
  settings.image.supportsEdits = false
  await generateImage({ settings, prompt: '画一只柴犬', references: [{ bytes: image }] })
  assert.equal(seen[1].path, '/v1/images/generations')
  assert.match(seen[1].contentType, /application\/json/)
})

test('下载 URL 图片不携带 API 密钥；支持多模态 Chat 返回图片', async (t) => {
  const image = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  let downloadAuthorization, received
  const imageBase = await listen(t, (request, response) => {
    downloadAuthorization = request.headers.authorization
    response.writeHead(200, { 'Content-Type': 'image/png' })
    response.end(image)
  })
  const providerBase = await listen(t, async (request, response) => {
    received = JSON.parse(await readBody(request))
    if (request.url.includes('images/generations'))
      json(response, { data: [{ url: `${imageBase}/picture.png` }] })
    else
      json(response, {
        choices: [
          {
            message: {
              images: [
                {
                  type: 'image_url',
                  image_url: { url: `data:image/png;base64,${image.toString('base64')}` },
                },
              ],
            },
          },
        ],
      })
  })
  const settings = initialSettings({})
  settings.image = {
    ...settings.image,
    baseUrl: `${providerBase}/v1`,
    apiKey: 'private-image-key',
    supportsEdits: false,
  }
  assert.deepEqual(await generateImage({ settings, prompt: '柴犬' }), image)
  assert.equal(downloadAuthorization, undefined)
  settings.image.protocol = 'chat-completions'
  assert.deepEqual(
    await generateImage({ settings, prompt: '柴犬', references: [{ bytes: image }] }),
    image,
  )
  assert.equal(received.messages[0].content[1].type, 'image_url')
})

test('协议边界：普通文字不能当图片，地址末尾不会重复拼接接口', () => {
  assert.equal(
    endpoint('https://example.com/v1/chat/completions', 'models'),
    'https://example.com/v1/models',
  )
  assert.equal(
    endpoint('https://example.com/v1/images/generations', 'images/edits'),
    'https://example.com/v1/images/edits',
  )
  assert.throws(
    () => extractImageSource({ choices: [{ message: { content: '我会帮你生成图片。' } }] }),
    /未返回图片/,
  )
  assert.deepEqual(
    extractImageSource({
      choices: [{ message: { content: '![柴犬](https://example.com/dog.png)' } }],
    }),
    { url: 'https://example.com/dog.png' },
  )
})

test('自定义 GIF 只向生图服务同源地址发送生图密钥', async (t) => {
  const received = []
  const handler = (request, response) => {
    received.push(request.headers.authorization)
    request.resume()
    json(response, { data: [{ b64_json: Buffer.from('GIF89a').toString('base64') }] })
  }
  const same = await listen(t, handler)
  const other = await listen(t, handler)
  const settings = initialSettings({})
  settings.image = { ...settings.image, baseUrl: same + '/v1', apiKey: 'test-gif-origin' }
  const run = (url) => {
    settings.gif.endpoint = url
    return generateNativeGif({
      settings,
      reference: { bytes: Buffer.from('png') },
      frames: 4,
      delay: 100,
      prompt: '回环测试',
    })
  }
  await run(same + '/gif')
  await run(other + '/gif')
  await assert.rejects(run('https://different.invalid/gif'), { status: 400 })
  assert.deepEqual(received, ['Bearer test-gif-origin', undefined])
})
