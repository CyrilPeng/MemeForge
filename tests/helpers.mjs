import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../server/index.mjs'
import { seedLegacyProject } from './sticker-fixtures.mjs'
import { listenForFetch } from './loopback-server.mjs'
import { dogSvg } from '../shared/sticker-illustration.mjs'

export async function temporaryDirectory(test) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'emoji-studio-test-'))
  test.after(async () => {
    const resolved = await fs.realpath(directory)
    const temporaryRoot = await fs.realpath(os.tmpdir())
    const relative = path.relative(temporaryRoot, resolved)
    // Windows 上递归清理前，验证绝对目标位于专用测试临时目录内。
    assert.ok(
      !relative.startsWith('..') &&
        !path.isAbsolute(relative) &&
        path.basename(resolved).startsWith('emoji-studio-test-'),
    )
    await fs.rm(resolved, { recursive: true, force: true })
  })
  return directory
}

export async function listen(test, app) {
  const server = createServer(app)
  const origin = await listenForFetch(server)
  test.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return origin
}

export async function fixture(test, { seed = false } = {}) {
  const dataDirectory = await temporaryDirectory(test)
  const { app, store, runner } = await createApp({
    dataDirectory: path.join(dataDirectory, '.data'),
    env: {},
  })
  if (seed) await seedLegacyProject(store, { wechat: seed === 'wechat' })
  const base = await listen(test, app)
  const request = async (route, method = 'GET', body, expected = 200, headers = {}) => {
    const response = await fetch(`${base}/api${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  const waitJob = async (projectId, jobId) => {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      const project = await request(`/projects/${projectId}`)
      const job = project.jobs.find((item) => item.id === jobId)
      if (!['queued', 'running'].includes(job.status)) return { project, job }
      await delay(50)
    }
    throw new Error('测试任务超时')
  }
  return { base, store, runner, request, waitJob, dataDirectory }
}

export async function quotedQuickGif(request, options, expected = 202) {
  const { estimateId } = await request('/quick-gif/estimate', 'POST', options)
  assert.ok(estimateId, '测试客户端必须回传服务端提供的估算标识')
  return request('/quick-gif/jobs', 'POST', { ...options, estimateId }, expected)
}

export async function quotedQuickGifRetry(request, id, body = {}, expected = 202) {
  const { estimateId } = await request(`/quick-gif/jobs/${id}/retry/estimate`, 'POST', body)
  assert.ok(estimateId, '测试客户端必须回传服务端提供的估算标识')
  return request(`/quick-gif/jobs/${id}/retry`, 'POST', { ...body, estimateId }, expected)
}

export async function quotedQuickGifPreview(request, options, headers = {}) {
  const { estimateId } = await request('/quick-gif/estimate', 'POST', options)
  assert.ok(estimateId, '测试客户端必须回传服务端提供的估算标识')
  return request('/quick-gif', 'POST', { ...options, estimateId }, 200, headers)
}

// Manifest writes require the current plan revision, exactly as the workspace client sends it.
export async function putPlan(request, route, plan, expected = 200, headers = {}) {
  const project = await request(route)
  return request(route + '/plan', 'PUT', plan, expected, {
    'If-Match': `"${project.planRevision}"`,
    ...headers,
  })
}

export async function putDesigns(request, route, designs, expected = 200) {
  const project = await request(route)
  return request(route + '/animation-designs', 'PUT', designs, expected, {
    'If-Match': `"${project.planRevision}"`,
  })
}

export async function confirmedJob(request, projectId, parameters) {
  const route = '/projects/' + projectId
  const { estimateId } = await request(route + '/estimate', 'POST', parameters)
  assert.ok(estimateId, '测试客户端必须回传服务端提供的估算标识')
  return request(route + '/jobs', 'POST', { ...parameters, estimateId }, 202)
}

export async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

export function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(value))
}

export async function connectMockImage(test, request) {
  const png = await sharp(Buffer.from(dogSvg())).png().toBuffer()
  const baseUrl = await listen(test, async (incoming, response) => {
    await readBody(incoming)
    json(response, { data: [{ b64_json: png.toString('base64') }] })
  })
  await request('/settings', 'PUT', { image: { baseUrl } })
}
