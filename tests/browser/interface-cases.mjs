import assert from 'node:assert/strict'
import { route, received } from './workspace-cases.mjs'
import { listen, scope } from './fixture.mjs'
import { until } from './chromium.mjs'
import { storyboardSheet } from '../sticker-fixtures.mjs'

function drawerFocus() {
  const dialog = document.querySelector('dialog.navigation-dialog[open]')
  if (!dialog) return null
  const buttons = [...dialog.querySelectorAll('button:not(:disabled), a[href]')].filter(
    (b) => b.tabIndex >= 0 && b.getClientRects().length,
  )
  return { at: buttons.indexOf(document.activeElement), count: buttons.length }
}

async function mobile(fx) {
  const p = await fx.tab(fx.a, true)
  // Initial values are recorded before focusing a field or scrolling any element into view.
  await p.evaluate(() => document.fonts.ready.then(() => true))
  await p.frames()
  const view = await p.evaluate(() => {
    const heading = document.querySelector('.workspace-title h1').getBoundingClientRect()
    return {
      width: innerWidth,
      height: innerHeight,
      contentWidth: document.documentElement.scrollWidth,
      y: scrollY,
      headingTop: heading.top,
      headingBottom: heading.bottom,
      chatTop: document.querySelector('.chat-panel').getBoundingClientRect().top,
      history: document.querySelectorAll('.messages .message').length,
    }
  })
  assert.deepEqual([view.width, view.height], [390, 844])
  assert.ok(view.history >= 8, '夹具须加载足够长的真实对话')
  assert.ok(view.contentWidth <= 391 && view.y <= 1, JSON.stringify(view))
  assert.ok(
    view.headingTop >= 0 && view.headingBottom < view.height && view.chatTop > view.headingBottom,
    JSON.stringify(view),
  )
  const menu = '.mobile-menu[aria-label="打开导航"]'
  async function open() {
    await p.click(menu)
    await p.wait(
      '抽屉打开、获得焦点并展开触发器',
      () =>
        document.querySelector('.mobile-menu')?.getAttribute('aria-expanded') === 'true' &&
        !!document.activeElement?.closest('dialog.navigation-dialog[open] .sidebar.mobile-open') &&
        !!document.querySelector('.sidebar.mobile-open [aria-label="收起导航"]'),
    )
  }
  async function closed() {
    await p.wait(
      '抽屉已关闭，焦点返回原菜单按钮',
      () =>
        !document.querySelector('dialog.navigation-dialog[open], .sidebar.mobile-open') &&
        document.activeElement === document.querySelector('.mobile-menu') &&
        document.activeElement.getAttribute('aria-expanded') === 'false',
    )
  }
  await open()
  const initial = await p.evaluate(drawerFocus)
  assert.ok(initial?.at >= 0 && initial.count >= 2)
  let pos = initial.at
  for (const backwards of [true, false]) {
    for (let i = 0; i < initial.count; i++) {
      await p.key('Tab', backwards)
      pos = (pos + initial.count + (backwards ? -1 : 1)) % initial.count
      assert.deepEqual(
        await p.evaluate(drawerFocus),
        { at: pos, count: initial.count },
        '抽屉焦点失序或逸出',
      )
    }
    assert.equal(pos, initial.at)
  }
  await p.key('Escape')
  await closed()
  await open()
  // The scrim spans the viewport; its center is covered by the drawer on narrow devices.
  const outside = await p.wait('遮罩可点击', () => {
    const x = innerWidth - 8,
      y = innerHeight / 2
    return document.elementFromPoint(x, y)?.matches('.sidebar-scrim') && [x, y]
  })
  await p.point(...outside)
  await closed()
  return '390×844；首屏 scrollY=' + view.y + '；双向遍历 ' + initial.count + ' 个焦点'
}

async function ime(fx) {
  const p = await fx.tab()
  const chat = route(fx.a, '/chat'),
    selector = '#chat-message'
  await p.type(selector, '想要')
  await p.evaluate(() => {
    const el = document.querySelector('#chat-message')
    const trace = (window.__workspaceIme = { started: false, candidate: null, enter: null })
    el.addEventListener(
      'compositionstart',
      (e) => {
        trace.started = e.isTrusted
      },
      { once: true },
    )
    // Chromium may mark compositionend from CDP insertText untrusted even when the candidate is committed.
    el.addEventListener(
      'compositionend',
      (e) => {
        trace.candidate = e.data
      },
      { once: true },
    )
    window.addEventListener('keydown', (e) => {
      if (e.target === el && e.key === 'Enter')
        trace.enter = {
          code: e.keyCode,
          composing: e.isComposing,
          trusted: e.isTrusted,
          consumed: e.defaultPrevented,
        }
    })
  })
  await p.cmd('Input.imeSetComposition', { text: 'xiao', selectionStart: 4, selectionEnd: 4 })
  await p.wait(
    '真实组合开始，临时拼音尚未上屏',
    () =>
      window.__workspaceIme.started &&
      document.querySelector('#chat-message').value === '想要xiao' &&
      !document.querySelector('.send-button').disabled,
  )
  // rawKeyDown lets the browser deliver a real Enter without injecting a line break as text.
  async function rawEnter(code, composing) {
    for (const type of ['rawKeyDown', 'keyUp'])
      await p.cmd('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: code,
        nativeVirtualKeyCode: code,
      })
    assert.deepEqual(
      await p.evaluate(() => window.__workspaceIme.enter),
      { code, composing, trusted: true, consumed: false },
      '输入法确认键应留给输入法处理',
    )
  }
  await rawEnter(13, true)
  await p.cmd('Input.insertText', { text: '小柴' })
  await p.wait(
    '候选词替换拼音并结束组合',
    () =>
      window.__workspaceIme.candidate === '小柴' &&
      document.querySelector('#chat-message').value === '想要小柴',
  )
  await rawEnter(229, false)
  await p.key('Enter', true)
  await p.wait(
    'Shift+Enter 仅换行',
    () => document.querySelector('#chat-message').value === '想要小柴\n',
  )
  await p.cmd('Input.insertText', { text: '收尾' })
  const message = '想要小柴\n收尾'
  assert.equal(await p.evaluate(() => document.querySelector('#chat-message').value), message)
  assert.equal(fx.events.filter((e) => e.route === chat && e.phase === 'start').length, 0)
  assert.deepEqual(fx.calls, [])
  const request = fx.chat(message),
    mark = p.responses.length
  await p.key('Enter')
  await request.entered()
  request.release()
  await received(p, mark, chat)
  await p.wait(
    '普通 Enter 只发送一次已上屏的完整消息',
    (s) =>
      [...document.querySelectorAll('.message.user p')].filter((n) => n.textContent === s)
        .length === 1 &&
      document.querySelectorAll('.message.assistant .message-content').length === 1,
    message,
  )
  assert.deepEqual(
    fx.get(fx.a).messages.map((m) => m.content),
    [message, request.reply],
  )
}

const dialog = 'dialog[open]'
const chatModel = dialog + ' input[placeholder="gpt-4.1"]'
const imageModel = dialog + ' input[placeholder="gpt-image-1"]'
async function openSettings(p) {
  await p.front()
  await p.click('.model-status')
  await p.wait(
    '两个模型设置项已显示',
    (c, i) => !!document.querySelector(c) && !!document.querySelector(i),
    chatModel,
    imageModel,
  )
}
async function saveSettings(p, status = 200) {
  const mark = p.responses.length
  await p.click(dialog + ' .modal-footer button', '保存连接')
  await received(p, mark, '/api/settings', status)
  if (status === 200)
    await p.wait('保存设置后关闭弹窗', () => !document.querySelector('dialog[open]'))
}
async function settingsMerge(fx) {
  const first = await fx.tab(),
    second = await fx.tab()
  await openSettings(first)
  await openSettings(second)
  await second.type(imageModel, '乙的生图模型')
  await first.front()
  await first.type(chatModel, '甲的对话模型')
  await saveSettings(first)
  await second.front()
  await saveSettings(second)
  const saved = await fx.api('/api/settings')
  assert.equal(saved.chat.model, '甲的对话模型')
  assert.equal(saved.image.model, '乙的生图模型')
  // A typed but never submitted key belongs to its original origin only.
  await openSettings(second)
  const secret = dialog + ' .provider-card input[type=password]'
  await second.type(secret, 'only-a-local-fixture')
  await second.type(dialog + ' .provider-card input[type=url]', fx.origin)
  await second.wait(
    '改为另一回环端口后，原服务密钥输入立即清空',
    (s) => document.querySelector(s).value === '',
    secret,
  )
  await second.key('Escape')
  assert.equal((await fx.api('/api/settings')).chat.hasApiKey, false)
}
function settingsConflict(keep) {
  return async (fx) => {
    const first = await fx.tab(),
      second = await fx.tab()
    await openSettings(first)
    await openSettings(second)
    await second.type(chatModel, '乙的冲突值')
    await second.type(imageModel, '不冲突的编辑')
    await first.front()
    await first.type(chatModel, '他处保存的新值')
    await saveSettings(first)
    await second.front()
    await saveSettings(second, 409)
    await second.wait(
      '冲突提示给出已保存值并标明冲突字段',
      (s) =>
        document
          .querySelector('dialog[open] [role=alert]')
          ?.textContent.includes('他处保存的新值') &&
        document.querySelector(s).getAttribute('aria-invalid') === 'true',
      chatModel,
    )
    const expected = keep ? '乙的冲突值' : '他处保存的新值'
    const writes = () =>
      fx.events.filter(
        (e) => e.route === '/api/settings' && e.method === 'PUT' && e.phase === 'start',
      ).length
    const previous = writes()
    await second.click(dialog + ' [role=alert] button', keep ? '保留我的修改' : '采用最新值')
    await second.wait(
      '选择版本后仍保留不冲突的编辑',
      (c, i, v) =>
        document.querySelector(c)?.value === v &&
        document.querySelector(i)?.value === '不冲突的编辑' &&
        !document.querySelector(c)?.disabled,
      chatModel,
      imageModel,
      expected,
    )
    assert.equal(writes(), previous, '选择冲突版本不应隐式保存')
    const before = await fx.api('/api/settings')
    assert.equal(before.chat.model, '他处保存的新值')
    assert.equal(before.image.model, 'image-fixture')
    await saveSettings(second)
    const saved = await fx.api('/api/settings')
    assert.equal(saved.chat.model, expected)
    assert.equal(saved.image.model, '不冲突的编辑')
  }
}

async function settingsProfileReload(fx) {
  const page = await fx.tab()
  await openSettings(page)
  await page.type(chatModel, '旧配置的草稿')
  const original = await fx.api('/api/settings')
  await fx.api('/api/settings', 'PUT', {
    baseVersion: original.version,
    profileAction: { type: 'create', name: '另一窗口的配置' },
  })
  await fx.api('/api/settings', 'PUT', {
    chat: { model: 'new-planner', baseUrl: original.chat.baseUrl },
  })
  await saveSettings(page, 409)
  await page.click(dialog + ' [role=alert] button', '载入当前配置')
  await page.key('Escape')
  await page.wait('关闭设置', () => !document.querySelector('dialog[open]'))
  await openSettings(page)
  await page.wait(
    '载入后直接关闭并重新打开，主窗口沿用已切换的模型',
    (selector) => document.querySelector(selector)?.value === 'new-planner',
    chatModel,
  )
}

async function staleEstimate(fx) {
  const p = await fx.tab(),
    a = fx.a
  await p.click('.workflow-steps button', '静态表情')
  const mark = p.responses.length
  await p.click('.gallery-heading button', '生成 16 张表情')
  await received(p, mark, route(a, '/estimate'))
  await p.wait('第一份估算显示 16 项', () =>
    document.querySelector('dialog[open]')?.textContent.includes('16 项素材'),
  )
  const current = await fx.api(route(a))
  await fx.putVersioned(route(a, '/plan'), {
    ...current.plan,
    count: 8,
    stickers: current.plan.stickers.slice(0, 8),
  })
  const jobs = route(a, '/jobs')
  const stale = p.responses.length
  await p.click(dialog + ' .modal-footer button', '确认生成')
  await received(p, stale, jobs, 409)
  await p.wait('409 后同时呈现原估算与新估算', () => {
    const text = document.querySelector('dialog[open] [role=alert]')?.textContent || ''
    return /原估算：\s*16 项/u.test(text) && /新估算：\s*8 项/u.test(text)
  })
  assert.equal(fx.get(a).jobs.length, 0)
  assert.equal(fx.events.filter((e) => e.route === jobs && e.phase === 'start').length, 1)
  const accepted = p.responses.length
  await p.click(dialog + ' .modal-footer button', '按新估算确认生成')
  await received(p, accepted, jobs, 202)
  await p.wait('用户二次确认后关闭弹窗', () => !document.querySelector('dialog[open]'))
  const queued = fx.get(a).jobs
  assert.equal(queued.length, 1)
  assert.equal(queued[0].total, 8)
  assert.ok(queued[0].estimateId)
  assert.equal(queued[0].estimatedCalls, 0, '测试仅运行临时纯文字任务')
}

async function staleDesignSource(fx) {
  const p = await fx.tab()
  const a = fx.a
  await p.click('.workflow-steps button', '静态表情')
  await p.click('.sticker-preview[aria-label^="01 "]')
  const revision = a.planRevision
  const updated = await fx.api(route(a, '/references'), 'POST', {
    dataUrl: 'data:image/png;base64,' + (await storyboardSheet(8)).toString('base64'),
  })
  const start = p.responses.length
  await p.click('dialog[open] .modal-footer button', '让它动起来')
  await received(p, start, route(a, '/estimate'), 409)
  await received(p, start, route(a, '/estimate'))
  await p.wait('重新估算后仍提示核对最新素材', () =>
    document.querySelector('dialog[open]')?.textContent.includes('已刷新作品'),
  )
  await p.click('.animation-designs > summary')
  await fx.api(route(a, '/references/' + updated.references[0].id), 'DELETE')
  const mark = p.responses.length
  await p.click('.animation-design-tools button', '自动补齐分镜')
  await received(p, mark, route(a, '/animation-designs'), 409)
  await p.wait('显示分镜刷新提示', () =>
    document.querySelector('dialog[open]')?.textContent.includes('核对分镜后再自动设计'),
  )
  assert.equal(fx.get(a).planRevision, revision)
  assert.equal(fx.get(a).jobs.length, 0)
  assert.equal(fx.calls.length, 0)
}

async function staleChat(fx) {
  const page = await fx.tab()
  const initial = await fx.api(route(fx.a))
  const message = '沿用我的参考图起草'
  await page.type('#chat-message', message)
  const latest = await fx.putVersioned(route(fx.a, '/plan'), {
    ...initial.plan,
    name: '另一窗口刚更新',
  })
  const mark = page.responses.length
  await page.key('Enter')
  await received(page, mark, route(fx.a, '/chat'), 409)
  await page.wait(
    '更新当前清单并保留未发送的草稿',
    (name, text) =>
      document.querySelector('.workspace-title h1')?.textContent === name &&
      document.querySelector('#chat-message')?.value === text &&
      !document.querySelector('.thinking'),
    latest.plan.name,
    message,
  )
  assert.equal(fx.calls.length, 0)
  assert.equal(fx.get(fx.a).messages.length, 0)
  const ticket = fx.chat(message)
  const retry = page.responses.length
  await page.key('Enter')
  await ticket.entered()
  ticket.release()
  await received(page, retry, route(fx.a, '/chat'))
  assert.equal(fx.calls.length, 1)
}

async function staleSuiteEstimate(fx) {
  const page = await fx.tab()
  const suite = route(fx.a, '/suite')
  const initial = await fx.api(route(fx.a))
  async function change(name, count) {
    await fx.putVersioned(route(fx.a, '/plan'), {
      ...initial.plan,
      name,
      character: '黄色小狗',
      count,
      stickers: initial.plan.stickers.slice(0, count),
    })
  }
  await change('另一窗口的八张', 8)
  const start = page.responses.length
  await page.click('.workspace-actions button', '批量生成')
  await received(page, start, suite + '/estimate', 409)
  await page.wait(
    '报价前发现作品变更，刷新作品后仍提示核对',
    () =>
      document.querySelector('dialog[open]')?.textContent.includes('另一窗口的八张') &&
      document.querySelector('.suite-notice')?.textContent.includes('已刷新') &&
      !!document.querySelector('.suite-estimate'),
  )
  await page.click('.suite-modes button', '一键补齐')
  await page.wait(
    '只按最新八张估算',
    () =>
      document.querySelectorAll('.suite-estimate ol li').length > 16 &&
      [...document.querySelectorAll('.suite-estimate ol li')].filter((el) =>
        el.textContent.includes('静态 ·'),
      ).length === 8,
  )
  await change('提交前的十六张', 16)
  const submit = page.responses.length
  await page.click('.suite-footer button', '确认补齐')
  await received(page, submit, suite, 409)
  await page.wait(
    '提交时再次变化，显示新清单并保留提示，等待明确确认',
    () =>
      document.querySelector('dialog[open]')?.textContent.includes('提交前的十六张') &&
      document.querySelector('.suite-notice')?.textContent.includes('已刷新') &&
      [...document.querySelectorAll('.suite-estimate ol li')].filter((el) =>
        el.textContent.includes('静态 ·'),
      ).length === 16,
  )
  assert.equal(fx.get(fx.a).jobs.length, 0)
  assert.equal(fx.calls.length, 0)
  return '报价前和提交前的两次跨窗口更改均触发重新核对，没有调用模型'
}

async function fillEditedDesign(fx) {
  await scope(async (defer) => {
    const draft = { start: '原地蹲下', action: '慢慢转身', peak: '挥挥爪子', loop: '回到原地' }
    const mine = '抬起耳朵'
    const other = { ...draft, start: '低头看路', action: '跳过水坑', loop: '回到路边' }
    const calls = []
    const chat = await listen(defer, async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      calls.push(JSON.parse(body.messages.at(-1).content).stickers.map(({ id }) => id))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify({ '01': draft }) } }] }),
      )
    })
    await fx.api('/api/settings', 'PUT', { chat: { baseUrl: chat } })
    const p = await fx.tab()
    const fields = '.animation-design textarea'
    const first = '.animation-design label:nth-of-type(1) textarea'
    const second = '.animation-design label:nth-of-type(2) textarea'
    const tools = '.animation-design-tools button'
    const conflict = '[aria-label="分镜修改冲突"]'
    const designs = route(fx.a, '/animation-designs')
    await p.click('.workflow-steps button', '静态表情')
    await p.click('.sticker-preview[aria-label^="01 "]')
    await p.click('dialog[open] .modal-footer button', '让它动起来')
    await p.click('.animation-designs > summary')
    await p.type(first, mine)
    await p.click(tools, '自动补齐分镜')
    await p.wait(
      '补齐空白分镜，保留手写起手',
      (selector, expected) => {
        const inputs = [...document.querySelectorAll(selector)]
        return (
          inputs.length === 4 && inputs.every((el, i) => !el.disabled && el.value === expected[i])
        )
      },
      fields,
      [mine, draft.action, draft.peak, draft.loop],
    )
    assert.equal(
      await p.evaluate((selector) => !!document.querySelector(selector), conflict),
      false,
    )
    assert.deepEqual(fx.get(fx.a).animationDrafts['01'], draft)

    // Reusing the cached draft must not hide a concurrent edit between the POST and refresh.
    await p.type(second, '')
    const refresh = fx.hold('GET', route(fx.a))
    await p.click(tools, '自动补齐分镜')
    await refresh.entered()
    await fx.putVersioned(designs, { '01': other })
    refresh.release()
    await p.wait(
      '起手提示冲突，清空的动作和未改的回环跟随最新值',
      (selector, inputs, local, saved) => {
        const box = document.querySelector(selector)
        const beats = document.querySelectorAll(inputs)
        return (
          box?.querySelectorAll('li').length === 1 &&
          box.textContent.includes(local) &&
          box.textContent.includes(saved.start) &&
          beats[1].value === saved.action &&
          beats[3].value === saved.loop &&
          document.querySelector('.modal-footer .primary')?.disabled
        )
      },
      conflict,
      fields,
      mine,
      other,
    )
    await p.click(conflict + ' button', '保留我的修改')
    const mark = p.responses.length
    await p.click(tools, '保存动作设计')
    await received(p, mark, designs)
    assert.deepEqual(fx.get(fx.a).plan.stickers[0].animation, { ...other, start: mine })
    assert.deepEqual(calls, [['01']])
    assert.equal(fx.get(fx.a).jobs.length, 0)
  })
}

async function confirmEditedDesign(fx, scenario) {
  await scope(async (defer) => {
    const sheet = (await storyboardSheet(8)).toString('base64')
    const calls = []
    const imageService = await listen(defer, async (req, res) => {
      for await (const _ of req) {
        /* drain multipart */
      }
      calls.push(req.url)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: sheet }] }))
    })
    await fx.api('/api/settings', 'PUT', { image: { baseUrl: imageService } })
    const { a } = fx
    const designs = route(a, '/animation-designs'),
      estimate = route(a, '/estimate'),
      jobs = route(a, '/jobs')
    const beats = ['慢慢低头', '抬起爪子', '挥手示意', '回到原地']
    const baseline = { start: beats[0], action: '慢慢转身', peak: '竖起耳朵', loop: beats[3] }
    const other = { ...baseline, action: '跳过水坑', loop: '回到路边' }
    if (scenario === 'conflict') await fx.putVersioned(designs, { '01': baseline })
    const p = await fx.tab(a)
    await p.click('.workflow-steps button', '静态表情')
    await p.click('.sticker-preview[aria-label^="01 "]')
    await p.click('dialog[open] .modal-footer button', '让它动起来')
    await p.click('.animation-designs > summary')
    for (const [i, beat] of beats.entries())
      await p.type(`.animation-design label:nth-of-type(${i + 1}) textarea`, beat)
    const confirm = () => p.click('dialog[open] .modal-footer button.primary')
    await p.wait(
      '本地分镜完整，估算已就绪',
      () => document.querySelector('.modal-footer .primary')?.disabled === false,
    )
    if (scenario === 'conflict') {
      await fx.putVersioned(designs, { '01': other })
      let mark = p.responses.length
      await confirm()
      await received(p, mark, designs, 409)
      await received(p, mark, estimate)
      assert.equal(fx.get(a).plan.stickers[0].animation.action, other.action)
      const conflictBox = '[aria-label="分镜修改冲突"]'
      await p.wait(
        '显示两边冲突的文字，未改的回环使用远端新值',
        (selector, mine, latest, loop) => {
          const text = document.querySelector(selector)?.textContent ?? ''
          return (
            text.includes(mine) &&
            text.includes(latest) &&
            document.querySelector('.animation-design label:nth-of-type(4) textarea')?.value ===
              loop &&
            document.querySelector('.modal-footer .primary')?.disabled
          )
        },
        conflictBox,
        beats[1],
        other.action,
        other.loop,
      )
      await p.click(conflictBox + ' button', '保留我的修改')
      await fx.api('/api/settings', 'PUT', { image: { extraBody: '{"seed":42}' } })
      mark = p.responses.length
      await confirm()
      await received(p, mark, designs)
      await received(p, mark, estimate)
      await p.wait(
        '隐藏参数变化后需要重新确认',
        () =>
          document
            .querySelector('dialog[open]')
            ?.textContent.includes('目标和调用次数未变，但原确认已失效') &&
          document
            .querySelector('.modal-footer .primary')
            ?.textContent.includes('按新估算确认生成') &&
          !document.querySelector('.modal-footer .primary').disabled,
      )
      assert.equal(fx.get(a).jobs.length, 0)
      assert.equal(calls.length, 0)
    }
    if (scenario === 'after-save') {
      // Change just the plan after our PUT but before the replacement quote. Same cost and targets.
      const requote = fx.hold('POST', estimate)
      await confirm()
      await requote.entered()
      assert.equal(fx.get(a).plan.stickers[0].animation.action, beats[1])
      await fx.putVersioned(designs, { '01': other })
      requote.release()
      await p.wait(
        '二次确认前展示其他窗口的分镜',
        (action) =>
          document.querySelector('.animation-design label:nth-of-type(2) textarea')?.value ===
            action &&
          document
            .querySelector('.modal-footer .primary')
            ?.textContent.includes('按新估算确认生成') &&
          !document.querySelector('.modal-footer .primary').disabled,
        other.action,
      )
      assert.equal(fx.get(a).jobs.length, 0)
      assert.equal(calls.length, 0)
      // A provider change between re-quote and admission still invalidates that confirmation.
      const submit = fx.hold('POST', jobs)
      const stale = p.responses.length
      await confirm()
      await submit.entered()
      await fx.api('/api/settings', 'PUT', { image: { model: 'new-image-fixture' } })
      submit.release()
      await received(p, stale, jobs, 409)
      await p.wait('提交时变更的模型需重新核对', () =>
        document
          .querySelector('dialog[open] [role=alert]')
          ?.textContent.includes('new-image-fixture'),
      )
      assert.equal(fx.get(a).jobs.length, 0)
      assert.equal(calls.length, 0)
    }
    const mark = p.responses.length
    await confirm()
    await received(p, mark, jobs, 202)
    await until('已保存修改后的 8 帧成品', () => fx.get(a).jobs[0]?.status === 'completed')
    const animation = fx.get(a).plan.stickers[0].animation
    assert.equal(animation.action, scenario === 'after-save' ? other.action : beats[1])
    if (scenario === 'conflict') {
      assert.equal(animation.peak, beats[2])
      assert.equal(animation.loop, other.loop)
    }
    assert.equal(fx.get(a).stickers['01'].gif.frames, 8)
    assert.equal(fx.get(a).jobs.length, 1)
    assert.deepEqual(calls, ['/images/edits'])
  })
}

export const interfaceCases = {
  mobile,
  ime,
  'settings-merge': settingsMerge,
  'settings-keep': settingsConflict(true),
  'settings-latest': settingsConflict(false),
  'settings-profile-reload': settingsProfileReload,
  'estimate-stale': staleEstimate,
  'chat-stale': staleChat,
  'design-source-stale': staleDesignSource,
  'design-fill': fillEditedDesign,
  'suite-estimate-stale': staleSuiteEstimate,
  'design-confirm': (fx) => confirmEditedDesign(fx, 'clean'),
  'design-conflict': (fx) => confirmEditedDesign(fx, 'conflict'),
  'design-after-save': (fx) => confirmEditedDesign(fx, 'after-save'),
}
