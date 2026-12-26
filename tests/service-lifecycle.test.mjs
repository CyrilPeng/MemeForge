import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'
import { Store } from '../server/store.mjs'
import { json, listen, readBody, temporaryDirectory } from './helpers.mjs'
import { seedLegacyProject } from './sticker-fixtures.mjs'

const entry = fileURLToPath(new URL('../server/index.mjs', import.meta.url))
function launch(directory) {
  const child = spawn(process.execPath, [entry], {
    cwd: directory,
    env: {
      ...(process.platform === 'win32' && {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
      }),
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: directory,
      MEME_FORGE_EXIT_ON_STDIN_END: '1',
      MEME_FORGE_FALLBACK_PORT: '1',
    },
    windowsHide: true,
  })
  let stderr = '',
    stdout = ''
  const ready = Promise.withResolvers()
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk
  })
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
    const url = stdout.match(/Meme Forge ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/)
    if (url) ready.resolve(url[1])
  })
  const closed = once(child, 'close').then(([code]) => {
    ready.resolve(null)
    return { code, stderr }
  })
  return {
    child,
    closed,
    ready: ready.promise,
    async stop() {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
      await closed
    },
  }
}

async function jsonRequest(base, suffix, data) {
  const response = await fetch(base + '/api' + suffix, {
    ...(data && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
    signal: AbortSignal.timeout(10000),
  })
  const result = await response.json()
  assert.ok(response.ok, result.error)
  return result
}

test(
  '真实服务独占同一数据目录，异常退出释放锁，空闲重启保留原始清单',
  { timeout: 45000 },
  async (t) => {
    const directory = await temporaryDirectory(t)
    const first = launch(directory)
    let duplicate, next
    try {
      const base = await first.ready
      assert.ok(base)
      const project = await jsonRequest(base, '/projects', { name: '重启测试', count: 8 })
      const file = path.join(directory, 'projects', project.id, 'project.json')
      const before = await stat(file, { bigint: true })
      duplicate = launch(directory)
      assert.equal(await duplicate.ready, null)
      const { code, stderr } = await duplicate.closed
      assert.equal(code, 1)
      assert.match(stderr, /此数据目录已有 Meme Forge/u)
      assert.equal((await jsonRequest(base, '/projects/' + project.id)).revision, project.revision)
      await first.stop()
      next = launch(directory)
      const address = await next.ready
      assert.ok(address)
      const after = await stat(file, { bigint: true })
      assert.equal(after.mtimeNs, before.mtimeNs)
      assert.equal((await jsonRequest(address, '/projects/' + project.id)).plan.name, '重启测试')
      next.child.stdin.end()
      assert.equal((await next.closed).code, 0)
    } finally {
      await Promise.all([first.stop(), duplicate?.stop(), next?.stop()])
    }
  },
)

test('关服中断进行中的请求，重启只报价剩余项，且不会自动重放', { timeout: 45000 }, async (t) => {
  const directory = await temporaryDirectory(t)
  let calls = 0
  const pending = Promise.withResolvers()
  const endpoint = await listen(t, async (req, res) => {
    await readBody(req)
    if (++calls === 1) json(res, { data: [{ b64_json: artwork }] })
    else pending.resolve()
  })
  const store = await new Store(directory, { env: { IMAGE_BASE_URL: endpoint } }).initialize()
  const project = await seedLegacyProject(store)
  const source = project.stickers['01'].png
  const artwork = (await store.readAsset(project.id, source)).toString('base64')
  const route = '/projects/' + project.id
  const first = launch(directory)
  let next
  try {
    const base = await first.ready
    assert.ok(base)
    const args = { kind: 'stickers', ids: ['01', '02'] }
    const estimate = await jsonRequest(base, route + '/estimate', args)
    const { job } = await jsonRequest(base, route + '/jobs', {
      ...args,
      estimateId: estimate.estimateId,
    })
    await Promise.race([
      pending.promise,
      first.closed.then(() => {
        throw Error('服务意外退出')
      }),
    ])
    if (process.platform === 'win32') first.child.stdin.end()
    else first.child.kill('SIGTERM')
    const exit = await first.closed
    assert.equal(exit.code, 0, exit.stderr)
    const disk = JSON.parse(
      await readFile(path.join(directory, 'projects', project.id, 'project.json'), 'utf8'),
    )
    assert.equal(disk.jobs[0].interrupted, true)
    assert.equal(disk.jobs[0].items[0].status, 'completed')
    assert.notEqual(disk.stickers['01'].png.id, source.id)
    next = launch(directory)
    const address = await next.ready
    assert.ok(address)
    const resume = await jsonRequest(address, route + '/jobs/' + job.id + '/resume/estimate', {})
    assert.deepEqual(
      resume.targets.map((item) => item.id),
      ['02'],
    )
    assert.equal(calls, 2)
    next.child.stdin.end()
    assert.equal((await next.closed).code, 0)
  } finally {
    await Promise.all([first.stop(), next?.stop()])
  }
})
