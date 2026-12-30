import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, until } from './chromium.mjs'
import { listenForFetch } from '../loopback-server.mjs'

// Each scope drains its own gates, tabs and listeners, including on assertion failures.
export async function scope(work) {
  const cleanups = [],
    failures = []
  let result
  try {
    result = await work((fn) => cleanups.unshift(fn))
  } catch (error) {
    failures.push(error)
  }
  for (const cleanup of cleanups) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, '测试或清理失败')
  return result
}

export async function isolated(work) {
  const base = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(base, 'memeforge-browser-'))
  const cwd = process.cwd()
  return scope(async (defer) => {
    defer(async () => {
      process.chdir(cwd)
      const target = await fs.realpath(root)
      assert.equal(path.dirname(target), base)
      assert.match(path.basename(target), /^memeforge-browser-[\w-]+$/u)
      await fs.rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    })
    process.chdir(root)
    // Set before importing server/index.mjs, whose first import is dotenv/config.
    process.env.DOTENV_CONFIG_PATH = path.join(root, 'intentionally-absent.env')
    process.env.DOTENV_CONFIG_QUIET = 'true'
    delete process.env.DOTENV_KEY
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ])
      delete process.env[key]
    process.env.NO_PROXY = '127.0.0.1,localhost,::1'
    return work(await chromium(root, defer), root)
  })
}

export async function listen(defer, handle) {
  const errors = []
  const server = createServer((req, res) => {
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((error) => {
        errors.push(error)
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
  })
  const origin = await listenForFetch(server)
  defer(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
    if (errors.length) throw new AggregateError(errors, '回环夹具出错')
  })
  return origin
}

function gate(defer, label) {
  let release,
    count = 0
  const paused = new Promise((resolve) => {
    release = resolve
  })
  defer(release)
  return {
    release,
    enter: () => {
      count++
      return paused
    },
    entered: () => until(label, () => count > 0),
  }
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

export async function fixture({ browser, root }, name, defer) {
  const dir = await fs.mkdtemp(path.join(root, 'case-'))
  const downloads = path.join(dir, 'downloads'),
    dataDirectory = path.join(dir, 'data')
  await fs.mkdir(downloads)
  const chats = new Map(),
    calls = [],
    held = new Map(),
    events = []
  const model = await listen(defer, async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    const last = body.messages?.at(-1)?.content
    calls.push({ route: req.url, message: last, model: body.model })
    const ticket = chats.get(last)
    if (req.url !== '/chat/completions' || req.method !== 'POST' || !ticket) {
      json(res, 400, { error: { message: '意外的回环模型调用' } })
      return
    }
    await ticket.enter()
    if (ticket.fail) json(res, 503, { error: { message: ticket.reply } })
    else
      json(res, 200, {
        choices: [{ message: { content: JSON.stringify({ reply: ticket.reply }) } }],
      })
  })
  process.env.DATA_DIR = dataDirectory
  const { createApp } = await import('../../server/index.mjs')
  const { app, store, runner } = await createApp({
    dataDirectory,
    env: {
      DATA_DIR: dataDirectory,
      CHAT_BASE_URL: model,
      IMAGE_BASE_URL: model,
      CHAT_MODEL: 'chat-fixture',
      IMAGE_MODEL: 'image-fixture',
    },
  })
  assert.equal(await fs.realpath(store.directory), await fs.realpath(dataDirectory))
  const a =
    name.startsWith('design-') ||
    [
      'mobile',
      'export-revision',
      'single-download-revision',
      'caption-merge',
      'suite-review',
      'suite-repairs',
      'direct-repair',
      'identity-scores',
      'gif-timing',
      'gif-position',
      'material-versions',
    ].includes(name)
      ? await (await import('../sticker-fixtures.mjs')).seedLegacyProject(store)
      : await store.createProject({
          name: '临时甲',
          count: 16,
          textMode: name === 'estimate-stale' ? 'text-only' : 'none',
        })
  if (name === 'material-versions') {
    const { materialSignature, rememberMaterial } = await import('../../server/versions.mjs')
    a.wechatMode = true
    for (const id of ['02', '04']) {
      const png = a.stickers[id].png
      rememberMaterial(a, 'cover', {
        ...(await store.asset(a.id, 'cover.png', await store.readAsset(a.id, png))),
        sourcePortraitId: a.selectedPortraitId,
        signature: materialSignature(a.plan, 'cover', true),
        materialSource: 'wechat',
        wechat: true,
      })
    }
    await store.saveProject(a)
  }
  if (name === 'mobile') {
    a.messages = Array.from({ length: 16 }, (_, i) => ({
      id: crypto.randomUUID(),
      role: i % 2 ? 'assistant' : 'user',
      content: '首屏验收历史消息 ' + i + '。'.repeat(15),
      createdAt: new Date().toISOString(),
    }))
    await store.saveProject(a)
  }
  const b = await store.createProject({ name: '临时乙', count: 8, textMode: 'none' })
  for (const sticker of b.plan.stickers) sticker.label = '乙' + sticker.label
  await store.saveProject(b)
  if (name === 'estimate-stale')
    defer(async () => {
      // This case verifies queue admission, not font rendering. Stop only its temporary job.
      for (const job of store.getProject(a.id).jobs)
        await runner.cancel(store.getProject(a.id), job.id)
      await until(
        '临时任务队列已清空',
        () => !runner.running && !runner.queue.length && !runner.pendingWrites.size,
        30000,
      )
    })
  const sim = { offline: false }
  const origin = await listen(defer, async (req, res) => {
    const route = new URL(req.url, 'http://127.0.0.1').pathname
    if (route.startsWith('/api/')) {
      events.push({ method: req.method, route, phase: 'start' })
      res.once('finish', () =>
        events.push({ method: req.method, route, phase: 'finish', status: res.statusCode }),
      )
    }
    if (sim.offline && route === '/api/health' && req.headers['x-browser-check'] === 'reconnect') {
      json(res, 503, { ok: false })
      return
    }
    const pending = held.get(req.method + ' ' + route)
    if (pending) await pending.enter()
    app(req, res)
  })
  const open = await browser.context(origin, downloads, defer)
  const pages = []
  const fx = {
    a,
    b,
    calls,
    events,
    sim,
    origin,
    downloads,
    async tab(project = a, mobile = false) {
      const p = await open({ projectId: project.id, mobile })
      pages.push(p)
      await p.front()
      // The assistant panel collapses when no planning model is connected, so the
      // steps bar is the reliable sign that the work is on screen.
      await p.wait(
        '当前作品加载：' + project.plan.name,
        (name) =>
          document.querySelector('.workspace-title h1')?.textContent === name &&
          !!document.querySelector('.workflow-steps'),
        project.plan.name,
      )
      return p
    },
    get: (project) => store.getProject(project.id),
    hold(method, route) {
      const key = method + ' ' + route
      assert.ok(!held.has(key), '重复的请求闸门：' + key)
      const ticket = gate(defer, key)
      held.set(key, ticket)
      return ticket
    },
    chat(message, fail = false) {
      assert.ok(!chats.has(message), '每次提交须使用独立的夹具标识')
      const ticket = {
        ...gate(defer, '模型收到：' + message),
        fail,
        reply: (fail ? '模拟失败：' : '模拟回复：') + message,
      }
      chats.set(message, ticket)
      return ticket
    },
    async api(route, method = 'GET', body, headers = {}) {
      assert.ok(route.startsWith('/api/'))
      const res = await fetch(origin + route, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        ...(body === undefined
          ? {}
          : {
              headers: { 'Content-Type': 'application/json', ...headers },
              body: JSON.stringify(body),
            }),
      })
      assert.ok(res.ok, method + ' ' + route + ' → ' + res.status)
      return res.json()
    },
    // Manifest writes require the plan revision, exactly as the workspace client sends it.
    // Read it from the store so a held request gate cannot block the write.
    async putVersioned(route, body) {
      const project = this.get({ id: route.split('/')[3] })
      return this.api(route, 'PUT', body, { 'If-Match': `"${project.planRevision}"` })
    },
    check() {
      pages.forEach((p) => p.check())
      for (const [message] of chats)
        assert.equal(
          calls.filter((c) => c.message === message).length,
          1,
          '模型提交次数：' + message,
        )
      assert.equal(calls.length, chats.size, '发生了额外的模型请求')
    },
  }
  return fx
}
