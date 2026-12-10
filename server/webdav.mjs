import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'

export const webdavError = (message, status = 502) => Object.assign(new Error(message), { status })

export const webdavSettingsSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  username: z
    .string()
    .trim()
    .max(256)
    .regex(/^[^:\r\n]*$/u, 'WebDAV 用户名不能包含冒号或换行。'),
  password: z.string().max(4096).optional(),
  folder: z.string().trim().min(1).max(240),
  deviceName: z.string().trim().min(1).max(24),
})

export function normalizeWebdavSettings(input, saved) {
  const settings = webdavSettingsSchema.parse(input)
  const url = URL.parse(settings.url)
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw webdavError('请填写完整的 HTTP 或 HTTPS WebDAV 地址，将账号和密码填在对应字段。', 400)
  url.pathname = url.pathname.replace(/\/+$/u, '') + '/'
  const folder = settings.folder.replace(/^\/+|\/+$/gu, '')
  if (
    folder
      .split('/')
      .some(
        (part) =>
          !part.trim() || /[\\\u0000-\u001f\u007f]/u.test(part) || ['.', '..'].includes(part),
      )
  )
    throw webdavError('请选择有效的同步目录，可用 / 分隔文件夹。', 400)
  const endpoint = url.toString()
  const sameAccount = endpoint === saved?.url && settings.username === saved?.username
  return {
    ...settings,
    url: endpoint,
    folder,
    password:
      settings.password === undefined && sameAccount ? saved.password : settings.password || '',
  }
}

export function strongEtag(response) {
  const etag = response.headers.get('etag')
  if (!etag || !/^"[^"\r\n]*"$/u.test(etag))
    throw webdavError('WebDAV 未返回可用于安全更新的强 ETag。')
  return etag
}

const LOCK_BODY =
  '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>'
const COLLECTION_QUERY =
  '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>'

export class WebdavClient {
  constructor(settings, signal) {
    this.endpoint = settings.url
    this.directory = settings.folder.split('/').map(encodeURIComponent).join('/') + '/v1/'
    this.authorization =
      settings.username || settings.password
        ? 'Basic ' + Buffer.from(settings.username + ':' + settings.password).toString('base64')
        : undefined
    this.signal = signal
    this.writeMode = settings.writeMode
  }

  async request(method, resource, { body, headers, accept = [], limit, cleanup = false } = {}) {
    const timeout = AbortSignal.timeout(cleanup ? 5000 : body || limit ? 60_000 : 15_000)
    const signal = this.signal && !cleanup ? AbortSignal.any([this.signal, timeout]) : timeout
    try {
      const response = await fetch(new URL(resource, this.endpoint), {
        method,
        body,
        headers: {
          'Cache-Control': 'no-cache',
          'Accept-Encoding': 'identity',
          ...(this.authorization && { Authorization: this.authorization }),
          ...headers,
        },
        redirect: 'manual',
        signal,
      })
      const { status } = response
      if (accept.includes(status)) {
        await response.body?.cancel()
        return { response, status }
      }
      if (response.ok && limit !== undefined) {
        const reader = response.body?.getReader()
        const chunks = []
        let length = 0
        if (reader) {
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              length += value.length
              if (length > limit) throw webdavError('WebDAV 文件超过清单声明的大小。')
              chunks.push(value)
            }
          } finally {
            await reader.cancel().catch(() => {})
          }
        }
        return { response, bytes: Buffer.concat(chunks, length), status }
      }
      await response.body?.cancel()
      if (response.ok) return { response, status }
      if (status >= 300 && status < 400)
        throw webdavError('WebDAV 地址发生重定向，请填写重定向后的 WebDAV 地址。')
      const message = {
        401: 'WebDAV 登录失败，请检查账号或应用密码。',
        403: 'WebDAV 拒绝访问，请检查同步目录的读写权限。',
        404: 'WebDAV 上缺少所需的文件，请刷新云端清单。',
        405: 'WebDAV 拒绝此操作，请检查是否填写了 WebDAV 服务地址。',
        409: 'WebDAV 同步目录不可用，请检查服务地址和上级目录。',
        412: '云端版本已变化，请刷新后重新同步。',
        423: 'WebDAV 文件暂时被锁定，请稍后重试。',
        507: 'WebDAV 存储空间不足。',
      }[status]
      throw webdavError(
        message || 'WebDAV 请求失败（HTTP ' + status + '）。',
        status === 412 ? 409 : 502,
      )
    } catch (error) {
      if (error.status) throw error
      if (!cleanup && this.signal?.aborted) this.signal.throwIfAborted()
      if (timeout.aborted) throw webdavError('WebDAV 请求超时，可重试此作品。', 504)
      throw webdavError('无法连接 WebDAV，请检查地址、网络和 TLS 证书。')
    }
  }

  get(name, limit, { optional = false } = {}) {
    return this.request('GET', this.directory + name, { limit, accept: optional ? [404] : [] })
  }

  head(name) {
    return this.request('HEAD', this.directory + name, {
      accept: [404],
      headers: { 'Want-Repr-Digest': 'sha-256=10' },
    })
  }

  async put(name, body, { etag, json = false, token, allowLocked = false } = {}) {
    const { response } = await this.request('PUT', this.directory + name, {
      body,
      headers: {
        'Content-Type': json ? 'application/json' : 'application/octet-stream',
        ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
        ...(token && { If: '(' + token + ')' }),
      },
      accept: allowLocked ? [412, 423] : [412],
    })
    return response.ok
  }

  async lock(name, optional = false) {
    const { status, response } = await this.request('LOCK', this.directory + name, {
      body: LOCK_BODY,
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        Depth: '0',
        Timeout: 'Second-120',
      },
      accept: optional ? [405, 423, 501] : [423],
    })
    if (status === 423) return false
    if (!response.ok) return null
    const token = response.headers.get('lock-token')
    if (!token || !/^<[^<>\s]+>$/u.test(token)) throw webdavError('WebDAV 未返回可用的写锁令牌。')
    return token
  }

  async unlock(name, token) {
    await this.request('UNLOCK', this.directory + name, {
      headers: { 'Lock-Token': token },
      cleanup: true,
    }).catch(() => {})
  }

  async withWriteLock(name, task) {
    if (this.writeMode !== 'lock') return task()
    for (let attempt = 0; attempt < 8; attempt++) {
      const token = await this.lock(name)
      if (!token) {
        await wait(180 + 120 * attempt, undefined, { signal: this.signal })
        continue
      }
      try {
        return await task(token)
      } finally {
        await this.unlock(name, token)
      }
    }
    throw webdavError('此文件正由另一台设备同步，请稍后重试。', 409)
  }

  async prepare() {
    let directory = ''
    for (const part of this.directory.split('/').filter(Boolean)) {
      directory += part + '/'
      await this.makeDirectory(directory)
    }
    for (const part of ['assets/', 'revisions/']) await this.makeDirectory(this.directory + part)
  }

  async makeDirectory(resource) {
    const { status } = await this.request('MKCOL', resource, { accept: [405, 500] })
    if (status !== 500) return
    // A filesystem-backed server can race with another client creating the same collection.
    const result = await this.request('PROPFIND', resource, {
      body: COLLECTION_QUERY,
      headers: { 'Content-Type': 'application/xml; charset=utf-8', Depth: '0' },
      limit: 32 * 1024,
      accept: [404],
    })
    if (result.status !== 207 || !/<(?:[\w.-]+:)?collection\s*\/?>/u.test(result.bytes.toString()))
      throw webdavError('WebDAV 无法创建同步目录。')
  }

  async test() {
    await this.prepare()
    const name = 'connection-test-' + randomUUID() + '.json'
    const first = '{"probe":1}'
    const second = '{"probe":22}'
    const third = '{"probe":333}'
    if (!(await this.put(name, first, { json: true })))
      throw webdavError('WebDAV 无法创建连接测试文件。')
    try {
      const initial = await this.get(name, 1024)
      const etag = strongEtag(initial.response)
      if (initial.bytes.toString() !== first || (await this.head(name)).status !== 200)
        throw webdavError('WebDAV 写入后未能读回连接测试文件。')
      const token = await this.lock(name, true)
      if (token === false) throw webdavError('WebDAV 连接测试文件被锁定，请重试。', 409)
      try {
        if (token && (await this.put(name, second, { etag, json: true, allowLocked: true })))
          throw webdavError('WebDAV 允许绕过写锁更新文件。')
        if (await this.put(name, second, { json: true, token }))
          throw webdavError('WebDAV 没有执行 If-None-Match 条件，无法保护并发写入。')
        if (!(await this.put(name, second, { etag, json: true, token })))
          throw webdavError('WebDAV 拒绝携带当前 ETag 的更新。')
        const updated = await this.get(name, 1024)
        const updatedTag = strongEtag(updated.response)
        if (
          updatedTag === etag ||
          updated.bytes.toString() !== second ||
          (await this.put(name, first, { etag, json: true, token }))
        )
          throw webdavError('WebDAV 没有正确执行 If-Match 条件，无法保护并发写入。')
        if (token) {
          if ((await this.lock(name, true)) !== false) throw webdavError('WebDAV 不支持互斥写锁。')
          return 'lock'
        }
        const writes = await Promise.all([
          this.put(name, third, { etag: updatedTag, json: true }),
          this.put(name, third + ' ', { etag: updatedTag, json: true }),
        ])
        if (writes.filter(Boolean).length !== 1)
          throw webdavError('WebDAV 同时接受多个相同版本的更新，需要支持写锁或原子条件写入。')
        return 'conditional'
      } finally {
        if (token) await this.unlock(name, token)
      }
    } finally {
      // Only the temporary file created by this connection test needs cleanup.
      await this.request('DELETE', this.directory + name, { accept: [404], cleanup: true }).catch(
        () => {},
      )
    }
  }
}
