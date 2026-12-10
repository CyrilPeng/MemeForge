import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import JSZip from 'jszip'
import { flushPlanDraft, planDraftQueue } from '../src/plan-draft-queue.js'

// The application imports dotenv at startup. Keep even this read outside the real worktree.
const originalEnvPath = process.env.DOTENV_CONFIG_PATH
let fixture
try {
  process.env.DOTENV_CONFIG_PATH = path.join(tmpdir(), `draft-test-${randomUUID()}.env`)
  ;({ fixture } = await import('./helpers.mjs'))
} finally {
  if (originalEnvPath === undefined) delete process.env.DOTENV_CONFIG_PATH
  else process.env.DOTENV_CONFIG_PATH = originalEnvPath
}

function edit(project, name) {
  return { id: randomUUID(), revision: project.planRevision, plan: { ...project.plan, name } }
}

async function client(t, beforeWrite) {
  const { base, request } = await fixture(t)
  const send = globalThis.fetch
  const writes = []
  let downloads = 0
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input, base)
    assert.equal(url.origin, base)
    // Only delay the browser queue; the second tab and verification GETs use absolute URLs.
    if (typeof input === 'string' && input.startsWith('/api/') && init?.method === 'PUT') {
      const write = {
        path: url.pathname,
        match: new Headers(init.headers).get('If-Match'),
        draft: JSON.parse(init.body).draft,
      }
      writes.push(write)
      const response = await beforeWrite?.(write)
      if (response) return response
    }
    if (url.pathname.endsWith('/backup')) downloads++
    return send(url, init)
  })
  return {
    writes,
    request,
    downloads: () => downloads,
    create: (name) => request('/projects', 'POST', { name, count: 8 }, 201),
    async backup(id) {
      await flushPlanDraft(id)
      const response = await fetch(`${base}/api/projects/${id}/backup`)
      assert.equal(response.status, 200)
      const zip = await JSZip.loadAsync(await response.arrayBuffer())
      return JSON.parse(await zip.file('meme-forge-project.json').async('string')).project
    },
  }
}

test(
  '编辑 25ms 后离开：最后一次输入自动写回原作品，无需返回编辑器',
  { timeout: 10000 },
  async (t) => {
    const api = await client(t)
    const a = await api.create('临时作品甲')
    const b = await api.create('临时作品乙')
    const ackA = Promise.withResolvers()
    const ackB = Promise.withResolvers()
    const qa = planDraftQueue(a.id)
    const qb = planDraftQueue(b.id)
    qa.observe(a, ackA.resolve)
    const leave = qa.subscribe(() => {})
    const last = edit(a, '甲的最后输入')
    qa.edit(edit(a, '被替换的输入'), null)
    qa.edit(last, null)
    await delay(25)
    leave()
    qb.observe(b, ackB.resolve)
    const other = edit(b, '乙的独立输入')
    qb.edit(other, null)
    // No flush, backup or remount may drive this save.
    await Promise.all([ackA.promise, ackB.promise])
    for (const [work, expected] of [
      [a, last],
      [b, other],
    ]) {
      const saved = await api.request(`/projects/${work.id}`)
      assert.deepEqual(saved.planDraft, expected)
      assert.deepEqual(saved.plan, work.plan)
      assert.deepEqual(
        api.writes
          .filter((w) => w.path === `/api/projects/${work.id}/plan-draft`)
          .map((w) => [w.match, w.draft.id]),
        [['"none"', expected.id]],
      )
    }
  },
)

test(
  '完整备份等待目标作品的在途写入和此后编辑，ZIP 内是最后草稿',
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const api = await client(t, async () => {
      started.resolve()
      await release.promise
    })
    const a = await api.create('备份测试')
    const b = await api.create('独立备份')
    const q = planDraftQueue(a.id)
    const first = edit(a, '先发出的草稿')
    q.edit(first, null)
    const draining = q.flush()
    await started.promise
    try {
      // A is stalled but a backup of B must not wait on it.
      assert.equal((await api.backup(b.id)).plan.name, b.plan.name)
      const backup = api.backup(a.id)
      q.edit(edit(a, '中间输入'), null)
      const last = edit(a, '备份须包含此编辑')
      q.edit(last, null)
      assert.equal(api.downloads(), 1)
      release.resolve()
      const [snapshot] = await Promise.all([backup, draining])
      assert.deepEqual(snapshot.planDraft, last)
      assert.deepEqual(snapshot.plan, a.plan)
      assert.deepEqual(
        api.writes.map((w) => [w.match, w.draft.id]),
        [
          ['"none"', first.id],
          [`"${first.id}"`, last.id],
        ],
      )
    } finally {
      release.resolve()
      await draining
    }
  },
)

test('草稿写入失联时保留输入并阻止备份，重试成功才下载', async (t) => {
  let disconnected = true
  const api = await client(t, () => {
    if (disconnected) throw new TypeError('offline')
  })
  const a = await api.create('暂时离线')
  const q = planDraftQueue(a.id)
  const last = edit(a, '离线前的最后编辑')
  q.edit(last, null)
  await assert.rejects(api.backup(a.id), /草稿尚未写入作品/)
  assert.equal(api.downloads(), 0)
  assert.deepEqual(q.getSnapshot().local.draft, last)
  assert.ok(q.getSnapshot().error)
  assert.equal(q.getSnapshot().activity, 'idle')
  disconnected = false
  assert.deepEqual((await api.backup(a.id)).planDraft, last)
  assert.equal(api.downloads(), 1)
  assert.equal(q.getSnapshot().local, null)
  assert.equal(q.getSnapshot().error, '')
})

test(
  '暂忙不推进草稿基线：重试合并等待期的编辑，备份等到最后一笔写完',
  { timeout: 10000 },
  async (t) => {
    const waiting = Promise.withResolvers(),
      retrying = Promise.withResolvers(),
      resume = Promise.withResolvers()
    let attempts = 0
    const api = await client(t, async () => {
      if (++attempts === 1) return Response.json({ code: 'project_busy' }, { status: 409 })
      if (attempts === 2) {
        retrying.resolve()
        await resume.promise
      }
    })
    const a = await api.create('暂忙中的最新编辑')
    const q = planDraftQueue(a.id)
    const stop = q.subscribe(() => {
      if (q.getSnapshot().activity === 'waiting') waiting.resolve()
    })
    t.after(stop)
    const first = edit(a, '先发出的编辑')
    q.edit(first, null)
    const backup = api.backup(a.id)
    await waiting.promise
    const during = edit(a, '等待中再次编辑')
    q.edit(during, null)
    await retrying.promise
    const last = edit(a, '在途时的最终编辑')
    q.edit(last, null)
    assert.equal(api.downloads(), 0)
    resume.resolve()
    assert.deepEqual((await backup).planDraft, last)
    assert.deepEqual(
      api.writes.map(({ match, draft }) => [match, draft.id]),
      [
        ['"none"', first.id],
        ['"none"', during.id],
        [`"${during.id}"`, last.id],
      ],
    )
  },
)

test(
  '暂忙后遇到其他页面的真实草稿冲突，停止重试并取消排队的发布',
  { timeout: 10000 },
  async (t) => {
    const waiting = Promise.withResolvers()
    let attempts = 0
    const api = await client(t, () => {
      if (++attempts === 1) return Response.json({ code: 'project_busy' }, { status: 409 })
    })
    const a = await api.create('忙后冲突')
    const q = planDraftQueue(a.id)
    t.after(
      q.subscribe(() => {
        if (q.getSnapshot().activity === 'waiting') waiting.resolve()
      }),
    )
    const mine = edit(a, '我的修改'),
      other = edit(a, '另一页的修改')
    q.edit(mine, null)
    const writing = q.flush()
    await waiting.promise
    await api.request('/projects/' + a.id + '/plan-draft', 'PUT', { draft: other }, 200, {
      'If-Match': '"none"',
    })
    let published = false
    const finish = q.finish(a, () => {
      published = true
    })
    await Promise.all([writing, finish].map((task) => assert.rejects(task, /另一页面更新/)))
    await assert.rejects(q.flush(), /另一页面更新/)
    assert.equal(published, false)
    assert.deepEqual(q.getSnapshot().local.draft, mine)
    assert.deepEqual(q.getSnapshot().latest.planDraft, other)
    assert.equal(attempts, 2)
  },
)

test('409 保留双方草稿；只有明确选择才放弃或使用新的 If-Match', async (t) => {
  const api = await client(t)
  const a = await api.create('冲突测试')
  const q = planDraftQueue(a.id)
  const route = `/projects/${a.id}/plan-draft`
  let stored = null
  for (const keep of [true, false]) {
    const mine = edit(a, '本页编辑')
    const theirs = edit(a, '另一页编辑')
    q.edit(mine, stored)
    const remote = await api.request(route, 'PUT', { draft: theirs }, 200, {
      'If-Match': `"${stored ?? 'none'}"`,
    })
    await assert.rejects(api.backup(a.id), /另一页面更新/)
    const sent = api.writes.length
    await assert.rejects(flushPlanDraft(a.id), /另一页面更新/)
    assert.equal(api.writes.length, sent)
    assert.equal(api.downloads(), 0)
    assert.deepEqual(q.getSnapshot().local.draft, mine)
    assert.equal(q.getSnapshot().conflict, true)
    q.resolveConflict(remote, keep)
    await flushPlanDraft(a.id)
    const confirmed = await api.request(`/projects/${a.id}`)
    assert.deepEqual(confirmed.planDraft, keep ? mine : theirs)
    if (keep) assert.equal(api.writes.at(-1).match, `"${theirs.id}"`)
    else assert.equal(api.writes.length, sent)
    stored = confirmed.planDraft.id
  }
})

test('发布和丢弃接管待写草稿：备份等操作完成，旧草稿不会重现', async (t) => {
  const api = await client(t)
  const a = await api.create('发布与丢弃')
  const q = planDraftQueue(a.id)
  const route = `/projects/${a.id}`
  for (const publish of [true, false]) {
    const project = await api.request(route)
    const saved = edit(project, '已确认草稿')
    q.edit(saved, null)
    await q.flush()
    const local = edit(project, '发布的最后编辑')
    q.edit(local, saved.id)
    const release = Promise.withResolvers()
    const action = q.finish(project, async (id) => {
      assert.equal(id, saved.id)
      await release.promise
      if (publish) {
        await api.request(route + '/plan', 'PUT', local.plan, 200, {
          'If-Match': `"${project.planRevision}"`,
          'X-Meme-Forge-Plan-Draft': id,
        })
      } else {
        return api.request(route + '/plan-draft', 'PUT', { draft: null }, 200, {
          'If-Match': `"${id}"`,
        })
      }
    })
    const backup = api.backup(a.id)
    const before = api.downloads()
    await delay(25)
    assert.equal(api.downloads(), before)
    release.resolve()
    const [snapshot] = await Promise.all([backup, action])
    assert.equal(snapshot.planDraft, null)
    assert.deepEqual(snapshot.plan, publish ? local.plan : project.plan)
    assert.ok(!api.writes.some((w) => w.draft.id === local.id))
    assert.equal(q.getSnapshot().local, null)
  }
})

test(
  '丢弃与在途写入相遇时，即使界面先消费回执，也按新草稿 ID 清理',
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const api = await client(t, async () => {
      started.resolve()
      await release.promise
    })
    const project = await api.create('丢弃在途编辑')
    const q = planDraftQueue(project.id)
    const render = (next) => q.observe(next, render)
    render(project)
    const sent = edit(project, '正在写入的草稿')
    q.edit(sent, null)
    const writing = q.flush()
    await started.promise
    q.edit(edit(project, '也应丢弃的输入'), null)
    const discard = q.finish(project, async (confirmedId) => {
      assert.equal(confirmedId, sent.id)
      return api.request(`/projects/${project.id}/plan-draft`, 'PUT', { draft: null }, 200, {
        'If-Match': `"${confirmedId}"`,
      })
    })
    const backup = api.backup(project.id)
    release.resolve()
    const [snapshot] = await Promise.all([backup, discard, writing])
    assert.equal(snapshot.planDraft, null)
    assert.deepEqual(
      api.writes.map((w) => w.draft.id),
      [sent.id],
    )
  },
)
