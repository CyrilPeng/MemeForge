import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

async function waitFor(check, message, timeout = 45_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(150)
  }
  throw new Error(message)
}

async function checkWorkspace(baseUrl, existingId) {
  const username = process.env.MEME_FORGE_AUTH_USERNAME
  const password = process.env.MEME_FORGE_AUTH_PASSWORD
  const authorization =
    username && password
      ? 'Basic ' + Buffer.from(username + ':' + password, 'utf8').toString('base64')
      : undefined
  async function request(route, options, expected = 200) {
    const response = await fetch(new URL(route, baseUrl), {
      ...options,
      headers: {
        ...(authorization && { Authorization: authorization }),
        ...options?.headers,
      },
      signal: AbortSignal.timeout(20_000),
    })
    if (response.status !== expected)
      throw new Error(
        `${route}: expected HTTP ${expected}, received ${response.status}. ${(await response.text()).slice(0, 500)}`,
      )
    return response
  }
  async function json(route, method = 'GET', body, status = 200, headers = {}) {
    const response = await request(
      route,
      {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(body && { body: JSON.stringify(body) }),
      },
      status,
    )
    return response.json()
  }
  async function generate(route, parameters, action = '/jobs') {
    const { job } = await json(route + action, 'POST', parameters, 202)
    const completed = await waitFor(async () => {
      const project = await json(route)
      const status = project.jobs.find(({ id }) => id === job.id)
      if (status.status === 'queued' || status.status === 'running') return
      assert.equal(status.status, 'completed', JSON.stringify(status))
      assert.equal(status.calls, 0)
      return project
    }, 'The workspace job did not finish: ' + action)
    return completed
  }
  function verifyReview(project) {
    const review = project.jobs.find((job) => job.kind === 'suite')
    assert.equal(review?.parameters.mode, 'review')
    assert.equal(review.status, 'completed')
    assert.equal(review.progress, review.total)
    assert.equal(review.calls, 0)
    assert.ok(review.items.some((item) => item.phase === 'review' && item.id === 'materials'))
  }
  async function verifyArtwork(project) {
    const { png, gif } = project.stickers['01']
    assert.equal(Object.values(project.stickers).filter((item) => item.png && item.gif).length, 8)
    const gifBytes = Buffer.from(await (await request(gif.url)).arrayBuffer())
    assert.match(gifBytes.toString('ascii', 0, 6), /^GIF8[79]a$/u)
    const pngBytes = Buffer.from(await (await request(png.url)).arrayBuffer())
    assert.equal(pngBytes.toString('ascii', 1, 4), 'PNG')
    assert.equal(project.usage.length, 0)
  }

  if (authorization) {
    for (const route of ['/', '/api/health']) {
      const response = await fetch(new URL(route, baseUrl), {
        signal: AbortSignal.timeout(20_000),
      })
      assert.equal(response.status, 401, route)
      assert.match(response.headers.get('www-authenticate') || '', /^Basic /iu)
    }
  }
  const health = await json('/api/health')
  assert.equal(health.ok, true)
  if (process.env.EXPECTED_VERSION) assert.equal(health.version, process.env.EXPECTED_VERSION)
  assert.match(await (await request('/')).text(), /Meme Forge/u)
  const fonts = await json('/api/fonts')
  assert.ok(fonts.length > 0, 'The installed font catalogue is empty.')
  assert.ok(fonts.every(({ id, family }) => /^local-[a-f0-9]{20}$/u.test(id) && family))
  const configuration = await json('/api/settings')
  assert.equal(configuration.canPlan, false)
  assert.equal(configuration.canDraw, false)
  const projects = await json('/api/projects')
  if (existingId) {
    assert.ok(projects.some(({ id }) => id === existingId))
    const project = await json('/api/projects/' + existingId)
    assert.equal(project.plan.name, '部署验证')
    assert.ok(
      fonts.some(({ id }) => id === project.captions.default.font),
      'Saved font missing after restart.',
    )
    assert.equal(project.planDraft.plan.name, '')
    assert.equal(project.planDraft.plan.stickers[0].label, '')
    verifyReview(project)
    await verifyArtwork(project)
    return existingId
  }

  assert.deepEqual(projects, [], 'The first launch should open an empty library.')
  const project = await json(
    '/api/projects',
    'POST',
    { count: 8, name: '部署验证', textMode: 'text-only', wechatMode: true },
    201,
  )
  const route = '/api/projects/' + project.id
  const captions = { enabled: false, position: 'bottom', font: fonts[0].id, size: 28, outline: 2 }
  const saved = await json(route + '/captions', 'PUT', { settings: captions })
  assert.deepEqual(saved.captions.default, captions)
  await generate(route, { kind: 'stickers' })
  const completed = await generate(route, { kind: 'gif', frames: 8 })
  await verifyArtwork(completed)
  const options = { mode: 'review', vision: false, limit: 0 }
  const estimate = await json(route + '/suite/estimate', 'POST', options, 200, {
    'If-Match': '"' + completed.revision + '"',
  })
  assert.deepEqual(estimate.errors, [])
  assert.equal(estimate.maximum, 0)
  const reviewed = await generate(route, { ...options, estimateId: estimate.estimateId }, '/suite')
  verifyReview(reviewed)

  const draft = {
    id: randomUUID(),
    revision: completed.planRevision,
    plan: structuredClone(completed.plan),
  }
  draft.plan.name = ''
  draft.plan.stickers[0].label = ''
  const edited = await json(route + '/plan-draft', 'PUT', { draft }, 200, { 'If-Match': '"none"' })
  assert.deepEqual(edited.planDraft, draft)
  assert.equal(edited.plan.name, '部署验证')

  for (const suffix of ['/export', '/export?profile=wechat-animated', '/backup']) {
    const bytes = Buffer.from(await (await request(route + suffix)).arrayBuffer())
    assert.equal(bytes.readUInt32LE(0), 0x04034b50)
    const restored = await (
      await request(
        '/api/project-backups',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip' },
          body: bytes,
        },
        201,
      )
    ).json()
    assert.notEqual(restored.id, project.id)
    await verifyArtwork(restored)
    if (suffix === '/backup') {
      assert.deepEqual(restored.captions.default, captions)
      assert.deepEqual(restored.planDraft, draft)
      verifyReview(restored)
      const preflight = await json(
        '/api/projects/' + restored.id + '/export-check?profile=wechat-animated',
      )
      assert.equal(preflight.ready, true, JSON.stringify(preflight.issues))
    }
  }
  return project.id
}

async function runInstalled(installDirectory, appData, check) {
  const log = path.join(appData, 'startup.log')
  await rm(log, { force: true })
  const launcher = spawn(path.join(installDirectory, 'MemeForge.exe'), {
    cwd: installDirectory,
    env: {
      ...process.env,
      MEME_FORGE_LAUNCHER_HEADLESS: '1',
      MEME_FORGE_LAUNCHER_DATA_DIRECTORY: appData,
    },
    stdio: 'inherit',
    windowsHide: true,
  })
  let stopped
  const closed = new Promise((resolve) => {
    launcher.once('error', (error) => {
      stopped = error
      resolve()
    })
    launcher.once('close', (code) => {
      stopped = new Error('Launcher exited with code ' + code)
      resolve()
    })
  })
  let address
  try {
    address = await waitFor(async () => {
      if (stopped) throw stopped
      const output = await readFile(log, 'utf8').catch((error) => {
        if (!['ENOENT', 'EBUSY'].includes(error.code)) throw error
        return ''
      })
      return /Meme Forge ready at (http:\/\/127\.0\.0\.1:\d+)/u.exec(output)?.[1]
    }, 'The installed launcher did not start the service.')
    return await check(address)
  } catch (error) {
    console.error(await readFile(log, 'utf8').catch(() => 'No launcher log found.'))
    throw error
  } finally {
    if (!stopped) launcher.kill()
    await closed
    if (address)
      await waitFor(
        async () =>
          fetch(address + '/api/health', { signal: AbortSignal.timeout(1000) }).then(
            () => false,
            () => true,
          ),
        'The service remained running after the launcher exited.',
        8000,
      )
  }
}

async function checkInstalled(installDirectory, installer) {
  assert.equal(process.platform, 'win32')
  const appData = await mkdtemp(path.join(os.tmpdir(), 'meme-forge-deployment-'))
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'runtime/LICENSE', 'package-lock.json'])
    await access(path.join(installDirectory, file))

  const occupant = createServer((socket) => socket.end())
  await new Promise((resolve, reject) =>
    occupant.once('error', reject).listen(0, '127.0.0.1', resolve),
  )
  const busyPort = occupant.address().port
  const savedPort = path.join(appData, 'port.txt')
  let firstAddress
  let projectId
  try {
    await writeFile(savedPort, String(busyPort))
    projectId = await runInstalled(installDirectory, appData, async (address) => {
      firstAddress = address
      assert.notEqual(new URL(address).port, String(busyPort))
      assert.equal(
        (await readFile(savedPort, 'utf8')).replace(/^\uFEFF/u, ''),
        new URL(address).port,
      )
      return checkWorkspace(address)
    })
  } finally {
    await new Promise((resolve) => occupant.close(resolve))
  }
  if (installer) {
    const update = spawn(
      installer,
      ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/DIR="' + installDirectory + '"'],
      { stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: true },
    )
    const [exitCode] = await once(update, 'close')
    assert.equal(exitCode, 0, 'The in-place installation failed.')
  }
  return runInstalled(installDirectory, appData, (address) => {
    assert.equal(address, firstAddress)
    return checkWorkspace(address, projectId)
  })
}

const result =
  process.argv[2] === '--installed'
    ? await checkInstalled(path.resolve(process.argv[3]), process.argv[4])
    : await checkWorkspace(process.argv[2], process.env.EXPECTED_PROJECT_ID)
console.log(result)
