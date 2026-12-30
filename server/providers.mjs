import { fetch as httpFetch, ProxyAgent, FormData } from 'undici'
import { isLoopbackUrl, sameServiceOrigin } from '../shared/loopback.mjs'
import { assertPublicImageUrl, providerAllowsPrivateTargets } from './outbound.mjs'
import { PLANNER_INSTRUCTIONS, parsePlannerOutput } from './planner.mjs'
import { animationSchema } from './schemas.mjs'

const agents = new Map()
const MAX_IMAGE_BYTES = 25 * 1024 * 1024

export function endpoint(baseUrl, suffix) {
  const url = new URL(baseUrl)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('模型地址只支持 http 或 https')
  url.search = ''
  url.hash = ''
  const prefix = url.pathname
    .replace(
      /\/(?:chat\/completions|responses|messages|images\/(?:generations|edits)|models)\/?$/,
      '',
    )
    .replace(/\/$/, '')
  url.pathname = `${prefix || (url.hostname === 'api.anthropic.com' ? '/v1' : '')}/${suffix}`
  return url.toString()
}

function networkOptions(url, settings, signal) {
  const options = {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(settings.timeoutSeconds * 1000)])
      : AbortSignal.timeout(settings.timeoutSeconds * 1000),
  }
  if (settings.proxyUrl && !isLoopbackUrl(url)) {
    if (!agents.has(settings.proxyUrl))
      agents.set(settings.proxyUrl, new ProxyAgent(settings.proxyUrl))
    options.dispatcher = agents.get(settings.proxyUrl)
  }
  return options
}

const networkHints = [
  [['ECONNREFUSED'], '无法连接到模型服务（连接被拒绝），请检查基础地址、端口以及服务是否已启动。'],
  [['ENOTFOUND', 'EAI_AGAIN'], '无法解析模型服务地址，请检查基础地址是否正确。'],
  [['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'], '与模型服务的连接中断，请重试。'],
  [['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'], '连接模型服务超时，请检查网络或代理设置。'],
]
const certificateHint = '模型服务的证书校验失败，请确认地址应使用 http，或为该服务配置受信任证书。'
const unreachableHint = '无法连接到模型服务，请检查基础地址、网络或代理设置。'
const certificateCodes = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

function isCertificateCode(code) {
  return certificateCodes.has(code) || /^CERT_/.test(code) || /^ERR_TLS_CERT/.test(code)
}

// undici 把连接失败包成 TypeError: fetch failed，真实原因藏在 cause、嵌套 cause 或其 errors 中。
function errorCodes(error) {
  const codes = []
  const visit = (candidate, depth) => {
    if (!candidate || typeof candidate !== 'object' || depth > 3) return
    if (typeof candidate.code === 'string') codes.push(candidate.code)
    if (Array.isArray(candidate.errors))
      for (const item of candidate.errors) if (typeof item?.code === 'string') codes.push(item.code)
    visit(candidate.cause, depth + 1)
  }
  visit(error, 0)
  return codes
}

function networkHint(error) {
  const codes = errorCodes(error)
  for (const [group, hint] of networkHints)
    if (codes.some((code) => group.includes(code))) return hint
  if (codes.some(isCertificateCode)) return certificateHint
  if (error?.name === 'TypeError' && /fetch failed/i.test(error?.message || ''))
    return unreachableHint
  return ''
}

export function safeProviderError(error, settings) {
  let message =
    error?.name === 'TimeoutError'
      ? '模型响应超时，可在模型连接中增加超时时间。'
      : networkHint(error) || error?.message || '模型调用失败'
  if (error?.name === 'AbortError') message = '任务已取消'
  for (const kind of ['chat', 'image', 'vision']) {
    const key = settings?.[kind]?.apiKey
    if (key) message = message.split(key).join('[已隐藏密钥]')
  }
  return (
    message
      .replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [已隐藏密钥]')
      // 任何残留地址都不能把用户名和密码带进用户可见的文案。
      .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]*@/gi, '$1[已隐藏凭据]@')
      .slice(0, 600)
  )
}

function usageRecord(body, kind, model, label, status) {
  const usage = body?.usage || {}
  return {
    kind,
    model,
    label,
    status,
    createdAt: new Date().toISOString(),
    inputTokens: usage.prompt_tokens ?? usage.input_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
    cachedTokens:
      usage.prompt_tokens_details?.cached_tokens ??
      usage.input_tokens_details?.cached_tokens ??
      usage.cache_read_input_tokens ??
      0,
    images: kind === 'image' || kind === 'gif' ? 1 : 0,
  }
}

function retryAfterMs(value) {
  if (!value) return 0
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const ms = Math.ceil(Number(value) * 1000)
    return Number.isSafeInteger(ms) ? ms : 0
  }
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0
}

async function requestJson(
  url,
  { settings, provider, body, signal, kind, label, onUsage, form = false, method = 'POST' },
) {
  signal?.throwIfAborted()
  if (!provider.apiKey && !isLoopbackUrl(url))
    throw Object.assign(
      new Error(
        `请在「模型连接」中填写${kind === 'chat' || provider.structuredOutput !== undefined ? ' LLM ' : '生图 '}API Key。`,
      ),
      { status: 400 },
    )
  let response, result
  const auth =
    provider.protocol === 'anthropic'
      ? {
          'anthropic-version': provider.anthropicVersion,
          ...(provider.apiKey ? { 'x-api-key': provider.apiKey } : {}),
        }
      : provider.apiKey
        ? { Authorization: `Bearer ${provider.apiKey}` }
        : {}
  const network = networkOptions(url, settings, signal)
  try {
    response = await httpFetch(url, {
      ...network,
      // Never replay model payloads or custom authentication headers at a redirected URL.
      redirect: 'error',
      method,
      headers: {
        ...auth,
        ...(form || method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(method === 'GET' ? {} : { body: form ? body : JSON.stringify(body) }),
    })
    const contentType = response.headers.get('content-type') || ''
    if (!contentType.includes('json')) {
      await response.body?.cancel()
      throw new Error(
        `接口返回了 ${response.status} ${contentType || '未知格式'}，请检查基础地址和接口协议。`,
      )
    }
    // JSON 响应也设上限，避免异常接口返回无限内容。
    const text = await boundedBody(response, 40 * 1024 * 1024)
    result = JSON.parse(text.toString('utf8'))
    if (!response.ok)
      throw new Error(
        `接口返回 ${response.status}：${result.error?.message || result.message || '请求失败'}`,
      )
    return result
  } catch (error) {
    signal?.throwIfAborted()
    const cause = network.signal.aborted ? network.signal.reason : error
    const message =
      response && !response.ok && !result
        ? `接口返回 ${response.status}，请求失败。`
        : safeProviderError(cause, settings)
    const failure = new Error(message, { cause })
    // Keep transport metadata separate from user-visible text and application HTTP status.
    failure.providerStatus = response?.status || 0
    failure.providerCode = result?.error?.code ?? result?.code
    failure.providerType = result?.error?.type ?? result?.type
    failure.retryAfterMs = retryAfterMs(response?.headers.get('retry-after'))
    throw failure
  } finally {
    if (onUsage)
      await onUsage(usageRecord(result, kind, provider.model, label, response?.status || 0))
  }
}

async function boundedBody(response, maximum) {
  if (Number(response.headers.get('content-length')) > maximum) {
    await response.body?.cancel()
    throw new Error('接口返回内容超过大小限制')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('接口没有返回内容')
  const chunks = []
  let length = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      length += next.value.length
      if (length > maximum) {
        await reader.cancel()
        throw new Error('接口返回内容超过大小限制')
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, length)
}

function asDataUrl(reference) {
  return `data:image/png;base64,${reference.bytes.toString('base64')}`
}

export async function planWithProvider({
  settings,
  project,
  message,
  references = [],
  signal,
  onUsage,
}) {
  const messages = [
    {
      role: 'system',
      content: `${PLANNER_INSTRUCTIONS}\n当前方案：${JSON.stringify(project.plan)}`,
    },
    ...project.messages.slice(-16).map((item) => ({ role: item.role, content: item.content })),
    {
      role: 'user',
      content: references.length
        ? [
            { type: 'text', text: message },
            ...references.map((reference) => ({
              type: 'image_url',
              image_url: { url: asDataUrl(reference) },
            })),
          ]
        : message,
    },
  ]
  return parsePlannerOutput(
    await chatContent({ settings, messages, signal, label: '创作规划', onUsage }),
  )
}

async function requestAnimationBatch({ settings, plan, batch, action, signal, onUsage }) {
  const content = await chatContent({
    settings,
    signal,
    label: '表情动作设计',
    onUsage,
    messages: [
      {
        role: 'system',
        content:
          '给每张聊天表情单独设计一个能体现文案的循环动作，优先遵循用户明确指定的动作。四个节点依次是起手 start、动作 action、最清楚的一拍 peak、衔接首格 loop。每个节点用一两句中文写清哪只爪、哪个五官或哪个道具如何变化。镜头固定，留有动作空间，保持同一角色、服饰和道具。每张先选一个稳定锚点（如脚底、桌沿或静置道具），写清哪个部位保持原位。把末格接回首格再核对一次：道具数量、握持位置和画面中累积的变化都要能自然衔接。吃完、送出、堆积等不可逆动作优先表现即将完成的一刻和可反复的反应，或利用明确的遮挡、换物过渡；不要让物体凭空补回、成品突然清空或把动作机械倒放。避免让整张图平移、缩放或摇摆。小动作也应在缩略图中看得出位移和形变，不依赖动线。除非明确要求眨单眼，双眼同步开合。每张表情用自己的动作，只输出 JSON 对象，键为原表情 ID，值为含 start、action、peak、loop 四个字符串及节奏建议 pace 的对象。pace 按动作选 brisk（奔跑、打颤）、normal（普通手势）、gentle（安慰、递物）、slow（睡觉、呼吸），只用这四个英文标识之一。',
      },
      {
        role: 'user',
        content: JSON.stringify({
          character: plan.character,
          style: plan.style,
          stickers: batch,
          requestedAction: action,
        }),
      },
    ],
  })
  try {
    return JSON.parse(
      String(content || '')
        .trim()
        .replace(/^```(?:json)?\s*|\s*```$/gi, ''),
    )
  } catch {
    throw Object.assign(new Error('LLM 没有返回可编辑的动作分镜，请重试。'), { status: 502 })
  }
}

export async function designStickerAnimations({ stickers, onDrafts, ...context }) {
  const designs = {}
  let failure
  for (let offset = 0; offset < stickers.length; offset += 8) {
    context.signal?.throwIfAborted()
    const batch = stickers.slice(offset, offset + 8)
    let result
    try {
      result = await requestAnimationBatch({ ...context, batch })
    } catch (error) {
      if (!onDrafts || context.signal?.aborted) throw error
      failure = error
      break
    }
    const ready = {}
    for (const { id, label } of batch) {
      const animation = animationSchema.safeParse(result?.[id])
      if (!animation.success) {
        failure = Object.assign(new Error(`LLM 没有为「${label}」返回完整的四段动作。`), {
          status: 502,
        })
        if (!onDrafts) throw failure
      } else ready[id] = animation.data
    }
    if (Object.keys(ready).length) {
      await onDrafts?.(ready)
      Object.assign(designs, ready)
    }
  }
  if (failure && !Object.keys(designs).length) throw failure
  return designs
}

export async function chatContent({
  settings,
  messages,
  signal,
  label,
  onUsage,
  outputLimit = 6000,
}) {
  const provider = settings.chat
  if (!provider.baseUrl || !provider.model)
    throw Object.assign(new Error('请在「模型连接」填写 LLM 的基础地址和模型名称。'), {
      status: 400,
    })
  const extra = JSON.parse(provider.extraBody || '{}')
  const field =
    provider.protocol === 'anthropic'
      ? 'max_tokens'
      : provider.protocol === 'responses'
        ? 'max_output_tokens'
        : provider.maxTokensField
  const limit = extra[field] ?? outputLimit
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw Object.assign(new Error('模型附加参数中的 ' + field + ' 须为正整数。'), { status: 400 })
  function checkCompletion(result) {
    if (
      result.stop_reason === 'max_tokens' ||
      result.choices?.[0]?.finish_reason === 'length' ||
      result.incomplete_details?.reason === 'max_output_tokens'
    )
      throw Object.assign(
        new Error(
          label +
            '的模型输出已达长度上限，结果不完整。请在模型附加参数中提高 ' +
            field +
            '（当前 ' +
            limit +
            '），或改用支持更长输出的模型。',
        ),
        { status: 502 },
      )
  }
  if (provider.protocol === 'anthropic') {
    const result = await requestJson(endpoint(provider.baseUrl, 'messages'), {
      settings,
      provider,
      signal,
      kind: 'chat',
      label,
      onUsage,
      body: {
        ...extra,
        model: provider.model,
        max_tokens: limit,
        stream: false,
        system: messages
          .filter(({ role }) => role === 'system')
          .map(({ content }) => content)
          .join('\n'),
        messages: messages
          .filter(({ role }) => role !== 'system')
          .map(({ role, content }) => ({
            role,
            content:
              typeof content === 'string'
                ? content
                : content.map((part) =>
                    part.type === 'text'
                      ? part
                      : {
                          type: 'image',
                          source: {
                            type: 'base64',
                            media_type: 'image/png',
                            data: part.image_url.url.split(',')[1],
                          },
                        },
                  ),
          })),
      },
    })
    checkCompletion(result)
    return (result.content || [])
      .filter(({ type }) => type === 'text')
      .map(({ text }) => text)
      .join('\n')
  }
  let body
  if (provider.protocol === 'responses') {
    body = {
      ...extra,
      model: provider.model,
      stream: false,
      max_output_tokens: limit,
      input: messages.map((item) => ({
        role: item.role,
        content:
          typeof item.content === 'string'
            ? item.content
            : item.content.map((part) =>
                part.type === 'text'
                  ? { type: 'input_text', text: part.text }
                  : { type: 'input_image', image_url: part.image_url.url },
              ),
      })),
      ...(provider.structuredOutput ? { text: { format: { type: 'json_object' } } } : {}),
    }
  } else {
    body = {
      ...extra,
      model: provider.model,
      messages,
      stream: false,
      [field]: limit,
      ...(provider.structuredOutput ? { response_format: { type: 'json_object' } } : {}),
    }
  }
  const result = await requestJson(
    endpoint(
      provider.baseUrl,
      provider.protocol === 'responses' ? 'responses' : 'chat/completions',
    ),
    { settings, provider, body, signal, kind: 'chat', label, onUsage },
  )
  checkCompletion(result)
  const content =
    provider.protocol === 'responses'
      ? result.output_text ||
        (result.output || [])
          .flatMap((item) => item.content || [])
          .filter((part) => part.type === 'output_text')
          .map((part) => part.text)
          .join('\n')
      : result.choices?.[0]?.message?.content
  return Array.isArray(content) ? content.map((part) => part.text || '').join('\n') : content
}

export function extractImageSource(result) {
  const queue = [
    result?.data,
    result?.images,
    result?.image,
    result?.output,
    result?.result,
    result?.choices?.[0]?.message?.images,
    result?.choices?.[0]?.message?.content,
  ]
  while (queue.length) {
    const item = queue.shift()
    if (Array.isArray(item)) {
      queue.push(...item)
      continue
    }
    if (typeof item === 'string') {
      if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(item)) return { dataUrl: item }
      if (/^https?:\/\/\S+$/i.test(item)) return { url: item }
      const match = item.match(/!\[[^\]]*\]\((https?:\/\/[^\s)]+|data:image\/[^)]+)\)/)
      if (match) queue.push(match[1])
      continue
    }
    if (item && typeof item === 'object') {
      if (item.b64_json || item.base64) return { base64: item.b64_json || item.base64 }
      queue.push(item.image_url, item.url, item.image, item.data, item.content, item.text)
    }
  }
  throw new Error(
    '接口未返回图片。支持 data[].b64_json、data[].url、多模态 images 或 Markdown 图片，请检查生图协议。',
  )
}

// A provider response decides where the server connects next, so every hop is
// checked: public addresses, or private ones only when the operator's own
// provider lives on this machine or network.
async function downloadImage(url, settings, signal) {
  const origins = [settings.image.baseUrl, settings.gif.endpoint]
    .map((value) => URL.parse(value)?.origin)
    .filter(Boolean)
  const allowPrivate = await providerAllowsPrivateTargets(settings)
  let target = url
  for (let hop = 0; hop < 4; hop++) {
    const parsed = new URL(target)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('生成图片的地址无效')
    if (!origins.includes(parsed.origin) && !allowPrivate) await assertPublicImageUrl(target)
    // 下载签名图片时不携带模型的 Authorization，避免把密钥交给图片存储服务。
    const response = await httpFetch(target, {
      ...networkOptions(target, settings, signal),
      redirect: 'manual',
    })
    const location =
      response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    if (!location) {
      if (!response.ok) throw new Error(`图片下载失败：HTTP ${response.status}`)
      return boundedBody(response, MAX_IMAGE_BYTES)
    }
    if (response.body) await response.body.cancel().catch(() => {})
    target = new URL(location, target).toString()
  }
  throw new Error('图片下载重定向次数过多。')
}

async function imageBytes(source, settings, signal) {
  const bytes =
    source.dataUrl || source.base64
      ? Buffer.from(
          source.base64 || source.dataUrl.slice(source.dataUrl.indexOf(',') + 1),
          'base64',
        )
      : await downloadImage(source.url, settings, signal)
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error('生成图片为空或超过 25 MB')
  return bytes
}

export async function generateImage({
  settings,
  prompt,
  references = [],
  signal,
  label,
  onUsage,
  opaque = false,
}) {
  const provider = settings.image
  const extra = JSON.parse(provider.extraBody || '{}')
  let result
  if (provider.protocol === 'chat-completions') {
    const content = [
      { type: 'text', text: prompt },
      ...references.map((reference) => ({
        type: 'image_url',
        image_url: { url: asDataUrl(reference) },
      })),
    ]
    const body = {
      ...extra,
      model: provider.model,
      stream: false,
      messages: [{ role: 'user', content }],
    }
    result = await requestJson(endpoint(provider.baseUrl, 'chat/completions'), {
      settings,
      provider,
      body,
      signal,
      kind: 'image',
      label,
      onUsage,
    })
  } else {
    if (opaque) delete extra.background
    const parameters = {
      ...extra,
      model: provider.model,
      prompt,
      n: 1,
      ...(provider.size ? { size: provider.size } : {}),
      ...(provider.quality ? { quality: provider.quality } : {}),
      ...(provider.transparentBackground && !opaque ? { background: 'transparent' } : {}),
      ...(/^gpt-image/i.test(provider.model) ? { output_format: 'png' } : {}),
    }
    if (references.length && provider.supportsEdits) {
      const body = new FormData()
      for (const [key, value] of Object.entries(parameters))
        body.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
      references.forEach((reference, index) =>
        body.append(
          references.length > 1 ? 'image[]' : 'image',
          new Blob([reference.bytes], { type: 'image/png' }),
          `reference-${index + 1}.png`,
        ),
      )
      result = await requestJson(endpoint(provider.baseUrl, 'images/edits'), {
        settings,
        provider,
        body,
        signal,
        kind: 'image',
        label,
        onUsage,
        form: true,
      })
    } else {
      result = await requestJson(endpoint(provider.baseUrl, 'images/generations'), {
        settings,
        provider,
        body: parameters,
        signal,
        kind: 'image',
        label,
        onUsage,
      })
    }
  }
  return imageBytes(extractImageSource(result), settings, signal)
}

export async function generateNativeGif({
  settings,
  prompt,
  reference,
  frames,
  delay,
  signal,
  label,
  onUsage,
}) {
  if (!settings.gif.endpoint) throw new Error('请先在模型连接的高级选项中填写 GIF 接口地址。')
  const body = {
    model: settings.image.model,
    prompt,
    reference_image: asDataUrl(reference),
    frames,
    frame_duration_ms: delay,
    width: 240,
    height: 240,
  }
  const sameOrigin = sameServiceOrigin(settings.image.baseUrl, settings.gif.endpoint)
  if (!sameOrigin && !isLoopbackUrl(settings.gif.endpoint))
    throw Object.assign(new Error('原生 GIF 接口须与生图服务同源，或使用免密钥的本机地址。'), {
      status: 400,
    })
  const result = await requestJson(settings.gif.endpoint, {
    settings,
    provider: sameOrigin ? settings.image : { ...settings.image, apiKey: '' },
    body,
    signal,
    kind: 'gif',
    label,
    onUsage,
  })
  return imageBytes(extractImageSource(result), settings, signal)
}

export async function probeProvider(settings, kind) {
  const provider = settings[kind]
  if (!provider.baseUrl)
    throw Object.assign(new Error('请在「模型连接」填写基础地址。'), { status: 400 })
  const result = await requestJson(endpoint(provider.baseUrl, 'models'), {
    settings,
    provider,
    kind: 'probe',
    label: '连接测试',
    method: 'GET',
  })
  const models = (result.data || result.models || [])
    .map((item) => (typeof item === 'string' ? item : item.id))
    .filter(Boolean)
  return {
    models,
    selectedModelFound: models.includes(provider.model),
    message: `连接成功，获取到 ${models.length} 个模型。${models.includes(provider.model) ? '当前模型在列表中。' : '当前模型未出现在列表中，可按服务商文档确认模型名。'}`,
  }
}
