import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { initialSettings } from '../server/schemas.mjs'
import { defaultPlan } from '../server/specs.mjs'
import {
  chatContent,
  planWithProvider,
  probeProvider,
  generateImage,
  generateNativeGif,
  endpoint,
  extractImageSource,
  safeProviderError,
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

test('各协议尊重自定义输出上限；服务商明确截断时记录用量并拒绝片段，不重复请求', async (t) => {
  const seen = []
  const records = []
  const baseUrl = await listen(t, async (request, response) => {
    seen.push(JSON.parse(await readBody(request)))
    const result = request.url.endsWith('/messages')
      ? { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{}' }] }
      : request.url.endsWith('/responses')
        ? {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output_text: '{}',
          }
        : { choices: [{ finish_reason: 'length', message: { content: '{}' } }] }
    json(response, { ...result, usage: { output_tokens: 1234 } })
  })
  for (const [protocol, field] of [
    ['chat-completions', 'max_completion_tokens'],
    ['chat-completions', 'max_tokens'],
    ['responses', 'max_output_tokens'],
    ['anthropic', 'max_tokens'],
  ]) {
    const settings = initialSettings({})
    Object.assign(settings.chat, {
      baseUrl,
      protocol,
      extraBody: JSON.stringify({ [field]: 1234 }),
    })
    if (protocol === 'chat-completions') settings.chat.maxTokensField = field
    await assert.rejects(
      chatContent({
        settings,
        messages: [{ role: 'user', content: '质检' }],
        label: '视觉质检',
        onUsage: (r) => records.push(r),
      }),
      new RegExp('长度上限.*' + field + '.*1234'),
    )
    assert.equal(seen.at(-1)[field], 1234)
  }
  assert.equal(seen.length, 4)
  assert.deepEqual(
    records.map((r) => r.outputTokens),
    [1234, 1234, 1234, 1234],
  )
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

test('网络错误码映射为中文提示，密钥与地址凭据保持脱敏', () => {
  const settings = initialSettings({})
  settings.chat.apiKey = 'chat-secret'
  settings.image.apiKey = 'image-secret'
  settings.vision.apiKey = 'vision-secret'
  const withCode = (code) => Object.assign(new Error(`connect ${code}`), { code })
  const fetchFailed = (cause) => Object.assign(new TypeError('fetch failed'), { cause })
  const certificate = '模型服务的证书校验失败，请确认地址应使用 http，或为该服务配置受信任证书。'
  const hints = {
    ECONNREFUSED: '无法连接到模型服务（连接被拒绝），请检查基础地址、端口以及服务是否已启动。',
    ENOTFOUND: '无法解析模型服务地址，请检查基础地址是否正确。',
    EAI_AGAIN: '无法解析模型服务地址，请检查基础地址是否正确。',
    ECONNRESET: '与模型服务的连接中断，请重试。',
    EPIPE: '与模型服务的连接中断，请重试。',
    UND_ERR_SOCKET: '与模型服务的连接中断，请重试。',
    ETIMEDOUT: '连接模型服务超时，请检查网络或代理设置。',
    UND_ERR_CONNECT_TIMEOUT: '连接模型服务超时，请检查网络或代理设置。',
    CERT_HAS_EXPIRED: certificate,
    DEPTH_ZERO_SELF_SIGNED_CERT: certificate,
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: certificate,
    ERR_TLS_CERT_ALTNAME_INVALID: certificate,
  }
  for (const [code, hint] of Object.entries(hints)) {
    // undici 把真实原因放在 cause、嵌套 cause 或聚合错误的 errors 里。
    assert.equal(safeProviderError(fetchFailed(withCode(code)), settings), hint, code)
    assert.equal(safeProviderError(fetchFailed({ cause: withCode(code) }), settings), hint, code)
    assert.equal(
      safeProviderError(
        fetchFailed(Object.assign(new AggregateError([withCode(code)], ''), { code: 'AGGREGATE' })),
        settings,
      ),
      hint,
      code,
    )
    assert.equal(safeProviderError(withCode(code), settings), hint, code)
  }
  const unreachable = '无法连接到模型服务，请检查基础地址、网络或代理设置。'
  assert.equal(safeProviderError(new TypeError('fetch failed'), settings), unreachable)
  assert.equal(safeProviderError(new TypeError('Fetch Failed'), settings), unreachable)
  assert.equal(
    safeProviderError(fetchFailed(withCode('ERR_SSL_WRONG_VERSION_NUMBER')), settings),
    unreachable,
  )
  // 未识别的错误、超时与取消保持原有文案。
  assert.equal(
    safeProviderError(new Error('接口返回 500：上游错误'), settings),
    '接口返回 500：上游错误',
  )
  assert.equal(safeProviderError(new Error(), settings), '模型调用失败')
  assert.equal(
    safeProviderError(Object.assign(new Error('已超时'), { name: 'TimeoutError' }), settings),
    '模型响应超时，可在模型连接中增加超时时间。',
  )
  assert.equal(
    safeProviderError(
      Object.assign(new Error('已取消'), { name: 'AbortError', cause: withCode('ECONNREFUSED') }),
      settings,
    ),
    '任务已取消',
  )
  const leaked = safeProviderError(
    new Error(
      'chat-secret image-secret vision-secret Bearer abc.def 请求 https://user:pw@host/v1 失败',
    ),
    settings,
  )
  for (const secret of ['chat-secret', 'image-secret', 'vision-secret', 'abc.def', 'user:pw'])
    assert.ok(!leaked.includes(secret), secret)
  assert.match(leaked, /Bearer \[已隐藏密钥\]/)
  assert.match(leaked, /https:\/\/\[已隐藏凭据\]@host\/v1/)
  assert.equal(safeProviderError(new Error('x'.repeat(900)), settings).length, 600)
})

test('连接被重置时给出中文原因，并保留队列判断限流与重试的传输元数据', async (t) => {
  const base = await listen(t, (request) => request.socket.destroy())
  const settings = initialSettings({})
  settings.chat = { ...settings.chat, baseUrl: `${base}/v1`, apiKey: 'test-chat-key' }
  await assert.rejects(probeProvider(settings, 'chat'), (error) => {
    assert.equal(error.message, '与模型服务的连接中断，请重试。')
    const code = error.cause?.cause?.code ?? error.cause?.code
    assert.ok(['UND_ERR_SOCKET', 'ECONNRESET'].includes(code), code)
    assert.equal(error.providerStatus, 0)
    assert.equal(error.providerCode, undefined)
    assert.equal(error.providerType, undefined)
    assert.equal(error.retryAfterMs, 0)
    return true
  })
})
