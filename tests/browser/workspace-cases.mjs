import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import JSZip from 'jszip'
import { until } from './chromium.mjs'

export const route = (project, suffix = '') => '/api/projects/' + project.id + suffix
const input = '#chat-message'
const nameField = '.plan-fields input[maxlength="20"]'
const recent = '.recent-projects button'
const card = (id) => '.sticker-preview[aria-label^="' + id + ' "]'
const activeName = (p, project) =>
  p.wait(
    '当前作品：' + project.plan.name,
    (id, name) =>
      document.querySelector('.workspace-title h1')?.textContent === name &&
      localStorage.getItem('emoji-studio-project') === id,
    project.id,
    project.plan.name,
  )

export function received(p, since, route, status = 200) {
  return until('浏览器收到 ' + status + ' ' + route, () => {
    p.check()
    return p.responses.slice(since).some((e) => e.route === route && e.status === status)
  })
}
async function select(p, project) {
  await p.click(recent, project.plan.name)
  await activeName(p, project)
}
async function draftIs(p, text) {
  await p.wait(
    '聊天输入草稿为 ' + JSON.stringify(text),
    (s) => document.querySelector('#chat-message')?.value === s,
    text,
  )
}
async function sent(p, fx, project, message, fail = false) {
  const ticket = fx.chat(message, fail)
  await p.type(input, message)
  const mark = p.responses.length
  await p.key('Enter')
  await ticket.entered()
  return {
    reply: ticket.reply,
    async finish() {
      ticket.release()
      await received(p, mark, route(project, '/chat'), fail ? 502 : 200)
      await p.frames()
    },
  }
}
async function checkReply(p, reply, fail) {
  await p.wait(
    '已显示对应的助手消息且不再等待',
    (s, failed) =>
      !document.querySelector('.thinking') &&
      [...document.querySelectorAll('.message.assistant')].some(
        (n) => n.textContent.includes(s) && n.classList.contains('has-error') === failed,
      ),
    reply,
    fail,
  )
}

function chatCase(cross, fail) {
  return async (fx) => {
    const { a, b } = fx,
      p = await fx.tab()
    const message = '甲已提交',
      next = '甲随后输入，尚未发送',
      other = '乙独立草稿'
    const pending = await sent(p, fx, a, message, fail)
    await p.type(input, next)
    await draftIs(p, next)
    if (cross) {
      await select(p, b)
      await draftIs(p, '')
      await p.type(input, other)
    }
    await pending.finish()
    if (cross) {
      await activeName(p, b)
      await draftIs(p, other)
      assert.equal(
        await p.evaluate(() => document.querySelectorAll('.messages .message').length),
        0,
        '甲的响应串入乙',
      )
      await select(p, a)
    }
    await draftIs(p, next)
    await checkReply(p, pending.reply, fail)
    const history = fx.get(a).messages
    assert.deepEqual(
      history.map((m) => m.role),
      ['user', 'assistant'],
    )
    assert.equal(history[0].content, message)
    assert.equal(!!history[1].error, fail)
    assert.deepEqual(fx.get(b).messages, [])
    assert.equal(await p.evaluate(() => document.querySelector('.send-button').disabled), false)
  }
}

async function restoreRejected(fx) {
  const { a, b } = fx,
    p = await fx.tab(),
    text = '失败后保留原文'
  const pending = await sent(p, fx, a, text, true)
  await select(p, b)
  await p.type(input, '不要覆盖乙作品')
  await pending.finish()
  await draftIs(p, '不要覆盖乙作品')
  await select(p, a)
  await draftIs(p, text)
  await checkReply(p, pending.reply, true)
}

async function failedSwitch(fx) {
  const { a, b } = fx,
    p = await fx.tab()
  await p.type(input, '切换前输入')
  await fx.api(route(b, '/trash'), 'POST')
  const mark = p.responses.length
  await p.click(recent, b.plan.name)
  await received(p, mark, route(b), 404)
  await p.wait(
    '展示作品读取错误',
    () => !!document.querySelector('.toast[role=alert]')?.textContent.trim(),
  )
  await activeName(p, a)
  await draftIs(p, '切换前输入')
  const msg = await sent(p, fx, a, '404 后仍能发消息')
  await msg.finish()
  await checkReply(p, msg.reply, false)
  assert.equal(fx.get(a).messages.at(-1).content, msg.reply)
}

async function gallery(p, count) {
  await p.click('.workflow-steps button', '静态表情')
  await p.wait(
    '画布含 ' + count + ' 张表情',
    (n) => document.querySelectorAll('.sticker-grid .sticker-preview').length === n,
    count,
  )
  assert.deepEqual(
    await p.evaluate(() =>
      [...document.querySelectorAll('.sticker-grid .sticker-number')].map((n) => n.textContent),
    ),
    Array.from({ length: count }, (_, i) => String(i + 1).padStart(2, '0')),
  )
}
async function detail(p, project, id) {
  const label = project.plan.stickers.find((s) => s.id === id).label
  await p.click(card(id))
  await p.wait(
    '打开有效详情 ' + id,
    (number, name) => {
      const title = document.querySelector('dialog[open] h2')?.textContent
      return title?.includes(number) && title.includes(name)
    },
    id,
    label,
  )
}
async function usableEight(p, project) {
  await activeName(p, project)
  await p.wait('无残留详情/空白遮罩', () => !document.querySelector('dialog[open]'))
  await gallery(p, 8)
  await detail(p, project, '08')
  await p.key('Escape')
  await p.wait('可关闭新详情', () => !document.querySelector('dialog[open]'))
}
async function switchShrink(fx) {
  const { a, b } = fx,
    p = await fx.tab()
  await gallery(p, 16)
  const ticket = fx.hold('GET', route(b))
  const mark = p.responses.length
  await p.click(recent, b.plan.name)
  await ticket.entered()
  // A guarded UI may already have removed, disabled or covered the old #16.
  // If it still receives pointer events, click its actual hit point before B can return.
  const point = await p.evaluate((s) => {
    const el = document.querySelector(s)
    if (!el || el.matches(':disabled') || el.closest('[inert]') || !el.getClientRects().length)
      return null
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = el.getBoundingClientRect(),
      x = r.x + r.width / 2,
      y = r.y + r.height / 2
    return el.contains(document.elementFromPoint(x, y)) ? [x, y] : null
  }, card('16'))
  if (point) await p.point(...point)
  assert.equal(
    p.responses.slice(mark).some((r) => r.route === route(b)),
    false,
  )
  ticket.release()
  await received(p, mark, route(b))
  await usableEight(p, b)
}

async function reconnectShrink(fx) {
  const { a } = fx,
    p = await fx.tab()
  await p.cmd('Network.setExtraHTTPHeaders', { headers: { 'X-Browser-Check': 'reconnect' } })
  await gallery(p, 16)
  await detail(p, a, '16')
  const editor = await fx.tab(a)
  await editor.click('.workspace-actions button', '需求清单')
  await editor.click('[aria-label="表情数量"] button', '8 张')
  const editMark = editor.responses.length
  await editor.click('.plan-footer button', '保存清单')
  await received(editor, editMark, route(a, '/plan'))
  assert.equal(fx.get(a).plan.count, 8)
  assert.equal(fx.get(a).plan.stickers.length, 8)
  const offline = p.responses.length
  fx.sim.offline = true
  await p.front()
  await p.evaluate(() => {
    dispatchEvent(new Event('focus'))
  })
  await received(p, offline, '/api/health', 503)
  await p.wait('首标签页观察到离线', () =>
    document.querySelector('.service-banner')?.textContent.includes('断开'),
  )
  const reconnect = p.responses.length
  fx.sim.offline = false
  await p.evaluate(() => {
    dispatchEvent(new Event('online'))
  })
  await received(p, reconnect, '/api/health')
  await received(p, reconnect, route(a))
  await p.wait(
    '重连后的 8 项已自动渲染',
    () =>
      !document.querySelector('.service-banner, dialog[open]') &&
      document.querySelectorAll('.sticker-grid .sticker-preview').length === 8,
  )
  await usableEight(p, a)
}

async function leaveQuickly(p, text) {
  await p.click('.workspace-actions button', '需求清单')
  // Timestamp the trusted insertText input and invoke library navigation in the same browser turn,
  // after React's input handler. CDP round trips are deliberately outside the 25 ms window.
  await p.evaluate((selector) => {
    const field = document.querySelector(selector)
    const nav = [...document.querySelectorAll('nav[aria-label="主导航"] button')].find((b) =>
      b.textContent.includes('我的表情包'),
    )
    if (!field || !nav || nav.disabled) throw new Error('缺少清单输入或作品库入口')
    field.focus()
    field.select()
    window.addEventListener(
      'input',
      (event) => {
        if (event.target !== field || !event.isTrusted) return
        const start = event.timeStamp
        queueMicrotask(() => {
          window.__rapidLeave = { text: field.value, ms: performance.now() - start }
          nav.click()
        })
      },
      { once: true },
    )
  }, nameField)
  await p.cmd('Input.insertText', { text })
  await p.wait(
    '清单已经卸载且作品库已经出现',
    () => !!document.querySelector('.library-grid') && !document.querySelector('.plan-fields'),
  )
  const timing = await p.evaluate(() => window.__rapidLeave)
  assert.equal(timing?.text, text)
  assert.ok(
    timing.ms >= 0 && timing.ms <= 25,
    '编辑到切页点击耗时 ' + timing.ms + ' ms，未命中测试窗口',
  )
  return timing.ms
}

async function quickDraft(fx, backup) {
  const { a } = fx,
    p = await fx.tab(),
    text = backup ? '备份应包含这次编辑' : '快速离开仍持久保存'
  const draftRoute = route(a, '/plan-draft'),
    backupRoute = route(a, '/backup')
  const held = backup ? fx.hold('PUT', draftRoute) : null
  const mark = p.responses.length
  const ms = await leaveQuickly(p, text)
  if (backup) {
    await p.click('summary[aria-label="' + a.plan.name + ' 的作品操作"]')
    await p.click('.project-actions[open] button', '备份工程')
    await held.entered()
    assert.equal(
      fx.events.some((e) => e.route === backupRoute),
      false,
      '草稿写完前已读取工程备份',
    )
    held.release()
  }
  await received(p, mark, draftRoute)
  const saved = await fx.api(route(a))
  assert.equal(saved.planDraft?.plan.name, text, '临时服务端未持久化输入')
  assert.equal(saved.plan.name, a.plan.name, '自动草稿不应提交正式清单')
  if (backup) {
    await received(p, mark, backupRoute)
    const written = fx.events.findIndex(
      (e) =>
        e.method === 'PUT' && e.route === draftRoute && e.phase === 'finish' && e.status === 200,
    )
    const packed = fx.events.findIndex((e) => e.route === backupRoute && e.phase === 'start')
    assert.ok(written >= 0 && packed > written, '实际备份请求必须晚于草稿持久化')
    const file = await until('本次下载的工程 ZIP 完成', async () =>
      (await fs.readdir(fx.downloads)).find((f) => f.endsWith('.memeforge.zip')),
    )
    const archive = await JSZip.loadAsync(await fs.readFile(path.join(fx.downloads, file)))
    const entry = archive.file('meme-forge-project.json')
    assert.ok(entry, 'ZIP 缺少工程清单')
    const snapshot = JSON.parse(await entry.async('string')).project
    assert.equal(snapshot.plan.name, saved.plan.name)
    assert.deepEqual(snapshot.planDraft, saved.planDraft, 'ZIP 没有最新的独立清单草稿')
  }
  // Do not allow the original tab's unsaved local state to satisfy the restoration assertion.
  const reopened = await fx.tab(a)
  await reopened.wait(
    '再次打开恢复清单输入',
    (s, v) => document.querySelector(s)?.value === v,
    nameField,
    text,
  )
  return '编辑到切页 ' + ms.toFixed(1) + ' ms'
}

async function draftDuringChat(fx) {
  const { a } = fx,
    p = await fx.tab(a)
  const draftRoute = route(a, '/plan-draft')
  const firstWrite = fx.hold('PUT', draftRoute)
  await p.click('.workspace-actions button', '需求清单')
  const mark = p.responses.length
  await p.type(nameField, '聊天前的最后编辑')
  await firstWrite.entered()
  const chat = await sent(p, fx, a, '一起规划动作')
  firstWrite.release()
  await received(p, mark, draftRoute, 409)
  await select(p, fx.b)
  await chat.finish()
  await received(p, mark, draftRoute, 200)
  assert.equal((await fx.api(route(a))).planDraft.plan.name, '聊天前的最后编辑')
  assert.equal((await fx.api(route(fx.b))).planDraft ?? null, null)
  await activeName(p, fx.b)
}

async function libraryRefreshOrder(fx) {
  const p = await fx.tab(fx.a)
  // Hold the *response* already produced by the real API, not the incoming request.
  await p.evaluate(() => {
    const original = window.fetch
    window.fetch = async (...args) => {
      if (args[0] !== '/api/projects') return original(...args)
      window.fetch = original
      const response = await original(...args)
      await response.clone().arrayBuffer()
      await new Promise((resolve) => {
        window.releaseOldLibrary = resolve
      })
      return response
    }
  })
  await p.click('nav[aria-label="主导航"] button', '我的表情包')
  await p.wait('旧的作品库响应已就绪', () => typeof window.releaseOldLibrary === 'function')
  await p.click('summary[aria-label="' + fx.b.plan.name + ' 的作品操作"]')
  await p.click('.project-actions[open] button', '移入回收站')
  const trashed = (name) =>
    !Array.from(document.querySelectorAll('.project-card-open h3')).some(
      (e) => e.textContent === name,
    ) && document.querySelector('.library-view')?.textContent.includes('回收站 · 1')
  await p.wait('新列表已应用', trashed, fx.b.plan.name)
  await p.evaluate(() => window.releaseOldLibrary())
  await p.frames()
  assert.ok(await p.evaluate(trashed, fx.b.plan.name), '旧响应让已移除作品重新出现')
}

async function importedStep(fx) {
  const { a } = fx
  await fx.putVersioned(route(a, '/plan'), { ...a.plan, character: '刚设定的角色' })
  const p = await fx.tab(a)
  await p.click('nav[aria-label="主导航"] button', '我的表情包')
  await p.click('.library-view button', '导入 ZIP')
  await p.evaluate(
    async (url) => {
      const response = await fetch(url)
      if (!response.ok) throw Error('备份失败')
      const data = new DataTransfer()
      data.items.add(
        new File([await response.blob()], '测试.memeforge.zip', { type: 'application/zip' }),
      )
      const field = document.querySelector('dialog[open] input[type=file]')
      field.files = data.files
      field.dispatchEvent(new Event('change', { bubbles: true }))
    },
    route(a, '/backup'),
  )
  const mark = p.responses.length
  await p.click('dialog[open] button', '导入为新作品')
  await received(p, mark, '/api/project-backups', 201)
  const id = await p.wait(
    '导入后回到角色定妆',
    (old) => {
      const current = localStorage.getItem('emoji-studio-project')
      return current && current !== old && document.querySelector('.portrait-panel') && current
    },
    a.id,
  )
  const reopened = await fx.tab(await fx.api('/api/projects/' + id))
  assert.ok(await reopened.evaluate(() => Boolean(document.querySelector('.portrait-panel'))))
}

export const workspaceCases = {
  'library-refresh-order': libraryRefreshOrder,
  'import-step': importedStep,
  'chat-same-success': chatCase(false, false),
  'chat-same-failure': chatCase(false, true),
  'chat-cross-success': chatCase(true, false),
  'chat-cross-failure': chatCase(true, true),
  'chat-failure-restore': restoreRejected,
  'switch-404': failedSwitch,
  'switch-shrink': switchShrink,
  'reconnect-shrink': reconnectShrink,
  'draft-exit': (fx) => quickDraft(fx, false),
  'draft-backup': (fx) => quickDraft(fx, true),
  'draft-during-chat': draftDuringChat,
}
